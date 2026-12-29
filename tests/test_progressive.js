// Run: NODE_PATH=/path/to/node_modules node tests/test_progressive.js   (needs `npm install jsdom`)
const path = require('path'), fs = require('fs');
const ROOT = path.join(__dirname, '..');
let JSDOM, VirtualConsole;
try { ({ JSDOM, VirtualConsole } = require('jsdom')); } catch (e) { ({ JSDOM, VirtualConsole } = require('/tmp/e2e/node_modules/jsdom')); }
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0; const ok = (c, m, x) => { c ? pass++ : fail++; console.log((c ? '  PASS ' : '  FAIL ') + m + (c || x === undefined ? '' : '  -> ' + x)); };

function parseCSV(t){const rows=[];let row=[],f='',q=false;for(let i=0;i<t.length;i++){const c=t[i];if(q){if(c=='"'){if(t[i+1]=='"'){f+='"';i++;}else q=false;}else f+=c;}else{if(c=='"')q=true;else if(c==','){row.push(f);f='';}else if(c=='\n'){row.push(f.replace(/\r$/,''));rows.push(row);row=[];f='';}else f+=c;}}if(f||row.length){row.push(f);rows.push(row);}return rows;}
const gsApi = new Function(read('AppsScript_Screener.gs') + '\nreturn {extractAll_};')();
const VOLTAS = (() => { const rows = parseCSV(fs.readFileSync(path.join(__dirname, 'fixtures', 'voltas.csv'), 'utf8')); const w = Math.max(...rows.map((r) => r.length)); const data = rows.map((r) => { const c = r.slice(); while (c.length < w) c.push(''); return c; }); const out = gsApi.extractAll_({ getDataRange: () => ({ getDisplayValues: () => data }) }, 'VOLTAS'); out.stable = true; return { ok: true, data: out }; })();

function yahoo5y() {
  const n = 300, ds = Array.from({ length: n }, (_, i) => new Date(Date.parse('2026-12-09T00:00:00Z') - (n - 1 - i) * 86400000).toISOString().slice(0, 10));
  const cl = ds.map((d, i) => 800 + i * 0.5 + (i % 7));
  return { chart: { result: [{ meta: { symbol: 'VOLTAS.NS', shortName: 'Voltas', regularMarketPrice: cl[n - 1], regularMarketTime: Date.now() / 1000 }, timestamp: ds.map((d) => Date.parse(d + 'T03:45:00Z') / 1000), indicators: { quote: [{ close: cl, open: cl.map((c) => c - 1), high: cl.map((c) => c + 4), low: cl.map((c) => c - 4), volume: cl.map(() => 1000) }] } }] } };
}

async function boot(o) {
  const errors = [], jsonp = [];
  const vc = new VirtualConsole(); vc.on('jsdomError', (e) => errors.push(e.message)); vc.on('error', (...a) => errors.push(a.join(' ')));
  const page = read('index.html');
  const order = [...page.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]).filter((s) => s.startsWith('js/'));
  let html = page.replace(/<script src="[^"]+"><\/script>/g, '');
  html = html.replace('</body>', () => order.map((f) => '<script>' + read(f).replace(/<\/script/gi, '<\\/script') + '</script>').join('\n') + '</body>');
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://example.test/', virtualConsole: vc,
    beforeParse(w) {
      for (const [k, v] of Object.entries(o.storage || {})) w.localStorage.setItem(k, v);
      w.scrollTo = () => {}; w.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
      w.fetch = async (url) => { const dec = decodeURIComponent(url); const m = /\/v8\/finance\/chart\/([^?]+)\?interval=1d&range=5y/.exec(dec);
        if (!m || !o.yahoo || !/^VOLTAS/.test(m[1])) return { ok: false, status: 404, text: async () => '' };
        await sleep(o.yahooMs || 0); return { ok: true, status: 200, text: async () => JSON.stringify(yahoo5y()) }; };
      new w.MutationObserver((recs) => { for (const r of recs) for (const n of r.addedNodes) if (n.tagName === 'SCRIPT' && n.src && n.src.includes('callback=')) {
        const u = new URL(n.src), act = u.searchParams.get('action'), cb = u.searchParams.get('callback'); jsonp.push(act);
        const reply = (p, ms) => setTimeout(() => w[cb](w.JSON.parse(JSON.stringify(p))), ms);
        if (act === 'analyse') reply(/^VOLTAS/.test(u.searchParams.get('ticker')) ? VOLTAS : { ok: false, error: 'no such ticker' }, o.sheetMs);
        else if (act === 'history' || act === 'quotes') setTimeout(() => n.onerror && n.onerror(), 20); } }).observe(w.document, { childList: true, subtree: true });
    } });
  const w = dom.window; await new Promise((r) => (w.document.readyState === 'complete' ? r() : w.addEventListener('load', r))); await sleep(40);
  const d = w.document;
  return { w, d, errors, jsonp, snap: () => { const s = {}; for (let i = 0; i < w.localStorage.length; i++) { const k = w.localStorage.key(i); s[k] = w.localStorage.getItem(k); } return s; }, q: (s) => d.querySelector(s), vis: (s) => d.querySelector(s) && !d.querySelector(s).classList.contains('hidden') && d.querySelector(s).style.display !== 'none',
    txt: (s) => (d.querySelector(s) ? d.querySelector(s).textContent.replace(/\s+/g, ' ').trim() : ''),
    go: (t) => { d.querySelector('#ticker-input').value = t; d.querySelector('#analyse-btn').click(); } };
}

