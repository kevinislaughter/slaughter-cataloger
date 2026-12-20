/* Slaughter Cataloger offline helper.

   Keeps a copy of the app on your computer so the installed app opens with no
   network. Your catalog never passes through here: it is a folder of files on
   your own disk, read and written directly by the page.

   This file is deliberately never changed (as in Quickfire). It does not list
   the app's files itself: it reads them from index.html, so adding a file to
   the app needs no change here. Browsers re-check a helper like this now and
   then; because it never changes, those checks change nothing. The app is
   refreshed by the routine below: on opening (at most every 12 hours), every
   file is fetched fresh, and the stored copy is replaced, all at once, only
   if every file arrived and index.html changed. The new version is used the
   next time the app is opened; a window already open is never changed under
   you. */

const CACHE = "slaughter-cataloger-app";
const EXTRA = ["manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png",
               "icons/maskable-512.png", "icons/apple-touch-icon.png", "icons/favicon-32.png"];
const FONTS = ["https://fonts.googleapis.com/", "https://fonts.gstatic.com/"];
const EVERY = 12 * 60 * 60 * 1000;
const url = f => new URL(f, self.registration.scope).href;

/* index.html, then every local script, stylesheet and the files above. */
function appFiles(html){
  const out = ["index.html"];
  const re = /<(?:script[^>]*\ssrc|link[^>]*\shref)="([^"]+)"/g;
  let m;
  while((m = re.exec(html))){
    const f = m[1];
    if(/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(f)) continue;   // another site: fonts are handled apart
    if(!out.includes(f)) out.push(f);
  }
  for(const f of EXTRA) if(!out.includes(f)) out.push(f);
  return out;
}

async function fetchAll(){
  const first = await fetch(url("index.html"), { cache: "reload" });
  if(!first.ok) throw new Error("index.html " + first.status);
  const html = await first.text();
  const files = appFiles(html);
  const rest = await Promise.all(files.slice(1).map(async f => {
    const r = await fetch(url(f), { cache: "reload" });
    if(!r.ok) throw new Error(f + " " + r.status);
    return [f, r];
  }));
  return { html, entries: [["index.html", new Response(html, { headers: first.headers })], ...rest] };
}

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    const { entries } = await fetchAll();
    const cache = await caches.open(CACHE);
    await Promise.all(entries.map(([f, r]) => cache.put(url(f), r)));
    await cache.put(url("__checked"), new Response(String(Date.now())));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

async function refresh(){
  try{
    const cache = await caches.open(CACHE);
    const old = await cache.match(url("index.html"));
    const { html, entries } = await fetchAll();
    await cache.put(url("__checked"), new Response(String(Date.now())));
    if(old && (await old.text()) === html) return "current";
    await Promise.all(entries.map(([f, r]) => cache.put(url(f), r)));
    const clients = await self.clients.matchAll();
    for(const c of clients) c.postMessage({ type: "update-ready" });
    return "updated";
  }catch(e){ return "unreachable"; }
}

async function due(){
  const cache = await caches.open(CACHE);
  const t = await cache.match(url("__checked"));
  return !t || Date.now() - Number(await t.text()) > EVERY;
}

self.addEventListener("fetch", event => {
  const req = event.request;
  if(req.method !== "GET") return;
  if(FONTS.some(p => req.url.startsWith(p))){
    /* web fonts: kept after the first use, so they work offline too */
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(req);
      if(hit) return hit;
      const r = await fetch(req);
      if(r.ok || r.type === "opaque") cache.put(req, r.clone());
      return r;
    })());
    return;
  }
  if(!req.url.startsWith(self.registration.scope)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if(req.mode === "navigate"){
      const page = await cache.match(url("index.html"));
      if(page){
        event.waitUntil((async () => { if(await due()) await refresh(); })());
        return page;
      }
    } else {
      const hit = await cache.match(req, { ignoreSearch: true });
      if(hit) return hit;
    }
    return fetch(req);
  })());
});

/* "Check now": the same routine, on request. */
self.addEventListener("message", event => {
  if(!event.data || event.data.type !== "check-update") return;
  const port = event.ports && event.ports[0];
  event.waitUntil(refresh().then(status => port && port.postMessage({ status })));
});
