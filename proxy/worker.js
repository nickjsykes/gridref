// Field Notes OS map proxy (Cloudflare Worker).
// The OS Data Hub key lives here as a secret, never in the public repo: the app asks
// /outdoor/{z}/{x}/{y}.png and this fetches OS Outdoor with the key added. On the Premium
// plan that goes to zoom 20 with OS MasterMap detail (zoom 17 up is premium; 16 and below
// is open data and free either way).
//
// Guard rails, since anyone can see this address in the app:
// - only answers pages from ALLOWED (Field Notes on GitHub Pages, and the local preview)
// - LIMITER: requests per minute per phone (wrangler.toml), so nobody can drain the allowance
// - tiles are cached at Cloudflare for 24 hours (the most OS allows for premium data), so a
//   tile is paid for at most once a day
//
// Usage counts (so Nick can show the app is used): POST /ping from the app once a day per
// phone, {id, v, team}: a random id made on the phone, the app version and the team (south,
// north or unknown). Stored in Workers KV as one key per phone per day, kept 400 days. No
// names, places, grid refs or IP addresses are stored. GET /stats?key=... (secret STATS_KEY)
// shows daily and weekly devices by team; add &format=json for the numbers.
const OS = "https://api.os.uk/maps/raster/v1/zxy/Outdoor_3857";
const TEAMS = ["south", "north", "unknown"];
const KEEP_S = 400 * 86400;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/ping") return ping(req, env);
    if (url.pathname === "/stats") return stats(req, env, url);
    const m = url.pathname.match(/^\/outdoor\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})\.png$/);
    if (req.method !== "GET" || !m) return new Response("Not found", { status: 404 });
    const [z, x, y] = m.slice(1).map(Number);
    if (z < 7 || z > 20) return new Response("Not found", { status: 404 });

    // Map tiles are fetched with crossOrigin, so the browser sends Origin; Referer as a fallback
    const origin = allowedOrigin(req, env);
    if (!origin) return new Response("Forbidden", { status: 403 });
    if (!(await underLimit(req, env))) return new Response("Slow down", { status: 429, headers: cors(origin) });

    const cache = caches.default;
    const key = new Request(`https://fieldnotes-tiles.cache/24h/outdoor/${z}/${x}/${y}.png`);
    let res = await cache.match(key);
    if (!res) {
      const up = await fetch(`${OS}/${z}/${x}/${y}.png?key=${env.OS_KEY}`);
      if (!up.ok) return new Response(null, { status: up.status, headers: cors(origin) });
      res = new Response(up.body, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" } });
      ctx.waitUntil(cache.put(key, res.clone()));
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors(origin))) out.headers.set(k, v);
    return out;
  },
};

function cors(origin) {
  return { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
}

function allowedOrigin(req, env) {
  const allowed = (env.ALLOWED || "").split(",").map((s) => s.trim()).filter(Boolean);
  const from = req.headers.get("Origin") || req.headers.get("Referer") || "";
  return allowed.find((a) => from === a || from.startsWith(a + "/"));
}

async function underLimit(req, env) {
  if (!env.LIMITER) return true;
  const { success } = await env.LIMITER.limit({ key: req.headers.get("CF-Connecting-IP") || "unknown" });
  return success;
}

// ---------- usage counts ----------
async function ping(req, env) {
  const origin = allowedOrigin(req, env);
  if (!origin) return new Response("Forbidden", { status: 403 });
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors(origin), "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type" } });
  if (req.method !== "POST") return new Response("Not found", { status: 404 });
  if (!env.STATS) return new Response("Not set up", { status: 503, headers: cors(origin) });
  if (!(await underLimit(req, env))) return new Response("Slow down", { status: 429, headers: cors(origin) });
  const text = await req.text();
  let body;
  try { body = text.length < 300 && JSON.parse(text); } catch {}
  // Only these three, in these shapes: anything else is refused, so nothing else can be stored
  if (!body || !/^[0-9a-f]{32}$/.test(body.id) || !/^\d{1,6}$/.test(String(body.v)) || !TEAMS.includes(body.team)) {
    return new Response("Bad ping", { status: 400, headers: cors(origin) });
  }
  const day = new Date().toISOString().slice(0, 10); // UTC
  await env.STATS.put(`d:${day}:${body.id}`, "", { expirationTtl: KEEP_S, metadata: { v: String(body.v), t: body.team } });
  return new Response("ok", { headers: { ...cors(origin), "Cache-Control": "no-store" } });
}

