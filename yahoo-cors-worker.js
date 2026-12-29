// Cloudflare Worker: your own private Yahoo Finance relay (free plan: 100,000 requests/day).
// OPTIONAL. The app already falls back to Google Finance (about 20 minutes delayed) through
// your Apps Script. Deploy this if you want live, undelayed prices.
//
// Setup (about 5 minutes, no card needed):
// 1. dash.cloudflare.com -> sign up (free) -> Workers & Pages -> Create -> Create Worker.
// 2. Name it e.g. "yahoo-proxy", press Deploy, then "Edit code".
// 3. Delete everything, paste this whole file, press Deploy.
// 4. Copy the address it shows, like https://yahoo-proxy.YOURNAME.workers.dev
// 5. In js/data.js put it on the YAHOO_PROXY_WORKER line (about line 9), then upload data.js.
//
// What it will and won't do: it only answers requests from the websites listed below, only
// forwards to Yahoo's chart API, and only passes on the few parameters the app uses. It cannot
// be used to fetch other sites.

// >>> EDIT: the address(es) your app is served from (scheme + host only, no path, no slash).
const ALLOWED_ORIGINS = ['https://niveshaka-bandhu.github.io'];
// <<<

const ALLOWED_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
const CHART_PATH = /^\/v8\/finance\/chart\/[^/]+$/;
const PASS_PARAMS = ['interval', 'range', 'period1', 'period2', 'events', 'includePrePost'];
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function cors(origin) {
  const h = new Headers({ Vary: 'Origin' });
  if (origin) {
    h.set('Access-Control-Allow-Origin', origin);
    h.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
    h.set('Access-Control-Allow-Headers', 'Content-Type');
    h.set('Access-Control-Max-Age', '86400');
  }
  return h;
}

function reply(body, status, origin, extra) {
  const h = cors(origin);
  if (extra) Object.keys(extra).forEach((k) => h.set(k, extra[k]));
  return new Response(body, { status, headers: h });
}

// Long histories change slowly; short windows should be fresh.
function ttlFor(range) {
  return range === '5y' || range === '10y' || range === 'max' ? 600 : 45;
}

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin');
    const allowOrigin = origin && ALLOWED_ORIGINS.includes(origin) ? origin : null;

    if (request.method === 'OPTIONS') {
      return reply(null, allowOrigin ? 204 : 403, allowOrigin);
    }
    if (request.method !== 'GET') return reply('Method not allowed', 405, allowOrigin);
    // A browser always sends Origin; one we don't recognise is refused outright.
    if (origin && !allowOrigin) return reply('This website is not allowed to use this proxy', 403, null);

    const raw = new URL(request.url).searchParams.get('url');
    if (!raw) return reply('Missing ?url= parameter', 400, allowOrigin);
    let target;
    try {
      target = new URL(raw);
    } catch (e) {
      return reply('Invalid url parameter', 400, allowOrigin);
    }
    if (!ALLOWED_HOSTS.includes(target.hostname) || !CHART_PATH.test(target.pathname)) {
      return reply('This proxy only forwards Yahoo Finance chart requests', 403, allowOrigin);
    }

    // Rebuild the query from the allow-list instead of forwarding whatever came in.
    const query = new URLSearchParams();
    PASS_PARAMS.forEach((k) => {
      if (target.searchParams.has(k)) query.set(k, target.searchParams.get(k));
    });
    const ttl = ttlFor(query.get('range'));

    // Try the requested Yahoo host, then the other one if it refuses or errors.
    const hosts = [target.hostname].concat(ALLOWED_HOSTS.filter((h) => h !== target.hostname));
    let last = null;
    for (const host of hosts) {
      const url = 'https://' + host + target.pathname + '?' + query.toString();
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': UA, Accept: 'application/json' },
          cf: { cacheTtl: ttl, cacheEverything: true }
        });
        if (res.ok) {
          const body = await res.arrayBuffer();
          return reply(body, 200, allowOrigin, {
            'Content-Type': res.headers.get('Content-Type') || 'application/json',
            'Cache-Control': 'public, max-age=' + Math.min(ttl, 60)
          });
        }
        last = { status: res.status, body: await res.arrayBuffer(), type: res.headers.get('Content-Type') };
      } catch (e) {
        last = { error: e };
      }
    }
    if (last && last.status) {
      return reply(last.body, last.status, allowOrigin, { 'Content-Type': last.type || 'application/json' });
    }
    return reply('Upstream fetch failed: ' + ((last && last.error && last.error.message) || 'unknown'), 502, allowOrigin);
  }
};
