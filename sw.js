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
// v7 (2026-11-30) – stránky rovno z mobilu (stale-while-revalidate), na želanie majiteľa:
//  • Otváraná stránka appky, ktorej čerstvá kópia je v mobile, sa vráti HNEĎ z mobilu – nečaká sa na internet (na mobile
//    0,2–1 s, pri slabom signáli až 2,5 s). Čerstvá = HTML kópia obsahuje kód na príjem správy o novej verzii (MARK – kópie
//    starších stránok ho nemajú, ukázali by sa bez neskoršieho obnovenia; sw.js otvorený v okne ho má tiež, preto len text/html)
//    a nie je staršia ako MAX_STALE podľa hlavičky Date (dlho neotvorená stránka ide postaru).
//  • Súbežne sa stránka stiahne z internetu (navigation preload / fetch, so Safari poistkami z v6) a uloží. Keď sa uložená nová
//    verzia líši od tej, ktorá sa ukázala, service worker pošle stránke správu {type:'cp-nova-verzia'} – stránka sa sama obnoví,
//    kým sa jej nikto nedotkol, inak len ukáže hlášku (kód je v hlavičke každej stránky). To isté, keď sa nečerstvá kópia
//    ukázala po 2,5 s a nová verzia prišla neskôr.
//  • Safari/iPhone (WebKit) preload pri odpovedi z kópie zruší a preloadResponse už nikdy neskončí (WebKit bug 258196; oprava
//    PR #82301 zatiaľ nevydaná) → vo WebKite sa navigation preload VYPNE (activate) a stránka sa sťahuje obyčajným fetch: nič
//    nevisí a nič sa nesťahuje dvakrát (ani po budúcej oprave WebKitu). Inde (Chrome, Firefox) preload ako vo v6; poistka v6
//    (2,5 s + 3 s) ostáva – v Chrome by druhé stiahnutie počkalo na zámok HTTP cache a vzalo odpoveď preloadu.
//  • Hľadanie kópie v úložisku má strop HIT_MAX 1,5 s – pri zaseknutom úložisku sa stránka otvorí postaru (internet).
//  • Kópia stránky sa ukladá pod adresou bez ?… (jedna kópia na stránku) – Cache.match s ignoreSearch vracia prvú zhodu, takže pri
//    viacerých kópiách (napr. ?fbclid=… z Messengera) by sa ukazovala a porovnávala stará. Staré kópie s ?… sa pri aktivácii zmažú.
//    Odpoveď so starším Date, ako má uložená kópia (HTTP cache prehliadača – Späť, otvorenie do 10 min), ju neprepíše.
//  • Bez čerstvej kópie (prvé otvorenie, kópia staršia ako MAX_STALE alebo bez kódu na príjem správy): ako vo v6 (internet, po 2,5 s
//    kópia). Náhrada úvodom (index.html) len pri otváraní stránky, nie pri iných súboroch.
//  • Ostatné súbory (manifest, ikony…) a knižnice: bez zmeny.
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
// (v7) Safari a všetky prehliadače na iPhone (WebKit; Chrome, Edge, Opera, Samsung majú v UA „Chrome/…“) – bez navigation preload
const UA = (self.navigator && self.navigator.userAgent) || '';
const WEBKIT = /AppleWebKit/.test(UA) && !/(Chrome|Chromium|Edg|OPR|SamsungBrowser)\//.test(UA);
const MARK = 'cp-nova-verzia';   // (v7) text kódu v hlavičke stránky, ktorý prijíma správu o novej verzii
const MAX_STALE = 7 * 864e5;   // (v7) kópia staršia ako 7 dní (od posledného otvorenia s internetom) → najprv internet ako vo v6
const HIT_MAX = 1500;   // (v7) najdlhšie hľadanie kópie v úložisku, potom postaru

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all([...SHELL, ...LIBS].map(u => c.add(u).catch(() => {})))));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      // (v7) staré kópie stránok s ?… (v6 ich ukladal pod celou adresou) – stránky sa už ukladajú len pod adresou bez ?…
      .then(() => caches.open(CACHE)).then(c => c.keys().then(ks => Promise.all(ks.filter(k => new URL(k.url).search).map(k => c.delete(k)))))
      .catch(() => {})
      // (v6) navigation preload – keď ho prehliadač nepozná alebo zlyhá, nič sa nedeje (stránky idú cez fetch ako doteraz);
      // (v7) vo WebKite vypnúť (preloadResponse by pri odpovedi z kópie visel) – v6 ho tam zapol, registrácia si to pamätá
      .then(() => { const np = self.registration.navigationPreload; return np ? (WEBKIT ? np.disable() : np.enable()).catch(() => {}) : null; })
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

