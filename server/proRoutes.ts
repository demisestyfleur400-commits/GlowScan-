import { intlPhone, phoneAccountEmail, maskPhone } from "@shared/relayOnboarding";
import { geminiText, geminiReady } from "./glowAssistant";
import type { Express } from "express";
import { ensureRls } from "./ensureRls";
import { db } from "./db";
import { proAccounts, patients, scans, premiumRequests, users, secretaryAccounts, insertProAccountSchema, insertPatientSchema, insertSecretaryAccountSchema, pageVisits, trainingData, consultations } from "@shared/schema";
import { eq, and, desc, sql, count, gte, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import bcrypt from "bcryptjs";
import OpenAI from "openai";
import { GoogleGenerativeAI } from "@google/generative-ai";
import QRCode from "qrcode";
import { emitToPatient, emitToUser } from "./ws";
import { deliverConsultationReport, sendWhatsAppText, buildFollowUpReminderMessage, whatsappDeepLink } from "./whatsapp";
import { uploadScanImageToStorage } from "./routes";
import { storage } from "./storage";
import webpush from "web-push";
import { sendEmail, buildOtpEmail, buildWelcomeEmail, buildSecurityAlertEmail, buildPeerNotifEmail, buildMagicLinkEmail } from "./email";
import crypto from "crypto";
import { followupsStoppedAt } from "./consents";
import { SPLITS, splitConsultation } from "@shared/splits";
import { hasSignPin, setSignPin, verifySignPin, PIN_MESSAGES } from "./signPin";
import { PRO_SUBSCRIPTION_FCFA } from "@shared/premium";
import { WalletError, proBalances, proMoves, payoutAccounts, addPayoutAccount, setPrimaryAccount, requestWithdrawal } from "./wallet";
import { withFollowupFooter, followupsStoppedNote } from "@shared/whatsappMessages";

// Normalise le résultat de db.execute (postgres-js renvoie un tableau ; d'autres
// pilotes renvoient { rows }). Défini localement ICI : l'identifiant `Rows`
// existait dans routes.ts/whatsapp.ts mais PAS dans ce module → au runtime,
// chaque appel `Rows(...)` levait un ReferenceError (esbuild le traitait comme un
// global implicite, sans erreur de build) et faisait échouer tous les endpoints
// DERM qui l'utilisent (profil, référral, agenda, onboarding…).
const Rows = (x: any): any[] => (x?.rows ?? x ?? []) as any[];

// ── 2FA email (dermatologues) ──────────────────────────────────────────────
const OTP_TTL_MS = 10 * 60 * 1000;   // 10 min
const OTP_MAX_ATTEMPTS = 5;

export function gen6(): string { return String(Math.floor(100000 + Math.random() * 900000)); }

export function maskEmail(email: string): string {
  const [u, d] = (email || "").split("@");
  if (!d) return email || "";
  const head = u.length <= 2 ? u[0] || "" : u.slice(0, 2);
  return `${head}${"*".repeat(Math.max(2, u.length - 2))}@${d}`;
}

// Lit le flag 2FA d'un user (colonne hors schéma Drizzle). Résilient.
export async function is2faEmailEnabled(userId: string): Promise<boolean> {
  try {
    const r: any = await db.execute(sql`SELECT "twofa_email_enabled" FROM "users" WHERE "id" = ${userId}`);
    return (r?.rows ?? r ?? [])[0]?.twofa_email_enabled === true;
  } catch { return false; }
}

// Anti-bombardement : intervalle minimum entre deux envois de code par compte.
const OTP_SEND_COOLDOWN_MS = 45 * 1000;
const lastOtpSentAt = new Map<string, number>();
// Tokens de lien magique (usage unique, 15 min). En mémoire (comme resetTokens).
const magicTokens = new Map<string, { userId: string; expiresAt: number }>();
// Changements d'email en attente de confirmation (code envoyé au NOUVEL email).
const pendingEmailChanges = new Map<string, { newEmail: string; codeHash: string; expiresAt: number }>();

// Génère un code, le stocke haché + expiration, et l'envoie par email.
// Si un code a été envoyé il y a moins de 45s, on NE régénère PAS (le code
// précédent reste valide) → empêche le spam d'emails / l'email bombing.
export async function issueEmailOtp(userId: string, email: string, name?: string): Promise<{ ok: boolean; provider: string; error?: string; throttled?: boolean }> {
  const last = lastOtpSentAt.get(userId) || 0;
  if (Date.now() - last < OTP_SEND_COOLDOWN_MS) {
    return { ok: true, provider: "throttled", throttled: true };
  }
  const code = gen6();
  const hash = await bcrypt.hash(code, 10);
  const expires = new Date(Date.now() + OTP_TTL_MS);
  await db.execute(sql`UPDATE "users" SET "twofa_code_hash" = ${hash}, "twofa_code_expires" = ${expires.toISOString()}, "twofa_attempts" = 0 WHERE "id" = ${userId}`);
  const { subject, html, text } = buildOtpEmail(code, name);
  const r = await sendEmail(email, subject, html, text);
  lastOtpSentAt.set(userId, Date.now());
  return { ok: r.ok, provider: r.provider, error: r.error };
}

// Même code que ci-dessus, envoyé par SMS (relais : comptes téléphone, étape 10). Aucun émoji.
export async function issueSmsOtp(userId: string, phoneDigits: string): Promise<{ ok: boolean; provider: string; throttled?: boolean }> {
  const last = lastOtpSentAt.get(userId) || 0;
  if (Date.now() - last < OTP_SEND_COOLDOWN_MS) return { ok: true, provider: "throttled", throttled: true };
  const code = gen6();
  const hash = await bcrypt.hash(code, 10);
  const expires = new Date(Date.now() + OTP_TTL_MS);
  await db.execute(sql`UPDATE "users" SET "twofa_code_hash" = ${hash}, "twofa_code_expires" = ${expires.toISOString()}, "twofa_attempts" = 0 WHERE "id" = ${userId}`);
  const { sendSmsText } = await import("./whatsapp");
  const r = await sendSmsText(`+${phoneDigits}`, `GlowScan : votre code de connexion est ${code}. Il expire dans 10 minutes. Ne le communiquez à personne.`);
  if (!r.ok && process.env.NODE_ENV !== "production") console.log(`[sms-otp] (dev) code pour ${phoneDigits} : ${code}`);
  lastOtpSentAt.set(userId, Date.now());
  return { ok: r.ok, provider: r.ok ? "sms" : process.env.NODE_ENV !== "production" ? "dev" : "none" };
}
const phoneOfAccountEmail = (email: string) => (/^tel-(\d+)@phone\.glowscan\.cm$/.exec(email || "") || [])[1] || null;

// ── Codes de secours 2FA (usage unique) ────────────────────────────────────
const BACKUP_CODE_COUNT = 8;
// Alphabet sans caractères ambigus (pas de 0/O/1/I). Format XXXX-XXXX.
function genBackupCode(): string {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < 8; i++) { if (i === 4) s += "-"; s += A[crypto.randomInt(A.length)]; }
  return s;
}
const normBackup = (s: string) => String(s || "").replace(/[^a-z0-9]/gi, "").toUpperCase();

// Génère 8 nouveaux codes, stocke leurs hachés (invalide les anciens), renvoie le clair (à afficher une seule fois).
export async function generateAndStoreBackupCodes(userId: string): Promise<string[]> {
  const plain = Array.from({ length: BACKUP_CODE_COUNT }, genBackupCode);
  const hashed = await Promise.all(plain.map((c) => bcrypt.hash(normBackup(c), 10)));
  const arr = hashed.map((h) => ({ h, used: false }));
  await db.execute(sql`UPDATE "users" SET "twofa_backup_codes" = ${JSON.stringify(arr)}::jsonb WHERE "id" = ${userId}`);
  return plain;
}

// Vérifie et CONSOMME un code de secours. True si un code non utilisé correspond.
export async function verifyBackupCode(userId: string, input: string): Promise<boolean> {
  const norm = normBackup(input);
  if (norm.length < 8) return false;
  let arr: any[] = [];
  try {
    const r: any = await db.execute(sql`SELECT "twofa_backup_codes" FROM "users" WHERE "id" = ${userId}`);
    arr = (r?.rows ?? r ?? [])[0]?.twofa_backup_codes || [];
  } catch { return false; }
  if (!Array.isArray(arr)) return false;
  for (const entry of arr) {
    if (entry?.used) continue;
    if (await bcrypt.compare(norm, entry.h)) {
      entry.used = true;
      await db.execute(sql`UPDATE "users" SET "twofa_backup_codes" = ${JSON.stringify(arr)}::jsonb WHERE "id" = ${userId}`).catch(() => {});
      return true;
    }
  }
  return false;
}

export async function countBackupCodes(userId: string): Promise<number> {
  try {
    const r: any = await db.execute(sql`SELECT "twofa_backup_codes" FROM "users" WHERE "id" = ${userId}`);
    const arr = (r?.rows ?? r ?? [])[0]?.twofa_backup_codes || [];
    return Array.isArray(arr) ? arr.filter((e: any) => !e?.used).length : 0;
  } catch { return 0; }
}

// Vérifie un code OTP saisi. Gère expiration + limite de tentatives. Consomme le code si OK.
export async function verifyEmailOtp(userId: string, code: string): Promise<{ ok: boolean; reason?: "expired" | "locked" | "invalid" | "nocode" }> {
  let row: any;
  try {
    const r: any = await db.execute(sql`SELECT "twofa_code_hash","twofa_code_expires","twofa_attempts" FROM "users" WHERE "id" = ${userId}`);
    row = (r?.rows ?? r ?? [])[0];
  } catch { return { ok: false, reason: "nocode" }; }
  if (!row?.twofa_code_hash) return { ok: false, reason: "nocode" };
  if ((row.twofa_attempts ?? 0) >= OTP_MAX_ATTEMPTS) return { ok: false, reason: "locked" };
  if (row.twofa_code_expires && new Date(row.twofa_code_expires).getTime() < Date.now()) return { ok: false, reason: "expired" };
  const match = await bcrypt.compare(String(code || ""), row.twofa_code_hash);
  if (!match) {
    await db.execute(sql`UPDATE "users" SET "twofa_attempts" = COALESCE("twofa_attempts",0) + 1 WHERE "id" = ${userId}`).catch(() => {});
    return { ok: false, reason: "invalid" };
  }
  // succès → on consomme le code
  await db.execute(sql`UPDATE "users" SET "twofa_code_hash" = NULL, "twofa_code_expires" = NULL, "twofa_attempts" = 0 WHERE "id" = ${userId}`).catch(() => {});
  return { ok: true };
}

// Alerte de sécurité par email (best-effort) : mot de passe / 2FA modifiés.
export async function securityAlert(userId: string, kind: "login" | "password_changed" | "twofa_changed", detail?: string) {
  try {
    const [u] = await db.select().from(users).where(eq(users.id, userId));
    if (u?.email && !u.email.endsWith("@phone.glowscan.cm")) {
      const { subject, html, text } = buildSecurityAlertEmail(kind, (u as any).firstName, detail);
      sendEmail(u.email, subject, html, text).catch(() => {});
    }
  } catch {}
}

// Notifie un dermatologue (par proAccount.id) : WebSocket temps réel + push web,
// ET email en secours quand le compte n'a AUCUN abonnement push (ou emailAlways).
// Résilient : ne throw jamais. VAPID déjà configuré par le module whatsapp.
export async function notifyProAccount(
  accountId: number,
  n: { title: string; body: string; url: string },
  opts?: { emailAlways?: boolean },
) {
  try {
    const [acc] = await db.select().from(proAccounts).where(eq(proAccounts.id, accountId));
    if (!acc?.userId) return;
    try { emitToUser(acc.userId, "pro:notification", n); } catch {}
    const subs = await storage.getPushSubscriptionsByUser(acc.userId);
    let pushDelivered = 0;
    for (const sub of subs) {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          JSON.stringify({ title: n.title, body: n.body, url: n.url }),
        );
        pushDelivered++;
      } catch (e: any) {
        if (e?.statusCode === 410 || e?.statusCode === 404) await storage.deletePushSubscription(sub.endpoint);
      }
    }
    // Fallback email : si aucun push livré (pas d'appareil abonné) → on envoie l'info par email.
    if (opts?.emailAlways || pushDelivered === 0) {
      try {
        const [u] = await db.select().from(users).where(eq(users.id, acc.userId));
        if (u?.email && !u.email.endsWith("@phone.glowscan.cm")) {
          const { subject, html, text } = buildPeerNotifEmail((acc.fullName || (u as any).firstName || "").split(" ")[0], n.title, n.body);
          sendEmail(u.email, subject, html, text).catch(() => {});
        }
      } catch {}
    }
  } catch { /* notification best-effort */ }
}

// Version des Conditions d'utilisation & Politique de confidentialité DERM en vigueur.
// Le dermatologue (responsable de la plateforme) les accepte à l'inscription.
// Incrémenter à chaque modification du texte (preuve opposable de la version acceptée).
const TERMS_VERSION = "v1-2026-07";

// Même logique provider que routes.ts : Groq > Gemini > OpenAI
const _proGroqKey   = process.env.GROQ_API_KEY || "";
const _proGeminiKey = process.env.GEMINI_API_KEY || "";
const _proOpenaiKey = process.env.OPENAI_API_KEY || process.env.AI_INTEGRATIONS_OPENAI_API_KEY || "";
const _proOpenaiBase = process.env.AI_INTEGRATIONS_OPENAI_BASE_URL || undefined;
// Même sélection que routes.ts : override AI_PROVIDER, sinon Groq prioritaire.
const _proForce = (process.env.AI_PROVIDER || "").toLowerCase();
let PRO_USE_GROQ = false, PRO_USE_GEMINI = false;
if (_proForce === "groq" && _proGroqKey) PRO_USE_GROQ = true;
else if (_proForce === "gemini" && _proGeminiKey) PRO_USE_GEMINI = true;
else if (_proForce === "openai" && _proOpenaiKey) { /* openai */ }
else if (_proGeminiKey) PRO_USE_GEMINI = true;   // défaut : Gemini (aligné sur routes.ts)
else if (_proGroqKey) PRO_USE_GROQ = true;       // secours : Groq
// Questionnaire/aide DERM = TEXTE seul → modèle texte dédié (GROQ_TEXT_MODEL),
// INDÉPENDANT de GROQ_MODEL (qui porte le modèle VISION qwen). Évite qu'un
// modèle de raisonnement casse response_format sur les appels texte pro.
const PRO_GROQ_MODEL = process.env.GROQ_TEXT_MODEL || "llama-3.3-70b-versatile";
const PRO_AI_MODEL   = PRO_USE_GROQ ? PRO_GROQ_MODEL
                     : PRO_USE_GEMINI ? (process.env.GEMINI_MODEL || "gemini-flash-latest") : "gpt-4o-mini";

// Gemini native SDK (uniquement sans clé Groq)
const proGemini = PRO_USE_GEMINI ? new GoogleGenerativeAI(_proGeminiKey) : null;
// OpenAI SDK — Groq (prioritaire, gratuit, global) ou OpenAI standard
// ⚠️ CRITICAL: Groq needs 180s timeout (complex antecedents + image), OpenAI needs 60s
const proOpenai = !PRO_USE_GEMINI ? new OpenAI({
  apiKey:  PRO_USE_GROQ ? _proGroqKey : (_proOpenaiKey || "sk-missing"),
  baseURL: PRO_USE_GROQ ? "https://api.groq.com/openai/v1" : (_proOpenaiBase || undefined),
  timeout: PRO_USE_GROQ ? 180000 : 60000, // 3min for Groq, 1min for OpenAI
}) : null;

// Cache mémoire des questionnaires par condition normalisée (24h)
const questionnaireCache = new Map<string, { items: any[]; expiresAt: number }>();

// ── Stockage temporaire PDFs (24h, identifié par UUID) ─────────────────────
const tempPdfs = new Map<string, { data: Buffer; expiresAt: number; filename: string }>();
// Nettoyage automatique toutes les heures
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of tempPdfs) {
    if (v.expiresAt < now) tempPdfs.delete(k);
  }
}, 60 * 60 * 1000);
function cacheKey(condition: string, area: string) {
  return `${(condition || "").toLowerCase().trim().slice(0, 80)}|${(area || "face").toLowerCase()}`;
}

// ── Suivi évolution : comparaison IA J0 ↔ photo de contrôle ────────────────
function extractInlineImage(src: string): { mime: string; b64: string } | null {
  const m = (src || "").match(/^data:(image\/[a-z+]+);base64,(.+)$/i);
  if (!m) return null;
  return { mime: m[1].toLowerCase(), b64: m[2] };
}

const EVOLUTION_MODELS = Array.from(new Set([
  process.env.GEMINI_MODEL || "gemini-flash-lite-latest",
  "gemini-flash-lite-latest", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-flash-latest",
]));

async function compareEvolutionAI(opts: {
  condition: string;
  j0: { mime: string; b64: string } | null;
  jx: { mime: string; b64: string } | null;
  dayOffset: number;
}): Promise<{ evolutionScore: number; observation: string; recommendation: string }> {
  const fallback = {
    evolutionScore: 0,
    observation: "Comparaison automatique indisponible — évaluation clinique requise.",
    recommendation: "Poursuivre le suivi",
  };
  // Il faut au moins la photo de contrôle. Sans Gemini → fallback neutre.
  if (!proGemini || !opts.jx) return fallback;
  const prompt =
    `Tu es dermatologue. Compare l'évolution d'une lésion cutanée entre J0 (première photo) et ` +
    `J+${opts.dayOffset} (seconde photo). Diagnostic initial : "${opts.condition}". ` +
    `Réponds UNIQUEMENT en JSON : {"evolutionScore": number, "observation": string, "recommendation": string}. ` +
    `evolutionScore : -100 = nette aggravation, 0 = stable, +100 = guérison quasi complète. ` +
    `observation : une phrase factuelle en français (étendue, rougeur, desquamation, pigmentation, taille). ` +
    `recommendation : "continuer le traitement" | "ajuster le traitement" | "consulter en urgence" | courte phrase.`;
  const parts: any[] = [{ text: prompt }];
  if (opts.j0) {
    parts.push({ text: "PHOTO J0 :" }, { inlineData: { mimeType: opts.j0.mime, data: opts.j0.b64 } });
  } else {
    parts.push({ text: "(Photo J0 indisponible — évalue la photo de contrôle et l'aspect résiduel.)" });
  }
  parts.push({ text: `PHOTO J+${opts.dayOffset} :` }, { inlineData: { mimeType: opts.jx.mime, data: opts.jx.b64 } });

  for (const model of EVOLUTION_MODELS) {
    try {
      const m = proGemini.getGenerativeModel({ model });
      const r = await Promise.race([
        m.generateContent({
          contents: [{ role: "user", parts }],
          generationConfig: { responseMimeType: "application/json", maxOutputTokens: 500, temperature: 0.2 },
        }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("Timeout")), 60000)),
      ]);
      const txt = (r as any).response.text() || "";
      const parsed = JSON.parse(txt);
      let score = Number(parsed.evolutionScore);
      if (!isFinite(score)) score = 0;
      score = Math.max(-100, Math.min(100, Math.round(score)));
      return {
        evolutionScore: score,
        observation: String(parsed.observation || fallback.observation).slice(0, 300),
        recommendation: String(parsed.recommendation || fallback.recommendation).slice(0, 120),
      };
    } catch (e: any) {
      const retriable = /429|quota|exhausted|404|not found|unavailable|overloaded|500|503|Timeout/i.test(String(e?.message || e));
      if (!retriable) break; // refus sécurité / requête invalide → inutile d'insister
    }
  }
  return fallback;
}

// Prompt système de l'assistant clinique DERM (raisonnement + recadrage).
const CLINICAL_ASSISTANT_SYSTEM = `Tu es un assistant clinique expert en dermatologie africaine. Tu assistes un dermatologue qualifié — tu ne le remplaces JAMAIS.

Tes règles :
1. Toujours proposer 3 diagnostics différentiels classés par probabilité décroissante.
2. Toujours donner les causes possibles pour le diagnostic principal.
3. Utiliser les données de recherche web pour les guidelines récentes quand utile.
4. Détecter et signaler toute contradiction (diagnostic vs prescription, phototype vs traitement, sévérité vs molécule).
5. Adapter systématiquement aux peaux africaines (Fitzpatrick IV-VI) : risque d'hyperpigmentation post-inflammatoire, chéloïdes, photoprotection.
6. Terminer par 1 question de clarification UNIQUEMENT si les données sont insuffisantes (sinon null).
7. Le diagnostic final appartient au médecin.

Langue : français médical clair et précis.

Réponds UNIQUEMENT par un objet JSON valide, sans texte autour, au format EXACT :
{
 "diagnosticsDifferentiels": [
   {"diagnostic": "string", "probabilite": "élevée|moyenne|faible", "causes": ["string"]}
 ],
 "questionClarification": "string ou null",
 "contradiction": {"detectee": boolean, "explication": "string ou null", "suggestion": "string ou null"}
}
Donne exactement 3 diagnostics ; le 1er est le principal (renseigne ses "causes"). Les autres peuvent avoir "causes": [].`;

// Question de suivi du médecin sur SON cas (fil interactif). Strictement scopé
// au dossier actif ; jamais une conversation libre. Réponse = suggestion, jamais
// une affirmation diagnostique ; le jugement du médecin prime toujours.
const CLINICAL_FOLLOWUP_SYSTEM = `Tu es un assistant clinique expert en dermatologie africaine (Fitzpatrick IV-VI). Tu assistes un dermatologue qualifié sur UN cas précis — tu ne le remplaces JAMAIS.

Règles STRICTES :
1. Réponds UNIQUEMENT à propos du cas clinique fourni (signes, diagnostic envisagé, phototype, âge, antécédents de CE patient). Si la question sort du cadre médical de ce cas (question générale, hors dermatologie, hors de ce patient), refuse poliment en une phrase et rappelle que tu es limité à ce dossier.
2. Formule TOUJOURS tes réponses comme des SUGGESTIONS ou des pistes de réflexion — jamais comme une affirmation diagnostique définitive. Emploie « il est possible que », « à envisager », « vous pourriez vérifier ».
3. Adapte systématiquement aux peaux africaines : hyperpigmentation post-inflammatoire, risque chéloïdien, photoprotection.
4. Termine toujours ta réponse par un rappel court : le diagnostic final appartient au médecin, ton avis est indicatif.
5. Sois concis (3 à 6 phrases), en français médical clair.

Réponds en texte simple (pas de JSON, pas de Markdown lourd).`;

const OWNER_WHATSAPP = "237674377959";
// ── « Se souvenir de cet ordinateur » (connexion Derm) ─────────────────────
// Après un code valide, le médecin peut demander que CET ordinateur soit reconnu
// 30 jours : cookie httpOnly signé (HMAC), propre au compte, lié à son mot de passe
// (un changement de mot de passe l'annule). Le mot de passe reste toujours demandé.
const TRUST_DAYS = 30;
const trustCookieName = (userId: string) => `gs_td_${crypto.createHash("sha256").update(String(userId)).digest("hex").slice(0, 12)}`;
function trustSig(user: { id: string; passwordHash?: string | null }, exp: number) {
  const secret = process.env.SESSION_SECRET || "";
  return crypto.createHmac("sha256", secret).update(`${user.id}.${exp}.${String(user.passwordHash || "").slice(-24)}`).digest("hex");
}
function readCookie(req: any, name: string): string | null {
  const raw = String(req.headers?.cookie || "");
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}
export function isTrustedDevice(req: any, user: { id: string; passwordHash?: string | null }): boolean {
  if (!process.env.SESSION_SECRET) return false;
  const v = readCookie(req, trustCookieName(user.id));
  const m = v ? /^(\d{10,13})\.([0-9a-f]{64})$/.exec(v) : null;
  if (!m || Number(m[1]) < Date.now()) return false;
  const expected = trustSig(user, Number(m[1]));
  try { return crypto.timingSafeEqual(Buffer.from(m[2], "hex"), Buffer.from(expected, "hex")); } catch { return false; }
}
export function rememberDevice(res: any, user: { id: string; passwordHash?: string | null }) {
  if (!process.env.SESSION_SECRET) return;
  const exp = Date.now() + TRUST_DAYS * 864e5;
  res.cookie(trustCookieName(user.id), `${exp}.${trustSig(user, exp)}`, { httpOnly: true, secure: true, sameSite: "lax", maxAge: TRUST_DAYS * 864e5, path: "/" });
}

// Email du propriétaire de la plateforme (notifications d'activité). Surchargeable.
const OWNER_EMAIL = process.env.OWNER_EMAIL || "demiseessawe12@gmail.com";
export async function notifyOwner(subject: string, html: string, text: string) {
  try {
    const { sendEmail } = await import("./email");
    await sendEmail(OWNER_EMAIL, subject, html, text);
  } catch (e) { console.warn("[notifyOwner]", (e as any)?.message); }
}
const PRO_PRICE_FCFA = PRO_SUBSCRIPTION_FCFA; // shared/premium.ts
const TRIAL_DAYS = 14;

