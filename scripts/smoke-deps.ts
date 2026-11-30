// Vérification après mise à jour de zod 4, drizzle-orm 0.45 et sharp 0.35.
// Aucune connexion à la base : schémas, construction de requêtes SQL et traitement d'image.
import { z } from "zod";
import sharp from "sharp";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, and, sql } from "drizzle-orm";
import * as schema from "@shared/schema";

let ok = 0, ko = 0;
const check = (name: string, cond: boolean, detail = "") => { cond ? ok++ : ko++; console.log(`${cond ? "OK " : "KO "} ${name}${detail ? " — " + detail : ""}`); };

// 1 · zod : motifs utilisés dans le code
const pro = z.object({
  email: z.string(), consent: z.literal(true), consentVersion: z.string().optional(),
  ref: z.union([z.string(), z.number()]).optional().nullable(),
  profile: z.enum(["derm", "relay", "ngo"]).optional().default("derm"),
  phone: z.string().optional().nullable(),
});
const p1 = pro.parse({ email: "a@b.c", consent: true });
check("zod : valeur par défaut", p1.profile === "derm");
check("zod : clés inconnues retirées", !("x" in pro.parse({ email: "a", consent: true, x: 1 } as any)));
check("zod : refus consent=false", !pro.safeParse({ email: "a", consent: false }).success);
const e = pro.safeParse({ consent: true });
check("zod : erreur exploitable (.issues)", !e.success && e.error.issues[0].path.join(".") === "email");
check("zod : record clé/valeur", z.record(z.string(), z.any()).safeParse({ a: 1 }).success);
check("zod : regex + trim", z.string().trim().regex(/^[A-Za-z0-9._-]{6,60}$/).safeParse("  MP2409.15  ").success);
check("zod : nombre positif max", !z.number().positive().max(10).safeParse(11).success);

// 2 · drizzle-zod : schémas d'insertion de l'appli
const inserts = Object.entries(schema).filter(([k, v]) => k.startsWith("insert") && v && typeof (v as any).safeParse === "function");
check("drizzle-zod : schémas d'insertion chargés", inserts.length > 0, `${inserts.length} schémas`);
for (const [k, s] of inserts) {
  try { (s as any).safeParse({}); } catch (err: any) { check(`drizzle-zod : ${k}`, false, err.message); }
}

// 3 · drizzle-orm : construction SQL (sans connexion)
const db = drizzle.mock({ schema } as any) as any;
const q1 = db.select().from(schema.premiumRequests).where(and(eq(schema.premiumRequests.userId, "u1"), eq(schema.premiumRequests.status, "pending"))).limit(1).toSQL();
check("drizzle : select/where/limit", /select .* from "premium_requests" where \("premium_requests"\."user_id" = \$1 and "premium_requests"\."status" = \$2\) limit \$3/i.test(q1.sql), q1.sql.slice(0, 90));
const q2 = db.update(schema.proAccounts).set({ subscriptionStatus: "active" }).where(eq(schema.proAccounts.id, 17)).toSQL();
check("drizzle : update", /update "pro_accounts" set "subscription_status" = \$1 where "pro_accounts"\."id" = \$2/i.test(q2.sql));
const q3 = sql`SELECT 1 FROM users WHERE id = ${"x"}`;
check("drizzle : sql`` paramétré", (db.dialect.sqlToQuery(q3).params[0]) === "x");

// 4 · sharp : même chaîne que l'appli (rotation, réduction, JPEG / WebP)
const img = await sharp({ create: { width: 2000, height: 1200, channels: 3, background: "#c08a5a" } }).png().toBuffer();
const jpg = await sharp(img).rotate().resize({ width: 1600, height: 1600, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
const meta = await sharp(jpg).metadata();
check("sharp : JPEG 1600 px", meta.format === "jpeg" && meta.width === 1600);
const webp = await sharp(img).resize({ width: 600, fit: "inside" }).flatten({ background: "#ffffff" }).webp({ quality: 80 }).toBuffer();
check("sharp : WebP", (await sharp(webp).metadata()).format === "webp");

console.log(`\n${ok} OK · ${ko} KO`);
process.exit(ko ? 1 : 0);
