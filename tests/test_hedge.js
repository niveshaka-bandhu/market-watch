// Run: node tests/test_hedge.js   (from the project root)
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'data.js'), 'utf8');
let pass = 0, fail = 0; const ok = (c, m, x) => { c ? pass++ : fail++; console.log((c ? '  PASS ' : '  FAIL ') + m + (c || x === undefined ? '' : '  -> ' + x)); };
console.warn = () => {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bar = (d) => Date.parse(d + 'T03:45:00Z') / 1000;
const days = (n) => Array.from({ length: n }, (_, i) => new Date(Date.parse('2026-12-09T00:00:00Z') - (n - 1 - i) * 86400000).toISOString().slice(0, 10));
const yahooJson = (n) => { const ds = days(n), cl = ds.map((d, i) => 100 + i * 0.1); return { chart: { result: [{ meta: { symbol: 'T.NS', regularMarketPrice: cl[n - 1], regularMarketTime: Date.now() / 1000 }, timestamp: ds.map(bar), indicators: { quote: [{ close: cl, open: cl, high: cl, low: cl, volume: cl.map(() => 1) }] } }] } }; };

function make(o) {
  const st = { fetches: 0, backupCalls: 0, backupStartedAt: null, t0: Date.now() };
  const fakeFetch = async () => { st.fetches++; await sleep(o.yahooMs || 0); if (o.yahoo === 'down') return { ok: false, status: 403, text: async () => '' }; return { ok: true, status: 200, text: async () => JSON.stringify(yahooJson(300)) }; };
  const DS = new Function('fetch', src + '\nreturn DataService;')(fakeFetch);
  const rows = (n) => days(n).map((d, i) => [d, 50 + i, 52 + i, 49 + i, 51 + i, 1000]);
  DS.setBackup({ history: async () => { st.backupCalls++; st.backupStartedAt = Date.now() - st.t0; await sleep(o.backupMs || 0); if (o.backupFails) throw new Error('Apps Script down'); return { rows: rows(300), name: 'Backup Co' }; }, quotes: async () => [] }, { hedgeMs: o.hedge == null ? 300 : o.hedge });
  return { DS, st };
}
(async () => {
  console.log('\n== Yahoo fast: the backup is never asked');
  let e = make({ yahooMs: 50 }); let t = Date.now(); let r = await e.DS.loadAll('TCS.NS');
  ok(r.info.dataSource === 'yahoo' && e.st.backupCalls === 0 && Date.now() - t < 280, 'answers from Yahoo in ' + (Date.now() - t) + 'ms, backup calls: ' + e.st.backupCalls);

  console.log('\n== Yahoo hangs (a dead proxy): the backup starts after the short head start, not after the 8s timeout');
  e = make({ yahooMs: 4000, backupMs: 100 }); t = Date.now(); r = await e.DS.loadAll('TCS.NS'); const took = Date.now() - t;
  ok(r.info.dataSource === 'google' && took < 900, 'chart arrives from Google in ' + took + 'ms (it used to wait for Yahoo\'s whole timeout first)');
  ok(e.st.backupStartedAt >= 250 && e.st.backupStartedAt < 600, 'backup started ' + e.st.backupStartedAt + 'ms in (head start 300ms)');
  ok(!e.DS.yahooIsDown(), 'a Yahoo that is merely slow is NOT marked down');

  console.log('\n== Yahoo fails fast: the backup starts at once');
  e = make({ yahoo: 'down', backupMs: 50 }); t = Date.now(); r = await e.DS.loadAll('TCS.NS');
  ok(r.info.dataSource === 'google' && e.st.backupStartedAt < 150 && Date.now() - t < 400, 'no waiting for the head start: backup started at ' + e.st.backupStartedAt + 'ms');
  ok(e.DS.yahooIsDown(), 'a real failure plus a backup answer marks Yahoo down');
  const f = e.st.fetches; await e.DS.loadAll('INFY.NS'); ok(e.st.fetches === f, 'next load skips Yahoo entirely');

  console.log('\n== Yahoo slow but still wins the race');
  e = make({ yahooMs: 450, backupMs: 2000 }); t = Date.now(); r = await e.DS.loadAll('TCS.NS');
  ok(r.info.dataSource === 'yahoo' && Date.now() - t < 700, 'Yahoo answered first (' + (Date.now() - t) + 'ms), the slow backup result is ignored');
  await sleep(100); ok(!e.DS.yahooIsDown(), 'and Yahoo stays trusted');

  console.log('\n== Yahoo hangs, then FAILS after the backup already answered');
  e = make({ yahoo: 'down', yahooMs: 600, backupMs: 20 }); r = await e.DS.loadAll('TCS.NS');
  ok(r.info.dataSource === 'google', 'chart served by the backup first');
  await sleep(800); ok(e.DS.yahooIsDown(), 'when Yahoo then fails, it is marked down');

  console.log('\n== both fail');
  e = make({ yahoo: 'down', backupFails: true }); r = await e.DS.loadAll('TCS.NS');
  ok(!r.info.chartOk && /Apps Script down/.test(r.chartError) && !e.DS.yahooIsDown(), 'reports the backup\'s reason; a mistyped ticker does not switch Yahoo off: ' + r.chartError);
  e = make({ yahoo: 'down', backupFails: true, backupMs: 600, yahooMs: 0 }); t = Date.now(); r = await e.DS.loadAll('TCS.NS');
  ok(!r.info.chartOk && Date.now() - t >= 550, 'waits for the backup\'s verdict before giving up (' + (Date.now() - t) + 'ms)');
  e = make({ yahoo: 'down', yahooMs: 800, backupFails: true, backupMs: 10 }); r = await e.DS.loadAll('TCS.NS');
  ok(!r.info.chartOk && /Apps Script down/.test(r.chartError), 'backup fails first, Yahoo fails later: still one clean error');

  console.log('\n== no backup configured: unchanged behaviour');
  const DS = new Function('fetch', src + '\nreturn DataService;')(async () => ({ ok: false, status: 403, text: async () => '' }));
  r = await DS.loadAll('TCS.NS'); ok(!r.info.chartOk && /HTTP 403/.test(r.chartError), 'clear error: ' + r.chartError);
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