// Crée la table du fil IA clinique si absente (résilient : la migration 0011 la
// crée aussi, mais ceci garantit l'existence au runtime avant application). No-op
// si déjà présente.
let _clinicalAiTableReady = false;
async function ensureClinicalAiExchangesTable() {
  if (_clinicalAiTableReady) return;
  await db.execute(sql`CREATE TABLE IF NOT EXISTS clinical_ai_exchanges (
    id serial PRIMARY KEY,
    doctor_id integer NOT NULL,
    patient_id integer,
    consultation_id integer,
    question text NOT NULL,
    answer text NOT NULL,
    created_at timestamp DEFAULT now()
  )`);
  // Sécurité par ligne (migration 0018), une fois par démarrage : aucun accès via les clés publiques Supabase.
  await ensureRls("clinical_ai_exchanges");
  _clinicalAiTableReady = true;
}

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────
async function getProAccountForUser(userId: string) {
  const [acc] = await db.select().from(proAccounts).where(eq(proAccounts.userId, userId));
  return acc || null;
}

function isProActive(acc: { trialEndsAt: Date; subscriptionStatus: string; subscriptionExpiresAt: Date | null; profile?: string | null }) {
  // Relais et ONG : pas d'abonnement (seuls les dermatologues paient 10 000 FCFA / mois).
  if (acc.profile && acc.profile !== "derm") return true;
  const now = new Date();
  if (acc.subscriptionStatus === "active" && acc.subscriptionExpiresAt && acc.subscriptionExpiresAt > now) return true;
  if (acc.subscriptionStatus === "trial" && acc.trialEndsAt > now) return true;
  return false;
}

// Met à jour users.last_login (SQL brut → ne dépend pas du schéma Drizzle ;
// no-op silencieux si la colonne n'existe pas encore). Fire-and-forget.
function touchLastLogin(userId: string) {
  db.execute(sql`UPDATE "users" SET "last_login" = now() WHERE "id" = ${userId}`).catch(() => {});
}

function statusFromScore(score: number): "red" | "yellow" | "green" {
  if (score < 40) return "red";
  if (score < 65) return "yellow";
  return "green";
}

// Middleware — exige un compte Pro existant (peu importe le statut)
// Utilisé pour /account, /subscribe (l'utilisateur doit pouvoir gérer son abo même expiré)
function requirePro(req: any, res: any, next: any) {
  const userId = req.session?.userId;
  if (!userId) return res.status(401).json({ message: "Connexion requise" });
  getProAccountForUser(userId).then(acc => {
    if (!acc) return res.status(403).json({ message: "Compte Pro requis" });
    (req as any).proAccount = acc;
    (req as any).proActive = isProActive(acc);
    next();
  }).catch(err => {
    console.error("[requirePro] error:", err);
    res.status(500).json({ message: "Erreur serveur" });
  });
}

// Middleware strict — exige un abonnement actif (essai non expiré OU abo payé valide)
// Bloque l'accès aux features métier (patients, scans, stats, pdf) après expiration
export function requireActivePro(req: any, res: any, next: any) {
  requirePro(req, res, () => {
    if (!(req as any).proActive) {
      return res.status(402).json({
        code: "PRO_SUBSCRIPTION_REQUIRED",
        message: "Votre essai gratuit est terminé. Abonnez-vous pour continuer (10 000 FCFA / mois).",
      });
    }
    next();
  });
}

// Middleware — accès aux données patients d'un cabinet : autorisé au MÉDECIN
// propriétaire OU à une SECRÉTAIRE liée. Résout req.proAccount vers le compte du
// cabinet (celui du médecin) et exige qu'il soit actif. req.isSecretary = rôle.
export function requireProAccess(req: any, res: any, next: any) {
  const userId = req.session?.userId;
  if (!userId) return res.status(401).json({ message: "Connexion requise" });
  (async () => {
    // 1) Compte pro propre (médecin) ?
    let acc: any = await getProAccountForUser(userId);
    let isSecretary = false;
    if (!acc) {
      // 2) Sinon : secrétaire liée à un cabinet ?
      const [u] = await db.select().from(users).where(eq(users.id, userId));
      if (u?.role === "secretary") {
        const [sec] = await db.select().from(secretaryAccounts).where(eq(secretaryAccounts.userId, userId));
        if (sec) {
          const [linked] = await db.select().from(proAccounts).where(eq(proAccounts.id, sec.proAccountId));
          if (linked) { acc = linked; isSecretary = true; }
        }
      }
    }
    if (!acc) return res.status(403).json({ message: "Accès cabinet requis" });
    if (!isProActive(acc)) {
      return res.status(402).json({ code: "PRO_SUBSCRIPTION_REQUIRED", message: "L'abonnement du cabinet est expiré." });
    }
    (req as any).proAccount = acc;
    (req as any).proActive = true;
    (req as any).isSecretary = isSecretary;
    next();
  })().catch(err => {
    console.error("[requireProAccess] error:", err);
    res.status(500).json({ message: "Erreur serveur" });
  });
}

// Middleware — exige un utilisateur authentifié avec role "doctor"
// 🔑 SÉCURITÉ CRITIQUE : empêche les secrétaires d'appeler /api/analyze
function requireDoctor(req: any, res: any, next: any) {
  const userId = req.session?.userId;
  if (!userId) return res.status(401).json({ message: "Authentification requise" });

  getProAccountForUser(userId).then((acc: any) => {
    // Récupérer l'utilisateur pour vérifier le rôle
    return db.select().from(users).where(eq(users.id, userId)).then(([u]) => {
      if (!u) return res.status(401).json({ message: "Utilisateur non trouvé" });

      // ✅ Vérifier que l'utilisateur est docteur
      if (u.role !== "doctor") {
        console.warn(`[security] ⚠️ Tentative non-autorisée par ${u.role} (${u.email}) sur /api/analyze`);
        return res.status(403).json({
          message: "Seules les dermatologues peuvent analyser",
          code: "DOCTOR_ONLY",
        });
      }

      // ✅ Vérifier qu'il a un compte Pro actif
      if (!acc || !isProActive(acc)) {
        return res.status(402).json({
          message: "Compte Pro requis pour analyser",
          code: "PRO_SUBSCRIPTION_REQUIRED",
        });
      }

      (req as any).proAccount = acc;
      next();
    });
  }).catch(err => {
    console.error("[requireDoctor] error:", err);
    res.status(500).json({ message: "Erreur serveur" });
  });
}

// Recalcule status + lastScanAt d'un patient depuis ses scans restants
async function recomputePatientStatus(patientId: number) {
  const remaining = await db.select().from(scans).where(eq(scans.patientId, patientId)).orderBy(desc(scans.createdAt)).limit(1);
  if (remaining.length === 0) {
    await db.update(patients).set({ status: "green", lastScanAt: null }).where(eq(patients.id, patientId));
  } else {
    const latest = remaining[0];
    await db.update(patients).set({
      status: statusFromScore(latest.score || 50),
      lastScanAt: latest.createdAt,
    }).where(eq(patients.id, patientId));
  }
}

