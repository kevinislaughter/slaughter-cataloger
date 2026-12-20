#!/usr/bin/env node
/* The installable app: manifest, icons, and the offline helper (sw.js).
   usage: node tools/test-pwa.js
   Checks the manifest and icons; that sw.js reads every local file of the app from index.html
   (so nothing can be left out of the offline copy); that the single-file build carries no
   manifest or service worker; and, with a fake network and cache, that sw.js installs everything,
   opens offline, refreshes only when every file arrived and the app changed, swaps all files
   together, and never touches the catalog. */
const fs = require('fs'), path = require('path'), vm = require('vm'), cp = require('child_process');
const ROOT = path.resolve(__dirname, '..');
let failed = 0, passed = 0;
const ok = (c, m) => { if(c){ passed++; } else { failed++; console.log('FAIL: ' + m); } };
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

/* manifest and icons */
const man = JSON.parse(read('manifest.webmanifest'));
ok(man.display === 'standalone' && man.start_url === './' && man.scope === './', 'manifest: standalone, start_url and scope "./"');
ok(man.name && man.short_name && man.theme_color && man.background_color, 'manifest: names and colours');
const png = f => { const b = fs.readFileSync(path.join(ROOT, f)); return b.slice(0, 8).toString('hex') === '89504e470d0a1a0a' ? [b.readUInt32BE(16), b.readUInt32BE(20)] : null; };
for(const i of man.icons){
  const [w, h] = (i.sizes || '').split('x').map(Number), d = png(i.src);
  ok(d && d[0] === w && d[1] === h, 'manifest icon ' + i.src + ' is a PNG of ' + i.sizes);
}
ok(man.icons.some(i => i.purpose === 'maskable') && man.icons.some(i => i.sizes === '192x192') && man.icons.some(i => i.sizes === '512x512'),
   'manifest: 192, 512 and a maskable icon');
ok(png('icons/apple-touch-icon.png') && png('icons/favicon-32.png'), 'apple-touch-icon and favicon are PNGs');

/* sw.js reads its file list from index.html: every local script and stylesheet is in it */
const indexHtml = read('index.html'), swSrc = read('sw.js');
const sandbox = () => {
  const store = new Map(), listeners = {}, posted = [];
  const self = { registration: { scope: 'https://example.test/app/' }, addEventListener: (t, f) => { listeners[t] = f; },
    skipWaiting: async () => {}, clients: { claim: async () => {}, matchAll: async () => [{ postMessage: m => posted.push(m) }] } };
  const key = r => (typeof r === 'string' ? r : r.url).split('#')[0];
  const cache = { put: async (r, res) => { store.set(key(r), await res.clone().arrayBuffer().then(b => ({ b, status: res.status }))); },
    match: async (r, o) => { let k = key(r); if(o && o.ignoreSearch) k = k.split('?')[0];
      const v = store.get(k) || (o && o.ignoreSearch ? [...store].find(([x]) => x.split('?')[0] === k)?.[1] : null);
      return v ? new Response(v.b, { status: v.status }) : undefined; } };
  const caches = { open: async () => cache };
  return { self, caches, store, listeners, posted };
};
function load(net){
  const sb = sandbox();
  const ctx = vm.createContext({ self: sb.self, caches: sb.caches, URL, Response, Date, Promise, Number, String, Error, Array, fetch: net.fetch });
  vm.runInContext(swSrc, ctx);
  const event = (type, extra) => { let p; const e = Object.assign({ waitUntil: x => { p = x; }, respondWith: x => { p = x; } }, extra); sb.listeners[type](e); return p; };
  return Object.assign(sb, { event });
}
const files = {};
const assets = [...indexHtml.matchAll(/<script[^>]*\ssrc="([^"]+)"|<link[^>]*\shref="([^"]+)"/g)].map(m => m[1] || m[2]).filter(f => !/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(f));
ok(assets.length > 20, 'index.html lists the app\'s files (' + assets.length + ')');
for(const a of assets) ok(fs.existsSync(path.join(ROOT, a.split('?')[0])), 'index.html names a file that exists: ' + a);
for(const f of ['manifest.webmanifest', ...man.icons.map(i => i.src), 'icons/apple-touch-icon.png', 'icons/favicon-32.png']) ok(assets.includes(f) || fs.existsSync(path.join(ROOT, f)), 'file exists: ' + f);
const make = (html) => { const m = { 'index.html': html }; for(const a of assets) m[a] = 'content of ' + a; for(const i of man.icons) m[i.src] = 'icon'; m['icons/apple-touch-icon.png'] = 'icon'; m['icons/favicon-32.png'] = 'icon'; return m; };
const BASE = 'https://example.test/app/';

