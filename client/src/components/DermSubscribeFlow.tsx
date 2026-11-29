import { useState, useRef } from "react";
import { X, ArrowLeft, ArrowRight, Copy, Check, Phone, ImagePlus, Send, Clock, UserCheck, FileText, MessageCircle } from "lucide-react";
import { D, FONT_UI } from "@/components/derm/tokens";
import { Btn, Input, Label } from "@/components/derm/ui";

// ════════════════════════════════════════════════════════════════════════
// Abonnement GlowScan Derm, au style de l'espace médical.
//   1 · Formule   2 · Paiement Orange / MTN   3 · Capture + WhatsApp   4 · En vérification
// Câblé à POST /api/pro/subscribe { method, phone, plan } : le serveur renvoie
// toujours le lien WhatsApp (même si une demande était déjà en attente).
// Validation manuelle par GlowScan (Admin) après réception de la capture.
// ════════════════════════════════════════════════════════════════════════

const OPS = {
  orange_money: { label: "Orange Money", tag: "OM", tagBg: "#FF7900", tagColor: "#fff", num: "690 501 392", ussd: "#150#" },
  mtn_momo: { label: "MTN Mobile Money", tag: "MoMo", tagBg: "#FFCC00", tagColor: "#0B1719", num: "674 377 959", ussd: "*126#" },
} as const;
type Method = keyof typeof OPS;
type Plan = "monthly" | "annual";
const PLANS: Record<Plan, { label: string; sub: string; price: number; priceLabel: string; per?: string; strike?: string; badge?: string }> = {
  monthly: { label: "Mensuel", sub: "Sans engagement", price: 10000, priceLabel: "10 000 F", per: "par mois" },
  annual: { label: "Annuel", sub: "Soit 8 334 F par mois", price: 100000, priceLabel: "100 000 F", per: "pour 12 mois", strike: "120 000 F", badge: "2 mois offerts" },
};
type Step = "bon" | "pay" | "capture" | "done";

