// node test/stats.test.js : the Worker's usage counts (proxy/worker.js), with a stand-in KV
const fs = require("fs"), path = require("path"), assert = require("assert");
const src = fs.readFileSync(path.join(__dirname, "../proxy/worker.js"), "utf8");

// Workers KV, in memory: put with metadata, list by prefix (in pages, as the real one does)
function fakeKV() {
  const m = new Map();
  return {
    m,
    async put(k, v, o) { m.set(k, { v, meta: o && o.metadata }); },
    async list({ prefix, cursor }) {
      const all = [...m.keys()].filter((k) => k.startsWith(prefix)).sort();
      const from = cursor ? +cursor : 0, keys = all.slice(from, from + 2).map((name) => ({ name, metadata: m.get(name).meta }));
      return from + 2 >= all.length ? { keys, list_complete: true } : { keys, list_complete: false, cursor: String(from + 2) };
    },
  };
}

(async () => {
  const W = await import("data:text/javascript," + encodeURIComponent(src));
  const env = { ALLOWED: "https://nickjsykes.github.io,http://localhost:8793", STATS: fakeKV(), STATS_KEY: "s3cret" };
  const send = (body, origin = "https://nickjsykes.github.io") =>
    W.default.fetch(new Request("https://w.example/ping", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers: { Origin: origin, "Content-Type": "text/plain" } }), env, {});
  const a = "a".repeat(32), b = "b".repeat(32), c = "c".repeat(32);

  assert.equal((await send({ id: a, v: "216", team: "south" })).status, 200);
  assert.equal((await send({ id: a, v: "216", team: "south" })).status, 200); // same phone, same day: one key
  assert.equal((await send({ id: b, v: "216", team: "unknown" })).status, 200);
  assert.equal((await send({ id: b, v: "216", team: "north" })).status, 200); // its team found later that day
  assert.equal((await send({ id: c, v: "215", team: "north" })).status, 200);
  assert.equal(env.STATS.m.size, 3, "one key per phone per day");
  // Refused: other sites, other shapes, anything extra that could carry a place
  assert.equal((await send({ id: a, v: "216", team: "south" }, "https://evil.example")).status, 403);
  assert.equal((await send({ id: "Nick", v: "216", team: "south" })).status, 400);
  assert.equal((await send({ id: a, v: "216", team: "SD 123 456" })).status, 400);
  assert.equal((await send({ id: a, v: "2.1.6", team: "south" })).status, 400);
  assert.equal((await send("not json")).status, 400);
  assert.equal(env.STATS.m.size, 3);
  for (const k of env.STATS.m.keys()) assert.match(k, /^d:\d{4}-\d\d-\d\d:[0-9a-f]{32}$/);

  // Stats: hidden without the key, counted with it
  const get = (q) => W.default.fetch(new Request("https://w.example/stats" + q), env, {});
  assert.equal((await get("")).status, 404);
  assert.equal((await get("?key=wrong!")).status, 404);
  const s = await (await get("?key=s3cret&format=json")).json();
  assert.deepEqual({ ...s.daily[0], day: 0 }, { day: 0, all: 3, south: 1, north: 2, unknown: 0 });
  assert.equal(s.weekly[0].all, 3);
  assert.equal(s.devicesEver, 3);
  assert.deepEqual(s.versionsLast7Days, { 216: 2, 215: 1 });
  const html = await (await get("?key=s3cret")).text();
  assert.match(html, /Field Notes usage/);

  // Weeks: a phone counts once a week, and a known team beats "unknown" that week
  const t = W.tally([
    { day: "2026-12-07", id: a, t: "unknown", v: "216" }, // Monday
    { day: "2026-12-09", id: a, t: "south", v: "216" },
    { day: "2026-12-13", id: a, t: "unknown", v: "216" }, // Sunday: same week
    { day: "2026-12-14", id: a, t: "south", v: "216" }, // next Monday
    { day: "2026-12-14", id: b, t: "north", v: "216" },
  ], "2026-12-14");
  assert.deepEqual(t.weekly.map((w) => [w.week, w.all, w.south, w.north, w.unknown]), [["2026-12-14", 2, 1, 1, 0], ["2026-12-07", 1, 1, 0, 0]]);
  assert.deepEqual(t.daily.map((d) => [d.day, d.all]), [["2026-12-14", 2], ["2026-12-13", 1], ["2026-12-09", 1], ["2026-12-07", 1]]);
  console.log("stats ok");
})().catch((e) => { console.error(String(e.stack || e).slice(0, 600)); process.exit(1); });
