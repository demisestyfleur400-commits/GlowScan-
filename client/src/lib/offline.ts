import { useEffect, useState } from "react";

// ════════════════════════════════════════════════════════════════════════
// GlowScan Derm hors connexion (étape 2). Le service worker garde les dernières
// données consultées UNIQUEMENT si ce marqueur existe : on le pose seulement dans
// le logiciel installé (icône sur le bureau du cabinet), jamais dans un simple
// onglet de navigateur. Déconnexion : données et marqueur effacés de l'ordinateur.
// ════════════════════════════════════════════════════════════════════════

const META = "gs-meta";
const API = "gs-api-v1";
const FLAG_KEY = "/__gs/offline-data";

export const isInstalledApp = () =>
  typeof window !== "undefined" && (window.matchMedia?.("(display-mode: standalone)").matches || (window.navigator as any).standalone === true);

/** Autorise la conservation des données sur cet ordinateur (logiciel installé uniquement). */
export async function enableOfflineData() {
  if (!isInstalledApp() || !("caches" in window)) return;
  try { const c = await caches.open(META); await c.put(FLAG_KEY, new Response("1")); } catch { /* stockage refusé : pas de hors connexion */ }
}

/** Efface toutes les données gardées sur l'ordinateur (déconnexion). */
export async function clearOfflineData() {
  if (typeof window === "undefined" || !("caches" in window)) return;
  try { await caches.delete(API); const c = await caches.open(META); await c.delete(FLAG_KEY); } catch { /* rien à effacer */ }
}

// Date des plus anciennes données affichées, gardée d'une page à l'autre.
let lastSavedAt: string | null = null;

/** État de la connexion vu par le logiciel : hors ligne, et date des données affichées. */
export function useOfflineState() {
  const [offline, setOffline] = useState(() => typeof navigator !== "undefined" && navigator.onLine === false);
  const [savedAt, setSavedAt] = useState<string | null>(lastSavedAt);
  useEffect(() => {
    const off = () => setOffline(true);
    const on = () => { setOffline(false); setSavedAt(null); lastSavedAt = null; };
    const onMsg = (e: MessageEvent) => {
      if (e.data?.type !== "gs-offline") return;
      setOffline(true);
      if (e.data.savedAt && (!lastSavedAt || e.data.savedAt < lastSavedAt)) lastSavedAt = e.data.savedAt;
      setSavedAt(lastSavedAt);
    };
    window.addEventListener("offline", off);
    window.addEventListener("online", on);
    navigator.serviceWorker?.addEventListener("message", onMsg);
    return () => {
      window.removeEventListener("offline", off);
      window.removeEventListener("online", on);
      navigator.serviceWorker?.removeEventListener("message", onMsg);
    };
  }, []);
  return { offline, savedAt };
}
