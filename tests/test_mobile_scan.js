// Real-browser test at phone width: money button, chart fit, watchlist scan, mock card in Portfolio.
// Run: NODE_PATH=<dir with playwright and plotly.js-dist-min@2.27.0> node tests/test_mobile_scan.js
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const ROOT = path.join(__dirname, '..');
const PLOTLY = require.resolve('plotly.js-dist-min/plotly.min.js');
let fail = 0; const ok = (c, m, x) => { if (!c) fail++; console.log((c ? 'PASS ' : 'FAIL ') + m + (x === undefined ? '' : '  [' + x + ']')); };

function parseCSV(t){const rows=[];let row=[],f='',q=false;for(let i=0;i<t.length;i++){const c=t[i];if(q){if(c=='"'){if(t[i+1]=='"'){f+='"';i++;}else q=false;}else f+=c;}else{if(c=='"')q=true;else if(c==','){row.push(f);f='';}else if(c=='\n'){row.push(f.replace(/\r$/,''));rows.push(row);row=[];f='';}else f+=c;}}if(f||row.length){row.push(f);rows.push(row);}return rows;}
const gs = new Function(fs.readFileSync(path.join(ROOT, 'AppsScript_Screener.gs'), 'utf8') + '\nreturn {extractAll_};')();
const rows = parseCSV(fs.readFileSync(path.join(__dirname, 'fixtures', 'voltas.csv'), 'utf8'));
const w = Math.max(...rows.map((r) => r.length));
const sheet = gs.extractAll_({ getDataRange: () => ({ getDisplayValues: () => rows.map((r) => r.concat(Array(w - r.length).fill(''))) }) }, 'VOLTAS');
sheet.stable = true;
function yahoo(sym) {
  const n = 300, t = Array.from({ length: n }, (_, i) => Math.floor(Date.now() / 1000) - (n - i) * 86400);
  const c = t.map((_, i) => 800 + i * 0.5 + (i % 7) * 3);
  return { chart: { result: [{ meta: { symbol: sym, shortName: sym, regularMarketPrice: c[n - 1], chartPreviousClose: c[n - 2], regularMarketTime: Date.now() / 1000 }, timestamp: t, indicators: { quote: [{ close: c, open: c.map((x) => x - 1), high: c.map((x) => x + 4), low: c.map((x) => x - 4), volume: c.map(() => 1000) }] } }] } };
}

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const asked = [], errors = [];
  await ctx.route('**/*', (route) => {
    const u = new URL(route.request().url()), dec = decodeURIComponent(u.href);
    if (u.searchParams.get('callback')) {
      const act = u.searchParams.get('action'), tk = u.searchParams.get('ticker') || '';
      if (act === 'analyse') asked.push(tk);
      const body = act === 'analyse' && tk !== 'BADCO' ? { ok: true, data: sheet } : { ok: false, error: 'none' };
      return route.fulfill({ contentType: 'application/javascript', body: u.searchParams.get('callback') + '(' + JSON.stringify(body) + ')' });
    }
    const m = /finance\/chart\/([A-Z0-9^.&-]+)/.exec(dec);
    if (m) return /BADCO/.test(m[1]) ? route.fulfill({ status: 404, body: '' }) : route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(yahoo(m[1])) });
    if (/plotly/.test(u.href)) return route.fulfill({ contentType: 'application/javascript', body: fs.readFileSync(PLOTLY) });
    if (u.host === 'example.test') {
      const file = path.join(ROOT, u.pathname === '/' ? 'index.html' : u.pathname);
      if (fs.existsSync(file)) return route.fulfill({ path: file });
    }
    return route.abort();
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  const wide = () => page.evaluate(() => Math.max(document.documentElement.scrollWidth, window.innerWidth));
  const nav = (n) => page.click('.mnav-btn[data-nav="' + n + '"]');
  await page.goto('https://example.test/');

  ok(await page.isVisible('#money-top'), 'money button visible in the top bar');
  await page.click('#money-top');
  ok(await page.isVisible('#view-me'), 'it opens My Money');
  await nav('home');
  ok(!(await page.isVisible('#view-me')) && !(await page.$eval('#view-market', (e) => e.classList.contains('hidden'))), 'Home returns even with no stock loaded');

  await page.fill('#ticker-input', 'VOLTAS');
  await page.click('#analyse-btn');
  await page.waitForFunction(() => document.querySelector('#rolling-risk-chart .main-svg'), null, { timeout: 20000 });
  await nav('quality');
  await page.waitForTimeout(800);
  const box = await page.evaluate(() => { const c = document.querySelector('#rolling-risk-chart'), s = c.querySelector('.main-svg'), t = document.querySelector('#return-projection table'); return [c.clientWidth, Math.round(s.getBoundingClientRect().width), t ? t.scrollWidth : 0, t ? t.parentElement.clientWidth : 0]; });
  ok(box[1] <= box[0] + 1, 'rolling chart fits its card (card, chart)', box.slice(0, 2));
  ok(box[2] && box[2] <= box[3], 'projection table fits (table, card)', box.slice(2));
  ok(await wide() <= 390, 'no sideways page scroll on Quality', await wide());
  await page.locator('#rolling-risk-chart').screenshot({ path: '/tmp/t/chart.png' });

  const before = await page.evaluate(() => document.querySelector('#view-market').textContent);
  await page.evaluate(async () => {
    for (const s of ['TCS', 'INFY', 'BADCO']) await Vault.watchlist.add(s, '');
    await Vault.holdings.save ? null : null;
  });
  asked.length = 0;
  await page.click('#money-top');
  await page.click('.me-tab[data-me-tab="watch"]');
  await page.waitForFunction(() => Object.keys(JSON.parse(localStorage.getItem('quantScan:v1') || '{}')).length === 3, null, { timeout: 30000 });
  await page.waitForTimeout(500);
  const res = await page.evaluate(() => JSON.parse(localStorage.getItem('quantScan:v1')));
  ok(res.TCS.complete && res.TCS.fund && res.TCS.chart, 'scan gives fundamentals and chart', res.TCS.fund + ' / ' + res.TCS.chart);
  ok(!res.BADCO.complete, 'bad symbol reported as failed/partial', res.BADCO.error || 'partial');
  ok(asked.join() === 'TCS,INFY,BADCO', 'one request per stock, in order', asked.join());
  ok(await page.evaluate(() => App.currentTicker()) === 'VOLTAS', 'stock on screen is unchanged by the scan');
  ok(await page.evaluate(() => document.querySelector('#view-market').textContent) === before, 'analysis page text unchanged');
  ok(await wide() <= 390, 'report fits the phone', await wide());
  await page.screenshot({ path: '/tmp/t/watch.png' });

  await page.click('.me-tab[data-me-tab="portfolio"]');
  await page.click('[data-act="mock-open"]');
  await page.click('[data-act="game-start"]');
  await page.click('.me-tab[data-me-tab="portfolio"]');
  await page.waitForSelector('#me-pane-portfolio .me-stats');
  ok((await page.textContent('#me-pane-portfolio')).includes('Buy or sell'), 'mock game summary shows in Portfolio');
  await page.fill('#me-h-sym', 'TCS'); await page.fill('#me-h-qty', '2'); await page.fill('#me-h-cost', '900');
  await page.click('[data-act="hold-save"]');
  await page.click('#me-pane-portfolio td [data-act="trade"]');
  await page.waitForSelector('#me-t-sym');
  ok(await page.inputValue('#me-t-sym') === 'TCS', 'holding 🎮 button opens the ticket for that stock');
  ok(!errors.length, 'no page errors', errors.join('; '));
  await browser.close();
  console.log(fail ? fail + ' FAILED' : 'all passed');
})();
