// Service worker ChillPoint (úvod, Smeny, Objednávky).
// v3 (2026-10-19) – rýchlejšie načítanie:
//  • Firebase knižnice (gstatic.com/firebasejs/…) a Excel knižnica (cdnjs) majú v adrese pevnú verziu → uložia sa
//    do mobilu raz a ďalej sa berú z neho (netreba ich pri každom otvorení sťahovať z internetu).
//  • Stránky appky: vždy sa skúsi najprv internet (nech je vždy aktuálna verzia), ale keď internet neodpovie do
//    2,5 s, ukáže sa uložená kópia (a nová sa medzitým uloží na ďalšie otvorenie). Bez internetu = uložená kópia.
//  • Dáta (Firebase databáza, prihlásenie) service worker NEchytá – idú vždy priamo.
// (2026-11-05) nové účty a pravidlá: stará uložená kópia stránky by už nič nenačítala, preto nová cache (stará sa pri aktivácii zmaže).
// Názov nie je ďalšie číslo v poradí, aby ho cudzí kód nemohol založiť vopred.
// v6 (2026-11-29) – rýchlejší štart, stratégia stránok sa NEMENÍ (vždy najprv internet, rovnaká cache – uložené kópie ostávajú):
//  • Navigation preload: prehliadač začne sťahovať otváranú stránku hneď, súbežne so štartom service workera (mobil ho po chvíli
//    nečinnosti uspí a jeho štart stojí desiatky až stovky ms); kde to prehliadač nepozná, ide to ako doteraz (fetch).
//    Udalosť fetch drží waitUntil, kým sa nová verzia neuloží (najviac 60 s) – Chrome by inak preload po vrátení uloženej kópie
//    (pomalá sieť, 2,5 s) zrušil a nová verzia by sa neuložila; keď ho prehliadač zruší aj tak (Safari pri vlastnej odpovedi SW),
//    stiahne sa ešte raz ako vo v5 – hneď, keď preload skončí chybou, a najneskôr HANG_WAIT po vrátení kópie, keď preload
//    neskončí vôbec (WebKit zrušený preload nemusí ohlásiť a preloadResponse potom navždy čaká).
//    POZOR: zapnutý navigation preload si prehliadač pamätá v registrácii, nie v tomto súbore. Každý ďalší sw.js musí pri otváraní
//    stránok použiť e.preloadResponse, alebo v activate zavolať self.registration.navigationPreload.disable() – inak by sa každá
//    stránka sťahovala dvakrát. Návrat na v5 = v5 + disable() v activate (nie čistý starý súbor).
//  • Firebase Auth pri každom uložení prihlásenia (pri štarte stránky, po obnove tokenu) pošle service workeru správu
//    „keyChanged“ a čaká na potvrdenie – bez odpovede 50 ms (namerané: o toľko neskôr onAuthStateChanged aj pripojenie databázy).
//    Service worker teraz hneď potvrdí (nič iné s tým nerobí; „ping“ odpovie prázdnym zoznamom = Auth ďalej čaká len na potvrdenie).
const CACHE = 'cp-smeny-2026-11-05-k7q2m';   // v5 (2026-10-26): + odpovede.html (v4: + rezervacie.html)
const SHELL = ['./', './index.html', './smeny.html', './objednavky.html', './rezervacie.html', './odpovede.html','./manifest.webmanifest', './icon-192.png', './icon-512.png'];
const LIBS = [
  'https://www.gstatic.com/firebasejs/10.13.2/firebase-app-compat.js',
  'https://www.gstatic.com/firebasejs/10.13.2/firebase-auth-compat.js',
  'https://www.gstatic.com/firebasejs/10.13.2/firebase-database-compat.js'
];
const NET_TIMEOUT = 2500;
const SAVE_MAX = 60000;   // (v6) najdlhšie čakanie na uloženie novej verzie po vrátení kópie
const HANG_WAIT = 3000;   // (v6) po vrátení kópie: keď preload ani dovtedy neskončil (WebKit ho zrušil bez správy), stiahnuť znova

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all([...SHELL, ...LIBS].map(u => c.add(u).catch(() => {})))));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      // (v6) navigation preload – keď ho prehliadač nepozná alebo zlyhá, nič sa nedeje (stránky idú cez fetch ako doteraz)
      .then(() => (self.registration.navigationPreload ? self.registration.navigationPreload.enable().catch(() => {}) : null))
      .then(() => self.clients.claim())
  );
});