export function registerProRoutes(app: Express) {

  // ───────────────────────────────────────────
  // POST /api/pro/register — inscription dermato (crée user + pro_account)
  // ───────────────────────────────────────────
  app.post("/api/pro/register", async (req: any, res) => {
    try {
      const schema = z.object({
        // Inscription simplifiée (2 étapes) : nom NON requis ici, complété à l'étape 2.
        // fullName reste accepté (rétro-compat) mais optionnel.
        fullName: z.string().optional().nullable(),
        email: z.string().email(),
        // 8 car. min pour des données médicales. Facultatif seulement après « Continuer
        // avec Google » (adresse vérifiée par Google, session.googleVerifiedEmail).
        password: z.string().min(8).optional(),
        cabinetName: z.string().optional().nullable(),
        phone: z.string().optional().nullable(),
        city: z.string().optional().nullable(),
        country: z.string().optional().nullable(),
        // Numéro d'ordre professionnel (ONMC) — persisté (pro_accounts.license_number),
        // à vérifier manuellement.
        licenseNumber: z.string().optional().nullable(),
        consent: z.literal(true),
        consentVersion: z.string().optional(), // version des CGU/Confidentialité acceptée
        ref: z.union([z.string(), z.number()]).optional().nullable(), // parrainage confrère
        // Profil choisi à l'inscription (migration 0019) : décide de la page d'arrivée.
        profile: z.enum(["derm", "relay", "ngo"]).optional().default("derm"),
      });
      const data = schema.parse(req.body);
      // Les relais s'inscrivent avec leur téléphone (écran R1, /rejoindre).
      if (data.profile === "relay") return res.status(400).json({ code: "RELAY_SIGNUP", message: "Les relais s'inscrivent avec leur téléphone sur la page Rejoindre." });
      const emailLower = data.email.toLowerCase().trim();
      // pro_accounts.full_name est NOT NULL → si le nom n'est pas fourni (inscription
      // simplifiée), on met un libellé provisoire (partie locale de l'email), que le
      // médecin remplace à l'étape 2 (page de complétion du profil).
      const displayName = (data.fullName && data.fullName.trim()) || emailLower.split("@")[0] || "Praticien";
      if (data.licenseNumber) {
        console.log(`[pro/register] 🪪 Numéro d'ordre déclaré par ${emailLower} : ${data.licenseNumber} (à vérifier manuellement)`);
      }

      // Inscription après « Continuer avec Google » : adresse déjà vérifiée par Google.
      const googleOk = !!(req.session as any)?.googleVerifiedEmail && (req.session as any).googleVerifiedEmail === emailLower;
      if (!googleOk && !data.password) return res.status(400).json({ message: "Mot de passe requis (8 caractères minimum)." });

      // 1. Vérifier email existant
      const [existing] = await db.select().from(users).where(eq(users.email, emailLower));
      let userId: string;
      if (existing) {
        // Si user existe déjà : vérifier mot de passe (sauf adresse vérifiée par Google) et ajouter compte Pro
        if (!googleOk && (!existing.passwordHash || !(await bcrypt.compare(data.password!, existing.passwordHash)))) {
          return res.status(409).json({ message: "Cet email a déjà un compte. Mot de passe incorrect." });
        }
        userId = existing.id;
        const existingPro = await getProAccountForUser(userId);
        if (existingPro) {
          return res.status(409).json({ message: "Vous avez déjà un compte GlowScan Derm. Connectez-vous." });
        }
        // Compte patient qui ouvre son espace Derm : il devient médecin.
        if (!existing.role || existing.role === "patient") {
          await db.update(users).set({ role: "doctor" }).where(eq(users.id, userId));
        }
      } else {
        const passwordHash = data.password ? await bcrypt.hash(data.password, 10) : null;
        const [u] = await db.insert(users).values({
          email: emailLower,
          firstName: displayName,
          passwordHash,
          role: "doctor", // 🔑 Explicite : les dermatologues ont le rôle "doctor"
        }).returning();
        userId = u.id;
      }

      // 2. Créer compte Pro
      const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
      const [acc] = await db.insert(proAccounts).values({
        userId,
        fullName: displayName,
        cabinetName: data.cabinetName || null,
        phone: data.phone || null,
        city: data.city || null,
        licenseNumber: data.licenseNumber || null,
        trialEndsAt,
        subscriptionStatus: "trial",
        consentSignedAt: new Date(),
        profile: data.profile,
      }).returning();

      // Pays — écrit en SQL brut (colonne hors schéma Drizzle, no-op si absente)
      if (data.country) {
        db.execute(sql`UPDATE "pro_accounts" SET "country" = ${data.country} WHERE "id" = ${acc.id}`).catch(() => {});
      }
      // Étape 13 : autorisation d'exercer dans son pays, à vérifier par GlowScan (n° ONMC).
      if (data.profile === "derm") {
        db.execute(sql`INSERT INTO derm_licenses (derm_id, country, kind, status) VALUES (${acc.id}, ${data.country || "Cameroun"}, 'home', 'pending') ON CONFLICT (derm_id, country) DO NOTHING`).catch(() => {});
      }
      // Version des Conditions & Confidentialité acceptée (preuve opposable, SQL brut)
      db.execute(sql`UPDATE "pro_accounts" SET "consent_version" = ${data.consentVersion || TERMS_VERSION} WHERE "id" = ${acc.id}`).catch(() => {});

      // Parrainage confrère : on relie le nouveau compte au parrain (id valide, pas soi-même).
      const refId = data.ref != null ? parseInt(String(data.ref), 10) : NaN;
      if (!Number.isNaN(refId) && refId !== acc.id) {
        try {
          await db.execute(sql`ALTER TABLE pro_accounts ADD COLUMN IF NOT EXISTS referred_by integer`).catch(() => {});
          const parrain = Rows(await db.execute(sql`SELECT id, user_id, full_name FROM pro_accounts WHERE id = ${refId}`))[0];
          if (parrain) {
            await db.execute(sql`UPDATE pro_accounts SET referred_by = ${refId} WHERE id = ${acc.id}`);
            // Notifie le parrain (push + email) qu'un confrère l'a rejoint.
            try {
              try { emitToUser(parrain.user_id, "referral:joined", { name: displayName }); } catch {}
              const pe = Rows(await db.execute(sql`SELECT email, name FROM users WHERE id = ${parrain.user_id}`))[0] as any;
              if (pe?.email) {
                const { sendEmail } = await import("./email");
                sendEmail(pe.email, "Un confrère vous a rejoint sur GlowScan DERM 🎉",
                  `<p>Bonjour Dr ${String(parrain.full_name || "").replace(/^dr\.?\s*/i, "")},</p><p>Bonne nouvelle : <strong>${displayName}</strong> vient de s'inscrire grâce à votre invitation. Merci de faire grandir le réseau GlowScan.</p>`,
                  `${displayName} s'est inscrit grâce à votre invitation.`).catch(() => {});
              }
            } catch {}
          }
        } catch (e) { console.warn("[pro/register] parrainage:", (e as any)?.message); }
      }

      // 3a. Inscription via Google : adresse vérifiée par Google → session ouverte
      // directement (pas de code email), comme pour la connexion Google.
      if (googleOk) {
        delete (req.session as any).googleVerifiedEmail;
        delete (req.session as any).googleProfile;
        await db.execute(sql`UPDATE users SET email_verified = TRUE, twofa_email_enabled = TRUE WHERE id = ${userId}`).catch(() => {});
        try {
          const base = (process.env.PUBLIC_BASE_URL || "https://glow-scan.com").replace(/\/$/, "");
          const w = buildWelcomeEmail(displayName, `${base}/derm/profil-public`);
          sendEmail(emailLower, w.subject, w.html, w.text).catch(() => {});
        } catch {}
        req.session.userId = userId; touchLastLogin(userId);
        return req.session.save((err: any) => {
          if (err) return res.status(500).json({ message: "Erreur session" });
          res.json({ success: true, account: acc, role: "doctor", google: true });
        });
      }

      // 3. 2FA OBLIGATOIRE dès la création : on n'ouvre PAS la session tout de
      // suite. On active la 2FA email et on envoie un code — ce qui VÉRIFIE en même
      // temps que l'email est réel (sinon le dermato serait enfermé dehors à vie).
      await db.execute(sql`UPDATE "users" SET "twofa_email_enabled" = TRUE WHERE "id" = ${userId}`).catch(() => {});
      // Codes de secours : générés à l'inscription, affichés UNE fois (anti-lockout).
      let backupCodes: string[] = [];
      try { backupCodes = await generateAndStoreBackupCodes(userId); } catch {}
      (req.session as any).pending2faUserId = userId;
      const otp = await issueEmailOtp(userId, emailLower, displayName);
      // Email de bienvenue (best-effort, séparé du code 2FA).
      try {
        const base = (process.env.PUBLIC_BASE_URL || "https://glow-scan.com").replace(/\/$/, "");
        const w = buildWelcomeEmail(displayName, `${base}/derm/profil-public`);
        sendEmail(emailLower, w.subject, w.html, w.text).catch(() => {});
      } catch {}
      req.session.save((err: any) => {
        if (err) {
          console.error("[pro/register] session save:", err);
          return res.status(500).json({ message: "Erreur connexion" });
        }
        console.log(`[pro] ✅ Nouveau dermato Pro #${acc.id} — ${displayName} (${emailLower}) — 2FA email obligatoire, code envoyé (${otp.provider})`);
        db.insert(pageVisits).values({ page: "pro_register", sessionId: req.session?.id || null, country: null, city: null }).catch(() => {});
        res.json({
          success: true,
          requires2fa: true,
          method: "email",
          emailSent: otp.ok,
          emailHint: maskEmail(emailLower),
          devFallback: otp.provider === "dev",
          backupCodes,
          account: acc,
        });
      });
    } catch (err: any) {
      if (err?.issues) return res.status(400).json({ message: "Données invalides", issues: err.issues });
      console.error("[pro/register] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // POST /api/pro/login — connexion dermato (alias auth/login + check pro)
  // ───────────────────────────────────────────
  app.post("/api/pro/login", async (req: any, res) => {
    try {
      const { email, password } = req.body;
      if (!email || !password) return res.status(400).json({ message: "Email et mot de passe requis" });
      // Relais : identifiant = téléphone (compte tel-…@phone.glowscan.cm, étape 10).
      const raw = String(email).trim();
      const asPhone = !raw.includes("@") ? intlPhone(raw) : null;
      const emailLower = asPhone ? phoneAccountEmail(asPhone) : raw.toLowerCase();
      const [user] = await db.select().from(users).where(eq(users.email, emailLower));
      if (!user || !user.passwordHash || !(await bcrypt.compare(password, user.passwordHash))) {
        return res.status(401).json({ message: asPhone ? "Téléphone ou mot de passe incorrect" : "Email ou mot de passe incorrect" });
      }

      // ── Compte téléphone (relais) : 2e facteur par SMS, toujours.
      const phoneDigits = phoneOfAccountEmail(user.email || "");
      if (phoneDigits) {
        (req.session as any).pending2faUserId = user.id;
        const otp = await issueSmsOtp(user.id, phoneDigits);
        return req.session.save(() => {
          res.json({ requires2fa: true, method: "sms", emailSent: otp.ok, emailHint: `votre téléphone ${maskPhone(phoneDigits)}`, devFallback: otp.provider === "dev" });
        });
      }

      // ── 2FA email : mot de passe OK mais on n'ouvre PAS encore la session.
      // OBLIGATOIRE pour tous les médecins (les comptes existants sont migrés à la
      // volée : le flag est activé à la première connexion). On met l'utilisateur
      // "en attente de 2FA" et on envoie un code par email.
      // Compte sans espace Derm (patient) : refus AVANT tout code ou activation de 2FA
      // (sinon un patient recevait un code et gardait la 2FA sur l'appli patient).
      const accEarly = await getProAccountForUser(user.id);
      if (!accEarly && user.role !== "secretary") {
        return res.status(403).json({ message: "Aucun compte GlowScan Derm lié à cet email. Créez d'abord votre compte." });
      }
      const force2fa = user.role === "doctor" && !!accEarly;
      // Ordinateur reconnu (« Se souvenir de cet ordinateur », 30 jours) : pas de code.
      const trusted = isTrustedDevice(req, user);
      if (!trusted && (force2fa || await is2faEmailEnabled(user.id))) {
        if (force2fa) await db.execute(sql`UPDATE "users" SET "twofa_email_enabled" = TRUE WHERE "id" = ${user.id}`).catch(() => {});
        (req.session as any).pending2faUserId = user.id;
        const otp = await issueEmailOtp(user.id, user.email, (user as any).firstName);
        return req.session.save(() => {
          res.json({
            requires2fa: true,
            method: "email",
            emailSent: otp.ok,
            emailHint: maskEmail(user.email),
            // en dev (RESEND absent) le code est dans les logs serveur
            devFallback: otp.provider === "dev",
          });
        });
      }

      const acc = await getProAccountForUser(user.id);
      if (!acc) {
        // Secrétaire : pas de compte pro propre, mais accès autorisé si liée à un cabinet
        if (user.role === "secretary") {
          req.session.userId = user.id; touchLastLogin(user.id);
          return req.session.save((err: any) => {
            if (err) return res.status(500).json({ message: "Erreur session" });
            res.json({ success: true, role: "secretary" });
          });
        }
        return res.status(403).json({ message: "Aucun compte GlowScan Derm lié à cet email. Créez d'abord votre compte." });
      }

      req.session.userId = user.id; touchLastLogin(user.id);
      req.session.save((err: any) => {
        if (err) return res.status(500).json({ message: "Erreur session" });
        // ── Tracking connexion DERM (non-bloquant) ──
        db.insert(pageVisits).values({
          page: "pro_login",
          sessionId: req.session?.id || null,
          country: null,
          city: null,
        }).catch(() => {});
        res.json({ success: true, account: acc, role: "doctor" });
      });
    } catch (err) {
      console.error("[pro/login] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // POST /api/pro/login/2fa — 2e facteur : vérifie le code email et ouvre la session
  // ───────────────────────────────────────────
  app.post("/api/pro/login/2fa", async (req: any, res) => {
    try {
      const pendingId = (req.session as any)?.pending2faUserId;
      if (!pendingId) return res.status(440).json({ message: "Session de connexion expirée. Reconnectez-vous." });
      const raw = String(req.body?.code || "");
      const digits = raw.replace(/\D/g, "");

      // Accepte le code email (6 chiffres) OU un code de secours (XXXX-XXXX).
      let ok = false;
      if (digits.length === 6) {
        const v = await verifyEmailOtp(pendingId, digits);
        ok = v.ok;
        if (!ok && v.reason === "locked") return res.status(429).json({ message: "Trop de tentatives. Demandez un nouveau code." });
      }
      if (!ok) ok = await verifyBackupCode(pendingId, raw); // fallback code de secours
      if (!ok) {
        return res.status(401).json({ message: "Code incorrect ou expiré. Utilisez le dernier code email, un code de secours, ou demandez-en un nouveau." });
      }

      // Code OK → on ouvre la session
      const [user] = await db.select().from(users).where(eq(users.id, pendingId));
      if (!user) return res.status(401).json({ message: "Utilisateur introuvable" });
      delete (req.session as any).pending2faUserId;
      req.session.userId = user.id; touchLastLogin(user.id);
      const acc = await getProAccountForUser(user.id);
      if (req.body?.remember === true) rememberDevice(res, user);
      req.session.save((err: any) => {
        if (err) return res.status(500).json({ message: "Erreur session" });
        if (!acc) return res.json({ success: true, role: user.role === "secretary" ? "secretary" : "doctor" });
        res.json({ success: true, account: acc, role: "doctor" });
      });
    } catch (err) {
      console.error("[pro/login/2fa] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // POST /api/pro/login/2fa/resend — renvoyer un code (utilisateur en attente de 2FA)
  app.post("/api/pro/login/2fa/resend", async (req: any, res) => {
    try {
      const pendingId = (req.session as any)?.pending2faUserId;
      if (!pendingId) return res.status(440).json({ message: "Session de connexion expirée." });
      const [user] = await db.select().from(users).where(eq(users.id, pendingId));
      if (!user) return res.status(401).json({ message: "Utilisateur introuvable" });
      const phoneDigits = phoneOfAccountEmail(user.email || "");
      if (phoneDigits) {
        const otp = await issueSmsOtp(user.id, phoneDigits);
        return res.json({ success: true, emailSent: otp.ok, emailHint: `votre téléphone ${maskPhone(phoneDigits)}`, devFallback: otp.provider === "dev" });
      }
      const otp = await issueEmailOtp(user.id, user.email, (user as any).firstName);
      res.json({ success: true, emailSent: otp.ok, emailHint: maskEmail(user.email), devFallback: otp.provider === "dev" });
    } catch (err) {
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ── Connexion par LIEN MAGIQUE (sans mot de passe) ──
  // Le contrôle de l'email fait office de facteur unique (== la 2FA email).
  app.post("/api/pro/login/magic/request", async (req: any, res) => {
    try {
      const email = String(req.body?.email || "").toLowerCase().trim();
      // Réponse identique que le compte existe ou non (anti-énumération).
      if (email && email.includes("@")) {
        const [user] = await db.select().from(users).where(eq(users.email, email));
        if (user) {
          const token = crypto.randomBytes(24).toString("hex");
          magicTokens.set(token, { userId: user.id, expiresAt: Date.now() + 15 * 60 * 1000 });
          const base = (process.env.PUBLIC_BASE_URL || "https://glow-scan.com").replace(/\/$/, "");
          const link = `${base}/derm/magic?token=${token}`;
          const m = buildMagicLinkEmail((user as any).firstName || "", link);
          await sendEmail(email, m.subject, m.html, m.text);
        }
      }
      res.json({ success: true, sent: true });
    } catch (err) {
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  app.post("/api/pro/login/magic/consume", async (req: any, res) => {
    try {
      const token = String(req.body?.token || "");
      const entry = magicTokens.get(token);
      if (!entry || entry.expiresAt < Date.now()) {
        magicTokens.delete(token);
        return res.status(400).json({ message: "Lien invalide ou expiré. Redemandez un lien." });
      }
      magicTokens.delete(token); // usage unique
      const [user] = await db.select().from(users).where(eq(users.id, entry.userId));
      if (!user) return res.status(401).json({ message: "Utilisateur introuvable" });
      req.session.userId = user.id; touchLastLogin(user.id);
      const acc = await getProAccountForUser(user.id);
      req.session.save((err: any) => {
        if (err) return res.status(500).json({ message: "Erreur session" });
        if (!acc) return res.json({ success: true, role: user.role === "secretary" ? "secretary" : "doctor" });
        res.json({ success: true, account: acc, role: "doctor" });
      });
    } catch (err) {
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ── Activation/désactivation de la 2FA email (utilisateur connecté) ──
  // GET statut (+ nb de codes de secours restants)
  app.get("/api/pro/2fa/status", async (req: any, res) => {
    const userId = req.session?.userId;
    if (!userId) return res.status(401).json({ message: "Non connecté" });
    res.json({ enabled: await is2faEmailEnabled(userId), backupCodesRemaining: await countBackupCodes(userId) });
  });

  // POST — (re)génère les codes de secours (invalide les anciens). Renvoie le clair une fois.
  app.post("/api/pro/2fa/backup-codes/generate", async (req: any, res) => {
    try {
      const userId = req.session?.userId;
      if (!userId) return res.status(401).json({ message: "Non connecté" });
      const codes = await generateAndStoreBackupCodes(userId);
      securityAlert(userId, "twofa_changed", "De nouveaux codes de secours ont été générés (les anciens ne fonctionnent plus).");
      res.json({ success: true, codes });
    } catch (err) {
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // POST request — envoie un code de vérification à l'email du compte pour ACTIVER
  app.post("/api/pro/2fa/email/request", async (req: any, res) => {
    try {
      const userId = req.session?.userId;
      if (!userId) return res.status(401).json({ message: "Non connecté" });
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user?.email) return res.status(400).json({ message: "Aucun email sur ce compte" });
      const otp = await issueEmailOtp(user.id, user.email, (user as any).firstName);
      res.json({ success: true, emailSent: otp.ok, emailHint: maskEmail(user.email), devFallback: otp.provider === "dev" });
    } catch (err) {
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // POST confirm — vérifie le code et ACTIVE la 2FA
  app.post("/api/pro/2fa/email/confirm", async (req: any, res) => {
    try {
      const userId = req.session?.userId;
      if (!userId) return res.status(401).json({ message: "Non connecté" });
      const code = String(req.body?.code || "").replace(/\D/g, "");
      const v = await verifyEmailOtp(userId, code);
      if (!v.ok) return res.status(v.reason === "locked" ? 429 : 401).json({ message: v.reason === "expired" ? "Code expiré" : "Code incorrect" });
      await db.execute(sql`UPDATE "users" SET "twofa_email_enabled" = TRUE WHERE "id" = ${userId}`);
      securityAlert(userId, "twofa_changed", "La vérification en 2 étapes par email a été activée.");
      // Génère des codes de secours si le compte n'en a aucun d'actif.
      let backupCodes: string[] = [];
      try { if ((await countBackupCodes(userId)) === 0) backupCodes = await generateAndStoreBackupCodes(userId); } catch {}
      res.json({ success: true, enabled: true, backupCodes });
    } catch (err) {
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // POST disable — désactive la 2FA (re-vérifie le mot de passe par sécurité)
  app.post("/api/pro/2fa/email/disable", async (req: any, res) => {
    try {
      const userId = req.session?.userId;
      if (!userId) return res.status(401).json({ message: "Non connecté" });
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      const password = String(req.body?.password || "");
      if (!user?.passwordHash || !(await bcrypt.compare(password, user.passwordHash))) {
        return res.status(401).json({ message: "Mot de passe incorrect" });
      }
      await db.execute(sql`UPDATE "users" SET "twofa_email_enabled" = FALSE, "twofa_code_hash" = NULL, "twofa_code_expires" = NULL, "twofa_attempts" = 0 WHERE "id" = ${userId}`);
      securityAlert(userId, "twofa_changed", "La vérification en 2 étapes par email a été désactivée.");
      res.json({ success: true, enabled: false });
    } catch (err) {
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ── Changement d'email (utilisateur connecté) — vérifie le NOUVEL email ──
  app.post("/api/pro/account/email/request", async (req: any, res) => {
    try {
      const userId = req.session?.userId;
      if (!userId) return res.status(401).json({ message: "Non connecté" });
      const newEmail = String(req.body?.newEmail || "").toLowerCase().trim();
      if (!newEmail.includes("@") || newEmail.length < 5) return res.status(400).json({ message: "Email invalide" });
      const [self] = await db.select().from(users).where(eq(users.id, userId));
      if (self?.email === newEmail) return res.status(400).json({ message: "C'est déjà votre email actuel" });
      // Email déjà pris par un autre compte ?
      const [taken] = await db.select().from(users).where(eq(users.email, newEmail));
      if (taken && taken.id !== userId) return res.status(409).json({ message: "Cet email est déjà utilisé" });

      const code = gen6();
      const codeHash = await bcrypt.hash(code, 10);
      pendingEmailChanges.set(userId, { newEmail, codeHash, expiresAt: Date.now() + 15 * 60 * 1000 });
      // On envoie le code au NOUVEL email (preuve qu'il le contrôle).
      const { subject, html, text } = buildOtpEmail(code, (self as any)?.firstName);
      const r = await sendEmail(newEmail, subject, html, text);
      res.json({ success: true, emailSent: r.ok, emailHint: maskEmail(newEmail), devFallback: r.provider === "dev" });
    } catch (err) {
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  app.post("/api/pro/account/email/confirm", async (req: any, res) => {
    try {
      const userId = req.session?.userId;
      if (!userId) return res.status(401).json({ message: "Non connecté" });
      const code = String(req.body?.code || "").replace(/\D/g, "");
      const entry = pendingEmailChanges.get(userId);
      if (!entry) return res.status(400).json({ message: "Aucun changement en attente. Recommencez." });
      if (entry.expiresAt < Date.now()) { pendingEmailChanges.delete(userId); return res.status(400).json({ message: "Code expiré. Recommencez." }); }
      if (!(await bcrypt.compare(code, entry.codeHash))) return res.status(401).json({ message: "Code incorrect" });

      const [self] = await db.select().from(users).where(eq(users.id, userId));
      const oldEmail = self?.email || null;
      // Dernière vérif anti-collision (course).
      const [taken] = await db.select().from(users).where(eq(users.email, entry.newEmail));
      if (taken && taken.id !== userId) { pendingEmailChanges.delete(userId); return res.status(409).json({ message: "Cet email vient d'être pris" }); }

      await db.update(users).set({ email: entry.newEmail }).where(eq(users.id, userId));
      pendingEmailChanges.delete(userId);
      // Alerte de sécurité à l'ANCIEN email (au cas où ce n'est pas le titulaire).
      if (oldEmail && !oldEmail.endsWith("@phone.glowscan.cm")) {
        const a = buildSecurityAlertEmail("email_changed", (self as any)?.firstName, `Nouvelle adresse : ${maskEmail(entry.newEmail)}. Si ce n'est pas vous, contactez le support immédiatement.`);
        sendEmail(oldEmail, a.subject, a.html, a.text).catch(() => {});
      }
      res.json({ success: true, email: entry.newEmail });
    } catch (err) {
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // POST /api/pro/patients/:id/mark-report-sent — marque le dossier comme envoyé
  app.post("/api/pro/patients/:id/mark-report-sent", requireProAccess, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const [p] = await db.select().from(patients)
        .where(and(eq(patients.id, id), eq(patients.dermatologistId, req.proAccount.id)));
      if (!p) return res.status(404).json({ message: "Patient introuvable" });
      await db.execute(sql`UPDATE "patients" SET "report_sent_at" = NOW() WHERE "id" = ${id}`).catch(() => {});
      res.json({ success: true });
    } catch (err) { res.status(500).json({ message: "Erreur serveur" }); }
  });

  // POST /api/pro/dossier/email-me — envoie au MÉDECIN une copie PDF du dossier
  // (archive médico-légale dans sa boîte mail). Best-effort.
  app.post("/api/pro/dossier/email-me", requireProAccess, async (req: any, res) => {
    try {
      const [u] = await db.select().from(users).where(eq(users.id, req.session.userId));
      if (!u?.email || u.email.endsWith("@phone.glowscan.cm")) {
        return res.json({ success: false, reason: "no_email" });
      }
      let pdf = String(req.body?.pdfBase64 || "");
      if (pdf.startsWith("data:")) pdf = pdf.split(",")[1] || "";
      const patientName = String(req.body?.patientName || "Patient").slice(0, 120);
      const ref = String(req.body?.ref || "").slice(0, 40) || undefined;
      const patientEmail = String(req.body?.patientEmail || "").trim().toLowerCase();
      const dermName = (req.proAccount.fullName || "").replace(/^dr\.?\s*/i, "").trim();
      const { buildDossierEmail, buildPatientDossierEmail } = await import("./email");
      const attachments = pdf.length > 100 ? [{ filename: `dossier-${patientName.replace(/[^a-z0-9]/gi, "-")}.pdf`, content: pdf }] : undefined;

      // 1) Copie au MÉDECIN (archive).
      const eDoc = buildDossierEmail(dermName.split(" ")[0] || "", patientName, ref);
      const rDoc = await sendEmail(u.email, eDoc.subject, eDoc.html, eDoc.text, attachments);

      // 2) Copie au PATIENT (si un email valide est fourni).
      let patientSent = false;
      if (patientEmail.includes("@") && patientEmail.length > 4) {
        const eP = buildPatientDossierEmail(patientName, dermName || "votre dermatologue");
        const rP = await sendEmail(patientEmail, eP.subject, eP.html, eP.text, attachments);
        patientSent = rP.ok;
      }
      res.json({ success: rDoc.ok || patientSent, doctorSent: rDoc.ok, patientSent, attached: !!attachments });
    } catch (err) {
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // GET /api/pro/account — compte Pro de l'utilisateur connecté
  // ───────────────────────────────────────────
  app.get("/api/pro/account", async (req: any, res) => {
    const userId = req.session?.userId;
    if (!userId) return res.status(401).json({ message: "Connexion requise" });

    // Récupérer les infos de l'utilisateur (incluant son rôle)
    const [user] = await db.select().from(users).where(eq(users.id, userId));

    const acc = await getProAccountForUser(userId);
    if (!acc) {
      return res.json({
        account: null,
        user: user ? { id: user.id, email: user.email, role: user.role, firstName: user.firstName, lastName: user.lastName } : null,
      });
    }

    const active = isProActive(acc);
    const daysLeft = acc.subscriptionStatus === "trial"
      ? Math.max(0, Math.ceil((acc.trialEndsAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000)))
      : null;
    const isAdmin = (req.session as any)?.isAdmin === true;

    // Colonnes hors schéma Drizzle → lues en SQL brut.
    let b2cAvailable = false, consultPriceFcfa = 4800, country: string | null = null;
    try {
      const r: any = await db.execute(sql`SELECT b2c_available, consult_price_fcfa, country FROM pro_accounts WHERE id = ${acc.id}`);
      const row = (r?.rows ?? r ?? [])[0];
      if (row) { b2cAvailable = row.b2c_available === true; consultPriceFcfa = Number(row.consult_price_fcfa) || 4800; country = row.country ?? null; }
    } catch {}

    res.json({
      account: { ...acc, b2cAvailable, consultPriceFcfa, country },
      active,
      daysLeftTrial: daysLeft,
      isAdmin,
      user: user ? { id: user.id, email: user.email, role: user.role, firstName: user.firstName, lastName: user.lastName } : null,
    });
  });

  // ───────────────────────────────────────────
  // PATCH /api/pro/account — mise à jour profil cabinet
  // ───────────────────────────────────────────
  app.patch("/api/pro/account", requirePro, async (req: any, res) => {
    try {
      const schema = z.object({
        fullName: z.string().min(2).optional(),
        cabinetName: z.string().nullable().optional(),
        phone: z.string().nullable().optional(),
        city: z.string().nullable().optional(),
        country: z.string().nullable().optional(),
        licenseNumber: z.string().nullable().optional(),
        // Mentions obligatoires de l'ordonnance (migration 0025)
        cabinetAddress: z.string().max(300).nullable().optional(),
        cabinetPhone: z.string().max(40).nullable().optional(),
        specialtyTitle: z.string().max(120).nullable().optional(),
        onboardingDone: z.boolean().optional(),
        // Opt-in consultation B2C (hors schéma Drizzle → SQL brut)
        b2cAvailable: z.boolean().optional(),
        consultPriceFcfa: z.number().int().min(0).max(1000000).optional(),
      });
      const data = schema.parse(req.body);
      // country / opt-in B2C sont hors schéma Drizzle → écrits en SQL brut, séparément.
      const { country, b2cAvailable, consultPriceFcfa, ...drizzleData } = data;
      // db.update().set({}) plante avec un objet vide → on ne met à jour que s'il y a
      // des champs Drizzle. Sinon on récupère le compte tel quel.
      let updated: any;
      if (Object.keys(drizzleData).length > 0) {
        [updated] = await db.update(proAccounts).set(drizzleData).where(eq(proAccounts.id, req.proAccount.id)).returning();
      } else {
        [updated] = await db.select().from(proAccounts).where(eq(proAccounts.id, req.proAccount.id));
      }
      if (country !== undefined) {
        await db.execute(sql`UPDATE "pro_accounts" SET "country" = ${country} WHERE "id" = ${req.proAccount.id}`).catch(() => {});
      }
      if (b2cAvailable !== undefined) {
        await db.execute(sql`UPDATE "pro_accounts" SET "b2c_available" = ${b2cAvailable} WHERE "id" = ${req.proAccount.id}`).catch(() => {});
      }
      if (consultPriceFcfa !== undefined) {
        await db.execute(sql`UPDATE "pro_accounts" SET "consult_price_fcfa" = ${consultPriceFcfa} WHERE "id" = ${req.proAccount.id}`).catch(() => {});
      }
      res.json({ account: { ...updated, country: country !== undefined ? country : (updated as any).country, b2cAvailable, consultPriceFcfa } });
    } catch (err: any) {
      if (err?.issues) return res.status(400).json({ message: "Données invalides" });
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // GET /api/pro/patients — liste avec recherche
  // ───────────────────────────────────────────
  app.get("/api/pro/patients", requireProAccess, async (req: any, res) => {
    try {
      const q = (req.query.q as string || "").trim().toLowerCase();
      const list = await db.select().from(patients)
        .where(eq(patients.dermatologistId, req.proAccount.id))
        .orderBy(desc(patients.lastScanAt), desc(patients.createdAt));
      const filtered = q
        ? list.filter(p =>
            (p.firstName + " " + p.lastName).toLowerCase().includes(q) ||
            (p.whatsappNumber || "").includes(q))
        : list;
      // Joindre report_sent_at (colonne hors schéma Drizzle) → badge "Dossier envoyé".
      let sentMap: Record<number, string> = {};
      try {
        const r: any = await db.execute(sql`SELECT "id", "report_sent_at" FROM "patients" WHERE "dermatologist_id" = ${req.proAccount.id} AND "report_sent_at" IS NOT NULL`);
        for (const row of (r?.rows ?? r ?? [])) sentMap[row.id] = new Date(row.report_sent_at).toISOString();
      } catch {}
      // Évolution du Glow Score (4 dernières analyses, de la plus ancienne à la plus
      // récente) et dernier diagnostic (corrigé par le médecin s'il l'a corrigé).
      const trendMap: Record<number, number[]> = {};
      const condMap: Record<number, string> = {};
      try {
        const r: any = await db.execute(sql`
          SELECT patient_id, score, cond, rn FROM (
            SELECT s.patient_id, s.score, COALESCE(s.expert_corrected_condition, s.condition) AS cond,
                   ROW_NUMBER() OVER (PARTITION BY s.patient_id ORDER BY s.created_at DESC) AS rn
            FROM scans s JOIN patients p ON p.id = s.patient_id
            WHERE p.dermatologist_id = ${req.proAccount.id}
          ) t WHERE rn <= 4 ORDER BY patient_id, rn DESC`);
        for (const row of (r?.rows ?? r ?? []) as any[]) {
          const pid = Number(row.patient_id);
          if (typeof row.score === "number" && row.score > 0) (trendMap[pid] ||= []).push(row.score);
          if (Number(row.rn) === 1 && row.cond) condMap[pid] = String(row.cond);
        }
      } catch {}
      const withSent = filtered.map((p) => ({
        ...p, reportSentAt: sentMap[p.id] || null, scoreTrend: trendMap[p.id] || [], lastCondition: condMap[p.id] || null,
      }));
      res.json({ patients: withSent });
    } catch (err) {
      console.error("[pro/patients list] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // GET /api/pro/pending-patients — patients en attente d'analyse
  // ───────────────────────────────────────────
  app.get("/api/pro/pending-patients", requireProAccess, async (req: any, res) => {
    try {
      const list = await db.select().from(patients)
        .where(and(
          eq(patients.dermatologistId, req.proAccount.id),
          eq(patients.intakePending, true)
        ))
        .orderBy(desc(patients.createdAt));
      // Salle d'attente : dossiers dont l'analyse d'accueil (secrétaire) est déjà faite
      // → le médecin ouvre directement la fiche pour valider ou corriger.
      const ready = new Set<number>();
      if (list.length) {
        try {
          const r = Rows(await db.execute(sql`
            SELECT DISTINCT patient_id FROM scans
            WHERE patient_id = ANY(${sql.raw(`ARRAY[${list.map((p) => Number(p.id)).join(",")}]::int[]`)})
              AND clinical_context->>'source' = 'intake' AND is_verified = false`));
          for (const row of r as any[]) ready.add(Number(row.patient_id));
        } catch {}
      }
      res.json({
        patients: list.map((p) => ({ ...p, intakeReady: ready.has(p.id) })),
        count: list.length
      });
    } catch (err) {
      console.error("[pro/pending-patients] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // POST /api/pro/patients — créer patient
  // ───────────────────────────────────────────
  app.post("/api/pro/patients", requireProAccess, async (req: any, res) => {
    try {
      const schema = insertPatientSchema.extend({
        dermatologistId: z.number().optional(),
        clinicalRecord: z.any().optional(), // dossier clinique structuré (hors schéma Drizzle)
      });
      const parsed = schema.parse({ ...req.body, dermatologistId: req.proAccount.id });
      const { clinicalRecord, ...patientData } = parsed as any;
      const [p] = await db.insert(patients).values({
        ...patientData,
        dermatologistId: req.proAccount.id,
      }).returning();
      if (clinicalRecord && typeof clinicalRecord === "object") {
        db.execute(sql`UPDATE "patients" SET "clinical_record" = ${JSON.stringify(clinicalRecord)}::jsonb WHERE "id" = ${p.id}`).catch(() => {});
      }
      res.json({ patient: p });
    } catch (err: any) {
      if (err?.issues) return res.status(400).json({ message: "Données invalides", issues: err.issues });
      console.error("[pro/patients create] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // POST /api/pro/patients/:id/submit-for-review — secrétaire valide le dossier
  // ───────────────────────────────────────────
  app.post("/api/pro/patients/:id/submit-for-review", requireProAccess, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const [existing] = await db.select().from(patients)
        .where(and(eq(patients.id, id), eq(patients.dermatologistId, req.proAccount.id)));
      if (!existing) return res.status(404).json({ message: "Patient introuvable" });

      // Marquer le patient comme en attente d'analyse
      await db.update(patients).set({
        intakePending: true,
      }).where(eq(patients.id, id));

      // 🔴 Notification WebSocket : le nouveau dossier arrive dans la queue du médecin
      emitToPatient(id, "patient:pending-added", {
        patientId: id,
        firstName: existing.firstName,
        lastName: existing.lastName,
        createdAt: new Date().toISOString(),
      });

      res.json({ success: true, message: "Dossier envoyé pour analyse" });
    } catch (err) {
      console.error("[pro/patients/submit-for-review] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // GET /api/pro/patients/:id — dossier complet patient
  // ───────────────────────────────────────────
  app.get("/api/pro/patients/:id", requireProAccess, async (req: any, res) => {
    const id = parseInt(req.params.id);
    const [p] = await db.select().from(patients)
      .where(and(eq(patients.id, id), eq(patients.dermatologistId, req.proAccount.id)));
    if (!p) return res.status(404).json({ message: "Patient introuvable" });
    // Dossier clinique (colonne hors schéma Drizzle) → lu en SQL brut et attaché.
    // Permet au médecin de REPRENDRE le dossier saisi par la secrétaire sans re-saisir.
    let clinicalRecord: any = null;
    let followUp: { followUpAt: string | null; followUpMessage: string | null; followUpReminderSent: boolean } = { followUpAt: null, followUpMessage: null, followUpReminderSent: false };
    let datasetConsent = false;
    try {
      const r: any = await db.execute(sql`SELECT "clinical_record", "follow_up_at", "follow_up_message", "follow_up_reminder_sent", "dataset_consent" FROM "patients" WHERE "id" = ${id}`);
      const row = (r?.rows ?? r ?? [])[0];
      clinicalRecord = row?.clinical_record ?? null;
      datasetConsent = row?.dataset_consent === true;
      if (row) followUp = {
        followUpAt: row.follow_up_at ? new Date(row.follow_up_at).toISOString() : null,
        followUpMessage: row.follow_up_message ?? null,
        followUpReminderSent: row.follow_up_reminder_sent === true,
      };
    } catch {}
    const patientScans = await db.select().from(scans)
      .where(eq(scans.patientId, id))
      .orderBy(desc(scans.createdAt));
    // follow_up_photos hors schéma Drizzle → lu en SQL brut et fusionné par scan.
    let scansWithFollowUp = patientScans as any[];
    try {
      const ids = patientScans.map((s) => s.id);
      if (ids.length) {
        const r: any = await db.execute(sql`SELECT "id", "follow_up_photos", "dermo_images" FROM "scans" WHERE "patient_id" = ${id}`);
        const rows = (r?.rows ?? r ?? []) as any[];
        const map = new Map<number, any>(rows.map((row) => [Number(row.id), row.follow_up_photos ?? []]));
        const dermo = new Map<number, string[]>(rows.map((row) => [Number(row.id), Array.isArray(row.dermo_images) ? row.dermo_images : []]));
        scansWithFollowUp = patientScans.map((s) => ({ ...s, followUpPhotos: map.get(s.id) ?? [], dermoImages: dermo.get(s.id) ?? [] }));
      }
    } catch { /* colonne pas encore migrée → followUpPhotos absent, non bloquant */ }
    // « ARRÊT SUIVI » : note en lecture seule pour le médecin (il ne peut pas réactiver).
    const fuStopped = await followupsStoppedAt({ phone: (p as any).whatsappNumber });
    res.json({
      patient: { ...p, clinicalRecord, ...followUp, datasetConsent, followupsStoppedAt: fuStopped ? fuStopped.toISOString() : null },
      scans: scansWithFollowUp,
    });
  });

  // ───────────────────────────────────────────
  // POST /api/pro/patients/:id/open — marque ce dossier comme « dernier ouvert »
  // par CE médecin (reprise automatique au retour). Isolation stricte : on ne
  // met à jour que si le patient appartient au cabinet du médecin. Réservé au
  // médecin (pas la secrétaire) pour refléter « dernier dossier ouvert par lui ».
  // ───────────────────────────────────────────
  app.post("/api/pro/patients/:id/open", requireProAccess, async (req: any, res) => {
    const id = parseInt(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ message: "ID invalide" });
    if (req.isSecretary) return res.json({ ok: true, tracked: false }); // le suivi « reprise » ne concerne que le médecin
    try {
      const [p] = await db.select().from(patients)
        .where(and(eq(patients.id, id), eq(patients.dermatologistId, req.proAccount.id)));
      if (!p) return res.status(404).json({ message: "Patient introuvable" });
      // Colonne résiliente : présente après migration, sinon ajoutée à la volée.
      try { await db.execute(sql`ALTER TABLE patients ADD COLUMN IF NOT EXISTS last_opened_at timestamp`); } catch {}
      await db.execute(sql`UPDATE patients SET last_opened_at = now() WHERE id = ${id} AND dermatologist_id = ${req.proAccount.id}`);
      res.json({ ok: true, tracked: true });
    } catch (err) {
      console.error("[pro patient open] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // GET /api/pro/last-opened-patient — le dernier dossier ouvert par le médecin,
  // uniquement s'il a été ouvert dans les 4 dernières heures (sinon null). Sert
  // à la reprise automatique du dashboard. Isolation par dermatologist_id.
  // Chemin distinct de /patients/:id pour éviter toute collision de route.
  // ───────────────────────────────────────────
  app.get("/api/pro/last-opened-patient", requireProAccess, async (req: any, res) => {
    if (req.isSecretary) return res.json({ patient: null });
    try {
      try { await db.execute(sql`ALTER TABLE patients ADD COLUMN IF NOT EXISTS last_opened_at timestamp`); } catch {}
      const q: any = await db.execute(sql`
        SELECT id, first_name, last_name, intake_pending, last_opened_at
        FROM patients
        WHERE dermatologist_id = ${req.proAccount.id}
          AND last_opened_at IS NOT NULL
          AND last_opened_at >= now() - interval '4 hours'
        ORDER BY last_opened_at DESC
        LIMIT 1`);
      const r = (q?.rows ?? q ?? [])[0];
      if (!r) return res.json({ patient: null });
      res.json({ patient: {
        id: r.id,
        firstName: r.first_name,
        lastName: r.last_name,
        intakePending: r.intake_pending === true,
        lastOpenedAt: r.last_opened_at,
      } });
    } catch (err) {
      console.error("[pro last-opened-patient] error:", err);
      res.json({ patient: null }); // jamais bloquant : au pire, pas de reprise
    }
  });

  // Consentement dataset au niveau patient (le dermato atteste l'accord du patient).
  app.post("/api/pro/patients/:id/dataset-consent", requireActivePro, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const [p] = await db.select().from(patients)
        .where(and(eq(patients.id, id), eq(patients.dermatologistId, req.proAccount.id)));
      if (!p) return res.status(404).json({ message: "Patient introuvable" });
      const consent = req.body?.consent === true;
      await db.execute(sql`UPDATE "patients" SET "dataset_consent" = ${consent}, "dataset_consent_at" = ${consent ? new Date().toISOString() : null} WHERE "id" = ${id}`).catch(() => {});
      res.json({ success: true, consent });
    } catch (err) { res.status(500).json({ message: "Erreur serveur" }); }
  });

  // ───────────────────────────────────────────
  // POST /api/pro/patients/:id/follow-up-reminder — programmer (ou envoyer tout de
  // suite) un rappel WhatsApp au patient pour une photo de contrôle (suivi évolution).
  // body: { date?: ISO, message?: string, sendNow?: boolean }
  // ───────────────────────────────────────────
  app.post("/api/pro/patients/:id/follow-up-reminder", requireActivePro, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const schema = z.object({
        date: z.string().optional().nullable(),
        message: z.string().max(500).optional().nullable(),
        sendNow: z.boolean().optional(),
      });
      const data = schema.parse(req.body);

      const [p] = await db.select().from(patients)
        .where(and(eq(patients.id, id), eq(patients.dermatologistId, req.proAccount.id)));
      if (!p) return res.status(404).json({ message: "Patient introuvable" });

      // « ARRÊT SUIVI » : le médecin ne peut ni envoyer ni reprogrammer ; seul le patient réactive.
      const stoppedAt = await followupsStoppedAt({ phone: p.whatsappNumber });
      if (stoppedAt) {
        return res.status(409).json({
          code: "FOLLOWUPS_STOPPED",
          message: `${followupsStoppedNote(stoppedAt)}. Seul le patient peut les réactiver, depuis son Profil.`,
        });
      }

      const msg = withFollowupFooter(buildFollowUpReminderMessage(
        [p.firstName, p.lastName].filter(Boolean).join(" ") || "cher patient",
        req.proAccount.fullName,
        data.message,
      ));

      // Envoi immédiat
      if (data.sendNow) {
        const r = await sendWhatsAppText(p.whatsappNumber, msg);
        // Trace : rappel considéré envoyé, plus de re-programmation en attente.
        await db.execute(sql`UPDATE "patients" SET "follow_up_reminder_sent" = TRUE, "follow_up_message" = ${data.message || null} WHERE "id" = ${id}`).catch(() => {});
        return res.json({
          success: true,
          sent: r.ok,
          method: r.method,
          // Fallback manuel : lien wa.me si Twilio non configuré.
          waLink: r.ok ? null : (p.whatsappNumber ? whatsappDeepLink(p.whatsappNumber, msg) : null),
          error: r.ok ? undefined : r.error,
        });
      }

      // Programmation : le cron enverra à la date voulue.
      if (!data.date) return res.status(400).json({ message: "Date requise" });
      const when = new Date(data.date);
      if (isNaN(when.getTime())) return res.status(400).json({ message: "Date invalide" });
      await db.execute(sql`UPDATE "patients" SET "follow_up_at" = ${when.toISOString()}, "follow_up_message" = ${data.message || null}, "follow_up_reminder_sent" = FALSE WHERE "id" = ${id}`);
      res.json({ success: true, scheduledAt: when.toISOString() });
    } catch (err: any) {
      if (err?.issues) return res.status(400).json({ message: "Données invalides" });
      console.error("[pro/follow-up-reminder] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // DELETE le rappel programmé
  app.delete("/api/pro/patients/:id/follow-up-reminder", requireActivePro, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const [p] = await db.select().from(patients)
        .where(and(eq(patients.id, id), eq(patients.dermatologistId, req.proAccount.id)));
      if (!p) return res.status(404).json({ message: "Patient introuvable" });
      await db.execute(sql`UPDATE "patients" SET "follow_up_at" = NULL, "follow_up_reminder_sent" = FALSE WHERE "id" = ${id}`).catch(() => {});
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // Avis entre confrères : voir server/peerRoutes.ts (étape 8, avis payants 80/20).

  // ───────────────────────────────────────────
  // PATCH /api/pro/patients/:id — modifier patient
  // ───────────────────────────────────────────
  app.patch("/api/pro/patients/:id", requireActivePro, async (req: any, res) => {
    const id = parseInt(req.params.id);
    const [existing] = await db.select().from(patients)
      .where(and(eq(patients.id, id), eq(patients.dermatologistId, req.proAccount.id)));
    if (!existing) return res.status(404).json({ message: "Patient introuvable" });
    const schema = z.object({
      firstName: z.string().optional(),
      lastName: z.string().optional(),
      age: z.number().nullable().optional(),
      sex: z.string().nullable().optional(),
      whatsappNumber: z.string().nullable().optional(),
      photoUrl: z.string().nullable().optional(),
      status: z.enum(["priority", "monitoring", "stable", "resolved"]).optional(),
    });
    const data = schema.parse(req.body);
    const [updated] = await db.update(patients).set(data).where(eq(patients.id, id)).returning();
    res.json({ patient: updated });
  });

  // ───────────────────────────────────────────
  // DELETE /api/pro/patients/:id
  // ───────────────────────────────────────────
  // Avant de supprimer un dossier : ce qui sera effacé, pour une confirmation éclairée.
  app.get("/api/pro/patients/:id/delete-preview", requireActivePro, async (req: any, res) => {
    const id = parseInt(req.params.id);
    const [existing] = await db.select().from(patients)
      .where(and(eq(patients.id, id), eq(patients.dermatologistId, req.proAccount.id)));
    if (!existing) return res.status(404).json({ message: "Patient introuvable" });
    const n = async (q: any) => { try { return Number((Rows(await db.execute(q))[0] as any)?.n) || 0; } catch { return 0; } };
    res.json({
      analyses: await n(sql`SELECT COUNT(*) AS n FROM scans WHERE patient_id = ${id}`),
      reports: await n(sql`SELECT COUNT(*) AS n FROM consult_reports WHERE patient_id = ${id}`),
      signedReports: await n(sql`SELECT COUNT(*) AS n FROM consult_reports WHERE patient_id = ${id} AND signed_at IS NOT NULL`),
      documents: await n(sql`SELECT COUNT(*) AS n FROM patient_documents WHERE patient_id = ${id}`),
      notes: await n(sql`SELECT COUNT(*) AS n FROM patient_record_notes WHERE patient_id = ${id}`),
      appointments: await n(sql`SELECT COUNT(*) AS n FROM appointments WHERE patient_record_id = ${id}`),
    });
  });

  app.delete("/api/pro/patients/:id", requireActivePro, async (req: any, res) => {
    const id = parseInt(req.params.id);
    const [existing] = await db.select().from(patients)
      .where(and(eq(patients.id, id), eq(patients.dermatologistId, req.proAccount.id)));
    if (!existing) return res.status(404).json({ message: "Patient introuvable" });
    // Détacher les scans (on garde le diagnostic mais on enlève la liaison patient).
    // Pas de recompute car le patient est supprimé juste après.
    await db.update(scans).set({ patientId: null }).where(eq(scans.patientId, id));
    await db.delete(patients).where(eq(patients.id, id));
    res.json({ success: true });
  });

  // ───────────────────────────────────────────
  // POST /api/pro/scans/:id/attach — rattacher un scan à un patient + contexte clinique
  // (appelé après /api/analyze pour finaliser le dossier patient Pro)
  // ───────────────────────────────────────────
  app.post("/api/pro/scans/:id/attach", requireProAccess, async (req: any, res) => {
    try {
      const scanId = parseInt(req.params.id);
      const schema = z.object({
        patientId: z.number(),
        clinicalContext: z.record(z.string(), z.any()).optional(),
        dermatoNote: z.string().optional().nullable(),
      });
      const data = schema.parse(req.body);

      // Vérifier patient appartient bien au dermato
      const [p] = await db.select().from(patients)
        .where(and(eq(patients.id, data.patientId), eq(patients.dermatologistId, req.proAccount.id)));
      if (!p) return res.status(404).json({ message: "Patient introuvable" });

      // Récupérer scan pour calcul statut
      const [scan] = await db.select().from(scans).where(eq(scans.id, scanId));
      if (!scan) return res.status(404).json({ message: "Scan introuvable" });

      // === Sécurité multi-tenant : un dermato ne peut rattacher qu'un scan
      // dont il est lui-même le user (vient de faire l'analyse) OU un scan
      // anonyme issu STRICTEMENT de sa propre session courante. Empêche un
      // pro de deviner un ID de scan anonyme d'un autre visiteur. ===
      const isOwnScan = scan.userId && scan.userId === req.session.userId;
      const isOwnAnonymousScan = !scan.userId && scan.sessionId && scan.sessionId === req.session.id;
      if (!isOwnScan && !isOwnAnonymousScan) {
        return res.status(403).json({ message: "Ce scan ne vous appartient pas" });
      }

      // Si scan déjà rattaché à un autre patient du même dermato, on recompute son statut
      const previousPatientId = scan.patientId;

      // Rattacher scan + sauver contexte
      await db.update(scans).set({
        patientId: data.patientId,
        clinicalContext: data.clinicalContext || null,
        dermatoNote: data.dermatoNote || null,
        userId: req.session.userId, // rattacher au user dermato
      }).where(eq(scans.id, scanId));

      // Recompute statut de l'ancien patient si on a déplacé le scan
      if (previousPatientId && previousPatientId !== data.patientId) {
        await recomputePatientStatus(previousPatientId);
      }

      // Mettre à jour statut + lastScanAt patient + marquer comme analysé
      const newStatus = statusFromScore(scan.score || 50);
      await db.update(patients).set({
        status: newStatus,
        lastScanAt: new Date(),
        intakePending: false, // ✅ Analyse complétée, patient sort de "en attente"
      }).where(eq(patients.id, data.patientId));

      // 🔴 Émission WebSocket : notifier tous les clients connectés au patient
      // Le dermato voit IMMÉDIATEMENT le nouveau scan sans refresh
      emitToPatient(data.patientId, "scan:photo-captured", {
        scanId: scanId,
        patientId: data.patientId,
        status: newStatus,
        condition: scan.condition,
        score: scan.score,
        imageUrl: scan.imageUrl,
        attachedAt: new Date().toISOString(),
      });

      res.json({ success: true, status: newStatus });
    } catch (err: any) {
      if (err?.issues) return res.status(400).json({ message: "Données invalides" });
      console.error("[pro/scans/attach] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // POST /api/pro/scans/:id/validate — validation dermato → RLHF dataset
  // ───────────────────────────────────────────
  // PATCH /api/pro/scans/:id/note — « Note clinique » de la fiche patient (médecin
  // uniquement, sur un scan d'un de ses patients). Remplace la note du scan.
  app.patch("/api/pro/scans/:id/note", requireActivePro, async (req: any, res) => {
    try {
      const scanId = parseInt(req.params.id);
      const note = String(req.body?.note ?? "").slice(0, 4000).trim();
      const [scan] = await db.select().from(scans).where(eq(scans.id, scanId));
      if (!scan?.patientId) return res.status(404).json({ message: "Analyse introuvable" });
      const [pat] = await db.select().from(patients)
        .where(and(eq(patients.id, scan.patientId), eq(patients.dermatologistId, req.proAccount.id)));
      if (!pat) return res.status(403).json({ message: "Ce dossier ne vous appartient pas" });
      await db.update(scans).set({ dermatoNote: note || null }).where(eq(scans.id, scanId));
      res.json({ success: true, note: note || null });
    } catch (err) {
      console.error("[pro/scans/note] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  app.post("/api/pro/scans/:id/validate", requireActivePro, async (req: any, res) => {
    try {
      const scanId = parseInt(req.params.id);
      const schema = z.object({
        isVerified: z.boolean(),
        expertNote: z.string().optional().nullable(),
        expertCorrectedCondition: z.string().optional().nullable(),
      });
      const data = schema.parse(req.body);

      // === Sécurité multi-tenant : on ne peut valider que les scans rattachés
      // à un de ses propres patients. Empêche pollution croisée du dataset RLHF. ===
      const [scan] = await db.select().from(scans).where(eq(scans.id, scanId));
      if (!scan) return res.status(404).json({ message: "Scan introuvable" });
      if (!scan.patientId) return res.status(403).json({ message: "Scan non rattaché à un patient" });
      const [pat] = await db.select().from(patients)
        .where(and(eq(patients.id, scan.patientId), eq(patients.dermatologistId, req.proAccount.id)));
      if (!pat) return res.status(403).json({ message: "Ce scan ne vous appartient pas" });

      const [updated] = await db.update(scans).set({
        isVerified: data.isVerified,
        expertNote: data.expertNote || null,
        expertCorrectedCondition: data.expertCorrectedCondition || null,
        expertReviewer: req.proAccount.fullName,
        expertReviewedAt: new Date(),
      }).where(eq(scans.id, scanId)).returning();
      // Diagnostic revu par le médecin : le patient quitte la salle d'attente.
      await db.update(patients).set({ intakePending: false }).where(eq(patients.id, scan.patientId)).catch(() => {});
      // J+28 : demande de photo de contrôle programmée d'office si aucun suivi n'est
      // prévu (le cron « Rappels de contrôle » l'envoie et respecte ARRÊT SUIVI).
      if (data.isVerified) {
        await db.execute(sql`UPDATE "patients" SET "follow_up_at" = NOW() + INTERVAL '28 days', "follow_up_reminder_sent" = FALSE
          WHERE "id" = ${scan.patientId} AND ("follow_up_at" IS NULL OR "follow_up_reminder_sent" = TRUE)`).catch(() => {});
      }

      // ── Synchro dataset : le GOLD n'est attribué QUE sur validation RÉELLE du médecin ──
      // (auparavant tout scan DERM était "gold" par défaut, ce qui surévaluait la qualité).
      try {
        const corrected = (data.expertCorrectedCondition || "").trim();
        const isCorrection = !!corrected && corrected.toLowerCase() !== (scan.condition || "").trim().toLowerCase();
        let status: string, weight: number;
        if (!data.isVerified) { status = "rejected"; weight = 0; }
        else if (isCorrection) { status = "corrected"; weight = 4; }
        else { status = "validated"; weight = 3; }
        await db.update(trainingData).set({
          dermValidationStatus: status,
          finalStatus: status === "rejected" ? "rejected" : "validated",
          validatedBy: `doctor_${req.proAccount.id}`,
          validatedAt: new Date(),
          trainingWeight: weight,
          overrideReason: data.expertNote || null,
          groundTruth: data.isVerified ? { condition: corrected || scan.condition, correctedByDoctor: isCorrection, reviewer: req.proAccount.fullName } : null,
        }).where(eq(trainingData.scanId, scanId));
      } catch (dsErr) {
        console.error("[pro/rlhf] ⚠️ Synchro dataset non-bloquante:", dsErr instanceof Error ? dsErr.message : String(dsErr));
      }

      console.log(`[pro/rlhf] 🩺 Scan #${scanId} ${data.isVerified ? "VALIDÉ" : "REJETÉ"} par ${req.proAccount.fullName} → dataset (gold réel)`);
      res.json({ scan: updated });
    } catch (err) {
      console.error("[pro/scans/validate] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // POST /api/pro/scans/:id/follow-up — Suivi évolution : ajouter une photo de
  // contrôle à un scan (J0 = scan.imageUrl). L'IA compare J0 ↔ nouvelle photo et
  // renvoie score d'évolution + observation + recommandation. Stocké en JSONB.
  // ───────────────────────────────────────────
  app.post("/api/pro/scans/:id/follow-up", requireActivePro, async (req: any, res) => {
    try {
      const scanId = parseInt(req.params.id);
      const schema = z.object({
        image: z.string().min(10),          // data URL base64 de la photo de contrôle
        date: z.string().optional(),         // ISO date (défaut: maintenant)
        note: z.string().max(500).optional().nullable(),
      });
      const data = schema.parse(req.body);

      // Sécurité multi-tenant : le scan doit appartenir à un patient de ce dermato.
      const [scan] = await db.select().from(scans).where(eq(scans.id, scanId));
      if (!scan || !scan.patientId) return res.status(404).json({ message: "Scan introuvable" });
      const [p] = await db.select().from(patients)
        .where(and(eq(patients.id, scan.patientId), eq(patients.dermatologistId, req.proAccount.id)));
      if (!p) return res.status(403).json({ message: "Ce dossier ne vous appartient pas" });

      // Upload de la photo (EXIF nettoyé, anonymisée) → URL/data-url stockable.
      const photoUrl = await uploadScanImageToStorage(data.image);
      if (!photoUrl) return res.status(400).json({ message: "Image invalide" });

      // Historique existant + repère temporel J0 vs Jx.
      let existing: any[] = [];
      try {
        const r: any = await db.execute(sql`SELECT "follow_up_photos" FROM "scans" WHERE "id" = ${scanId}`);
        existing = (r?.rows ?? r ?? [])[0]?.follow_up_photos ?? [];
      } catch {}
      const when = data.date ? new Date(data.date) : new Date();
      const baseDate = scan.createdAt ? new Date(scan.createdAt) : when;
      const dayOffset = Math.max(0, Math.round((when.getTime() - baseDate.getTime()) / 86400000));

      // Comparaison IA J0 ↔ nouvelle photo (les deux en base64 si dispo).
      const j0b64 = extractInlineImage(scan.imageUrl || "");
      const jxb64 = extractInlineImage(data.image);
      const comparison = await compareEvolutionAI({
        condition: (scan.expertCorrectedCondition || scan.condition || "affection cutanée") as string,
        j0: j0b64, jx: jxb64, dayOffset,
      });

      const entry = {
        date: when.toISOString(),
        dayOffset,
        photoUrl,
        note: data.note || null,
        evolutionScore: comparison.evolutionScore,
        aiComparison: comparison.observation,
        recommendation: comparison.recommendation,
        createdAt: new Date().toISOString(),
      };
      const updated = [...(Array.isArray(existing) ? existing : []), entry];
      await db.execute(sql`UPDATE "scans" SET "follow_up_photos" = ${JSON.stringify(updated)}::jsonb WHERE "id" = ${scanId}`);

      res.json({ success: true, entry, followUpPhotos: updated });
    } catch (err: any) {
      if (err?.issues) return res.status(400).json({ message: "Données invalides" });
      console.error("[pro/scans/follow-up] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // GET /api/pro/pending-validations — file d'attente : scans du dermato pas encore
  // validés (jamais revus). Sert à faire croître le volume de données GOLD réelles.
  // ───────────────────────────────────────────
  app.get("/api/pro/pending-validations", requireActivePro, async (req: any, res) => {
    try {
      const rows = await db.select({
        scanId: scans.id, patientId: scans.patientId, condition: scans.condition,
        createdAt: scans.createdAt, firstName: patients.firstName, lastName: patients.lastName,
      }).from(scans)
        .innerJoin(patients, eq(scans.patientId, patients.id))
        .where(and(
          eq(patients.dermatologistId, req.proAccount.id),
          eq(scans.isVerified, false),
          isNull(scans.expertReviewer),
          isNotNull(scans.condition),
        ))
        .orderBy(desc(scans.createdAt))
        .limit(50);
      res.json({ items: rows, count: rows.length });
    } catch (err) {
      console.error("[pro/pending-validations] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // GET /api/pro/consultations — consultations B2C reçues par ce dermatologue
  // ───────────────────────────────────────────
  app.get("/api/pro/consultations", requireProAccess, async (req: any, res) => {
    try {
      const rows = await db.select({
        id: consultations.id, userId: consultations.userId, status: consultations.status,
        paymentStatus: consultations.paymentStatus, condition: consultations.condition,
        imageUrl: consultations.imageUrl, unreadDoctor: consultations.unreadDoctor,
        lastMessageAt: consultations.lastMessageAt, createdAt: consultations.createdAt,
        priceFcfa: consultations.priceFcfa,
        patientFirstName: users.firstName, patientEmail: users.email,
      })
        .from(consultations)
        .leftJoin(users, eq(consultations.userId, users.id))
        .where(and(eq(consultations.proAccountId, req.proAccount.id), eq(consultations.paymentStatus, "paid")))
        .orderBy(desc(consultations.lastMessageAt), desc(consultations.createdAt))
        .limit(100);
      // Marque les consultations de démo (badge côté client).
      let demoIds = new Set<number>();
      try {
        const dr = Rows(await db.execute(sql`SELECT id FROM consultations WHERE pro_account_id = ${req.proAccount.id} AND is_demo = true`));
        demoIds = new Set(dr.map((r: any) => Number(r.id)));
      } catch {}
      // Espace médical D5 : contexte (âge, sexe, ville), dernier message, état du compte rendu.
      const extra: Record<number, any> = {};
      try {
        const ids = rows.map((r: any) => Number(r.id));
        if (ids.length) {
          const ex = Rows(await db.execute(sql`
            SELECT c.id, c.patient_context,
              (SELECT m.body FROM consultation_messages m WHERE m.consultation_id = c.id AND m.body IS NOT NULL ORDER BY m.created_at DESC LIMIT 1) AS last_body,
              (SELECT m.sender_type FROM consultation_messages m WHERE m.consultation_id = c.id ORDER BY m.created_at DESC LIMIT 1) AS last_sender,
              (SELECT COUNT(*)::int FROM consultation_messages m WHERE m.consultation_id = c.id AND m.sender_type = 'doctor') AS doctor_msgs,
              (SELECT r.signed_at FROM consult_reports r WHERE r.consultation_id = c.id LIMIT 1) AS report_signed,
              (SELECT r.sent_patient_at FROM consult_reports r WHERE r.consultation_id = c.id LIMIT 1) AS report_sent,
              (SELECT r.id FROM consult_reports r WHERE r.consultation_id = c.id LIMIT 1) AS report_id
            FROM consultations c WHERE c.id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`));
          for (const e of ex) {
            const ctx = typeof e.patient_context === "string" ? JSON.parse(e.patient_context) : (e.patient_context || {});
            extra[Number(e.id)] = {
              patientAge: ctx.age || null, patientSex: ctx.sex === "F" || ctx.sex === "M" ? ctx.sex : null, patientCity: ctx.city || null,
              linkedPatientId: ctx.linkedPatientId || null,
              lastBody: e.last_body ? String(e.last_body).slice(0, 90) : null, lastSender: e.last_sender || null,
              doctorMessages: Number(e.doctor_msgs) || 0, reportId: e.report_id ? Number(e.report_id) : null,
              reportSignedAt: e.report_signed ? new Date(e.report_signed).toISOString() : null, reportSentAt: e.report_sent ? new Date(e.report_sent).toISOString() : null,
            };
          }
        }
      } catch (e) { console.warn("[pro/consultations] contexte :", (e as any)?.message); }
      res.json({ consultations: rows.map((r: any) => ({ ...r, ...(extra[Number(r.id)] || {}), isDemo: demoIds.has(Number(r.id)) })) });
    } catch (e) {
      res.json({ consultations: [] });
    }
  });

  // GET /api/pro/payments — espace financier (LECTURE SEULE), séparé du dossier
  // clinique. N'expose QUE des valeurs réellement enregistrées : prix payé
  // (price_fcfa), part dermatologue (dermatologue_payout) et part plateforme
  // (platform_commission) uniquement si stockées — aucun recalcul, aucun taux
  // codé en dur, aucun statut de versement inventé. Ne touche à aucun paiement.
  // ── Portefeuille du médecin (étape 3, migration 0017) ──────────────────
  // Le secrétariat n'y a pas accès (README §4). Tout passe par server/wallet.ts.
  const walletGuard = (req: any, res: any) => {
    if (req.isSecretary) { res.status(403).json({ message: "Accès réservé au médecin" }); return false; }
    return true;
  };
  const walletFail = (e: any, res: any) => {
    if (e instanceof WalletError) return res.status(e.code === "NOT_FOUND" ? 404 : 400).json({ message: e.message, code: e.code });
    console.error(`[wallet] (migration 0017 appliquée ?) : ${e?.message}`);
    return res.status(503).json({ message: "Portefeuille indisponible pour le moment" });
  };

  app.get("/api/pro/wallet", requireProAccess, async (req: any, res) => {
    if (!walletGuard(req, res)) return;
    try {
      const proId = req.proAccount.id;
      const [balances, moves, accounts] = await Promise.all([proBalances(proId), proMoves(proId), payoutAccounts(proId)]);
      let autoWithdraw = false;
      try { autoWithdraw = (await db.execute(sql`SELECT auto_withdraw FROM wallet_settings WHERE pro_id = ${proId}`) as any).rows?.[0]?.auto_withdraw === true; } catch {}
      res.json({ ...balances, moves, accounts, autoWithdraw, shares: SPLITS });
    } catch (e) { walletFail(e, res); }
  });

  app.post("/api/pro/payout-accounts", requireActivePro, async (req: any, res) => {
    if (!walletGuard(req, res)) return;
    try { await addPayoutAccount(req.proAccount.id, String(req.body?.phone || "")); res.json({ ok: true }); }
    catch (e) { walletFail(e, res); }
  });

  app.post("/api/pro/payout-accounts/:id/primary", requireActivePro, async (req: any, res) => {
    if (!walletGuard(req, res)) return;
    try { await setPrimaryAccount(req.proAccount.id, parseInt(req.params.id, 10)); res.json({ ok: true }); }
    catch (e) { walletFail(e, res); }
  });

  app.post("/api/pro/withdrawals", requireActivePro, async (req: any, res) => {
    if (!walletGuard(req, res)) return;
    try {
      const w = await requestWithdrawal(req.proAccount.id, Number(req.body?.amount), req.body?.accountId ? Number(req.body.accountId) : null, "manual");
      res.json({ ok: true, withdrawal: w });
    } catch (e) { walletFail(e, res); }
  });

  app.put("/api/pro/wallet/settings", requireActivePro, async (req: any, res) => {
    if (!walletGuard(req, res)) return;
    try {
      const auto = req.body?.autoWithdraw === true;
      await db.execute(sql`
        INSERT INTO wallet_settings (pro_id, auto_withdraw, updated_at) VALUES (${req.proAccount.id}, ${auto}, NOW())
        ON CONFLICT (pro_id) DO UPDATE SET auto_withdraw = EXCLUDED.auto_withdraw, updated_at = NOW()`);
      res.json({ ok: true, autoWithdraw: auto });
    } catch (e) { walletFail(e, res); }
  });

  app.get("/api/pro/payments", requireProAccess, async (req: any, res) => {
    try {
      let rows: any[] = [];
      try {
        rows = Rows(await db.execute(sql`
          SELECT c.id,
                 c.created_at            AS "createdAt",
                 c.status                AS "status",
                 c.payment_status        AS "paymentStatus",
                 c.price_fcfa            AS "priceFcfa",
                 c.dermatologue_payout   AS "dermatologuePayout",
                 c.platform_commission   AS "platformCommission",
                 c.is_demo               AS "isDemo",
                 u.first_name            AS "patientFirstName"
          FROM consultations c
          LEFT JOIN users u ON u.id = c.user_id
          WHERE c.pro_account_id = ${req.proAccount.id}
          ORDER BY c.created_at DESC
          LIMIT 200`));
      } catch (e) {
        // Colonnes financières absentes sur cet environnement → repli minimal sans invention.
        rows = Rows(await db.execute(sql`
          SELECT c.id, c.created_at AS "createdAt", c.status AS "status",
                 c.payment_status AS "paymentStatus", c.price_fcfa AS "priceFcfa",
                 u.first_name AS "patientFirstName"
          FROM consultations c LEFT JOIN users u ON u.id = c.user_id
          WHERE c.pro_account_id = ${req.proAccount.id}
          ORDER BY c.created_at DESC LIMIT 200`));
      }
      const payments = rows.map((r: any) => ({
        id: Number(r.id),
        ref: `Consultation #${r.id}`,
        patientFirstName: r.patientFirstName || null,
        createdAt: r.createdAt,
        status: r.status || null,
        paymentStatus: r.paymentStatus || null,
        priceFcfa: r.priceFcfa != null ? Number(r.priceFcfa) : null,
        dermatologuePayout: r.dermatologuePayout != null ? Number(r.dermatologuePayout) : null,
        platformCommission: r.platformCommission != null ? Number(r.platformCommission) : null,
        isDemo: r.isDemo === true,
      }));
      res.json({ payments });
    } catch (e) {
      console.error("[pro/payments] error:", e);
      res.json({ payments: [] });
    }
  });

  // GET /api/pro/consultations/:id/dossier — dossier B2C complet d'une consultation.
  // Le dermatologue « arrive en expert » : photo + patient + diagnostic IA + Glow
  // Score + analyse, déjà là. Lecture seule, limité à SES propres consultations.
  app.get("/api/pro/consultations/:id/dossier", requireProAccess, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const [c] = await db.select().from(consultations)
        .where(and(eq(consultations.id, id), eq(consultations.proAccountId, req.proAccount.id)));
      if (!c) return res.status(404).json({ message: "Consultation introuvable" });
      const [u] = c.userId ? await db.select().from(users).where(eq(users.id, c.userId)) : [undefined as any];
      let scan: any = null;
      if (c.scanId) {
        const [s] = await db.select().from(scans).where(eq(scans.id, c.scanId));
        if (s) scan = s;
      }
      // Données cliniques structurées (training_data, keyé par scanId) : phototype,
      // sévérité, confiance, inflammation, métriques balance, zones, ingrédients à
      // risque. Best-effort — tout champ absent est simplement omis côté client.
      let rich: any = null;
      if (c.scanId) {
        try {
          const [t] = await db.select().from(trainingData).where(eq(trainingData.scanId, c.scanId));
          if (t) {
            const bal: any = t.balance || null;
            rich = {
              fitzpatrick: t.skinPhototype && t.skinPhototype !== "unknown" ? t.skinPhototype : null,
              severity: t.severity || null,
              inflammation: t.inflammationLevel || null,
              confidence: t.confidence || null,
              zones: Array.isArray(t.zonesB2C) ? (t.zonesB2C as any[]).map((z: any) => z?.zone).filter(Boolean) : [],
              riskyIngredients: Array.isArray(t.toxicIngredients)
                ? (t.toxicIngredients as any[]).map((x: any) => typeof x === "string" ? { name: x } : { name: x?.name || x?.ingredient || "", note: x?.reason || x?.risk || x?.note || null }).filter((x: any) => x.name)
                : [],
              metrics: bal ? {
                hydratation: typeof bal.hydration === "number" ? bal.hydration : null,
                sebum: typeof bal.sebum === "number" ? bal.sebum : null,
                uniformite: typeof bal.uniformity === "number" ? bal.uniformity : null,
                eclat: typeof bal.radiance === "number" ? bal.radiance : null,
              } : null,
              advice: t.whenToSeeDermatologist || t.details || null,
              redFlags: Array.isArray(t.redFlags) ? t.redFlags : [],
            };
          }
        } catch {}
      }
      // Démo (consultation fantôme) ? — badge côté client + clôture sans paiement.
      let isDemo = false;
      try { isDemo = (Rows(await db.execute(sql`SELECT is_demo FROM consultations WHERE id = ${id}`))[0] as any)?.is_demo === true; } catch {}
      // Photos du patient — galerie (photo principale + angles supplémentaires
      // persistés dans scans.extra_images). La démo expose face + profil.
      let photos: { url: string; label: string }[];
      if (isDemo) {
        photos = [{ url: "/demo/aminata-face.jpg", label: "Face · J0" }, { url: "/demo/aminata-profile.jpg", label: "Profil · J0" }];
      } else {
        let extra: string[] = [];
        try {
          if (c.scanId) {
            const raw = (Rows(await db.execute(sql`SELECT extra_images FROM scans WHERE id = ${c.scanId}`))[0] as any)?.extra_images;
            if (Array.isArray(raw)) extra = raw;
            else if (typeof raw === "string") extra = JSON.parse(raw);
          }
        } catch {}
        const labels = ["Face · J0", "Profil droit · J0", "Profil gauche · J0"];
        const urls = [scan?.imageUrl || c.imageUrl, ...extra].filter(Boolean) as string[];
        photos = urls.map((u, i) => ({ url: u, label: labels[i] || `Photo ${i + 1} · J0` }));
      }
      // Contexte patient saisi au lancement (âge, ville, durée, produits, allergies).
      let intake: any = null;
      try {
        const row = (Rows(await db.execute(sql`SELECT patient_context FROM consultations WHERE id = ${id}`))[0] as any)?.patient_context;
        if (row) intake = typeof row === "string" ? JSON.parse(row) : row;
      } catch {}
      // Prescription déjà saisie (colonne hors schéma Drizzle) — reprise à l'édition.
      let prescription: string | null = null;
      try { prescription = (Rows(await db.execute(sql`SELECT prescription FROM consultations WHERE id = ${id}`))[0] as any)?.prescription || null; } catch {}
      // Suggestion de traitement IA (pré-remplissage) — dérivée des recommandations.
      let suggestedTreatment = "";
      try {
        const recs: any = scan?.recommendations;
        if (Array.isArray(recs)) {
          suggestedTreatment = recs.map((r: any) => typeof r === "string" ? r : (r?.name || r?.title || r?.product || r?.tip || "")).filter(Boolean).join("\n");
        }
      } catch {}
      res.json({
        prescription,
        suggestedTreatment,
        rich,
        intake,
        photos,
        // Volontairement PAS de priceFcfa ici : le dermatologue n'a pas à voir le
        // prix payé par le patient (distraction commerciale — brief Steve Jobs).
        consultation: {
          id: c.id, status: c.status, paymentStatus: c.paymentStatus,
          condition: c.condition, imageUrl: c.imageUrl, createdAt: c.createdAt,
          isDemo,
        },
        patient: u ? { firstName: u.firstName || null, email: u.email || null } : null,
        scan: scan ? {
          id: scan.id, score: scan.score ?? null, condition: scan.condition || c.condition || null,
          analysis: scan.analysis || null, imageUrl: scan.imageUrl || c.imageUrl || null,
          area: scan.area || null, isVerified: scan.isVerified === true,
          expertCorrectedCondition: scan.expertCorrectedCondition || null,
        } : null,
      });
    } catch (err) {
      console.error("[pro/consultations dossier] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // POST /api/pro/consultations/:id/summary-note — « dossier vivant » : le
  // dermatologue ajoute EXPLICITEMENT au résumé une information tirée de la
  // conversation (durée, symptômes, zone, produits, évolution, allergies,
  // antécédents). Stocké dans patient_context.summaryNotes (colonne jsonb déjà
  // existante — aucune migration). Jamais d'extraction ni d'écriture automatique :
  // c'est une action validée par le médecin. Ne touche pas aux champs patient.
  app.post("/api/pro/consultations/:id/summary-note", requireProAccess, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const schema = z.object({
        category: z.enum(["duree", "symptomes", "zone", "produits", "evolution", "allergies", "antecedents"]),
        value: z.string().trim().min(1).max(500),
      });
      const data = schema.parse(req.body || {});
      const [c] = await db.select().from(consultations)
        .where(and(eq(consultations.id, id), eq(consultations.proAccountId, req.proAccount.id)));
      if (!c) return res.status(404).json({ message: "Consultation introuvable" });

      await db.execute(sql`ALTER TABLE consultations ADD COLUMN IF NOT EXISTS patient_context jsonb`).catch(() => {});
      let ctx: any = {};
      try {
        const row = (Rows(await db.execute(sql`SELECT patient_context FROM consultations WHERE id = ${id}`))[0] as any)?.patient_context;
        if (row) ctx = typeof row === "string" ? JSON.parse(row) : row;
      } catch {}
      const notes: any[] = Array.isArray(ctx.summaryNotes) ? ctx.summaryNotes : [];
      const note = { category: data.category, value: data.value, source: "chat", at: new Date().toISOString() };
      notes.push(note);
      ctx.summaryNotes = notes.slice(-50); // borne de sécurité
      await db.execute(sql`UPDATE consultations SET patient_context = ${JSON.stringify(ctx)}::jsonb WHERE id = ${id}`);
      res.json({ ok: true, note, summaryNotes: ctx.summaryNotes });
    } catch (err) {
      if (err instanceof z.ZodError) return res.status(400).json({ message: "Requête invalide" });
      console.error("[pro/consultations summary-note] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // POST /api/pro/consultations/:id/draft — enregistre le BROUILLON du compte rendu
  // (prescription + message perso + type) SANS clôturer ni envoyer. Réutilise les
  // colonnes existantes (prescription text, patient_context jsonb) — aucune migration.
  app.post("/api/pro/consultations/:id/draft", requireProAccess, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const [c] = await db.select().from(consultations)
        .where(and(eq(consultations.id, id), eq(consultations.proAccountId, req.proAccount.id)));
      if (!c) return res.status(404).json({ message: "Consultation introuvable" });
      const prescription = typeof req.body?.prescription === "string" ? req.body.prescription.trim().slice(0, 4000) : null;
      const doctorMessage = typeof req.body?.doctorMessage === "string" ? req.body.doctorMessage.trim().slice(0, 2000) : "";
      const isPrescription = req.body?.isPrescription === true;
      try { await db.execute(sql`ALTER TABLE consultations ADD COLUMN IF NOT EXISTS prescription text`); } catch {}
      if (prescription != null) { try { await db.execute(sql`UPDATE consultations SET prescription = ${prescription} WHERE id = ${id}`); } catch {} }
      try {
        await db.execute(sql`ALTER TABLE consultations ADD COLUMN IF NOT EXISTS patient_context jsonb`).catch(() => {});
        let pc: any = {};
        try { const row = (Rows(await db.execute(sql`SELECT patient_context FROM consultations WHERE id = ${id}`))[0] as any)?.patient_context; if (row) pc = typeof row === "string" ? JSON.parse(row) : row; } catch {}
        if (doctorMessage) pc.doctorMessage = doctorMessage; else delete pc.doctorMessage;
        pc.isPrescription = isPrescription;
        await db.execute(sql`UPDATE consultations SET patient_context = ${JSON.stringify(pc)}::jsonb WHERE id = ${id}`);
      } catch (e) { console.warn("[draft] patient_context:", (e as any)?.message); }
      res.json({ ok: true });
    } catch (err) {
      console.error("[pro/consultations draft] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // POST /api/pro/consultations/:id/validate-diagnosis — le dermatologue VALIDE ou
  // CORRIGE le diagnostic IA d'une consultation B2C. Scopé par la consultation (pas
  // besoin que le scan soit rattaché à un patient du cabinet). Alimente la ground
  // truth du dataset (boucle prédiction IA ↔ vérité terrain).
  app.post("/api/pro/consultations/:id/validate-diagnosis", requireProAccess, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const schema = z.object({
        correctedCondition: z.string().trim().max(200).optional().nullable(),
        note: z.string().trim().max(2000).optional().nullable(),
      });
      const data = schema.parse(req.body || {});
      const [c] = await db.select().from(consultations)
        .where(and(eq(consultations.id, id), eq(consultations.proAccountId, req.proAccount.id)));
      if (!c) return res.status(404).json({ message: "Consultation introuvable" });
      if (!c.scanId) return res.status(400).json({ message: "Aucune analyse IA rattachée à cette consultation" });
      const [scan] = await db.select().from(scans).where(eq(scans.id, c.scanId));
      if (!scan) return res.status(404).json({ message: "Analyse introuvable" });

      const corrected = (data.correctedCondition || "").trim();
      const isCorrection = !!corrected && corrected.toLowerCase() !== (scan.condition || "").trim().toLowerCase();

      const [updated] = await db.update(scans).set({
        isVerified: true,
        expertCorrectedCondition: isCorrection ? corrected : null,
        expertNote: data.note || null,
        expertReviewer: req.proAccount.fullName,
        expertReviewedAt: new Date(),
      }).where(eq(scans.id, scan.id)).returning();

      // Ground truth dataset (best-effort — ne bloque jamais la validation).
      try {
        await db.update(trainingData).set({
          dermValidationStatus: isCorrection ? "corrected" : "validated",
          finalStatus: "validated",
          validatedBy: `doctor_${req.proAccount.id}`,
          validatedAt: new Date(),
          trainingWeight: isCorrection ? 4 : 3,
          overrideReason: data.note || null,
          groundTruth: { condition: corrected || scan.condition, correctedByDoctor: isCorrection, reviewer: req.proAccount.fullName },
        }).where(eq(trainingData.scanId, scan.id));
      } catch (dsErr) {
        console.error("[pro/consultations validate-diagnosis] synchro dataset non-bloquante:", dsErr instanceof Error ? dsErr.message : String(dsErr));
      }

      res.json({
        ok: true,
        isCorrection,
        finalCondition: updated.expertCorrectedCondition || updated.condition,
        reviewer: req.proAccount.fullName,
      });
    } catch (err) {
      console.error("[pro/consultations validate-diagnosis] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ── CONSULTATION FANTÔME (démo onboarding) ──────────────────────────────
  // À l'activation « consultable en B2C », on crée UNE consultation de test avec
  // un dossier réaliste. Le dermatologue vit le flux complet (valider, prescrire,
  // clôturer) avant son premier vrai patient. Idempotent : une seule par cabinet.
  const DEMO_USER_ID = "demo_patient_glowscan";
  async function ensureDemoConsultation(proAccountId: number): Promise<number | null> {
    try {
      await db.execute(sql`ALTER TABLE consultations ADD COLUMN IF NOT EXISTS is_demo boolean DEFAULT false`).catch(() => {});
      await db.execute(sql`ALTER TABLE consultations ADD COLUMN IF NOT EXISTS patient_context jsonb`).catch(() => {});
      const existing = Rows(await db.execute(sql`SELECT id FROM consultations WHERE pro_account_id = ${proAccountId} AND is_demo = true LIMIT 1`));
      if (existing.length) return Number(existing[0].id);

      // 1) Patient démo partagé (ne bloque jamais un vrai email : domaine dédié).
      await db.execute(sql`INSERT INTO users (id, email, first_name, role) VALUES (${DEMO_USER_ID}, 'aminata.demo@demo.glowscan.cm', 'Aminata', 'patient') ON CONFLICT (id) DO NOTHING`);

      // 2) Scan démo (photos statiques servies depuis /demo/*).
      const [scan] = await db.insert(scans).values({
        userId: DEMO_USER_ID,
        imageUrl: "/demo/aminata-face.jpg",
        area: "face",
        condition: "Acné inflammatoire modérée",
        analysis: "Acné inflammatoire modérée sur phototype V, principalement zone T. Hyperpigmentation post-inflammatoire présente. Barrière cutanée fragilisée.",
        score: 52,
      }).returning();

      // 3) Dossier riche (training_data) — best-effort.
      try {
        await db.insert(trainingData).values({
          scanId: scan.id, mode: "B2C", source: "user_upload",
          skinPhototype: "V", severity: "moderate", confidence: "high", inflammationLevel: "moderate",
          balance: { hydration: 48, sebum: 62, sensitivity: 40, uniformity: 55, elasticity: 60, radiance: 50 } as any,
          zonesB2C: [{ zone: "Front" }, { zone: "Tempes" }, { zone: "Zone T" }] as any,
          toxicIngredients: [{ name: "Huile de coco", reason: "comédogène 4/5" }, { name: "Alcool dénat", reason: "fragilise la barrière" }] as any,
          whenToSeeDermatologist: "Arrêt du savon noir recommandé. Nettoyant doux non comédogène suggéré. Suivi dans 3-4 semaines.",
          score: 52,
        } as any);
      } catch (e) { console.warn("[demo] training_data:", (e as any)?.message); }

      // 4) Consultation démo (payée + ouverte + is_demo + contexte patient).
      const [c] = await db.insert(consultations).values({
        userId: DEMO_USER_ID, proAccountId, scanId: scan.id,
        condition: "Acné inflammatoire modérée", imageUrl: "/demo/aminata-face.jpg",
        status: "open", paymentStatus: "paid", priceFcfa: 0,
      }).returning();
      await db.execute(sql`UPDATE consultations SET is_demo = true, patient_context = ${JSON.stringify({ age: "24", city: "Douala", duration: "3 semaines", products: "Savon noir (quotidien), Nivea Crème", allergies: "Non" })}::jsonb WHERE id = ${c.id}`);
      return Number(c.id);
    } catch (e) {
      console.error("[demo] ensureDemoConsultation:", e);
      return null;
    }
  }

  // GET /api/pro/consultations/unread-count — badge nombre de messages non lus
  // Nombre de consultations PAYÉES encore OUVERTES (= patients à traiter),
  // hors consultation de démonstration. Sert au badge de l'onglet Consultations
  // pour que le dermatologue voie les nouveaux patients même sans email/push.
  app.get("/api/pro/consultations/unread-count", requireProAccess, async (req: any, res) => {
    try {
      const r: any = await db.execute(sql`
        SELECT COUNT(*)::int AS n
        FROM consultations
        WHERE pro_account_id = ${req.proAccount.id}
          AND payment_status = 'paid'
          AND status = 'open'
          AND COALESCE(is_demo, false) = false`);
      const count = (r?.rows ?? r ?? [])[0]?.n || 0;
      res.json({ count });
    } catch (e) { res.json({ count: 0 }); }
  });

  // POST /api/pro/consultations/:id/to-patient — convertir une consultation
  // en dossier patient DERM (pour un vrai suivi). Retourne l'id du patient créé.
  app.post("/api/pro/consultations/:id/to-patient", requireProAccess, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const [c] = await db.select().from(consultations)
        .where(and(eq(consultations.id, id), eq(consultations.proAccountId, req.proAccount.id)));
      if (!c) return res.status(404).json({ message: "Consultation introuvable" });
      const [u] = await db.select().from(users).where(eq(users.id, c.userId));
      const firstName = (u?.firstName || "Patient").toString().slice(0, 60);
      let pctx: any = {};
      try { const row = (Rows(await db.execute(sql`SELECT patient_context FROM consultations WHERE id = ${id}`))[0] as any)?.patient_context; if (row) pctx = typeof row === "string" ? JSON.parse(row) : row; } catch {}
      // Déjà rattachée : on renvoie le même dossier (pas de doublon).
      if (pctx.linkedPatientId) {
        const [ex] = await db.select().from(patients).where(and(eq(patients.id, Number(pctx.linkedPatientId)), eq(patients.dermatologistId, req.proAccount.id)));
        if (ex) return res.json({ patientId: ex.id, scanLinked: false, existing: true });
      }
      const ageN = parseInt(String(pctx.age || ""), 10);
      const [p] = await db.insert(patients).values({
        dermatologistId: req.proAccount.id,
        firstName,
        lastName: (u?.lastName || "(consultation en ligne)").toString().slice(0, 60),
        age: Number.isFinite(ageN) && ageN > 0 && ageN < 130 ? ageN : null,
        sex: pctx.sex === "F" || pctx.sex === "M" ? pctx.sex : null,
        intakePending: false,
      }).returning();
      try {
        pctx.linkedPatientId = p.id;
        await db.execute(sql`UPDATE consultations SET patient_context = ${JSON.stringify(pctx)}::jsonb WHERE id = ${id}`);
        if (pctx.city) await db.execute(sql`UPDATE patients SET city = ${String(pctx.city).slice(0, 120)} WHERE id = ${p.id}`);
        // Le compte rendu de la consultation apparaît dans le dossier médical.
        await db.execute(sql`UPDATE consult_reports SET patient_id = ${p.id} WHERE consultation_id = ${id} AND patient_id IS NULL`);
      } catch (e) { console.warn("[to-patient] rattachement :", (e as any)?.message); }

      // ── Chantier n°2 : boucle prédiction IA ↔ vérité terrain ──────────────
      // Le scan B2C d'origine (photo + diagnostic IA de la consultation) est
      // rattaché au dossier patient créé. Le dermato le retrouve dans le dossier,
      // peut le valider/corriger, et training_data récupère la ground truth du
      // MÊME individu. Sans ça, la prédiction B2C restait orpheline.
      if (c.scanId) {
        try {
          await db.update(scans)
            .set({ patientId: p.id })
            .where(and(eq(scans.id, c.scanId), sql`${scans.patientId} IS NULL`));
        } catch (linkErr) {
          console.warn("[pro/consultations to-patient] rattachement scan échoué:", (linkErr as any)?.message);
        }
      }

      res.json({ patientId: p.id, scanLinked: !!c.scanId });
    } catch (err) {
      console.error("[pro/consultations to-patient] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // POST /api/pro/consultations/:id/close — le dermatologue clôture la consultation.
  // Le paiement lui est dû sous 24h (payout_status reste 'pending' jusqu'au virement).
  // ── Paiements des consultations (écran « Paiements », séparé du dossier clinique) ──
  // Une ligne par consultation payée, en attente ou remboursée. La part du médecin
  // vient de shared/splits.ts ; l'état du versement vient du registre wallet_ledger.
  app.get("/api/pro/payments", requireActivePro, async (req: any, res) => {
    try {
      const rows = Rows(await db.execute(sql`
        SELECT c.id, c.price_fcfa, c.payment_status, c.status, c.paid_at, c.refunded_at, c.created_at, c.payment_ref,
               u.first_name, u.last_name, w.status AS ledger_status
        FROM consultations c
        LEFT JOIN users u ON u.id = c.user_id
        LEFT JOIN wallet_ledger w ON w.pro_id = c.pro_account_id AND w.type = 'consultation' AND w.source_id = 'consultation:' || c.id
        WHERE c.pro_account_id = ${req.proAccount.id} AND COALESCE(c.is_demo, false) = false
        ORDER BY COALESCE(c.paid_at, c.created_at) DESC
        LIMIT 200`));
      const items = (rows as any[]).map((r) => {
        const price = Number(r.price_fcfa) || 0;
        const refunded = !!r.refunded_at || r.ledger_status === "refunded";
        const paid = r.payment_status === "paid";
        const payment = refunded ? "refunded" : paid ? "paid" : "pending";
        const payout = refunded ? null
          : !paid ? "awaiting_patient"
          : r.ledger_status === "escrow" ? "in_progress"
          : "to_pay";
        return {
          id: r.id,
          name: [r.first_name, (r.last_name || "").charAt(0) ? `${String(r.last_name).charAt(0)}.` : ""].filter(Boolean).join(" ") || "Patient",
          ref: `GS-C-${String(r.id).padStart(4, "0")}`,
          at: r.paid_at || r.created_at,
          price,
          dermShare: splitConsultation(price).pro,
          payment,
          payout,
        };
      });
      const paidTotal = items.filter((i) => i.payment === "paid").reduce((s, i) => s + i.price, 0);
      const toPay = items.filter((i) => i.payout === "to_pay").reduce((s, i) => s + i.dermShare, 0);
      res.json({ items, paidTotal, toPay, sharePct: SPLITS.consultation.pro });
    } catch (err) {
      console.error("[pro/payments] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ── Code de signature à 4 chiffres (médecin uniquement) ──
  app.get("/api/pro/sign-pin", requireActivePro, async (req: any, res) => {
    try { res.json({ set: await hasSignPin(req.proAccount.id) }); }
    catch { res.status(500).json({ message: "Erreur serveur" }); }
  });
  app.post("/api/pro/sign-pin", requireActivePro, async (req: any, res) => {
    try {
      const r = await setSignPin(req.proAccount.id, String(req.body?.pin ?? ""), req.body?.currentPin != null ? String(req.body.currentPin) : undefined);
      if (r !== "ok") { const m = PIN_MESSAGES[r]; return res.status(m.status).json({ code: m.code, message: m.message }); }
      res.json({ success: true });
    } catch (err) {
      console.error("[pro/sign-pin] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  app.post("/api/pro/consultations/:id/close", requireProAccess, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const [c] = await db.select().from(consultations)
        .where(and(eq(consultations.id, id), eq(consultations.proAccountId, req.proAccount.id)));
      if (!c) return res.status(404).json({ message: "Consultation introuvable" });
      // La secrétaire ne valide jamais un diagnostic (README §4, point 3).
      if (req.isSecretary) return res.status(403).json({ message: "Réservé au médecin." });
      // Signature : code à 4 chiffres vérifié AVANT toute écriture (sauf consultation de démo).
      let demoFlag = false;
      try { demoFlag = (Rows(await db.execute(sql`SELECT is_demo FROM consultations WHERE id = ${id}`))[0] as any)?.is_demo === true; } catch {}
      // Compte rendu structuré (étape 9a) : complet avant la signature (lecture seule).
      const reportId = Number(req.body?.reportId) || null;
      if (reportId && !demoFlag) {
        const { reportBlockers } = await import("./reportRoutes");
        const missing = await reportBlockers(reportId, req.proAccount.id);
        if (missing.length) return res.status(400).json({ code: "REPORT_INCOMPLETE", message: `Il manque : ${missing.join(", ")}.`, missing });
      }
      if (!demoFlag) {
        const chk = await verifySignPin(req.proAccount.id, String(req.body?.pin ?? ""));
        if (chk !== "ok") { const m = PIN_MESSAGES[chk]; return res.status(m.status).json({ code: m.code, message: m.message }); }
      }
      if (reportId && !demoFlag) {
        const { signReport } = await import("./reportRoutes");
        await signReport(reportId, req.proAccount.id);
      }
      // Prescription dictée/écrite par le dermatologue (facultative) → persistée et
      // injectée dans le rapport final envoyé au patient.
      const prescription = typeof req.body?.prescription === "string" ? req.body.prescription.trim().slice(0, 4000) : "";
      if (prescription) {
        try { await db.execute(sql`ALTER TABLE consultations ADD COLUMN IF NOT EXISTS prescription text`); } catch {}
        try { await db.execute(sql`UPDATE consultations SET prescription = ${prescription} WHERE id = ${id}`); } catch {}
      }
      // Compte rendu patient : message personnel + type (ordonnance vs conseils),
      // fusionnés dans patient_context (jsonb existant, aucune migration).
      try {
        const doctorMessage = typeof req.body?.doctorMessage === "string" ? req.body.doctorMessage.trim().slice(0, 2000) : "";
        const isPrescription = req.body?.isPrescription === true;
        if (doctorMessage || isPrescription) {
          await db.execute(sql`ALTER TABLE consultations ADD COLUMN IF NOT EXISTS patient_context jsonb`).catch(() => {});
          let pc: any = {};
          try { const row = (Rows(await db.execute(sql`SELECT patient_context FROM consultations WHERE id = ${id}`))[0] as any)?.patient_context; if (row) pc = typeof row === "string" ? JSON.parse(row) : row; } catch {}
          if (doctorMessage) pc.doctorMessage = doctorMessage;
          pc.isPrescription = isPrescription;
          await db.execute(sql`UPDATE consultations SET patient_context = ${JSON.stringify(pc)}::jsonb WHERE id = ${id}`);
        }
      } catch (e) { console.warn("[close] message/type non enregistré:", (e as any)?.message); }
      // Démo : on clôture pour l'expérience, mais AUCUNE livraison réelle ni paiement.
      let isDemo = false;
      try { isDemo = (Rows(await db.execute(sql`SELECT is_demo FROM consultations WHERE id = ${id}`))[0] as any)?.is_demo === true; } catch {}
      await db.update(consultations).set({ status: "closed" }).where(eq(consultations.id, id));
      try { await db.execute(sql`UPDATE consultations SET closed_at = NOW() WHERE id = ${id}`); } catch {}
      if (!isDemo) { try { await db.execute(sql`UPDATE consultations SET signed_at = NOW() WHERE id = ${id}`); } catch {} }
      if (isDemo) {
        // Marque la démo comme faite (une seule fois) — colonne best-effort.
        try { await db.execute(sql`ALTER TABLE pro_accounts ADD COLUMN IF NOT EXISTS demo_completed boolean DEFAULT false`).catch(() => {}); } catch {}
        try { await db.execute(sql`UPDATE pro_accounts SET demo_completed = true WHERE id = ${req.proAccount.id}`); } catch {}
        return res.json({ ok: true, demo: true });
      }
      // NOTE : on N'ENVOIE PLUS le rapport automatiquement. Le médecin le relit
      // d'abord, puis l'envoie lui-même via le bouton « Envoyer le PDF au patient »
      // (POST /send-report). On notifie juste que la consultation est clôturée.
      try { emitToUser(c.userId, "consultation:closed", { consultationId: id }); } catch {}

      // ── Suivi programmé (facultatif) — sélectionné par le médecin à la clôture ──
      let followUpDate: string | null = null;
      const fu = String(req.body?.followUp || "").trim();
      const DAYS: Record<string, number> = { "2_weeks": 14, "1_month": 30, "2_months": 60, "3_months": 91 };
      if (DAYS[fu]) {
        try {
          await db.execute(sql`CREATE TABLE IF NOT EXISTS follow_up_reminders (
            id serial PRIMARY KEY,
            consultation_id integer,
            patient_id text,
            dermatologue_id integer,
            scheduled_date date NOT NULL,
            option varchar(20),
            status varchar(20) DEFAULT 'pending',
            push_sent_at timestamptz, email_sent_at timestamptz, whatsapp_sent_at timestamptz,
            photo_received_at timestamptz, created_at timestamptz DEFAULT now()
          )`);
          // Sécurité par ligne (migration 0018), une fois par démarrage : aucun accès via les clés publiques Supabase.
          await ensureRls("follow_up_reminders");
          const rows = Rows(await db.execute(sql`
            INSERT INTO follow_up_reminders (consultation_id, patient_id, dermatologue_id, scheduled_date, option)
            VALUES (${id}, ${c.userId}, ${req.proAccount.id}, (CURRENT_DATE + ${DAYS[fu]} * INTERVAL '1 day')::date, ${fu})
            RETURNING scheduled_date`));
          followUpDate = rows[0]?.scheduled_date || null;
        } catch (e) { console.warn("[close] follow-up:", (e as any)?.message); }
      }

      // Part médecin : 80 % du prix qu'il a fixé (shared/splits.ts, constante unique).
      const payoutFcfa = splitConsultation(Number(c.priceFcfa) || 0).pro;
      // URL du rapport pour que le MÉDECIN le relise avant de l'envoyer.
      let reportUrlStr: string | null = null;
      try { const { reportUrl } = await import("./whatsapp"); reportUrlStr = reportUrl(id); } catch {}
      // Notification propriétaire : consultation terminée.
      try {
        const pName = Rows(await db.execute(sql`SELECT first_name FROM users WHERE id = ${c.userId}`))[0]?.first_name || "Patient";
        const dName = String(req.proAccount.fullName || "").replace(/^dr\.?\s*/i, "");
        notifyOwner(
          `✅ Consultation #${id} terminée — ${pName}`,
          `<p>Consultation <strong>#${id}</strong> clôturée.</p><p>Patient : <strong>${pName}</strong> · Dermatologue : <strong>Dr ${dName}</strong> · ${c.condition || "—"}</p><p>Le dermatologue va envoyer le rapport au patient.</p>`,
          `Consultation #${id} terminée — ${pName} → Dr ${dName}`,
        );
      } catch {}
      res.json({ ok: true, payoutFcfa, followUpDate, reportUrl: reportUrlStr });
    } catch (err) {
      console.error("[pro/consultations close] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // POST /api/pro/consultations/:id/send-report — le médecin envoie lui-même le
  // rapport au patient (WhatsApp + push + email) après l'avoir relu.
  app.post("/api/pro/consultations/:id/send-report", requireProAccess, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const [c] = await db.select().from(consultations)
        .where(and(eq(consultations.id, id), eq(consultations.proAccountId, req.proAccount.id)));
      if (!c) return res.status(404).json({ message: "Consultation introuvable" });
      await deliverConsultationReport(id);
      // Notification propriétaire : rapport envoyé au patient.
      try {
        const pName = Rows(await db.execute(sql`SELECT first_name FROM users WHERE id = ${c.userId}`))[0]?.first_name || "Patient";
        const dName = String(req.proAccount.fullName || "").replace(/^dr\.?\s*/i, "");
        notifyOwner(
          `📄 Rapport envoyé — consultation #${id} (${pName})`,
          `<p>Le rapport de la consultation <strong>#${id}</strong> a été envoyé au patient <strong>${pName}</strong> par Dr ${dName}.</p>`,
          `Rapport envoyé — consultation #${id} (${pName}) par Dr ${dName}`,
        );
      } catch {}
      res.json({ ok: true });
    } catch (err) {
      console.error("[pro/consultations send-report] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // ASSISTANT IA CLINIQUE — raisonne (3 diagnostics différentiels), recherche
  // (Gemini + Google Search grounding) et recadre (détecte les incohérences).
  // N'AFFICHE JAMAIS de diagnostic final : le médecin décide toujours.
  // ═══════════════════════════════════════════════════════════════════════
  app.post("/api/pro/ai-assistant/analyze", requireProAccess, async (req: any, res) => {
    if (!geminiReady()) return res.status(503).json({ message: "Assistant IA indisponible pour le moment." });
    const b = req.body || {};
    const signes = String(b.signesCliniques || b.signesCliNiques || "").slice(0, 2000);
    const diagnostic = String(b.diagnostic || "").slice(0, 500);
    const prescription = String(b.prescription || "").slice(0, 1000);
    const fitzpatrick = String(b.fitzpatrick || "").slice(0, 20);
    const age = b.age ? String(b.age).slice(0, 10) : "";
    const historique = String(b.historiquePatient || "").slice(0, 1000);
    if (!signes && !diagnostic && !prescription) {
      return res.status(400).json({ message: "Renseignez au moins les signes cliniques, le diagnostic ou la prescription." });
    }

    const userPrompt = `Cas clinique (dermatologie africaine) :
- Signes cliniques observés : ${signes || "—"}
- Hypothèse diagnostique du médecin : ${diagnostic || "—"}
- Phototype Fitzpatrick : ${fitzpatrick || "—"}
- Âge : ${age || "—"}
- Prescription envisagée : ${prescription || "—"}
- Historique / antécédents : ${historique || "—"}

Analyse ce cas selon tes règles. Vérifie particulièrement la cohérence entre le diagnostic, la prescription et le phototype.${/dermoscopie/i.test(signes) ? `
Les signes contiennent une DERMOSCOPIE faite par le médecin : classe tes diagnostics différentiels selon leur compatibilité avec les structures dermoscopiques notées, et cite celles qui orientent. Ne décris aucune structure que le médecin n'a pas notée.` : ""}`;

    // Chaîne de secours Gemini (5 modèles, quota propre à chacun), avec puis sans
    // recherche Google : l'assistant ne tombe plus au premier quota atteint.
    let resp: any = null, grounded = false;
    try { const out = await geminiText(CLINICAL_ASSISTANT_SYSTEM, userPrompt, { search: true }); resp = out.response; grounded = out.grounded; }
    catch (e2) {
      console.error("[ai-assistant] error:", (e2 as any)?.message || e2);
      return res.status(500).json({ message: "Analyse IA momentanément indisponible. Réessayez." });
    }

    const txt = (resp?.text?.() || "").trim();
    let parsed: any = {};
    try { const mo = txt.match(/\{[\s\S]*\}/); parsed = mo ? JSON.parse(mo[0]) : {}; } catch {}

    // Source web depuis les métadonnées de grounding.
    let sourceWeb: any = null;
    try {
      const gm = resp?.candidates?.[0]?.groundingMetadata;
      const chunk = (gm?.groundingChunks || []).find((c: any) => c?.web?.uri);
      if (chunk?.web) sourceWeb = { url: chunk.web.uri, titre: chunk.web.title || chunk.web.uri, date: new Date().toISOString().slice(0, 10) };
    } catch {}

    const diffs = Array.isArray(parsed.diagnosticsDifferentiels) ? parsed.diagnosticsDifferentiels.slice(0, 3).map((d: any) => ({
      diagnostic: String(d?.diagnostic || "").slice(0, 200),
      probabilite: String(d?.probabilite || "").slice(0, 30),
      causes: Array.isArray(d?.causes) ? d.causes.map((c: any) => String(c).slice(0, 200)).slice(0, 6) : [],
    })).filter((d: any) => d.diagnostic) : [];

    const c = parsed.contradiction && typeof parsed.contradiction === "object" ? parsed.contradiction : {};
    res.json({
      diagnosticsDifferentiels: diffs,
      sourceWeb,
      groundingUsed: grounded && !!sourceWeb,
      questionClarification: parsed.questionClarification && String(parsed.questionClarification).toLowerCase() !== "null" ? String(parsed.questionClarification).slice(0, 400) : null,
      contradiction: {
        detectee: !!c.detectee,
        explication: c.explication && String(c.explication).toLowerCase() !== "null" ? String(c.explication).slice(0, 400) : null,
        suggestion: c.suggestion && String(c.suggestion).toLowerCase() !== "null" ? String(c.suggestion).slice(0, 400) : null,
      },
    });
  });

  // ─────────────────────────────────────────────
  // Question de suivi du médecin sur SON cas (fil interactif). Même moteur IA
  // que /analyze, mais réponse en texte (suggestion). Strictement scopé au
  // dossier : le contexte du cas + l'historique du fil sont renvoyés au modèle.
  // ─────────────────────────────────────────────
  app.post("/api/pro/ai-assistant/followup", requireProAccess, async (req: any, res) => {
    if (!geminiReady()) return res.status(503).json({ message: "Assistant IA indisponible." });
    const b = req.body || {};
    const question = String(b.question || "").trim().slice(0, 800);
    if (!question) return res.status(400).json({ message: "Question vide." });
    // Contexte de rattachement (fil persistant) — au plus une des deux clés.
    const patientId = b.patientId != null && b.patientId !== "" ? parseInt(String(b.patientId)) : null;
    const consultationId = b.consultationId != null && b.consultationId !== "" ? parseInt(String(b.consultationId)) : null;
    // Isolation stricte : on n'écrit un échange que sur un dossier appartenant à CE médecin.
    if (patientId != null && Number.isFinite(patientId)) {
      const [p] = await db.select().from(patients).where(and(eq(patients.id, patientId), eq(patients.dermatologistId, req.proAccount.id)));
      if (!p) return res.status(403).json({ message: "Dossier non autorisé." });
    }
    if (consultationId != null && Number.isFinite(consultationId)) {
      const [c] = await db.select().from(consultations).where(and(eq(consultations.id, consultationId), eq(consultations.proAccountId, req.proAccount.id)));
      if (!c) return res.status(403).json({ message: "Consultation non autorisée." });
    }
    const signes = String(b.signesCliniques || "").slice(0, 2000);
    const diagnostic = String(b.diagnostic || "").slice(0, 500);
    const prescription = String(b.prescription || "").slice(0, 1000);
    const fitzpatrick = String(b.fitzpatrick || "").slice(0, 20);
    const age = b.age ? String(b.age).slice(0, 10) : "";
    const historique = String(b.historiquePatient || "").slice(0, 1000);
    // Historique du fil (échanges précédents sur CE dossier) — borné.
    const history = Array.isArray(b.history)
      ? b.history.slice(-6).map((m: any) => ({
          role: m?.role === "ai" ? "assistant" : "doctor",
          text: String(m?.text || "").slice(0, 1200),
        })).filter((m: any) => m.text)
      : [];

    const caseBlock = `Cas clinique de CE patient (dermatologie africaine) :
- Signes cliniques observés : ${signes || "—"}
- Hypothèse diagnostique du médecin : ${diagnostic || "—"}
- Phototype Fitzpatrick : ${fitzpatrick || "—"}
- Âge : ${age || "—"}
- Prescription envisagée : ${prescription || "—"}
- Historique / antécédents : ${historique || "—"}`;
    const threadBlock = history.length
      ? "\n\nÉchanges précédents sur ce dossier :\n" + history.map((m: any) => `${m.role === "doctor" ? "Médecin" : "Assistant"} : ${m.text}`).join("\n")
      : "";
    const userPrompt = `${caseBlock}${threadBlock}\n\nQuestion du médecin sur ce cas : ${question}`;

    let resp: any = null;
    try { resp = (await geminiText(CLINICAL_FOLLOWUP_SYSTEM, userPrompt, { search: true })).response; }
    catch (e2) {
      console.error("[ai-followup] error:", (e2 as any)?.message || e2);
      return res.status(500).json({ message: "Réponse IA momentanément indisponible. Réessayez." });
    }
    const answer = (resp?.text?.() || "").trim().slice(0, 2500);
    if (!answer) return res.status(500).json({ message: "Réponse IA vide. Réessayez." });

    // Persistance (trace auditable) — best-effort, ne bloque jamais la réponse.
    // On ne persiste que si un contexte de rattachement valide est fourni.
    if ((patientId != null && Number.isFinite(patientId)) || (consultationId != null && Number.isFinite(consultationId))) {
      try {
        await ensureClinicalAiExchangesTable();
        await db.execute(sql`INSERT INTO clinical_ai_exchanges (doctor_id, patient_id, consultation_id, question, answer)
          VALUES (${req.proAccount.id}, ${Number.isFinite(patientId as any) ? patientId : null}, ${Number.isFinite(consultationId as any) ? consultationId : null}, ${question}, ${answer})`);
      } catch (e) { console.error("[ai-followup persist]", (e as any)?.message || e); }
    }
    res.json({ answer });
  });

  // ─────────────────────────────────────────────
  // GET /api/pro/ai-assistant/thread — recharge le fil IA d'un patient OU d'une
  // consultation. Isolation : filtre doctor_id = médecin courant (un médecin ne
  // voit jamais les échanges d'un autre). Renvoie un fil plat [question, réponse].
  // ─────────────────────────────────────────────
  app.get("/api/pro/ai-assistant/thread", requireProAccess, async (req: any, res) => {
    try {
      const patientId = req.query.patientId ? parseInt(String(req.query.patientId)) : null;
      const consultationId = req.query.consultationId ? parseInt(String(req.query.consultationId)) : null;
      if (!Number.isFinite(patientId as any) && !Number.isFinite(consultationId as any)) return res.json({ thread: [] });
      await ensureClinicalAiExchangesTable();
      // doctor_id = req.proAccount.id garantit l'isolation même si un id étranger est passé.
      const q = Number.isFinite(patientId as any)
        ? sql`SELECT question, answer FROM clinical_ai_exchanges WHERE doctor_id = ${req.proAccount.id} AND patient_id = ${patientId} ORDER BY created_at ASC, id ASC LIMIT 100`
        : sql`SELECT question, answer FROM clinical_ai_exchanges WHERE doctor_id = ${req.proAccount.id} AND consultation_id = ${consultationId} ORDER BY created_at ASC, id ASC LIMIT 100`;
      const raw: any = await db.execute(q);
      const rows = (raw?.rows ?? raw ?? []) as any[];
      const thread: { role: "doctor" | "ai"; text: string }[] = [];
      for (const r of rows) {
        if (r.question) thread.push({ role: "doctor", text: String(r.question) });
        if (r.answer) thread.push({ role: "ai", text: String(r.answer) });
      }
      res.json({ thread });
    } catch (e) {
      console.error("[ai-thread]", (e as any)?.message || e);
      res.json({ thread: [] });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // AFFINAGE DU DIAGNOSTIC — le dermatologue ajoute ses observations cliniques
  // (ce que la photo ne montre pas) ; l'IA révise ses différentiels. Le
  // diagnostic final reste au médecin. Alimente le dataset (ground truth).
  // ═══════════════════════════════════════════════════════════════════════
  const REFINE_SYSTEM = `Tu es un assistant clinique expert en dermatologie africaine (Fitzpatrick IV-VI). Tu as déjà analysé une photo et généré un premier diagnostic. Le dermatologue EXPERT a examiné le patient EN PERSONNE et ajoute des observations que la photo ne pouvait pas révéler.

En tenant compte de ces observations supplémentaires, affine ton analyse :
1. Révise les 3 diagnostics différentiels et ajuste les probabilités.
2. Complète les causes possibles du diagnostic principal.
3. Explique ce que l'apport du médecin CHANGE dans ton raisonnement.
4. Signale toute INCOHÉRENCE entre les observations du médecin (ex. décrit des nodules profonds confluents mais annonce "acné légère" ; ou phototype annoncé incohérent avec les lésions décrites).

Tu ne remplaces JAMAIS le médecin ; le diagnostic final lui appartient.

Réponds UNIQUEMENT par un objet JSON valide, sans texte autour :
{
 "diagnostics": [{"diagnostic": "string", "probabilite": "string (ex: 65%)", "causes": ["string"]}],
 "whatChanged": "string — ce que les observations du médecin ont changé",
 "contradiction": {"detectee": boolean, "explication": "string|null", "suggestion": "string|null"}
}
Donne exactement 3 diagnostics (le 1er = principal avec causes).`;

  app.post("/api/pro/refine-diagnosis", requireProAccess, async (req: any, res) => {
    if (!proGemini) return res.status(503).json({ message: "IA indisponible pour le moment." });
    const b = req.body || {};
    const observations = String(b.observations || "").trim().slice(0, 3000);
    const condition = String(b.condition || "").slice(0, 300);
    if (!observations) return res.status(400).json({ message: "Ajoutez vos observations cliniques." });
    const userPrompt = `Diagnostic IA initial (sur photo) : ${condition || "—"}
Glow Score : ${b.score ?? "—"}/100 · Phototype : ${b.fitzpatrick || "—"} · Âge : ${b.age || "—"}
Contexte patient : ${String(b.patientContext || "—").slice(0, 800)}

OBSERVATIONS CLINIQUES DU DERMATOLOGUE (examen en personne) :
"${observations}"

Affine ton analyse selon tes règles.`;
    const modelId = process.env.GEMINI_MODEL || "gemini-flash-latest";
    let txt = "";
    try {
      const m = proGemini.getGenerativeModel({ model: modelId, systemInstruction: REFINE_SYSTEM });
      const r = await Promise.race([
        m.generateContent({ contents: [{ role: "user", parts: [{ text: userPrompt }] }], generationConfig: { responseMimeType: "application/json", temperature: 0.3, maxOutputTokens: 900 } }),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("Timeout")), 30000)),
      ]);
      txt = ((r as any).response?.text?.() || "").trim();
    } catch (e) {
      console.error("[refine-diagnosis] error:", (e as any)?.message || e);
      return res.status(500).json({ message: "Analyse IA momentanément indisponible. Réessayez." });
    }
    let parsed: any = {};
    try { const mo = txt.match(/\{[\s\S]*\}/); parsed = mo ? JSON.parse(mo[0]) : {}; } catch {}
    const diagnostics = Array.isArray(parsed.diagnostics) ? parsed.diagnostics.slice(0, 3).map((d: any) => ({
      diagnostic: String(d?.diagnostic || "").slice(0, 200),
      probabilite: String(d?.probabilite || "").slice(0, 20),
      causes: Array.isArray(d?.causes) ? d.causes.map((c: any) => String(c).slice(0, 200)).slice(0, 6) : [],
    })).filter((d: any) => d.diagnostic) : [];
    const c = parsed.contradiction && typeof parsed.contradiction === "object" ? parsed.contradiction : {};
    const result = {
      diagnostics,
      whatChanged: parsed.whatChanged ? String(parsed.whatChanged).slice(0, 800) : null,
      contradiction: {
        detectee: !!c.detectee,
        explication: c.explication && String(c.explication).toLowerCase() !== "null" ? String(c.explication).slice(0, 400) : null,
        suggestion: c.suggestion && String(c.suggestion).toLowerCase() !== "null" ? String(c.suggestion).slice(0, 400) : null,
      },
    };
    // Persistance dataset (best-effort) : observations + IA initiale + IA affinée.
    if (b.scanId) {
      try {
        await db.execute(sql`UPDATE scans SET dermato_note = COALESCE(dermato_note,'') || ${(("\n[Observations] " + observations).slice(0, 2000))} WHERE id = ${Number(b.scanId)}`);
      } catch {}
      try {
        await db.execute(sql`UPDATE training_data SET
          annotation = COALESCE(annotation,'{}'::jsonb) || ${JSON.stringify({ dermatoObservations: observations, aiInitialDiagnosis: condition, aiRefinedDiagnosis: result.diagnostics })}::jsonb
          WHERE scan_id = ${Number(b.scanId)}`);
      } catch {}
    }
    res.json(result);
  });

  // POST /api/pro/scans/:id/final-diagnosis — décision finale du dermatologue
  // (valider / corriger + sévérité + notes) → dataset ground truth. Le diagnostic
  // final appartient TOUJOURS au médecin.
  app.post("/api/pro/scans/:id/final-diagnosis", requireProAccess, async (req: any, res) => {
    try {
      const scanId = parseInt(req.params.id, 10);
      const b = req.body || {};
      const [scan] = await db.select().from(scans).where(eq(scans.id, scanId));
      if (!scan) return res.status(404).json({ message: "Analyse introuvable" });
      // Sécurité : le scan a été produit par ce médecin (userId) OU rattaché à un de ses patients.
      let allowed = scan.userId === req.session?.userId;
      if (!allowed && scan.patientId) {
        const [pat] = await db.select().from(patients).where(and(eq(patients.id, scan.patientId), eq(patients.dermatologistId, req.proAccount.id)));
        allowed = !!pat;
      }
      if (!allowed) return res.status(403).json({ message: "Ce scan ne vous appartient pas" });

      const finalDiagnosis = String(b.finalDiagnosis || scan.condition || "").trim().slice(0, 200);
      const severity = ["legere", "moderee", "severe"].includes(String(b.severity)) ? String(b.severity) : null;
      const notes = typeof b.notes === "string" ? b.notes.trim().slice(0, 2000) : null;
      const isCorrection = !!finalDiagnosis && finalDiagnosis.toLowerCase() !== (scan.condition || "").trim().toLowerCase();

      const [updated] = await db.update(scans).set({
        isVerified: true,
        expertCorrectedCondition: isCorrection ? finalDiagnosis : null,
        expertNote: notes || null,
        expertReviewer: req.proAccount.fullName,
        expertReviewedAt: new Date(),
      }).where(eq(scans.id, scanId)).returning();

      // Ground truth dataset (best-effort).
      try {
        await db.execute(sql`UPDATE training_data SET
          derm_validation_status = ${isCorrection ? "corrected" : "validated"},
          final_status = 'validated',
          validated_by = ${`doctor_${req.proAccount.id}`},
          validated_at = NOW(),
          training_weight = ${isCorrection ? 4 : 3},
          severity = COALESCE(${severity}, severity),
          ground_truth = COALESCE(ground_truth,'{}'::jsonb) || ${JSON.stringify({ condition: finalDiagnosis, severity, correctedByDoctor: isCorrection, reviewer: req.proAccount.fullName })}::jsonb
          WHERE scan_id = ${scanId}`);
      } catch (e) { console.warn("[final-diagnosis] dataset:", (e as any)?.message); }

      res.json({ ok: true, isCorrection, finalDiagnosis: updated.expertCorrectedCondition || updated.condition, severity });
    } catch (err) {
      console.error("[final-diagnosis] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // AGENDA — rendez-vous du dermatologue. Classification auto de la priorité,
  // détection de conflits, rappel H-2 (cron). Mobile-first côté client.
  // ═══════════════════════════════════════════════════════════════════════
  async function ensureAppointmentsTable() {
    try {
      await db.execute(sql`CREATE TABLE IF NOT EXISTS appointments (
        id serial PRIMARY KEY,
        dermatologue_id integer,
        patient_id text,
        patient_name varchar(100),
        patient_contact varchar(50),
        appointment_date timestamptz NOT NULL,
        duration_minutes integer DEFAULT 30,
        type varchar(20) DEFAULT 'consultation',
        priority varchar(10) DEFAULT 'normal',
        notes text,
        status varchar(20) DEFAULT 'scheduled',
        reminder_h2_sent boolean DEFAULT false,
        created_at timestamptz DEFAULT now()
      )`);
      // Sécurité par ligne (migration 0018), une fois par démarrage : aucun accès via les clés publiques Supabase.
      await ensureRls("appointments");
      // Email patient (canal de secours si le push ne passe pas) — ajout résilient.
      await db.execute(sql`ALTER TABLE appointments ADD COLUMN IF NOT EXISTS patient_email varchar(120)`).catch(() => {});
    } catch (e) { console.warn("[agenda] create table:", (e as any)?.message); }
  }

  // Classification auto (mots-clés) : urgence / suivi / consultation.
  function classifyAppointment(type: string, notes: string): { type: string; priority: string } {
    const t = `${type || ""} ${notes || ""}`.toLowerCase();
    if (/urgent|urgence|rapide|douleur|infection|saigne|aigu|abc[eè]s/.test(t)) return { type: "urgence", priority: "urgent" };
    if (/suivi|contr[oô]le|suite|revoir|[eé]volution|post-op/.test(t)) return { type: "suivi", priority: "normal" };
    if (type === "urgence") return { type: "urgence", priority: "urgent" };
    if (type === "suivi") return { type: "suivi", priority: "normal" };
    return { type: type || "consultation", priority: "normal" };
  }

  // GET /api/pro/appointments?date=YYYY-MM-DD (jour) OU ?from=..&to=.. (plage)
  app.get("/api/pro/appointments", requireProAccess, async (req: any, res) => {
    try {
      await ensureAppointmentsTable();
      const date = String(req.query.date || "");
      const from = String(req.query.from || "");
      const to = String(req.query.to || "");
      let rows: any[];
      if (from && to) {
        rows = Rows(await db.execute(sql`SELECT * FROM appointments WHERE dermatologue_id = ${req.proAccount.id} AND appointment_date >= ${from} AND appointment_date < ${to} AND status <> 'cancelled' ORDER BY appointment_date ASC`));
      } else if (date) {
        rows = Rows(await db.execute(sql`SELECT * FROM appointments WHERE dermatologue_id = ${req.proAccount.id} AND appointment_date::date = ${date}::date AND status <> 'cancelled' ORDER BY appointment_date ASC`));
      } else {
        rows = Rows(await db.execute(sql`SELECT * FROM appointments WHERE dermatologue_id = ${req.proAccount.id} AND appointment_date >= (CURRENT_DATE - INTERVAL '1 day') AND status <> 'cancelled' ORDER BY appointment_date ASC LIMIT 200`));
      }
      res.json({ appointments: rows });
    } catch (e) { res.json({ appointments: [] }); }
  });

  // POST /api/pro/appointments — créer un RDV (classification auto + conflit).
  app.post("/api/pro/appointments", requireProAccess, async (req: any, res) => {
    try {
      await ensureAppointmentsTable();
      const b = req.body || {};
      const when = new Date(b.appointmentDate);
      if (!b.appointmentDate || isNaN(when.getTime())) return res.status(400).json({ message: "Date/heure invalide" });
      const duration = Math.max(5, Math.min(240, parseInt(String(b.durationMinutes), 10) || 30));
      const cls = classifyAppointment(String(b.type || ""), String(b.notes || ""));
      const name = typeof b.patientName === "string" ? b.patientName.trim().slice(0, 100) : null;
      const contact = typeof b.patientContact === "string" ? b.patientContact.replace(/[^0-9+ ]/g, "").slice(0, 50) : null;
      const email = typeof b.patientEmail === "string" && /.+@.+\..+/.test(b.patientEmail) ? b.patientEmail.trim().slice(0, 120) : null;
      const notes = typeof b.notes === "string" ? b.notes.trim().slice(0, 1000) : null;
      const patientId = typeof b.patientId === "string" ? b.patientId : null;
      // Dossier du cabinet lié au RDV (rappel « compte rendu à envoyer » après la visite).
      let recordId: number | null = null;
      const rid = Number(b.patientRecordId);
      if (Number.isFinite(rid) && rid > 0) {
        const [pt] = await db.select().from(patients).where(and(eq(patients.id, rid), eq(patients.dermatologistId, req.proAccount.id)));
        if (pt) recordId = rid;
      }
      const createdBy = req.isSecretary ? "secretary" : "doctor";

      // Détection de conflit : un RDV chevauchant sur ±30 min (sauf si forceConflict).
      const conflict = Rows(await db.execute(sql`
        SELECT id, patient_name, appointment_date FROM appointments
        WHERE dermatologue_id = ${req.proAccount.id} AND status <> 'cancelled'
          AND appointment_date BETWEEN ${new Date(when.getTime() - 29 * 60000).toISOString()} AND ${new Date(when.getTime() + 29 * 60000).toISOString()}
        LIMIT 1`));
      if (conflict.length && !b.forceConflict) {
        return res.status(409).json({ conflict: true, message: "Un rendez-vous existe déjà à cette heure.", existing: conflict[0] });
      }

      const [row] = Rows(await db.execute(sql`
        INSERT INTO appointments (dermatologue_id, patient_id, patient_name, patient_contact, patient_email, appointment_date, duration_minutes, type, priority, notes, patient_record_id, created_by)
        VALUES (${req.proAccount.id}, ${patientId}, ${name}, ${contact}, ${email}, ${when.toISOString()}, ${duration}, ${cls.type}, ${cls.priority}, ${notes}, ${recordId}, ${createdBy})
        RETURNING *`));
      res.json({ ok: true, appointment: row });
    } catch (e) {
      console.error("[agenda] create:", e);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // PATCH statut (confirmé / fait / annulé) — DELETE = annulation douce.
  app.patch("/api/pro/appointments/:id", requireProAccess, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      const status = ["scheduled", "confirmed", "done", "cancelled"].includes(String(req.body?.status)) ? String(req.body.status) : null;
      if (!status) return res.status(400).json({ message: "Statut invalide" });
      await db.execute(sql`UPDATE appointments SET status = ${status} WHERE id = ${id} AND dermatologue_id = ${req.proAccount.id}`);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ message: "Erreur serveur" }); }
  });

  app.delete("/api/pro/appointments/:id", requireProAccess, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      await db.execute(sql`UPDATE appointments SET status = 'cancelled' WHERE id = ${id} AND dermatologue_id = ${req.proAccount.id}`);
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ message: "Erreur serveur" }); }
  });

  // ═══════════════════════════════════════════════════════════════════════
  // ONBOARDING — état du parcours de découverte du nouveau dermatologue.
  // Non bloquant : toujours un bouton « Passer ». Persisté en base.
  // ═══════════════════════════════════════════════════════════════════════
  async function ensureOnboardingColumns() {
    try {
      await db.execute(sql`ALTER TABLE pro_accounts ADD COLUMN IF NOT EXISTS onboarding_completed boolean DEFAULT false`).catch(() => {});
      await db.execute(sql`ALTER TABLE pro_accounts ADD COLUMN IF NOT EXISTS onboarding_step integer DEFAULT 0`).catch(() => {});
      await db.execute(sql`ALTER TABLE pro_accounts ADD COLUMN IF NOT EXISTS first_login timestamptz`).catch(() => {});
      await db.execute(sql`ALTER TABLE pro_accounts ADD COLUMN IF NOT EXISTS tooltips_seen jsonb DEFAULT '{}'::jsonb`).catch(() => {});
    } catch {}
  }

  app.get("/api/pro/onboarding", requireProAccess, async (req: any, res) => {
    try {
      await ensureOnboardingColumns();
      const row = Rows(await db.execute(sql`SELECT onboarding_completed, onboarding_step, first_login, tooltips_seen FROM pro_accounts WHERE id = ${req.proAccount.id}`))[0] as any;
      // Marque la première connexion (une seule fois).
      if (row && !row.first_login) {
        try { await db.execute(sql`UPDATE pro_accounts SET first_login = NOW() WHERE id = ${req.proAccount.id}`); } catch {}
      }
      const ts = row?.tooltips_seen ? (typeof row.tooltips_seen === "string" ? JSON.parse(row.tooltips_seen) : row.tooltips_seen) : {};
      res.json({
        completed: row?.onboarding_completed === true,
        step: row?.onboarding_step || 0,
        firstLogin: !row?.first_login, // true = c'est sa toute première fois
        tooltipsSeen: ts || {},
      });
    } catch (e) { res.json({ completed: true, step: 0, firstLogin: false, tooltipsSeen: {} }); }
  });

  app.post("/api/pro/onboarding", requireProAccess, async (req: any, res) => {
    try {
      await ensureOnboardingColumns();
      const b = req.body || {};
      if (b.completed === true) await db.execute(sql`UPDATE pro_accounts SET onboarding_completed = true WHERE id = ${req.proAccount.id}`);
      if (typeof b.step === "number") await db.execute(sql`UPDATE pro_accounts SET onboarding_step = ${Math.max(0, Math.min(20, b.step | 0))} WHERE id = ${req.proAccount.id}`);
      // Marque un tooltip contextuel comme vu (une seule fois).
      if (typeof b.tooltipSeen === "string" && b.tooltipSeen) {
        try { await db.execute(sql`UPDATE pro_accounts SET tooltips_seen = COALESCE(tooltips_seen,'{}'::jsonb) || ${JSON.stringify({ [b.tooltipSeen]: true })}::jsonb WHERE id = ${req.proAccount.id}`); } catch {}
      }
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ message: "Erreur serveur" }); }
  });

  // GET /api/pro/referral — code de parrainage du dermatologue + nombre d'invités.
  app.get("/api/pro/referral", requireProAccess, async (req: any, res) => {
    try {
      let count = 0;
      try {
        await db.execute(sql`ALTER TABLE pro_accounts ADD COLUMN IF NOT EXISTS referred_by integer`).catch(() => {});
        count = Number(Rows(await db.execute(sql`SELECT COUNT(*)::int AS n FROM pro_accounts WHERE referred_by = ${req.proAccount.id}`))[0]?.n || 0);
      } catch {}
      res.json({ code: req.proAccount.id, count });
    } catch (e) { res.json({ code: req.proAccount?.id || null, count: 0 }); }
  });

  // GET /api/pro/profile — profil public actuel du dermatologue connecté.
  app.get("/api/pro/profile", requireProAccess, async (req: any, res) => {
    try {
      const id = req.proAccount.id;
      const r = Rows(await db.execute(sql`
        SELECT slug, full_name, city, bio, specialties, photo_url, whatsapp_number, phone,
               COALESCE(public_profile_enabled,true) AS public_enabled,
               COALESCE(b2c_available,false) AS b2c_available,
               COALESCE(consult_price_fcfa,4800) AS price,
               COALESCE(is_certified,false) AS is_certified, certified_at, profile_completed_at
        FROM pro_accounts WHERE id = ${id}`))[0] as any;
      res.json({ profile: {
        slug: r?.slug || null, fullName: r?.full_name || null, city: r?.city || null,
        bio: r?.bio || "", specialties: Array.isArray(r?.specialties) ? r.specialties : [],
        photoUrl: r?.photo_url || null, whatsapp: r?.whatsapp_number || r?.phone || "",
        publicProfileEnabled: r?.public_enabled === true, b2cAvailable: r?.b2c_available === true,
        price: Number(r?.price) || 4800, certified: r?.is_certified === true,
        certifiedAt: r?.certified_at || null, profileCompletedAt: r?.profile_completed_at || null,
      } });
    } catch (err) {
      console.error("[pro/profile get] error:", err);
      res.json({ profile: null });
    }
  });

  // POST /api/pro/profile/update — profil public : bio, spécialités, photo, dispo.
  app.post("/api/pro/profile/update", requireProAccess, async (req: any, res) => {
    try {
      const id = req.proAccount.id;
      const b = req.body || {};
      const bio = typeof b.bio === "string" ? b.bio.slice(0, 200) : undefined;
      const specialties = Array.isArray(b.specialties) ? b.specialties.slice(0, 20).map((s: any) => String(s).slice(0, 30)) : undefined;
      const photoUrl = typeof b.photoUrl === "string" ? b.photoUrl.slice(0, 500) : undefined;
      const whatsapp = typeof b.whatsapp === "string" ? b.whatsapp.replace(/[^0-9+]/g, "").slice(0, 20) : undefined;
      const publicEnabled = typeof b.publicProfileEnabled === "boolean" ? b.publicProfileEnabled : undefined;

      // Génère un slug unique si absent (dr-nom-prenom, suffixe -N si pris).
      const cur = Rows(await db.execute(sql`SELECT slug, full_name FROM pro_accounts WHERE id = ${id}`));
      if (!cur[0]?.slug && cur[0]?.full_name) {
        const base = "dr-" + String(cur[0].full_name).toLowerCase()
          .normalize("NFD").replace(/[̀-ͯ]/g, "")
          .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 90);
        let slug = base, n = 1;
        while (Rows(await db.execute(sql`SELECT 1 FROM pro_accounts WHERE slug = ${slug} AND id <> ${id}`)).length) { slug = `${base}-${++n}`; }
        await db.execute(sql`UPDATE pro_accounts SET slug = ${slug} WHERE id = ${id}`);
      }

      // Mises à jour ciblées, chacune ISOLÉE : un champ en échec ne doit jamais
      // faire échouer tout l'enregistrement. On journalise le champ fautif et on
      // renvoie la liste des échecs éventuels (diagnostic + résilience).
      const failures: string[] = [];
      const run = async (field: string, fn: () => Promise<any>) => {
        try { await fn(); } catch (e) { failures.push(field); console.error(`[profile/update] champ '${field}' KO:`, (e as any)?.message || e); }
      };

      if (bio !== undefined) await run("bio", () => db.execute(sql`UPDATE pro_accounts SET bio = ${bio} WHERE id = ${id}`));
      if (specialties !== undefined) {
        // node-postgres : on sérialise nous-mêmes le littéral tableau Postgres et on
        // caste en text[], pour éviter toute ambiguïté de binding d'un tableau JS
        // (cause probable des échecs d'enregistrement du profil).
        const pgArr = `{${specialties.map((s: string) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")}}`;
        await run("specialties", () => db.execute(sql`UPDATE pro_accounts SET specialties = ${pgArr}::text[] WHERE id = ${id}`));
      }
      if (photoUrl !== undefined) await run("photo", () => db.execute(sql`UPDATE pro_accounts SET photo_url = ${photoUrl} WHERE id = ${id}`));
      if (whatsapp !== undefined) await run("whatsapp", () => db.execute(sql`UPDATE pro_accounts SET whatsapp_number = ${whatsapp} WHERE id = ${id}`));
      if (publicEnabled !== undefined) await run("public", () => db.execute(sql`UPDATE pro_accounts SET public_profile_enabled = ${publicEnabled} WHERE id = ${id}`));
      if (typeof b.b2cAvailable === "boolean") {
        await run("b2c", () => db.execute(sql`UPDATE pro_accounts SET b2c_available = ${b.b2cAvailable} WHERE id = ${id}`));
        // Activation « consultable en B2C » → consultation fantôme de démonstration.
        if (b.b2cAvailable === true) {
          try {
            const demoId = await ensureDemoConsultation(id);
            if (demoId) {
              const uid = req.proAccount?.userId;
              if (uid) {
                try { emitToUser(uid, "consultation:opened", { consultationId: demoId }); } catch {}
                try {
                  const du = Rows(await db.execute(sql`SELECT email, name FROM users WHERE id = ${uid}`))[0] as any;
                  if (du?.email) {
                    const { sendEmail } = await import("./email");
                    const base = (process.env.PUBLIC_BASE_URL || "https://glow-scan.com").replace(/\/$/, "");
                    sendEmail(du.email, "🎯 Testez votre premier flux de consultation",
                      `<p>Bonjour ${du.name || ""},</p><p>Une <strong>consultation de démonstration</strong> vous attend : un dossier patient complet (Aminata · 24 ans · Douala · Acné modérée · Score 52). Testez tout le flux — lire, valider, prescrire, clôturer — avant votre premier vrai patient.</p><p><a href="${base}/derm/consultations?c=${demoId}">Ouvrir la démo →</a></p>`,
                      `Testez votre premier flux : ${base}/derm/consultations?c=${demoId}`).catch(() => {});
                  }
                } catch {}
              }
            }
          } catch (e) { console.warn("[demo] trigger:", (e as any)?.message); }
        }
      }
      if (b.consultPriceFcfa !== undefined) {
        const price = Math.max(500, Math.min(50000, parseInt(String(b.consultPriceFcfa), 10) || 4800));
        await run("price", () => db.execute(sql`UPDATE pro_accounts SET consult_price_fcfa = ${price} WHERE id = ${id}`));
      }

      // Profil complété (photo + bio + ≥1 spécialité) → horodatage (critère certif).
      try {
        const p = Rows(await db.execute(sql`SELECT photo_url, bio, specialties, profile_completed_at FROM pro_accounts WHERE id = ${id}`))[0] as any;
        const complete = !!(p?.photo_url && p?.bio && Array.isArray(p?.specialties) && p.specialties.length > 0);
        if (complete && !p.profile_completed_at) await db.execute(sql`UPDATE pro_accounts SET profile_completed_at = NOW() WHERE id = ${id}`);
      } catch {}

      let out: any = null;
      try {
        out = Rows(await db.execute(sql`SELECT slug, bio, specialties, photo_url, whatsapp_number, COALESCE(public_profile_enabled,true) AS enabled, COALESCE(is_certified,false) AS certified FROM pro_accounts WHERE id = ${id}`))[0];
      } catch (e) { console.error("[profile/update] relecture finale KO:", (e as any)?.message || e); }
      if (failures.length) console.error(`[profile/update] champs en échec pour id=${id}: ${failures.join(", ")}`);
      // On répond 200 tant qu'on a pu traiter la requête : les champs valides sont
      // enregistrés, et failedFields signale les éventuels champs à corriger.
      res.json({ ok: true, profile: out, failedFields: failures });
    } catch (err) {
      console.error("[pro/profile/update] error:", err);
      res.status(500).json({ message: "Erreur serveur (migration profil appliquée ?)" });
    }
  });

  // ───────────────────────────────────────────
  // GET /api/pro/partners-count — nombre de dermatologues (public, pour la landing)
  // ───────────────────────────────────────────
  app.get("/api/pro/partners-count", async (_req: any, res) => {
    try {
      const rows = await db.select({ id: proAccounts.id }).from(proAccounts);
      res.json({ count: rows.length });
    } catch (err) {
      console.error("[pro/partners-count] error:", err);
      res.json({ count: 0 });
    }
  });

  // ───────────────────────────────────────────
  // GET /api/pro/stats — KPIs cabinet
  // ───────────────────────────────────────────
  app.get("/api/pro/stats", requireActivePro, async (req: any, res) => {
    try {
      const dermatoId = req.proAccount.id;

      const allPatients = await db.select().from(patients).where(eq(patients.dermatologistId, dermatoId));
      const patientIds = allPatients.map(p => p.id);

      let allScans: typeof scans.$inferSelect[] = [];
      if (patientIds.length > 0) {
        allScans = await db.select().from(scans).where(
          sql`${scans.patientId} = ANY(${sql.raw(`ARRAY[${patientIds.join(",")}]::int[]`)})`
        );
      }

      // Top conditions
      const condCount: Record<string, number> = {};
      const productCount: Record<string, number> = {};
      let totalScore = 0; let scoreCount = 0;
      for (const s of allScans) {
        const cond = s.expertCorrectedCondition || s.condition || "Inconnu";
        condCount[cond] = (condCount[cond] || 0) + 1;
        // score = 0 est la valeur par défaut de la colonne (pas de score) : exclu de la moyenne.
        if (typeof s.score === "number" && s.score > 0) { totalScore += s.score; scoreCount++; }
        const recs = s.recommendations as any;
        if (recs?.products && Array.isArray(recs.products)) {
          for (const p of recs.products) {
            const name = String(p).split("(")[0].trim().substring(0, 60);
            if (name) productCount[name] = (productCount[name] || 0) + 1;
          }
        }
      }
      const topConditions = Object.entries(condCount).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count }));
      const topProducts = Object.entries(productCount).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count }));

      // Consultations par mois (12 derniers mois)
      const monthly: Record<string, number> = {};
      for (const s of allScans) {
        if (!s.createdAt) continue;
        const k = s.createdAt.toISOString().slice(0, 7); // YYYY-MM
        monthly[k] = (monthly[k] || 0) + 1;
      }
      const monthlyArr = Object.entries(monthly).sort().slice(-12).map(([month, count]) => ({ month, count }));

      // Répartition par phototype (Fitzpatrick IV/V/VI) — extrait du skinType.
      const phototype: Record<string, number> = { IV: 0, V: 0, VI: 0, Autre: 0 };
      for (const s of allScans) {
        // Priorité au phototype saisi par le médecin à l'examen, sinon le texte skinType.
        const ex = String(((s.clinicalContext as any)?.examen?.phototype) || "").toUpperCase();
        if (ex === "IV" || ex === "V" || ex === "VI") { phototype[ex]++; continue; }
        const t = String((s as any).skinType || "").toLowerCase();
        if (/\bvi\b|phototype\s*6|type\s*vi/.test(t)) phototype.VI++;
        else if (/\biv\b|phototype\s*4|type\s*iv/.test(t)) phototype.IV++;
        else if (/\bv\b|phototype\s*5|type\s*v/.test(t)) phototype.V++;
        else phototype.Autre++;
      }
      const phototypeDist = Object.entries(phototype).filter(([, n]) => n > 0).map(([name, count]) => ({ name, count }));

      // Consultations en ligne : nb + revenus (payout dermato) par mois. Résilient.
      // Part du médecin = 80 % (shared/splits.ts), consultations payées et non remboursées.
      let onlineConsultations = 0, onlineRevenue = 0;
      let onlineRevenueMonthly: { month: string; revenue: number }[] = [];
      let onlineQuarter: { current: number; previous: number } = { current: 0, previous: 0 };
      try {
        const rows = Rows(await db.execute(sql`
          SELECT price_fcfa, COALESCE(paid_at, created_at) AS at FROM consultations
          WHERE pro_account_id = ${dermatoId} AND payment_status = 'paid' AND refunded_at IS NULL`));
        const byMonth: Record<string, number> = {};
        const q0 = Date.now() - 91 * 86400000, q1 = Date.now() - 182 * 86400000;
        for (const r of rows as any[]) {
          const share = splitConsultation(Number(r.price_fcfa) || 0).pro;
          const at = new Date(r.at);
          const k = at.toISOString().slice(0, 7);
          byMonth[k] = (byMonth[k] || 0) + share;
          onlineConsultations++; onlineRevenue += share;
          if (+at >= q0) onlineQuarter.current++; else if (+at >= q1) onlineQuarter.previous++;
        }
        onlineRevenueMonthly = Object.entries(byMonth).sort().map(([month, revenue]) => ({ month, revenue }));
      } catch (e) { console.warn("[pro/stats] consultations en ligne :", (e as any)?.message); }

      res.json({
        totalPatients: allPatients.length,
        totalScans: allScans.length,
        avgGlowScore: scoreCount ? Math.round(totalScore / scoreCount) : 0,
        topConditions,
        topProducts,
        monthly: monthlyArr,
        phototypeDist,
        onlineConsultations,
        onlineRevenue,
        onlineRevenueMonthly,
        onlineQuarter,
        // Schéma de statut unifié : priority/monitoring/stable/resolved.
        // On mappe l'ancien schéma (red/yellow/green) pour rétro-compat.
        statusBreakdown: (() => {
          const norm = (s: string | null | undefined) =>
            s === "red" ? "priority" : s === "yellow" ? "monitoring" : s === "green" ? "stable" : (s || "stable");
          const counts = { priority: 0, monitoring: 0, stable: 0, resolved: 0 } as Record<string, number>;
          for (const p of allPatients) {
            const m = norm(p.status);
            if (m in counts) counts[m] += 1;
          }
          return counts;
        })(),
      });
    } catch (err) {
      console.error("[pro/stats] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // GET /api/pro/patients/:id/pdf — rapport HTML imprimable (PDF via Ctrl+P)
  // ───────────────────────────────────────────
  app.get("/api/pro/patients/:id/pdf", requireActivePro, async (req: any, res) => {
    try {
      const id = parseInt(req.params.id);
      const [p] = await db.select().from(patients)
        .where(and(eq(patients.id, id), eq(patients.dermatologistId, req.proAccount.id)));
      if (!p) return res.status(404).send("Patient introuvable");
      const patientScans = await db.select().from(scans).where(eq(scans.patientId, id)).orderBy(desc(scans.createdAt));

      const dermato = req.proAccount;
      const today = new Date().toLocaleDateString("fr-FR");

      const html = `<!DOCTYPE html><html lang="fr"><head>
<meta charset="utf-8"><title>Dossier ${p.firstName} ${p.lastName}</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; color: #1a1a1a; max-width: 900px; margin: 24px auto; padding: 24px; }
  h1 { color: #be185d; border-bottom: 3px solid #ec4899; padding-bottom: 8px; }
  h2 { color: #be185d; margin-top: 32px; border-left: 4px solid #ec4899; padding-left: 12px; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; }
  .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: bold; }
  .badge-red { background: #fee2e2; color: #b91c1c; }
  .badge-yellow { background: #fef3c7; color: #92400e; }
  .badge-green { background: #d1fae5; color: #065f46; }
  .scan { border: 1px solid #e5e7eb; border-radius: 12px; padding: 16px; margin: 12px 0; page-break-inside: avoid; }
  .scan-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
  .meta { color: #6b7280; font-size: 12px; }
  .label { font-size: 11px; text-transform: uppercase; color: #9ca3af; font-weight: bold; letter-spacing: 0.05em; }
  .footer { margin-top: 48px; padding-top: 16px; border-top: 1px solid #e5e7eb; color: #6b7280; font-size: 12px; text-align: center; }
  .print-btn { background: #ec4899; color: white; border: none; padding: 12px 24px; border-radius: 12px; font-weight: bold; cursor: pointer; }
  @media print { .print-btn { display: none; } }
</style></head>
<body>
<button class="print-btn" onclick="window.print()">📄 Imprimer / Sauver en PDF</button>
<div class="header">
  <div>
    <h1>Dossier médical — ${p.firstName} ${p.lastName}</h1>
    <p class="meta">${p.age ? `${p.age} ans · ` : ""}${p.sex || ""}${p.whatsappNumber ? ` · WhatsApp : ${p.whatsappNumber}` : ""}</p>
  </div>
  <div style="text-align: right;">
    <p><strong>${dermato.fullName}</strong></p>
    ${dermato.cabinetName ? `<p class="meta">${dermato.cabinetName}</p>` : ""}
    ${dermato.city ? `<p class="meta">${dermato.city}</p>` : ""}
    <p class="meta">Édité le ${today}</p>
  </div>
</div>
<p>Statut : <span class="badge badge-${p.status || "green"}">${p.status === "red" ? "🔴 Cas urgent" : p.status === "yellow" ? "🟡 À surveiller" : "🟢 Évolution positive"}</span></p>
<h2>Historique des analyses (${patientScans.length})</h2>
${patientScans.map(s => `
  <div class="scan">
    <div class="scan-header">
      <div><strong>${s.condition || "Sans diagnostic"}</strong></div>
      <div class="meta">${s.createdAt ? new Date(s.createdAt).toLocaleDateString("fr-FR") : ""} · GS-${String(s.id).padStart(4, "0")}</div>
    </div>
    <p><span class="label">Glow Score</span> &nbsp; <strong>${s.score || 0}/100</strong> &nbsp; — &nbsp; <span class="label">Zone</span> ${s.area}</p>
    ${s.expertCorrectedCondition ? `<p><span class="label">Correction dermato</span> &nbsp; ${s.expertCorrectedCondition}</p>` : ""}
    ${s.analysis ? `<p><span class="label">Analyse</span><br>${s.analysis}</p>` : ""}
    ${s.dermatoNote ? `<p><span class="label">Note du dermato</span><br><em>${s.dermatoNote}</em></p>` : ""}
    ${s.expertNote ? `<p><span class="label">Note de validation</span><br><em>${s.expertNote}</em></p>` : ""}
    ${s.isVerified ? `<p><span class="badge badge-green">✓ Validé pour le dataset GlowScan</span></p>` : ""}
  </div>
`).join("")}
${patientScans.length === 0 ? '<p class="meta">Aucune analyse enregistrée.</p>' : ""}
<div class="footer">
  Document généré par GlowScan DERM — ${dermato.fullName}<br>
  Confidentiel · Document médical
</div>
<script>setTimeout(() => window.print(), 600);</script>
</body></html>`;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(html);
    } catch (err) {
      console.error("[pro/pdf] error:", err);
      res.status(500).send("Erreur serveur");
    }
  });

  // ───────────────────────────────────────────
  // POST /api/pro/subscribe — demande de paiement abonnement Pro 10k FCFA
  // (réutilise premiumRequests avec method=mtn_momo / orange_money)
  // ───────────────────────────────────────────
  app.post("/api/pro/subscribe", requirePro, async (req: any, res) => {
    try {
      const { method, phone, plan } = req.body;
      if (!method || !phone) return res.status(400).json({ message: "Méthode et téléphone requis" });
      const userId = req.session.userId;

      // Formule : mensuel (10k) ou annuel (100k, 2 mois offerts). Défaut : mensuel.
      const isAnnual = plan === "annual" || plan === "annuel" || plan === "yearly";
      const amount = isAnnual ? PRO_PRICE_FCFA * 10 : PRO_PRICE_FCFA;
      const planLabel = isAnnual ? "Annuel 12 mois" : "Mensuel";

      const note = `GlowScan DERM — Abonnement dermato ${planLabel} (${amount} FCFA)`;
      const [existing] = await db.select().from(premiumRequests)
        .where(and(eq(premiumRequests.userId, userId), eq(premiumRequests.status, "pending")))
        .limit(1);
      // Une demande déjà en attente : on la met à jour avec le nouveau choix (formule,
      // opérateur, numéro) et on renvoie AUSSI le lien WhatsApp. Avant, aucun lien
      // n'était renvoyé : « Envoyer sur WhatsApp » n'ouvrait rien et rien ne partait.
      let request: any;
      if (existing) {
        [request] = await db.update(premiumRequests)
          .set({ method, phone, amount, note })
          .where(eq(premiumRequests.id, existing.id))
          .returning();
      } else {
        const ref = "PRO-" + Math.random().toString(36).substring(2, 8).toUpperCase();
        [request] = await db.insert(premiumRequests).values({
          userId, reference: ref, method, phone, amount, status: "pending", note,
        }).returning();
      }
      const ref = request.reference;

      const msg = encodeURIComponent(
        `Abonnement GlowScan Derm — paiement effectué\n\n` +
        `Dermatologue : ${req.proAccount.fullName}\n` +
        `Numéro qui a payé : ${phone}\n` +
        `Opérateur : ${method === "mtn_momo" ? "MTN Mobile Money" : "Orange Money"}\n` +
        `Formule : ${planLabel}\n` +
        `Montant : ${amount.toLocaleString("fr-FR")} FCFA\n` +
        `Référence : ${ref}\n\n` +
        `Capture du SMS de confirmation jointe.`
      );
      const ownerWaUrl = `https://wa.me/${OWNER_WHATSAPP}?text=${msg}`;
      res.json({ success: true, request, ownerWaUrl, alreadyPending: !!existing });
    } catch (err) {
      console.error("[pro/subscribe] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // POST /api/pro/questionnaire/generate
  // Génère un questionnaire d'anamnèse oui/non/NSP via IA
  // selon la condition pré-détectée. Cache 24h par condition.
  // Body: { condition: string, area?: string, patientAge?: number, patientSex?: string }
  // ───────────────────────────────────────────
  app.post("/api/pro/questionnaire/generate", requireActivePro, async (req: any, res) => {
    try {
      const schema = z.object({
        condition: z.string().min(1).max(200),
        area: z.string().optional().default("face"),
        patientAge: z.number().nullable().optional(),
        patientSex: z.string().nullable().optional(),
      });
      const { condition, area, patientAge, patientSex } = schema.parse(req.body);

      const key = cacheKey(condition, area || "face");
      const cached = questionnaireCache.get(key);
      if (cached && cached.expiresAt > Date.now()) {
        return res.json({ items: cached.items, cached: true });
      }

      const ageStr = patientAge ? `${patientAge} ans` : "âge non précisé";
      const sexStr = patientSex && patientSex !== "—" ? patientSex : "non précisé";

      const prompt = `Tu es dermatologue clinicien spécialisé peaux noires/mélanisées (Cameroun, Afrique centrale).
Ton patient (${ageStr}, sexe ${sexStr}) présente : "${condition}" sur la zone ${area}.
Génère 7 questions d'anamnèse OUI/NON/NSP que je dois poser au patient pour préciser le diagnostic et adapter le traitement.

Couvre OBLIGATOIREMENT ces axes (1 question par axe quand pertinent) :
1. Antécédents personnels de la même affection (eczéma, acné, mélasma, etc.)
2. Médicaments en cours (corticoïdes, contraceptifs, antibiotiques, traitement éclaircissant)
3. Allergies connues (cosmétiques, pollens, alimentaires)
4. Durée d'évolution (récent < 1 mois OU chronique > 3 mois)
5. Usage actuel de corticoïdes locaux ou de produits éclaircissants (hydroquinone, savons)
6. Antécédents familiaux (parent au 1er degré avec même affection)
7. Facteurs aggravants identifiés (soleil, stress, règles, alimentation, sueur, traction capillaire)

Format JSON strict :
{ "items": [
  { "id": "atcd_perso", "label": "Avez-vous déjà eu cette affection par le passé ?", "axis": "antécédents" },
  ...
] }

Règles :
- Questions courtes (max 12 mots), formulées au patient (vouvoiement).
- 0 question à choix multiples, 0 texte libre — UNIQUEMENT oui/non/NSP côté UI.
- Vocabulaire français accessible, évite le jargon.
- Adapte aux pratiques locales (savons éclaircissants, défrisage, tresses serrées).
- Retourne exactement 7 items.`;

      let items: any[] = [];
      try {
        let raw = "{}";
        if (PRO_USE_GEMINI && proGemini) {
          const m = proGemini.getGenerativeModel({ model: PRO_AI_MODEL });
          const gemResult = await Promise.race([
            m.generateContent({
              contents: [{ role: "user", parts: [{ text: prompt }] }],
              generationConfig: {
                responseMimeType: "application/json",
                maxOutputTokens: 700,
                temperature: 0.3,
              },
            }),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Timeout")), 20000)),
          ]);
          raw = gemResult.response.text() || "{}";
        } else if (proOpenai) {
          const completion = await proOpenai.chat.completions.create({
            model: PRO_AI_MODEL,
            messages: [{ role: "user", content: prompt }],
            response_format: { type: "json_object" },
            temperature: 0.3,
            max_tokens: 700,
          });
          raw = completion.choices[0]?.message?.content || "{}";
        }
        const parsed = JSON.parse(raw);
        items = Array.isArray(parsed.items) ? parsed.items : [];
      } catch (err: any) {
        console.warn("[pro/questionnaire] IA indisponible, fallback générique:", err?.message);
      }

      // Fallback si l'IA n'a rien renvoyé d'exploitable
      if (items.length < 5) {
        items = [
          { id: "atcd_perso", label: "Avez-vous déjà eu cette affection par le passé ?", axis: "antécédents" },
          { id: "meds", label: "Prenez-vous actuellement un traitement médical ?", axis: "médicaments" },
          { id: "allergies", label: "Avez-vous des allergies cutanées connues ?", axis: "allergies" },
          { id: "duree", label: "Cette affection date-t-elle de plus de 3 mois ?", axis: "durée" },
          { id: "cortico", label: "Utilisez-vous une crème à base de corticoïdes ?", axis: "corticoïdes" },
          { id: "atcd_familial", label: "Un parent proche a-t-il la même affection ?", axis: "famille" },
          { id: "aggravation", label: "Y a-t-il un facteur déclenchant (soleil, stress, règles) ?", axis: "facteurs aggravants" },
        ];
      }

      // Normaliser
      items = items.slice(0, 8).map((it: any, i: number) => ({
        id: String(it.id || `q${i + 1}`),
        label: String(it.label || it.question || `Question ${i + 1}`),
        axis: String(it.axis || "général"),
      }));

      questionnaireCache.set(key, { items, expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
      res.json({ items, cached: false });
    } catch (err: any) {
      if (err?.issues) return res.status(400).json({ message: "Paramètres invalides" });
      console.error("[pro/questionnaire/generate] error:", err);
      res.status(500).json({ message: "Erreur génération questionnaire" });
    }
  });

  // ───────────────────────────────────────────────────────────────────────
  // POST /api/pro/pdf-upload
  // Reçoit un PDF en base64, le stocke en mémoire 24h, retourne une URL publique.
  // Body : { pdfBase64: string, filename?: string }
  // ───────────────────────────────────────────────────────────────────────
  app.post("/api/pro/pdf-upload", requirePro, async (req: any, res) => {
    try {
      const { pdfBase64, filename } = req.body as { pdfBase64?: string; filename?: string };
      if (!pdfBase64) return res.status(400).json({ message: "pdfBase64 requis" });

      // Décoder le base64 (supporte "data:application/pdf;base64,..." ou base64 brut)
      const raw = pdfBase64.replace(/^data:[^;]+;base64,/, "");
      const buffer = Buffer.from(raw, "base64");
      if (buffer.length > 10 * 1024 * 1024) {
        return res.status(413).json({ message: "PDF trop volumineux (max 10 Mo)" });
      }

      const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
      tempPdfs.set(id, {
        data: buffer,
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        filename: (filename || "rapport-glowscan.pdf").replace(/[^a-zA-Z0-9._-]/g, "_"),
      });

      res.json({ url: `/api/pro/pdf-temp/${id}` });
    } catch (err) {
      console.error("[pro/pdf-upload] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────────────────────────────────
  // GET /api/pro/pdf-temp/:id  — route publique (UUID = secret)
  // Sert le PDF stocké en mémoire. Expire après 24h.
  // ───────────────────────────────────────────────────────────────────────
  app.get("/api/pro/pdf-temp/:id", (req: any, res) => {
    const entry = tempPdfs.get(req.params.id);
    if (!entry || entry.expiresAt < Date.now()) {
      tempPdfs.delete(req.params.id);
      return res.status(404).json({ message: "PDF non trouvé ou expiré" });
    }
    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", `inline; filename="${entry.filename}"`);
    res.set("Cache-Control", "no-store");
    res.send(entry.data);
  });

  // Generate QR code for scan results (patient portal)
  app.get("/api/pro/scans/:id/qrcode", async (req: any, res) => {
    try {
      const scanId = parseInt(req.params.id);
      const patientId = req.query.patientId || "scan";

      // QR code content: link to patient results portal
      const qrUrl = `https://glow-scan.com/patient/${patientId}/results/${scanId}`;

      // Generate QR code as SVG
      const svgString = await QRCode.toString(qrUrl, {
        type: "image/svg+xml",
        width: 200,
        margin: 2,
        color: {
          dark: "#7c3aed",
          light: "#f9f7ff",
        },
      });

      res.set("Content-Type", "image/svg+xml");
      res.send(svgString);
    } catch (err) {
      console.error("❌ QR code generation failed:", err);
      res.status(500).json({ message: "Failed to generate QR code" });
    }
  });

  // Clinical Override: save doctor's correction to AI diagnosis
  app.post("/api/pro/scans/:id/override", requireActivePro, async (req: any, res) => {
    try {
      const scanId = parseInt(req.params.id);
      const { overrideMode, condition, score, explanation } = req.body;

      const [scan] = await db
        .select()
        .from(scans)
        .where(eq(scans.id, scanId));

      if (!scan) {
        return res.status(404).json({ message: "Scan non trouvé" });
      }

      // Verify ownership
      const isOwn =
        (scan.userId && scan.userId === req.session.userId) ||
        (!scan.userId && scan.sessionId === req.session.id);
      if (!isOwn) {
        return res.status(403).json({ message: "Ce scan ne vous appartient pas" });
      }

      // Update scan with override
      if (overrideMode !== "none") {
        await db
          .update(scans)
          .set({
            expertCorrectedCondition: condition,
            expertNote: explanation,
            expertReviewer: req.session.userEmail || "Unknown",
            expertReviewedAt: new Date(),
            // Update score if override
            score: score || scan.score,
          })
          .where(eq(scans.id, scanId));

        // Emit WebSocket event
        const { emitToPatient, emitToScan } = await import("./ws");
        if (scan.patientId) {
          emitToPatient(scan.patientId, "scan:override-applied", {
            scanId,
            condition,
            score,
            explanation,
          });
        }
        emitToScan(scanId, "scan:override-applied", { condition, score });
      }

      res.json({
        success: true,
        message: "Override sauvegardé",
        scanId,
      });
    } catch (err) {
      console.error("❌ Override save failed:", err);
      res.status(500).json({ message: "Erreur lors de la sauvegarde" });
    }
  });

  // ───────────────────────────────────────────
  // POST /api/secretary/login — Connexion secrétaire
  // ───────────────────────────────────────────
  app.post("/api/secretary/login", async (req: any, res) => {
    try {
      const schema = z.object({
        email: z.string().email(),
        password: z.string().min(6),
      });
      const data = schema.parse(req.body);
      const emailLower = data.email.toLowerCase().trim();

      // Chercher le compte secrétaire
      const [secretary] = await db.select().from(secretaryAccounts)
        .where(eq(secretaryAccounts.email, emailLower));
      if (!secretary) {
        return res.status(401).json({ message: "Email ou mot de passe incorrect" });
      }

      // Vérifier le mot de passe
      const [user] = await db.select().from(users)
        .where(eq(users.id, secretary.userId));
      if (!user || !user.passwordHash || !(await bcrypt.compare(data.password, user.passwordHash))) {
        return res.status(401).json({ message: "Email ou mot de passe incorrect" });
      }

      // Vérifier que l'utilisateur est bien marqué comme secretary
      if (user.role !== "secretary") {
        return res.status(403).json({ message: "Compte non autorisé" });
      }

      // Login session
      req.session.userId = user.id; touchLastLogin(user.id);
      req.session.save((err: any) => {
        if (err) {
          console.error("[secretary/login] session save:", err);
          return res.status(500).json({ message: "Erreur connexion" });
        }
        console.log(`[secretary] ✅ Login secrétaire ${secretary.fullName} (${emailLower})`);
        res.json({
          success: true,
          user: {
            id: user.id,
            email: user.email,
            firstName: user.firstName,
            role: user.role,
            secretaryName: secretary.fullName,
          },
        });
      });
    } catch (err: any) {
      if (err?.issues) return res.status(400).json({ message: "Données invalides" });
      console.error("[secretary/login] error:", err);
      res.status(500).json({ message: "Erreur serveur" });
    }
  });

  // ───────────────────────────────────────────
  // POST /api/pro/secretaries — Créer un accès secrétaire
  // ───────────────────────────────────────────
  app.post("/api/pro/secretaries", requireActivePro, async (req: any, res) => {
    try {
      const schema = z.object({
        email: z.string().email(),
        fullName: z.string().min(1),
        password: z.string().min(6),
      });
      const data = schema.parse(req.body);

      const emailLower = data.email.toLowerCase().trim();

      // Vérifier l'email n'existe pas déjà
      const existingUser = await db.select().from(users).where(eq(users.email, emailLower));
      if (existingUser.length > 0) {
        return res.status(400).json({ message: "Cet email existe déjà" });
      }

      const hashedPassword = await bcrypt.hash(data.password, 10);

      // Transaction : si la création du compte secrétaire échoue, la création de
      // l'utilisateur est annulée → plus jamais d'utilisateur orphelin (qui
      // provoquait ensuite un faux 400 « email existe déjà »).
      const secretary = await db.transaction(async (tx) => {
        const [newUser] = await tx.insert(users).values({
          email: emailLower,
          firstName: data.fullName.split(" ")[0] || "Secrétaire",
          lastName: data.fullName.split(" ").slice(1).join(" ") || "",
          passwordHash: hashedPassword,
          role: "secretary", // 🔑 Marquer comme secrétaire
        }).returning();

        const [sec] = await tx.insert(secretaryAccounts).values({
          userId: newUser.id,
          proAccountId: req.proAccount.id,
          fullName: data.fullName,
          email: emailLower,
          createdBy: req.session.userId,
        }).returning();
        return sec;
      });

      console.log(`[secretary] ✅ Secrétaire créée: ${data.fullName} (${emailLower})`);
      res.json({
        success: true,
        message: "Secrétaire créée avec succès",
        secretary: {
          ...secretary,
          plainPassword: data.password, // ⚠️ Retourner en plaintext pour que le médecin la partage
        },
      });
    } catch (err: any) {
      console.error("❌ Secretary creation failed:", err);
      res.status(500).json({ message: err.message || "Erreur lors de la création" });
    }
  });

  // ───────────────────────────────────────────
  // GET /api/pro/secretaries — Lister les secrétaires du dermatologue
  // ───────────────────────────────────────────
  app.get("/api/pro/secretaries", requireActivePro, async (req: any, res) => {
    try {
      const secretaries = await db.select().from(secretaryAccounts)
        .where(eq(secretaryAccounts.proAccountId, req.proAccount.id));

      res.json({
        secretaries,
      });
    } catch (err) {
      console.error("❌ Secretaries fetch failed:", err);
      res.status(500).json({ message: "Erreur lors du chargement" });
    }
  });

  // ───────────────────────────────────────────
  // DELETE /api/pro/secretaries/:id — Supprimer une secrétaire
  // ───────────────────────────────────────────
  app.delete("/api/pro/secretaries/:id", requireActivePro, async (req: any, res) => {
    try {
      const secretaryId = parseInt(req.params.id);

      // Vérifier que la secrétaire appartient au dermatologue
      const [secretary] = await db.select().from(secretaryAccounts)
        .where(and(eq(secretaryAccounts.id, secretaryId), eq(secretaryAccounts.proAccountId, req.proAccount.id)));

      if (!secretary) {
        return res.status(404).json({ message: "Secrétaire introuvable" });
      }

      // Supprimer le compte secrétaire et l'utilisateur associé
      await db.delete(secretaryAccounts).where(eq(secretaryAccounts.id, secretaryId));
      await db.delete(users).where(eq(users.id, secretary.userId));

      res.json({ success: true, message: "Secrétaire supprimée" });
    } catch (err) {
      console.error("❌ Secretary deletion failed:", err);
      res.status(500).json({ message: "Erreur lors de la suppression" });
    }
  });
}
