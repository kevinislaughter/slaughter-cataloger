#!/usr/bin/env node
/* The installable app in Chromium, served over http on localhost (service workers need it):
   the manifest is valid and linked, sw.js registers and stores the app, and the app then
   opens and starts with the network cut.
   usage: node tools/test-pwa-browser.js */
const http = require('http'), fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '..');
let chromium; try { ({ chromium } = require('playwright')); } catch(e){ ({ chromium } = require(require('child_process').execSync('npm root -g').toString().trim() + '/playwright')); }
let failed = 0, passed = 0; const ok = (c, m) => { if(c) passed++; else { failed++; console.log('FAIL: ' + m); } };
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = http.createServer((q, s) => {
  let f = decodeURIComponent(q.url.split('?')[0]); if(f === '/') f = '/index.html';
  const p = path.join(ROOT, f);
  if(!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()){ s.writeHead(404); return s.end(); }
  s.writeHead(200, { 'content-type': TYPES[path.extname(p)] || 'application/octet-stream' }); fs.createReadStream(p).pipe(s);
});
(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://localhost:' + server.address().port + '/';
  const browser = await chromium.launch();
  const ctx = await browser.newContext(); const page = await ctx.newPage();
  const errors = []; page.on('pageerror', e => errors.push(String(e)));
  await ctx.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());   // the fonts are not needed to start
  await page.goto(base); await page.waitForSelector('#app *');
  const reg = await page.evaluate(async () => { const r = await navigator.serviceWorker.ready; return { scope: r.scope, active: !!r.active }; });
  ok(reg.active && reg.scope === base, 'the service worker registers and becomes active at the app\'s own address');
  const cached = await page.evaluate(async () => { const c = await caches.open('slaughter-cataloger-app'); return (await c.keys()).map(k => new URL(k.url).pathname); });
  for(const f of ['/index.html', '/js/ui/app.js', '/css/app.css', '/manifest.webmanifest', '/icons/icon-512.png']) ok(cached.includes(f), 'stored for offline: ' + f);
  const m = await page.evaluate(async () => { const l = document.querySelector('link[rel=manifest]'); const r = await fetch(l.href); return { ok: r.ok, j: await r.json() }; });
  ok(m.ok && m.j.display === 'standalone', 'the linked manifest loads');
  await page.reload(); await page.waitForSelector('#app *');
  ok(await page.evaluate(() => !!navigator.serviceWorker.controller), 'a second visit is controlled by the worker');
  await ctx.setOffline(true);
  await page.reload(); await page.waitForSelector('#app *', { timeout: 10000 });
  const text = await page.evaluate(() => document.body.innerText);
  ok(/Library/.test(text) && /Compiler/.test(text), 'with the network cut, the app opens and shows its stages');
  ok(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors[0] : ''));
  await browser.close(); server.close();
  if(failed){ console.log('FAILED ' + failed + ' of ' + (passed + failed) + ' installable-app browser checks.'); process.exit(1); }
  console.log('PASSED ' + passed + ' installable-app browser checks.');
})().catch(e => { console.log('ERROR: ' + (e && e.stack || e)); try { server.close(); } catch(_){} process.exit(1); });