export function DermSubscribeFlow({ fullName, licenseNumber, email, refNo, defaultPhone, onClose }: {
  fullName: string; licenseNumber?: string | null; email?: string | null; refNo: string; defaultPhone?: string | null; onClose: () => void;
}) {
  const [step, setStep] = useState<Step>("bon");
  const [plan, setPlan] = useState<Plan>("annual");
  const [method, setMethod] = useState<Method>("orange_money");
  const [phone, setPhone] = useState<string>((defaultPhone || "").replace(/^\+?237/, "").trim());
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [requestData, setRequestData] = useState<{ reference: string; ownerWaUrl?: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [capture, setCapture] = useState<{ url: string; name: string } | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const op = OPS[method];
  const pl = PLANS[plan];
  const drName = fullName.replace(/^Dr\.?\s*/i, "Dr ");
  const copyNum = () => { try { navigator.clipboard?.writeText(op.num.replace(/\s/g, "")); setCopied(true); setTimeout(() => setCopied(false), 1800); } catch {} };

  const submitRequest = async () => {
    if (phone.replace(/\D/g, "").length < 8) { setErr("Entrez le numéro Mobile Money qui a payé."); return; }
    setLoading(true); setErr("");
    try {
      const res = await fetch("/api/pro/subscribe", {
        method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include",
        body: JSON.stringify({ method, phone: phone.trim(), plan }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.message || "Enregistrement impossible. Réessayez.");
      if (!data.ownerWaUrl) throw new Error("Lien WhatsApp indisponible. Réessayez dans un instant.");
      setRequestData({ reference: data.request.reference, ownerWaUrl: data.ownerWaUrl });
      setStep("capture");
    } catch (e: any) { setErr(e?.message || "Connexion impossible. Vérifiez internet et réessayez."); } finally { setLoading(false); }
  };
  const pickCapture = (f: File | undefined | null) => { if (!f || !f.type.startsWith("image/")) return; setCapture({ url: URL.createObjectURL(f), name: f.name }); };
  const sendWhatsapp = () => {
    if (!requestData?.ownerWaUrl) { setErr("Lien WhatsApp indisponible. Revenez à l'étape précédente."); return; }
    window.open(requestData.ownerWaUrl, "_blank", "noopener,noreferrer");
    setStep("done");
  };

  const stepNo = step === "bon" ? 1 : step === "pay" ? 2 : 3;
  const card: React.CSSProperties = { border: `1px solid ${D.border}`, borderRadius: 10, background: "#fff" };
  const kicker: React.CSSProperties = { fontSize: 10, fontWeight: 700, letterSpacing: .6, color: D.action, textTransform: "uppercase" };

  const shell = (title: string, children: React.ReactNode, back?: () => void) => (
    <div role="dialog" aria-modal="true" aria-label="Abonnement GlowScan Derm" className="fixed inset-0 grid place-items-center overflow-y-auto"
      style={{ zIndex: 300, padding: 16, background: "rgba(13,41,41,.45)", fontFamily: FONT_UI }}>
      <div className="flex w-full flex-col" style={{ maxWidth: 560, background: D.page, borderRadius: 14, color: D.text, boxShadow: "0 24px 60px rgba(13,41,41,.25)" }} data-testid="derm-subscribe">
        <div className="flex items-center justify-between" style={{ padding: "16px 22px", borderBottom: `1px solid ${D.border}`, background: "#fff", borderRadius: "14px 14px 0 0" }}>
          <span className="flex items-center" style={{ gap: 10 }}>
            {back ? <button type="button" onClick={back} aria-label="Retour" style={{ border: 0, background: "none", color: D.text, cursor: "pointer", display: "flex", padding: 0 }}><ArrowLeft size={18} /></button>
              : <img src="/icon-derm-192.png" alt="" width={26} height={26} style={{ borderRadius: 6 }} />}
            <b style={{ fontSize: 14 }}>Abonnement GlowScan Derm</b>
          </span>
          <span className="flex items-center" style={{ gap: 14 }}>
            {step !== "done" && <span style={{ fontSize: 11, color: D.muted }}>Étape {stepNo} sur 3</span>}
            <button type="button" onClick={onClose} aria-label="Fermer" style={{ border: 0, background: "none", color: D.muted, cursor: "pointer", display: "flex", padding: 0 }}><X size={18} /></button>
          </span>
        </div>
        <div className="flex flex-col" style={{ padding: "20px 22px 22px", gap: 14 }}>
          <h2 style={{ margin: 0, font: "600 21px/1.2 'DM Sans',sans-serif", letterSpacing: -.3 }}>{title}</h2>
          {err && <div role="alert" style={{ padding: "9px 12px", borderRadius: 8, background: D.errBg, color: D.err, fontSize: 12 }}>{err}</div>}
          {children}
        </div>
      </div>
    </div>
  );

  // ── 1 · FORMULE ──
  if (step === "bon") {
    return shell("Choisir votre formule", <>
      <div className="grid" style={{ gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        {(Object.keys(PLANS) as Plan[]).map((p) => {
          const P = PLANS[p]; const on = plan === p;
          return (
            <button key={p} type="button" onClick={() => setPlan(p)} data-testid={`plan-${p}`} className="relative flex flex-col text-left"
              style={{ ...card, gap: 4, padding: 14, cursor: "pointer", border: on ? `2px solid ${D.action}` : `1px solid ${D.border}`, fontFamily: FONT_UI, color: D.text }}>
              {P.badge && <span style={{ position: "absolute", top: -9, right: 10, background: D.wait, color: D.text, borderRadius: 99, padding: "2px 8px", fontSize: 9.5, fontWeight: 700 }}>{P.badge}</span>}
              <span className="flex items-center justify-between"><b style={{ fontSize: 13 }}>{P.label}</b>{on && <Check size={15} color={D.action} />}</span>
              <span style={{ fontSize: 11, color: D.muted }}>{P.sub}</span>
              <span style={{ marginTop: 6 }}>{P.strike && <s style={{ fontSize: 11, color: D.faint, marginRight: 6 }}>{P.strike}</s>}<b style={{ fontSize: 19 }}>{P.priceLabel}</b></span>
              <span style={{ fontSize: 10.5, color: D.muted }}>{P.per}</span>
            </button>
          );
        })}
      </div>

      <div style={{ ...card, padding: "12px 14px" }}>
        <span style={kicker}>Inclus</span>
        <div className="flex flex-col" style={{ gap: 8, marginTop: 8 }}>
          {[{ I: UserCheck, t: "Profil public visible des patients" }, { I: FileText, t: "Dossiers, comptes rendus et ordonnances vérifiables" }, { I: MessageCircle, t: "Consultations en ligne, agenda, suivis et rappels" }].map(({ I, t }) => (
            <span key={t} className="flex items-center" style={{ gap: 9, fontSize: 12 }}><I size={15} color={D.teal} />{t}</span>
          ))}
        </div>
      </div>

      <div style={{ ...card, padding: "4px 14px" }}>
        {[["Praticien", drName], ["N° d'ordre", licenseNumber || "—"], ["E-mail", email || "—"], ["Référence client", refNo]].map(([k, v], i) => (
          <div key={k} className="flex justify-between" style={{ gap: 10, padding: "9px 0", borderTop: i ? `1px solid ${D.sep}` : 0, fontSize: 12 }}>
            <span style={{ color: D.muted }}>{k}</span><span style={{ wordBreak: "break-all", textAlign: "right" }}>{v}</span>
          </div>
        ))}
      </div>

      <div className="flex items-center justify-between" style={{ gap: 12, paddingTop: 4 }}>
        <span style={{ fontSize: 12, color: D.muted }}>{pl.label} · <b style={{ color: D.text, fontSize: 15 }}>{pl.priceLabel}</b></span>
        <Btn onClick={() => { setErr(""); setStep("pay"); }} data-testid="subscribe-next">Passer au paiement <ArrowRight size={15} /></Btn>
      </div>
    </>);
  }

  // ── 2 · PAIEMENT ──
  if (step === "pay") {
    return shell(`Payer ${pl.priceLabel}`, <>
      <div className="grid" style={{ gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        {(Object.keys(OPS) as Method[]).map((m) => {
          const o = OPS[m]; const on = method === m;
          return (
            <button key={m} type="button" onClick={() => setMethod(m)} data-testid={`op-${m}`} className="flex items-center text-left"
              style={{ ...card, gap: 10, padding: 12, cursor: "pointer", border: on ? `2px solid ${D.action}` : `1px solid ${D.border}`, fontFamily: FONT_UI }}>
              <span style={{ width: 34, height: 34, flex: "none", borderRadius: 6, background: o.tagBg, color: o.tagColor, display: "grid", placeItems: "center", fontSize: 10, fontWeight: 700 }}>{o.tag}</span>
              <b style={{ fontSize: 12, color: on ? D.text : D.muted }}>{o.label}</b>
            </button>
          );
        })}
      </div>

      <div style={{ ...card, padding: 16 }}>
        <span style={kicker}>Envoyez {pl.price.toLocaleString("fr-FR")} F à GlowScan</span>
        <div className="flex items-center justify-between" style={{ marginTop: 8, gap: 10 }}>
          <b style={{ fontSize: 20, letterSpacing: .5 }}>{op.num}</b>
          <Btn kind="secondary" onClick={copyNum}>{copied ? <><Check size={14} /> Copié</> : <><Copy size={14} /> Copier</>}</Btn>
        </div>
        <p style={{ margin: "10px 0 0", fontSize: 12, color: D.muted, lineHeight: 1.55 }}>
          Composez <b style={{ color: D.text }}>{op.ussd}</b>, choisissez « Transfert d'argent », entrez le numéro {op.num} et le montant {pl.price.toLocaleString("fr-FR")} F, puis validez avec votre code PIN.
        </p>
        <a href={`tel:${encodeURIComponent(op.ussd)}`} className="flex items-center justify-center"
          style={{ marginTop: 12, gap: 8, height: 38, borderRadius: 4, background: "#17392c", color: "#fff", fontSize: 12, fontWeight: 600, textDecoration: "none" }}>
          <Phone size={14} /> Composer {op.ussd} depuis ce téléphone
        </a>
      </div>

      <Label text="Numéro Mobile Money qui a payé">
        <Input value={phone} onChange={(e) => { setPhone(e.target.value); setErr(""); }} inputMode="tel" placeholder="6XX XXX XXX" data-testid="subscribe-phone" />
      </Label>
      <p style={{ margin: 0, fontSize: 11.5, color: D.muted }}>Gardez le SMS de confirmation : vous en joindrez une capture à l'étape suivante.</p>

      <div className="flex justify-end">
        <Btn onClick={submitRequest} disabled={loading} data-testid="subscribe-paid">{loading ? "Enregistrement…" : <>J'ai payé, continuer <ArrowRight size={15} /></>}</Btn>
      </div>
    </>, () => { setErr(""); setStep("bon"); });
  }

  // ── 3 · CAPTURE + WHATSAPP ──
  if (step === "capture") {
    return shell("Envoyer la preuve de paiement", <>
      <input ref={fileRef} type="file" accept="image/*" style={{ display: "none" }} onChange={(e) => { pickCapture(e.target.files?.[0]); e.currentTarget.value = ""; }} />
      <button type="button" onClick={() => fileRef.current?.click()} className="flex flex-col items-center justify-center overflow-hidden"
        style={{ ...card, height: 170, gap: 8, cursor: "pointer", borderStyle: capture ? "solid" : "dashed", fontFamily: FONT_UI, color: D.muted }}>
        {capture ? <img src={capture.url} alt="Capture du SMS" style={{ width: "100%", height: "100%", objectFit: "contain" }} />
          : <><ImagePlus size={24} color={D.action} /><span style={{ fontSize: 12 }}>Choisir la capture du SMS {op.tag} (facultatif ici)</span></>}
      </button>
      <ol style={{ margin: 0, paddingLeft: 18, fontSize: 12, lineHeight: 1.7, color: D.text }}>
        <li>Appuyez sur « Envoyer sur WhatsApp » : le message avec votre référence <b>{requestData?.reference}</b> est déjà rédigé.</li>
        <li>Dans WhatsApp, joignez la capture du SMS de confirmation, puis envoyez.</li>
        <li>Votre abonnement est activé dès la vérification du paiement.</li>
      </ol>
      <div className="flex items-center justify-between" style={{ gap: 10 }}>
        <span style={{ fontSize: 11.5, color: D.muted }}>{pl.label} · {pl.priceLabel} · {op.label}</span>
        <button type="button" onClick={sendWhatsapp} data-testid="subscribe-whatsapp" className="flex items-center"
          style={{ gap: 8, height: 40, padding: "0 18px", border: 0, borderRadius: 6, background: "#25D366", color: "#fff", fontSize: 13, fontWeight: 700, cursor: "pointer", fontFamily: FONT_UI }}>
          <Send size={15} /> Envoyer sur WhatsApp
        </button>
      </div>
    </>, () => { setErr(""); setStep("pay"); });
  }

  // ── 4 · EN VÉRIFICATION ──
  return shell(`Merci, ${drName}`, <>
    <div className="flex items-start" style={{ ...card, gap: 12, padding: 14 }}>
      <Clock size={18} color={D.warn} style={{ flex: "none", marginTop: 2 }} />
      <div className="flex flex-col" style={{ gap: 4 }}>
        <b style={{ fontSize: 13 }}>Paiement en vérification</b>
        <span style={{ fontSize: 12, color: D.muted, lineHeight: 1.55 }}>Dès que votre paiement est vérifié, votre abonnement est activé et votre profil devient visible des patients GlowScan. Référence : <b style={{ color: D.text }}>{requestData?.reference || refNo}</b>.</span>
        <span style={{ fontSize: 12, color: D.muted }}>Le message WhatsApp ne s'est pas ouvert ? <button type="button" onClick={() => requestData?.ownerWaUrl && window.open(requestData.ownerWaUrl, "_blank", "noopener,noreferrer")} style={{ border: 0, background: "none", padding: 0, color: D.action, fontWeight: 600, cursor: "pointer", fontSize: 12 }}>Le rouvrir</button></span>
      </div>
    </div>
    <div style={{ ...card, padding: "4px 14px" }}>
      <a href="/derm/profil-public" className="flex items-center justify-between" style={{ padding: "11px 0", color: D.text, fontSize: 12, textDecoration: "none" }}>Compléter mon profil public (photo, spécialités) <ArrowRight size={14} /></a>
      <a href="/derm/cabinet" className="flex items-center justify-between" style={{ padding: "11px 0", borderTop: `1px solid ${D.sep}`, color: D.text, fontSize: 12, textDecoration: "none" }}>Fixer mon tarif de consultation <ArrowRight size={14} /></a>
    </div>
    <div className="flex justify-end"><Btn onClick={() => { window.location.href = "/derm/dashboard"; }}>Ouvrir mon tableau de bord <ArrowRight size={15} /></Btn></div>
  </>);
}
