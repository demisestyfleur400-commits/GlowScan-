self.addEventListener('push', function(event) {
  const data = event.data ? event.data.json() : {};
  const title = data.title || 'GlowScan';
  const options = {
    body: data.body || 'Il est temps de prendre soin de votre peau !',
    icon: data.icon || '/favicon.png',
    badge: '/favicon.png',
    // Vibration longue pour les rappels importants (Android Afrique : tue les
    // process en arrière-plan → une vibration marquée aide à ne pas manquer).
    vibrate: data.vibrate || [200, 100, 200, 100, 200],
    // requireInteraction : la notif reste affichée jusqu'à interaction du médecin.
    requireInteraction: data.requireInteraction === true,
    data: {
      url: data.url || '/'
    },
    actions: data.actions || []
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', function(event) {
  event.notification.close();
  // Action "Ignorer" → on ferme simplement, sans ouvrir de fenêtre.
  if (event.action === 'close') return;
  const url = event.notification.data?.url || '/';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(clientList) {
      for (let i = 0; i < clientList.length; i++) {
        const client = clientList[i];
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          // Navigue la fenêtre existante vers la cible (dossier patient) puis focus.
          if ('navigate' in client) { try { return client.navigate(url).then(function(c){ return (c||client).focus(); }); } catch (e) {} }
          return client.focus();
        }
      }
      return clients.openWindow(url);
    })
  );
});

self.addEventListener('install', function(event) {
  self.skipWaiting();
});

self.addEventListener('activate', function(event) {
  event.waitUntil(self.clients.claim());
});

// ════════════════════════════════════════════════════════════════════════
// Hors connexion (GlowScan Derm, étape 2) : le logiciel s'ouvre sans internet et
// montre les dernières données consultées.
//  • Interface (pages, fichiers JS/CSS, icônes) : gardée pour tout le monde.
//  • Données (réponses /api en lecture) : gardées UNIQUEMENT si le logiciel
//    installé l'a activé (marqueur dans le cache « gs-meta »), et effacées à la
//    déconnexion. Les envois (POST…) ne sont jamais mis en cache.
//  • En ligne, rien ne change : on va toujours chercher la version à jour d'abord.
// ════════════════════════════════════════════════════════════════════════
var SHELL = 'gs-shell-v1', ASSETS = 'gs-assets-v1', API = 'gs-api-v1', META = 'gs-meta';
var SHELL_KEY = '/__gs/shell', FLAG_KEY = '/__gs/offline-data';
var API_SKIP = /^\/api\/(push|analytics|auth\/google|auth\/logout|payments|analyze|transcribe|ai-)/;

function withTimeout(promise, ms) {
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { reject(new Error('timeout')); }, ms);
    promise.then(function (r) { clearTimeout(t); resolve(r); }, function (e) { clearTimeout(t); reject(e); });
  });
}

function notify(msg) {
  self.clients.matchAll({ type: 'window' }).then(function (list) { list.forEach(function (c) { c.postMessage(msg); }); });
}

function offlineDataEnabled() {
  return caches.open(META).then(function (c) { return c.match(FLAG_KEY); }).then(function (r) { return !!r; }).catch(function () { return false; });
}

// Pages : réseau d'abord ; sans réseau, la dernière interface gardée (appli d'une seule page).
function handleNavigation(req) {
  return withTimeout(fetch(req), 8000).then(function (res) {
    if (res.ok && (res.headers.get('content-type') || '').indexOf('text/html') !== -1) {
      var copy = res.clone();
      caches.open(SHELL).then(function (c) { c.put(SHELL_KEY, copy); });
    }
    return res;
  }).catch(function () {
    return caches.open(SHELL).then(function (c) { return c.match(SHELL_KEY); }).then(function (r) {
      return r || new Response('<!doctype html><meta charset="utf-8"><title>Hors connexion</title><p style="font-family:sans-serif;padding:24px">Hors connexion. Ouvrez GlowScan une première fois avec internet pour l\'utiliser ensuite sans connexion.</p>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    });
  });
}

// Garde au plus 400 fichiers : les plus anciens (versions passées) sont effacés.
function trim(c) {
  c.keys().then(function (keys) { if (keys.length > 400) keys.slice(0, keys.length - 400).forEach(function (k) { c.delete(k); }); });
}

// Fichiers de l'appli à nom unique par version (/assets/…) : la copie gardée d'abord.
// Autres fichiers (images, icônes) : réseau d'abord, copie gardée si pas de réseau.
function handleAsset(req, versioned) {
  return caches.open(ASSETS).then(function (c) {
    var fromNet = function () {
      return fetch(req).then(function (res) {
        if (res.ok) { c.put(req, res.clone()); trim(c); }
        return res;
      });
    };
    if (!versioned) return fromNet().catch(function () { return c.match(req).then(function (hit) { return hit || Response.error(); }); });
    return c.match(req).then(function (hit) { return hit || fromNet(); });
  });
}

// Données : réseau d'abord (8 s) ; sans réseau, la dernière réponse gardée.
function handleApi(req) {
  return offlineDataEnabled().then(function (on) {
    if (!on) return fetch(req);
    return withTimeout(fetch(req), 8000).then(function (res) {
      if (res.ok && (res.headers.get('content-type') || '').indexOf('application/json') !== -1) {
        var copy = res.clone();
        copy.text().then(function (body) {
          var h = new Headers(copy.headers); h.set('x-gs-saved-at', new Date().toISOString());
          return caches.open(API).then(function (c) { return c.put(req, new Response(body, { status: 200, headers: h })); });
        }).catch(function () {});
      }
      return res;
    }).catch(function () {
      return caches.open(API).then(function (c) { return c.match(req); }).then(function (hit) {
        notify({ type: 'gs-offline', savedAt: hit ? hit.headers.get('x-gs-saved-at') : null });
        return hit || new Response(JSON.stringify({ offline: true, message: "Hors connexion : cette information n'a pas encore été enregistrée sur cet ordinateur." }), { status: 503, headers: { 'Content-Type': 'application/json' } });
      });
    });
  });
}

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') { if (url.pathname.indexOf('/api/') !== 0) event.respondWith(handleNavigation(req)); return; }
  if (url.pathname.indexOf('/api/') === 0) { if (!API_SKIP.test(url.pathname)) event.respondWith(handleApi(req)); return; }
  if (url.pathname.indexOf('/assets/') === 0) { event.respondWith(handleAsset(req, true)); return; }
  if (/\.(?:png|jpe?g|webp|svg|woff2?|ico)$/.test(url.pathname)) event.respondWith(handleAsset(req, false));
});