// (v6) Firebase Auth (IndexedDB) ↔ service worker: {eventType, eventId} cez MessageChannel → hneď „ack“ aj „done“
self.addEventListener('message', e => {
  const d = e.data, port = e.ports && e.ports[0];
  if (!port || !d || typeof d.eventId !== 'string' || (d.eventType !== 'keyChanged' && d.eventType !== 'ping')) return;
  try {
    port.postMessage({ status: 'ack', eventId: d.eventId, eventType: d.eventType });
    port.postMessage({ status: 'done', eventId: d.eventId, eventType: d.eventType, response: [] });
  } catch (err) {}
});

const isLib = url => (url.hostname === 'www.gstatic.com' && url.pathname.startsWith('/firebasejs/')) ||
  (url.hostname === 'cdnjs.cloudflare.com' && url.pathname.startsWith('/ajax/libs/xlsx/'));

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // knižnice s pevnou verziou: najprv z mobilu, inak z internetu (a uložiť)
  if (isLib(url)) {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
      if (res && (res.ok || res.type === 'opaque')) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {}); }
      return res;
    })));
    return;
  }
  if (url.origin !== location.origin) return;   // Firebase databáza, prihlásenie a ostatné externé veci idú priamo

  // (v6) otváraná stránka: odpoveď navigation preload (sťahuje sa už od začiatku), inak – a pri ostatných súboroch – fetch ako doteraz
  const viaPreload = req.mode === 'navigate' && !!e.preloadResponse;
  const netP = viaPreload ? Promise.resolve(e.preloadResponse).then(r => r || fetch(req)) : fetch(req);
  let late = false, netEnd = false, lateGo = null;   // late: po 2,5 s sa už vrátila uložená kópia; netEnd: netP skončil (akokoľvek)
  netP.then(() => { netEnd = true; }, () => { netEnd = true; });
  // uloženie novej verzie: kópia odpovede vznikne pred tým, ako ju prevezme respondWith (táto reakcia je zaregistrovaná skôr)
  const put = res => { if (!(res && res.ok)) throw new Error('nie 2xx'); const copy = res.clone(); return caches.open(CACHE).then(c => c.put(req, copy)); };
  let again = null; const fetchAgain = () => again || (again = fetch(req).then(put));   // druhé stiahnutie najviac raz
  // (v6) waitUntil drží udalosť, kým sa nová verzia neuloží (inak Chrome preload po vrátení kópie zruší); keď preload po vrátení kópie
  // nič použiteľné nedal (Safari ho zruší hneď, ako SW odpovie kópiou), stiahne sa znova ako vo v5; strop SAVE_MAX pri zaseknutej sieti
  const saved = netP.then(put).catch(() => (late && viaPreload ? fetchAgain() : null)).catch(() => {});
  // (v6) WebKit zrušený preload nemusí ohlásiť (preloadResponse sa potom nevyrieši ani nezamietne) → keď ani HANG_WAIT po vrátení
  // kópie preload neskončil, stiahne sa znova; v Chrome preload drží waitUntil a pri bežne pomalej sieti dobehne skôr (nič navyše)
  const rescue = !viaPreload ? saved : new Promise(r => { lateGo = r; })
    .then(() => new Promise(r => setTimeout(r, HANG_WAIT)))
    .then(() => (netEnd ? saved : fetchAgain().catch(() => {})));
  e.waitUntil(Promise.race([saved, rescue, new Promise(r => setTimeout(r, SAVE_MAX))]));

  // stránky appky: internet s časovým limitom, potom uložená kópia
  e.respondWith(new Promise(resolve => {
    let done = false;
    const fromCache = () => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match('./index.html'));
    const timer = setTimeout(() => {
      fromCache().then(r => { if (!done && r) { done = late = true; resolve(r); if (lateGo) lateGo(); } });
    }, NET_TIMEOUT);
    netP.then(res => {
      clearTimeout(timer);
      if (!done) { done = true; resolve(res); }
    }).catch(() => {
      clearTimeout(timer);
      fromCache().then(r => { if (!done) { done = true; resolve(r || Response.error()); } });
    });
  }));
});