async function keyOk(given, env) {
  if (!env.STATS_KEY || !given) return false;
  const enc = new TextEncoder(), a = enc.encode(given), b = enc.encode(env.STATS_KEY);
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0; // every byte compared, so the time taken says nothing about how close a guess was
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// Monday of the (UTC) week a YYYY-MM-DD day falls in
function weekOf(day) {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

// Every ping kept, folded into days and weeks. A phone counts once a day and once a week; its
// team is the one it last named (a known team beats "unknown" that week)
export function tally(rows, today) {
  const days = new Map(), weeks = new Map(), versions = new Map(), ever = new Set();
  const since7 = new Date(Date.parse(today + "T00:00:00Z") - 6 * 86400000).toISOString().slice(0, 10);
  for (const { day, id, t, v } of rows) {
    ever.add(id);
    if (!days.has(day)) days.set(day, new Map());
    days.get(day).set(id, t);
    const w = weekOf(day);
    if (!weeks.has(w)) weeks.set(w, new Map());
    const wk = weeks.get(w);
    if (!wk.has(id) || t !== "unknown") wk.set(id, t);
    if (day >= since7) versions.set(v, (versions.get(v) || 0) + 1);
  }
  const count = (m) => {
    const c = { all: m.size, south: 0, north: 0, unknown: 0 };
    for (const t of m.values()) c[t] = (c[t] || 0) + 1;
    return c;
  };
  return {
    today,
    devicesEver: ever.size,
    daily: [...days].sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 60).map(([day, m]) => ({ day, ...count(m) })),
    weekly: [...weeks].sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 26).map(([week, m]) => ({ week, ...count(m) })),
    versionsLast7Days: Object.fromEntries([...versions].sort((a, b) => b[0] - a[0])),
  };
}

async function stats(req, env, url) {
  if (req.method !== "GET") return new Response("Not found", { status: 404 });
  if (!(await keyOk(url.searchParams.get("key"), env))) return new Response("Not found", { status: 404 });
  if (!env.STATS) return new Response("Not set up", { status: 503 });
  const rows = [];
  let cursor;
  do {
    const page = await env.STATS.list({ prefix: "d:", cursor });
    for (const k of page.keys) {
      const [, day, id] = k.name.split(":");
      rows.push({ day, id, t: k.metadata?.t || "unknown", v: k.metadata?.v || "?" });
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  const s = tally(rows, new Date().toISOString().slice(0, 10));
  const head = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };
  if (url.searchParams.get("format") === "json") return Response.json(s, { headers: head });
  return new Response(page(s), { headers: { ...head, "Content-Type": "text/html; charset=utf-8" } });
}

function page(s) {
  const max = Math.max(1, ...s.daily.map((d) => d.all), ...s.weekly.map((w) => w.all));
  const bar = (r) => `<span class="bar"><i class="s" style="width:${(r.south / max) * 100}%"></i><i class="n" style="width:${(r.north / max) * 100}%"></i><i class="u" style="width:${(r.unknown / max) * 100}%"></i></span>`;
  const rows = (list, key, label) => list.map((r) => `<tr><td>${label(r[key])}</td><td><b>${r.all}</b></td><td>${r.south}</td><td>${r.north}</td><td>${r.unknown}</td><td>${bar(r)}</td></tr>`).join("");
  const fmt = (d) => new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  const th = (first) => `<tr><th>${first}</th><th>Devices</th><th>South</th><th>North</th><th>Not yet known</th><th></th></tr>`;
  const vers = Object.entries(s.versionsLast7Days).map(([v, n]) => `v${v}: ${n}`).join(" · ") || "none";
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Field Notes usage</title>
<style>body{font:15px/1.4 system-ui,sans-serif;margin:16px;color:#1b1a15;max-width:760px}h1{font-size:20px}h2{font-size:16px;margin-top:24px}table{border-collapse:collapse;width:100%}th,td{text-align:right;padding:4px 8px;border-bottom:1px solid #e5e2d8;white-space:nowrap}th:first-child,td:first-child{text-align:left}td:last-child{width:40%}.bar{display:flex;height:10px;background:#f1efe8;border-radius:3px;overflow:hidden}.bar i{display:block}.s{background:#0b7a3b}.n{background:#1a73e8}.u{background:#b9b3a3}p{color:#5f5a4c}</style></head><body>
<h1>Field Notes usage</h1>
<p>Each phone sends one anonymous ping a day it's opened: a random id, the app version and its team (from the team reserve it's used near). <b>${s.devicesEver}</b> devices seen in all. Versions in use, last 7 days: ${vers}. Days and weeks in UTC.</p>
<h2>Weekly unique devices (weeks from Monday)</h2><table>${th("Week of")}${rows(s.weekly, "week", fmt)}</table>
<h2>Daily active devices</h2><table>${th("Day")}${rows(s.daily, "day", fmt)}</table>
<p><span class="bar" style="display:inline-flex;width:12px"><i class="s" style="width:100%"></i></span> South <span class="bar" style="display:inline-flex;width:12px"><i class="n" style="width:100%"></i></span> North <span class="bar" style="display:inline-flex;width:12px"><i class="u" style="width:100%"></i></span> Not yet known</p>
</body></html>`;
}