// (v7) čas servera, kedy sa kópia stiahla (hlavička Date); čerstvá = nie staršia ako MAX_STALE (hodiny mobilu pozadu = čerstvá)
const dateOf = r => Date.parse((r && r.headers.get('date')) || '');
const fresh = r => { const d = dateOf(r); return d > 0 && Date.now() - d < MAX_STALE; };
// (v7) správa stránke, ktorú táto navigácia otvorila (resultingClientId – Chrome, Firefox, Safari 16+); keď ho prehliadač nedá
// (starší), všetkým oknám s touto stránkou (adresa bez ?… a #…). Keď sa klient nenájde (stránku medzitým zavreli alebo znova
// načítali), nikomu – inak by správu dostala už novšia stránka (zbytočné druhé obnovenie, nepravdivá hláška).
const tell = (e, key) => {
  const id = e.resultingClientId;
  const byUrl = () => self.clients.matchAll({ type: 'window' })
    .then(all => all.filter(c => { try { const u = new URL(c.url); return u.origin + u.pathname === key; } catch (err) { return false; } }));
  return (typeof id === 'string' && id ? self.clients.get(id).then(c => (c ? [c] : [])) : byUrl())
    .then(list => list.forEach(c => { try { c.postMessage({ type: 'cp-nova-verzia' }); } catch (err) {} }));
};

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

  const nav = req.mode === 'navigate';
  const key = nav ? url.origin + url.pathname : req;   // (v7) stránka = jedna kópia pod adresou bez ?…
  // (v7) čerstvá kópia otváranej stránky (presne táto adresa, bez náhrady úvodom, len HTML) – aj s textom (porovná sa s novou
  // verziou). Text z druhého záznamu (dve match naraz = rovnaký stav cache), nie z r.clone(): po klone Chrome posiela telo stránke
  // cez vlákno SW (pri 550 kB o 10–25 ms pomalšie), nedotknutú odpoveď z Cache API odovzdá priamo. Pri zaseknutom úložisku
  // najviac HIT_MAX, potom postaru.
  const hitP = !nav ? Promise.resolve(null) : Promise.race([caches.open(CACHE).then(c => Promise.all([c.match(key), c.match(key)]))
    .then(([r, r2]) => (r && r2 && r.ok && !r.redirected && /text\/html/i.test(r.headers.get('content-type') || '') && fresh(r)
      ? r.text().then(t => (t.includes(MARK) ? { r: r2, t } : null)) : null))
    .catch(() => null), new Promise(r => setTimeout(() => r(null), HIT_MAX))]);
  // (v6) otváraná stránka: odpoveď navigation preload (sťahuje sa už od začiatku), inak – a pri ostatných súboroch – fetch ako doteraz;
  // (v7) vo WebKite bez preloadu (pozri hlavičku)
  const viaPreload = nav && !WEBKIT && !!e.preloadResponse;
  const netP = viaPreload ? Promise.resolve(e.preloadResponse).then(r => r || fetch(req)) : fetch(req);
  let late = false, netEnd = false, lateGo = null;   // late: stránke sa už vrátila uložená kópia; netEnd: netP skončil (akokoľvek)
  netP.then(() => { netEnd = true; }, () => { netEnd = true; });
  // uloženie novej verzie: kópia odpovede vznikne pred tým, ako ju prevezme respondWith (táto reakcia je zaregistrovaná skôr);
  // (v7) stránka: odpoveď so starším Date, ako má uložená kópia (HTTP cache prehliadača), ju neprepíše
  const put = res => {
    if (!(res && res.ok)) throw new Error('nie 2xx');
    const copy = res.clone();
    return caches.open(CACHE).then(c => (nav ? c.match(key).catch(() => null) : Promise.resolve(null))
      .then(old => (dateOf(old) > dateOf(res) ? false : c.put(key, copy).then(() => true))));
  };
  let again = null; const fetchAgain = () => again || (again = fetch(req).then(put));   // druhé stiahnutie najviac raz
  // (v6) waitUntil drží udalosť, kým sa nová verzia neuloží (inak Chrome preload po vrátení kópie zruší); keď preload po vrátení kópie
  // nič použiteľné nedal (Safari ho zruší hneď, ako SW odpovie kópiou), stiahne sa znova ako vo v5; strop SAVE_MAX pri zaseknutej sieti
  // (v7) HTTP chyba (4xx/5xx) = server odpovedal, druhé stiahnutie by dopadlo rovnako → nič (znova len pri zlyhanom / zrušenom preloade)
  const saved = netP.then(res => (res && res.status >= 400 ? false : put(res))).catch(() => (late && viaPreload ? fetchAgain() : false)).catch(() => false);
  // (v6) WebKit zrušený preload nemusí ohlásiť (preloadResponse sa potom nevyrieši ani nezamietne) → keď ani HANG_WAIT po vrátení
  // kópie preload neskončil, stiahne sa znova; v Chrome preload drží waitUntil a pri bežne pomalej sieti dobehne skôr (nič navyše)
  const rescue = !viaPreload ? saved : new Promise(r => { lateGo = r; })
    .then(() => new Promise(r => setTimeout(r, HANG_WAIT)))
    .then(() => (netEnd ? saved : fetchAgain().catch(() => false)));

  // stránky appky: (v7) čerstvá kópia hneď, inak internet s časovým limitom, potom uložená kópia
  let shown = null;   // (v7) text kópie, ktorá sa stránke vrátila z mobilu (porovná sa s uloženou novou verziou)
  const answer = hitP.then(hit => {
    // (v7) poistka proti zaseknutému preloadu až po NET_TIMEOUT ako vo v6 (kópia sa vtedy vracala po 2,5 s) – inak by v Chrome pri
    // pomalej sieti (3–5 s) stiahla stránku druhýkrát; late hneď: preload, ktorý prehliadač zruší chybou, → hneď druhé stiahnutie
    if (hit) { shown = Promise.resolve(hit.t); late = true; setTimeout(() => { if (lateGo) lateGo(); }, NET_TIMEOUT); return hit.r; }
    return new Promise(resolve => {
      let done = false;
      const fromCache = () => (nav ? caches.match(key) : Promise.resolve(null))
        .then(r => r || caches.match(req, { ignoreSearch: true })).then(r => r || (nav ? caches.match('./index.html') : null));
      const timer = setTimeout(() => {
        fromCache().then(r => { if (!done && r) {
          if (nav) { try { shown = r.clone().text(); shown.catch(() => {}); } catch (err) { shown = null; } }   // (v7) nová verzia príde neskôr → správa stránke
          done = late = true; resolve(r); if (lateGo) lateGo(); } });
      }, NET_TIMEOUT);
      netP.then(res => {
        clearTimeout(timer);
        if (!done) { done = true; resolve(res); }
      }).catch(() => {
        clearTimeout(timer);
        fromCache().then(r => { if (!done) { done = true; resolve(r || Response.error()); } });
      });
    });
  });
  // (v7) po uložení novej verzie: líši sa od ukázanej kópie → správa stránke (porovnáva sa s tým, čo je v cache teraz)
  const told = Promise.all([Promise.race([saved, rescue]), answer])
    .then(([ok]) => (ok && shown ? Promise.all([shown, caches.open(CACHE).then(c => c.match(key)).then(r => (r ? r.text() : null))]) : null))
    .then(t => { if (t && t[1] !== null && t[0] !== t[1]) return tell(e, key); })
    .catch(() => {});
  // (v6) udalosť trvá, kým sa nová verzia neuloží (v7: a kým sa stránke nepovie o zmene), najviac SAVE_MAX
  e.waitUntil(Promise.race([told, new Promise(r => setTimeout(r, SAVE_MAX))]));
  e.respondWith(answer);
});