(async () => {
  let remote = make(indexHtml), log = [], down = false;
  const net = { fetch: async u => { u = typeof u === 'string' ? u : u.url; log.push(u);
    if(down) throw new TypeError('offline');
    const f = u.replace(BASE, ''); if(!(f in remote)) return new Response('', { status: 404 }); return new Response(remote[f], { status: 200 }); } };
  const w = load(net);

  /* install: every file of the app is stored */
  await w.event('install');
  const stored = f => w.store.has(BASE + f);
  ok(['index.html', ...assets, 'icons/icon-512.png'].every(stored), 'install stores index.html, every script and stylesheet, the manifest and the icons');
  ok(!log.some(u => !u.startsWith(BASE)), 'install fetches nothing from another site');
  ok(!log.some(u => /SCAT_|\.csv/i.test(u)), 'install never asks for a catalog file');

  /* open offline */
  down = true; log = [];
  const nav = await w.event('fetch', { request: { method: 'GET', url: BASE, mode: 'navigate' } });
  ok(nav && await nav.text() === indexHtml, 'a visit with no network is answered with the stored index.html');
  const js = await w.event('fetch', { request: { method: 'GET', url: BASE + assets.find(a => /\.js/.test(a)) + '?v=1', mode: 'no-cors' } });
  ok(js && (await js.text()).startsWith('content of'), 'a script is answered from the store, ignoring a ?query');

  /* a failed refresh changes nothing */
  let r = await new Promise(res => w.event('message', { data: { type: 'check-update' }, ports: [{ postMessage: res }] }));
  ok(r.status === 'unreachable', 'no network: "unreachable"');
  down = false;

  /* current: same index.html, nothing replaced */
  const before = JSON.stringify([...w.store.keys()].sort());
  r = await new Promise(res => w.event('message', { data: { type: 'check-update' }, ports: [{ postMessage: res }] }));
  ok(r.status === 'current' && w.posted.length === 0, 'unchanged app: "current", no message to windows');

  /* a changed app: all files swapped together, windows told */
  remote = make(indexHtml + '\n<!-- v2 -->'); remote[assets.find(a => /\.js/.test(a))] = 'NEW SCRIPT';
  r = await new Promise(res => w.event('message', { data: { type: 'check-update' }, ports: [{ postMessage: res }] }));
  const a0 = assets.find(a => /\.js/.test(a));
  ok(r.status === 'updated' && w.posted.some(m => m.type === 'update-ready'), 'changed app: "updated" and windows told');
  ok(new TextDecoder().decode(w.store.get(BASE + a0).b) === 'NEW SCRIPT', 'the new script is stored');
  ok(JSON.stringify([...w.store.keys()].sort()) === before, 'the same set of files, none lost');

  /* one file missing: nothing replaced (all or nothing) */
  const keep = new TextDecoder().decode(w.store.get(BASE + 'index.html').b);
  remote = make(indexHtml + '\n<!-- v3 -->'); delete remote[assets.find(a => /\.css/.test(a))];
  r = await new Promise(res => w.event('message', { data: { type: 'check-update' }, ports: [{ postMessage: res }] }));
  ok(r.status === 'unreachable' && new TextDecoder().decode(w.store.get(BASE + 'index.html').b) === keep, 'a file that fails to arrive: nothing is replaced');

  /* fonts: kept after first use; other sites and non-GET left alone */
  remote = make(indexHtml); const FONT = 'https://fonts.gstatic.com/s/x.woff2';
  const fnet = { fetch: async u => new Response('font', { status: 200 }) };
  const w2 = load({ fetch: async u => (typeof u === 'string' ? u : u.url).startsWith(BASE) ? new Response(remote[(typeof u === 'string' ? u : u.url).replace(BASE, '')] || '', { status: 200 }) : fnet.fetch(u) });
  await w2.event('install');
  const fr = await w2.event('fetch', { request: { method: 'GET', url: FONT, mode: 'cors' } });
  const fbody = fr && await fr.text(); await new Promise(r => setTimeout(r, 20));
  ok(fbody === 'font' && w2.store.has(FONT), 'a web font is stored on first use');
  ok(w2.event('fetch', { request: { method: 'GET', url: 'https://other.test/x.js', mode: 'no-cors' } }) === undefined, 'a request to another site is not handled');
  ok(w2.event('fetch', { request: { method: 'POST', url: BASE, mode: 'cors' } }) === undefined, 'a non-GET request is not handled');

  /* the single-file build has no manifest or service worker */
  const out = path.join(require('os').tmpdir(), 'sc-pwa-built-' + process.pid + '.html');
  cp.execFileSync('python3', [path.join(ROOT, 'tools/build.py'), out], { stdio: 'ignore' });
  const built = fs.readFileSync(out, 'utf8'); fs.unlinkSync(out);
  ok(!/serviceWorker|manifest\.webmanifest|<!-- pwa|<!-- \/pwa/.test(built), 'the single-file build carries no manifest, service worker or marker');
  ok(/rel="manifest"/.test(indexHtml) && /serviceWorker\.register\("sw\.js"\)/.test(indexHtml) && /\^https\?:\$/.test(indexHtml), 'index.html registers sw.js, and only over http or https');

  /* sw.js touches no catalog and has no write path beyond its own cache */
  ok(!/showDirectoryPicker|FileSystem|indexedDB|localStorage/.test(swSrc), 'sw.js does not use folder, IndexedDB or localStorage access');

  if(failed){ console.log('FAILED ' + failed + ' of ' + (passed + failed) + ' installable-app checks.'); process.exit(1); }
  console.log('PASSED ' + passed + ' installable-app checks.');
})().catch(e => { console.log('ERROR: ' + (e && e.stack || e)); process.exit(1); });