(async () => {
  console.log('\n[P1] chart ready in ~100ms, fundamentals take 1.5s: the chart must not wait');
  let A = await boot({ yahoo: true, yahooMs: 100, sheetMs: 1500 }); A.go('VOLTAS'); await sleep(700);
  ok(!A.vis('#loading') && A.vis('#main-content'), 'at 0.7s the spinner is gone and the analysis is on screen');
  ok(A.vis('#cache-banner') && /Price chart is ready/.test(A.txt('#cache-banner')) && /Fundamentals are still loading/.test(A.txt('#cache-banner')), 'banner explains fundamentals are still coming: "' + A.txt('#cache-banner') + '"');
  ok(!A.vis('#error-box'), 'and no scary "fundamentals unavailable" warning while they load');
  ok(/VOLTAS/.test(A.txt('#asset-title')) && !/Voltas Ltd/.test(A.txt('#asset-title')), 'title uses the ticker for now: ' + A.txt('#asset-title'));
  ok(!/Earnings Momentum/.test(A.q('#sheet-dashboard') ? A.q('#sheet-dashboard').innerHTML : ''), 'fundamental cards are not shown yet');
  await sleep(1500);
  ok(!A.vis('#cache-banner'), 'when the fundamentals land the banner goes away');
  ok(/Voltas Ltd/.test(A.txt('#asset-title')) && /Earnings Momentum/.test(A.q('#sheet-dashboard').innerHTML), 'the page fills in: company name and fundamental cards (Earnings Momentum)');
  ok(!A.vis('#error-box') && A.q('#er-eps') && A.q('#er-eps').value !== '', 'no warning, and the return calculator got its fundamentals-based EPS (' + (A.q('#er-eps') && A.q('#er-eps').value) + ')');
  ok(A.errors.filter((m) => !/Not implemented/.test(m)).length === 0, 'no page errors', A.errors.slice(0, 2).join(' | '));

  console.log('\n[P2] chart fails: behaves as before (spinner until the fundamentals arrive)');
  A = await boot({ yahoo: false, sheetMs: 700 }); A.go('VOLTAS'); await sleep(350);
  ok(A.vis('#loading') && !A.vis('#cache-banner'), 'spinner stays, no early banner');
  await sleep(1000);
  ok(!A.vis('#loading') && /Voltas Ltd/.test(A.txt('#asset-title')), 'then the fundamentals-only view appears');

  console.log('\n[P3] chart is SLOWER than the fundamentals');
  A = await boot({ yahoo: true, yahooMs: 1200, sheetMs: 300 }); A.go('VOLTAS'); await sleep(700);
  ok(A.vis('#loading') && !A.vis('#cache-banner'), 'no early banner while only the fundamentals are in');
  await sleep(1500);
  ok(!A.vis('#loading') && !A.vis('#cache-banner') && /Voltas Ltd/.test(A.txt('#asset-title')), 'everything shows once the chart lands, no leftover banner');

  console.log('\n[P4] switching ticker mid-load: the old response must not overwrite the new screen');
  A = await boot({ yahoo: true, yahooMs: 100, sheetMs: 1500 }); A.go('VOLTAS'); await sleep(500); A.go('ZZZ'); await sleep(2600);
  ok(!/Voltas/i.test(A.txt('#asset-title')) && /ZZZ/.test(A.txt('#asset-title')) || A.vis('#error-box'), 'the stale VOLTAS result was ignored: ' + A.txt('#asset-title'));
  ok(A.vis('#error-box') || !/Voltas Ltd/.test(A.txt('#asset-title')), 'the new ticker (which fails) is what the user sees');
  console.log('\n[P5] regression: a saved analysis still appears instantly on the next visit');
  A = await boot({ yahoo: true, yahooMs: 50, sheetMs: 200 }); A.go('VOLTAS'); await sleep(1500);
  const saved = A.snap();
  ok(Object.keys(saved).some((k) => k.startsWith('quantAnalysis:v1:VOLTAS')), 'the finished analysis was saved on the device');
  const B = await boot({ yahoo: true, yahooMs: 50, sheetMs: 3000, storage: saved }); B.go('VOLTAS'); await sleep(400);
  ok(/Voltas Ltd/.test(B.txt('#asset-title')) && !B.vis('#loading') && /saved analysis/i.test(B.txt('#cache-banner')) && !/Price chart is ready/.test(B.txt('#cache-banner')), 'saved analysis shown at once with its own banner (not the chart-only one): ' + B.txt('#cache-banner').slice(0, 70));
  await sleep(3200);
  ok(!B.vis('#cache-banner') && /Voltas Ltd/.test(B.txt('#asset-title')), 'and the banner clears when the fresh data lands');
  ok(B.errors.filter((m) => !/Not implemented/.test(m)).length === 0, 'no page errors', B.errors.slice(0, 2).join(' | '));
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
