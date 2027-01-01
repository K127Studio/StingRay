/**
 * Compares headless CMSs that run on your own machine: same Node, same SQLite, same records, same indexes, same questions.
 * How and why: README.md.
 *
 *   node benchmarks/run.mjs install            into BENCH_DIR (default benchmarks/.work)
 *   node benchmarks/run.mjs seed 10000         empties and fills the databases
 *   node benchmarks/run.mjs check              the answers must say the same
 *   node benchmarks/run.mjs measure [rounds]   writes results/<posts>.json
 *
 * On PostgreSQL instead of SQLite: BENCH_POSTGRES, see postgres.mjs.
 */
import { execFile, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, platform, release, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as stingray from "./systems/stingray.mjs";
import * as strapi from "./systems/strapi.mjs";
import * as directus from "./systems/directus.mjs";
import * as payload from "./systems/payload.mjs";
import * as postgres from "./postgres.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const WORK = resolve(process.env.BENCH_DIR ?? join(HERE, ".work"));
const only = process.env.ONLY?.split(",");
const systems = Object.entries({ stingray, directus, payload, strapi }).map(([id, s], i) => ({ id, ...s, dir: join(WORK, id), port: 48100 + i, env: (port) => s.env(port, postgres.addressOf({ id })) })).filter((s) => !only || only.includes(s.id));
const AUTHORS = 100, TAGS = 200, CATEGORIES = 50, TAGS_PER_POST = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const childEnv = (extra) => ({ ...process.env, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, String(v)])) });
const exec = (args, cwd, env = {}) => promisify(execFile)(process.execPath, args, { cwd, env: childEnv(env), maxBuffer: 1e8 }).catch((e) => { throw new Error(`${args.join(" ")}\n${e.stdout?.slice(-3000)}\n${e.stderr?.slice(-3000)}`); });

/* ------------------------------------------------------------------ servers */

async function startServer(s) {
  if (await fetch(`http://127.0.0.1:${s.port}`).then(() => true, () => false)) throw new Error(`Port ${s.port} is taken: ${s.name} would not be the one measured`);
  const from = performance.now();
  const child = spawn(process.execPath, s.start, { cwd: s.dir, env: childEnv({ NODE_ENV: "production", ...s.env(s.port) }) });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (output = (output + d).slice(-4000)));
  const url = `http://127.0.0.1:${s.port}`;
  for (;;) {
    const status = await fetch(url + s.health).then((r) => r.status, () => 0);
    if (status && status < 500 && status !== 404) break;
    if (child.exitCode !== null || performance.now() - from > 400_000) {
      child.kill();
      throw new Error(`${s.name} did not start (last answer ${status})\n${output}`);
    }
    await sleep(25);
  }
  const startMs = Math.round(performance.now() - from);
  const call = async (method, path, body, headers = s.headers(s.dir)) => {
    const r = await fetch(url + path, { method, headers: { ...headers, ...(body && { "content-type": "application/json" }) }, body: body && JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${s.name} ${method} ${path}: ${r.status} ${text.slice(0, 500)}\n${output.slice(-1500)}`);
    return text ? JSON.parse(text) : null;
  };
  const stop = async () => {
    if (child.exitCode !== null) return;
    const gone = new Promise((r) => child.once("exit", r));
    child.kill();
    await gone;
  };
  return { ...s, url, child, call, stop, startMs, output: () => output };
}
const withServer = async (s, job) => {
  const server = await startServer(s);
  try {
    return await job(server);
  } finally {
    await server.stop();
  }
};

/* ------------------------------------------------------------------ records */

const WORDS = "manta reef tide coral wave current lagoon drift shell kelp pearl anchor harbor storm island".split(" ");
const BODY = Array.from({ length: 160 }, (_, i) => WORDS[(i * 7 + (i >> 3)) % WORDS.length]).join(" ");
/** Record `id` out of `size`. Without chance: the same for everyone, and the expected answers can be worked out. Made when asked, so ten million never sit in memory. */
const postOf = (id, size) => ({
  id, title: `${WORDS[id % 15]} ${WORDS[(id * 7) % 15]} number ${id}`, slug: `post-${id}`, category: `cat-${id % CATEGORIES}`, views: (id * 7919) % 100_000, body: `${id} ${BODY}`,
  published: new Date(Date.UTC(2020, 0, 1) + ((id * 7919) % size) * 60_000).toISOString(), author: 1 + (id % AUTHORS),
});
const tagIds = (id) => Array.from({ length: TAGS_PER_POST }, (_, i) => 1 + ((id * 13 + i * 67) % TAGS));
function dataset(size) {
  const list = (n, make) => Array.from({ length: n }, (_, i) => make(i + 1));
  const each = (make) => ({ *[Symbol.iterator]() { for (let id = 1; id <= size; id++) yield* make(id); } });
  return {
    authors: list(AUTHORS, (id) => ({ id, name: `Author ${id}` })), tags: list(TAGS, (id) => ({ id, name: `Tag ${id}` })),
    posts: each((id) => [postOf(id, size)]),
    /** Post, tag, and which one of the post it is. */
    links: each((id) => tagIds(id).map((t, i) => [id, t, i + 1])),
  };
}
/** The posts from the newest: `published` is id * 7919 modulo the size, turned back into the id. */
function* newestFirst(size) {
  let inverse = 1n;
  for (let r = BigInt(size), newR = 7919n % r, t = 0n, newT = 1n; newR; ) {
    const k = r / newR;
    [t, newT, r, newR] = [newT, t - k * newT, newR, r - k * newR];
    inverse = t;
  }
  const n = BigInt(size);
  for (let rank = n - 1n; rank >= 0n; rank--) yield postOf(Number((((rank * inverse) % n) + n) % n) || size, size);
}
const first = (n, posts, keep = () => true) => {
  const out = [];
  for (const p of posts) if (keep(p) && out.push(p) === n) break;
  return out;
};

const sizeFile = join(WORK, "size.json");
const size = () => JSON.parse(readFileSync(sizeFile, "utf8"));

/** The indexes any careful developer would add, the same columns in every database. */
function index(db, { posts, slug, category, published, author, join: link }) {
  const add = (name, table, ...columns) => db.exec(`CREATE INDEX IF NOT EXISTS "bench_${name}" ON "${table}" (${columns.map((c) => `"${c}"`).join(", ")})`);
  add("slug", posts, slug);
  add("published", posts, published);
  add("category", posts, category, published);
  // Directus makes no index on relations; the others do.
  if (author) add("author", posts, author);
  if (link) add("post", link[0], link[1]), add("tag", link[0], link[2]);
  db.exec("ANALYZE");
}

const indexPostgres = (s) => async (client) => {
  const { posts, slug, category, published, author, join: link } = s.columns;
  // Stingray puts empty values first, as SQLite does, and its own indexes say so.
  const nulls = s.id === "stingray" ? " NULLS FIRST" : "";
  const add = (name, table, ...columns) => client.query(`CREATE INDEX IF NOT EXISTS "bench_${name}" ON "${table}" (${columns.map((c) => `"${c}"${nulls}`).join(", ")})`);
  await add("slug", posts, slug);
  await add("published", posts, published);
  await add("category", posts, category, published);
  if (author) await add("author", posts, author);
  if (link) await add("post", link[0], link[1]), await add("tag", link[0], link[2]);
  // What Stingray's text index is on PostgreSQL: anyone can have it, so everyone gets it.
  await client.query("CREATE EXTENSION IF NOT EXISTS pg_trgm");
  if (s.id !== "stingray") await client.query(`CREATE INDEX IF NOT EXISTS "bench_title" ON "${posts}" USING gin ("title" gin_trgm_ops)`);
};

/** Each system in a process of its own; the big ones two at a time, not to choke the disk. */
async function seed(count) {
  const queue = [...systems];
  const failed = [];
  await Promise.all(Array.from({ length: count > 100_000 ? 2 : 4 }, async () => {
    for (let s; (s = queue.shift()); ) {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "seed-one", String(count)], { env: childEnv({ ONLY: s.id }), stdio: "inherit" });
      const code = await new Promise((r) => child.once("exit", r));
      if (code) failed.push(s.name);
    }
  }));
  if (failed.length) throw new Error(`Not filled: ${failed.join(", ")}`);
  writeFileSync(sizeFile, JSON.stringify(count));
}

/** The tests that write leave thousands of records behind, more in the faster systems: up to 100,000 records each round starts again from a copy. */
const freshFile = (s) => s.dbFile(s.dir) + ".fresh";
function keepFresh(s) {
  const db = new DatabaseSync(s.dbFile(s.dir));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  copyFileSync(s.dbFile(s.dir), freshFile(s));
}
function restore(s) {
  if (!existsSync(freshFile(s))) return;
  for (const end of ["-wal", "-shm", "-journal"]) rmSync(s.dbFile(s.dir) + end, { force: true });
  copyFileSync(freshFile(s), s.dbFile(s.dir));
}

async function seedPostgres(s, count) {
  const t = performance.now();
  const serve = (job) => withServer(s, ({ call }) => job(call));
  await postgres.empty(s);
  await s.prepare(s.dir, { exec, serve, postgres: postgres.addressOf(s) });
  if (s.id === "strapi") await withServer(s, async () => {});
  await postgres.fill(s, s.dir, dataset(count), indexPostgres(s));
  await s.finish?.(serve);
  if (count <= 100_000) await postgres.keepFresh(s);
  console.log(s.name, "ready in", Math.round((performance.now() - t) / 1000), "s,", await postgres.megabytes(s), "MB");
}

async function seedOne(s, count) {
  if (postgres.server) return seedPostgres(s, count);
  const t = performance.now();
  rmSync(freshFile(s), { force: true });
  const serve = (job) => withServer(s, ({ call }) => job(call));
  await s.prepare(s.dir, { exec, serve });
  if (!existsSync(s.dbFile(s.dir)) || s.id === "strapi") await withServer(s, async () => {}); // makes its tables at the start
  const db = new DatabaseSync(s.dbFile(s.dir));
  try {
    // Nothing to protect yet, so no journal; the indexes are made at the end, all at once.
    const journal = db.prepare("PRAGMA journal_mode").get().journal_mode;
    db.exec("PRAGMA foreign_keys = OFF; PRAGMA cache_size = -1000000; PRAGMA synchronous = OFF; PRAGMA journal_mode = OFF");
    const indexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all();
    for (const i of indexes) db.exec(`DROP INDEX "${i.name}"`);
    db.exec("BEGIN");
    s.seed(db, dataset(count));
    db.exec("COMMIT");
    for (const i of indexes) db.exec(i.sql);
    index(db, s.columns);
    db.exec(`PRAGMA journal_mode = ${journal}`);
  } finally {
    db.close();
  }
  await s.finish?.(serve);
  if (count <= 100_000) keepFresh(s);
  console.log(s.name, "ready in", Math.round((performance.now() - t) / 1000), "s,", Math.round(statSync(s.dbFile(s.dir)).size / 1e6), "MB");
}

/* ------------------------------------------------------------------ questions */

const pick = (n, i) => 1 + ((i * 7907) % n);
const SCENARIOS = {
  byId: { title: "One record by id", args: (i, n) => [pick(n, i)] },
  bySlug: { title: "One record by slug", args: (i, n) => [`post-${pick(n, i)}`] },
  newest: { title: "Latest 25", args: () => [] },
  category: { title: "Latest 25 of a category", args: (i) => [`cat-${i % CATEGORIES}`] },
  withRelations: { title: "25 with author and tags", args: (i) => [1 + (i % 20)] },
  byTag: { title: "Latest 25 with a tag", args: (i) => [1 + (i % TAGS)] },
  authorsWithPosts: { title: "10 authors, 5 posts each", args: (i) => [1 + (i % 10)] },
  contains: { title: "Text in the title", args: (i, n) => [String(pick(n, i)).padStart(3, "7")] },
  create: { title: "Create", write: true, args: (i) => [{ title: `new ${i}`, slug: `new-${process.pid}-${i}-${Date.now()}`, category: "written", views: 1, body: BODY, published: "2019-01-01T00:00:00.000Z", author: 1 + (i % AUTHORS) }] },
  update: { title: "Update", write: true, args: (i, n) => [pick(n, i), { views: i }] },
};

async function check() {
  const n = size();
  const slugs = (keep) => first(25, newestFirst(n), keep).map((p) => p.slug);
  const tagsOf = (id) => tagIds(id).map((t) => `Tag ${t}`).sort();
  let failed = 0;
  for (const s of systems)
    await withServer(s, async (server) => {
      const ask = async (scenario, ...args) => s.rows(await server.call(...((r) => [r.method ?? "GET", r.path, r.body])(s.requests[scenario](...args))));
      const same = (what, got, expected) => {
        const ok = JSON.stringify(got) === JSON.stringify(expected);
        if (!ok) failed++;
        console.log(ok ? "ok  " : "FAIL", s.name.padEnd(9), what, ok ? "" : `\n  got      ${JSON.stringify(got)?.slice(0, 300)}\n  expected ${JSON.stringify(expected).slice(0, 300)}`);
      };
      const one = postOf(123, n);
      for (const [scenario, arg] of [["byId", one.id], ["bySlug", one.slug]]) same(scenario, (await ask(scenario, arg)).map((r) => [r.title, r.slug, r.body.length, r.views]), [[one.title, one.slug, one.body.length, one.views]]);
      const latest = await ask("newest");
      same("newest", latest.map((r) => r.slug), slugs());
      same("newest has no body", latest.some((r) => "body" in r), false);
      same("category", (await ask("category", "cat-7")).map((r) => r.slug), slugs((p) => p.category === "cat-7"));
      const page = first(50, newestFirst(n)).slice(25);
      const related = await ask("withRelations", 2);
      same("withRelations", related.map((r) => [r.slug, s.authorOf(r), s.tagsOf(r).sort()]), page.map((p) => [p.slug, `Author ${p.author}`, tagsOf(p.id)]));
      same("byTag", (await ask("byTag", 9)).map((r) => r.slug), slugs((p) => tagIds(p.id).includes(9)));
      same("contains", (await ask("contains", "123")).map((r) => r.slug), slugs((p) => p.title.includes("123")));
      if (s.requests.authorsWithPosts) {
        const authors = await ask("authorsWithPosts", 2);
        const title = (p) => p.title ?? p;
        same("authorsWithPosts", authors.map((a) => [a.name, (a.posts.docs ?? a.posts).map(title)]), Array.from({ length: 10 }, (_, i) => [`Author ${i + 11}`, [0, 1, 2, 3, 4].map((k) => postOf(i + 10 + k * AUTHORS, n).title)]));
      }
      await ask("create", { ...SCENARIOS.create.args(1)[0], slug: "check-create" });
      same("create", (await ask("bySlug", "check-create")).map((r) => r.category), ["written"]);
      await ask("update", one.id, { views: 5 });
      same("update", (await ask("byId", one.id)).map((r) => [r.views, r.title]), [[5, one.title]]);
      await ask("update", one.id, { views: one.views });
    });
  if (failed) throw new Error(`${failed} answers differ`);
}

/* ------------------------------------------------------------------ measuring */

/** Megabytes held by a process and all those it started. */
const memory = async (pid) => {
  const [file, args] = platform() === "win32"
    ? ["powershell", ["-NoProfile", "-c", 'Get-CimInstance Win32_Process | % { "$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize / 1024)" }']]
    : ["ps", ["-eo", "pid=,ppid=,rss="]];
  const all = (await promisify(execFile)(file, args)).stdout.trim().split("\n").map((line) => line.trim().split(/\s+/).map((x) => Number(x.replace(",", "."))));
  const sum = (id) => all.reduce((total, [p, parent, kb]) => total + (p === id ? kb : 0) + (parent === id && p !== id ? sum(p) : 0), 0);
  return sum(pid) / 1024;
};

/** Seconds after which an answer is given up, and milliseconds beyond which questions are only asked one at a time. */
const PATIENCE = Number(process.env.BENCH_PATIENCE ?? 60);
const SLOW = 2500;

/** One question of the list, measured alone and with 16 at a time. */
async function scenario(server, id, start, seconds, note) {
  const from = start + 11; // not the first question: record 1 makes a text that is in many titles
  // The first answer may have to read the disk: a slow one gets a second chance.
  let probe = await load(server, id, 1, 0, from, { patience: PATIENCE });
  if (probe.p50 > SLOW) probe = await load(server, id, 1, 0, from + 1, { patience: PATIENCE });
  if (probe.p50 > SLOW) {
    const alone = await load(server, id, 1, 0, from + 2, { patience: PATIENCE, atLeast: 3 });
    return { ms: alone.p50, p95: null, rps: 1000 / alone.p50, alone: true, reconnects: alone.reconnects };
  }
  if (probe.p50 < 500) await load(server, id, 8, 1, from); // warm-up, not counted
  const [alone, many] = await whenSteady(async () => {
    const alone = await load(server, id, 1, Math.max(1, seconds / 2), from + 1e5, { patience: PATIENCE, atLeast: 3 });
    return [alone, await load(server, id, 16, seconds, from + 2e5, { patience: PATIENCE }).catch((e) => ({ crowded: e.message }))];
  }, note);
  // It answers one question at a time, not 16 together.
  if (many.crowded) return { ms: alone.p50, p95: null, rps: 1000 / alone.p50, alone: true, crowded: many.crowded, reconnects: alone.reconnects };
  return { ms: alone.p50, p95: many.p95, rps: many.rps, reconnects: many.reconnects };
}

/** The load comes from another process, so it does not share the event loop with this one. */
async function load(server, id, connections, seconds, from, limits = {}) {
  const n = size();
  const requests = Array.from({ length: SCENARIOS[id].write ? 4000 : 500 }, (_, i) => {
    const { method = "GET", path, body } = server.requests[id](...SCENARIOS[id].args(from + i, n));
    const { pathname, search } = new URL(path, server.url); // the same address "check" asks
    return { method, path: pathname + search, headers: { ...server.headers(server.dir), ...(body && { "content-type": "application/json" }) }, body: body && JSON.stringify(body) };
  });
  const child = spawn(process.execPath, [join(HERE, "load.mjs")], { cwd: WORK, stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.end(JSON.stringify({ url: server.url, connections, seconds, requests, ...limits }));
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  await new Promise((r) => child.once("close", r));
  const result = JSON.parse(out);
  if (result.late) throw new Error(`no answer in ${PATIENCE} s`);
  if (result.failed) throw new Error(result.example);
  return result;
}

/** Milliseconds for work that never changes: it shows when the computer, and not the CMS, is slower. */
/** BENCH_PACE: another file, when the computer now works at another pace (power mode, closed lid). */
const bestFile = join(WORK, `${process.env.BENCH_PACE ?? "best"}.json`);
let best = Infinity;
function fixedWork() {
  const from = performance.now();
  for (let i = 0, x = 0; i < 5e7; i++) x = (x * 31 + i) | 0;
  const ms = performance.now() - from;
  best = Math.min(best, ms);
  return ms;
}
const steady = () => Math.min(fixedWork(), fixedWork()) < best * 1.25;
/** Repeats a measure taken while the computer was slower than its best: three times at most, once if it is a long one, which evens out by itself. */
async function whenSteady(job, note) {
  for (let attempt = 1; ; attempt++) {
    for (let i = 0; i < 30 && !steady(); i++) await sleep(500);
    const from = performance.now();
    const result = await job();
    if (steady()) return result;
    if (attempt === 3 || performance.now() - from > 20_000) return note(), result;
  }
}

const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];

async function measure(rounds) {
  const n = size();
  const seconds = Number(process.env.BENCH_SECONDS ?? 2);
  const result = { posts: n, date: new Date().toLocaleDateString("sv"), rounds, seconds, unsteady: 0, reconnects: {}, node: process.version, cpu: cpus()[0].model, database: postgres.server ? await postgres.version() : "SQLite", cores: cpus().length, memoryGB: Math.round(totalmem() / 2 ** 30), os: `${platform()} ${release()}`, systems: {} };
  for (const s of systems) result.systems[s.id] = { name: s.name, version: JSON.parse(readFileSync(join(s.dir, "node_modules", s.pkg, "package.json"), "utf8")).version, startMs: [], idleMB: [], busyMB: [], scenarios: {} };
  // The best this computer can do, remembered between runs: one that starts slow must not take that as normal.
  if (existsSync(bestFile)) best = JSON.parse(readFileSync(bestFile, "utf8"));
  for (let i = 0; i < 20; i++) fixedWork();
  writeFileSync(bestFile, JSON.stringify(best));
  // Rounds already done stay, if the computer goes to sleep or is switched off halfway.
  const name = process.env.RESULT ?? String(n);
  const partFile = join(WORK, `part-${name}.json`);
  const versions = JSON.stringify(Object.values(result.systems).map((s) => [s.name, s.version]));
  const part = existsSync(partFile) ? JSON.parse(readFileSync(partFile, "utf8")) : null;
  const resumed = part && part.versions === versions && part.rounds === rounds && part.seconds === seconds ? part : null;
  if (resumed) Object.assign(result, resumed.result), console.log("resumed:", resumed.done.join(" "));
  const done = resumed?.done ?? [];
  // One start that does not count: the first time, an antivirus reads every file of a system before letting it through.
  for (const s of systems) await withServer(s, async (server) => console.log("ready to measure:", s.name, server.startMs, "ms"));
  const tests = Object.keys(SCENARIOS).filter((id) => !process.env.TESTS || process.env.TESTS.split(",").includes(id));
  for (let round = 0; round < rounds; round++) {
    // One server at a time, in another order each round: none always runs on the coolest processor.
    const order = systems.map((_, i) => systems[(i + round) % systems.length]);
    for (const s of order) {
      if (done.includes(`${round}:${s.id}`)) continue;
      const kept = structuredClone(result);
      const r = result.systems[s.id];
      await (postgres.server ? postgres : { restore }).restore(s);
      let server = await startServer(s);
      try {
        r.startMs.push(server.startMs);
        r.idleMB.push(Math.round(await memory(server.child.pid)));
        for (const id of tests) {
          if (!s.requests[id]) continue;
          const all = (r.scenarios[id] ??= []);
          if (all.filter((x) => x.failed).length === 2) continue; // it will not answer the third time either
          const t = performance.now();
          const x = await scenario(server, id, round * 1e6, seconds, () => result.unsteady++).catch((e) => ({ failed: e.message }));
          result.reconnects[s.id] = (result.reconnects[s.id] ?? 0) + (x.reconnects ?? 0);
          delete x.reconnects;
          all.push(x);
          console.log(new Date().toTimeString().slice(0, 8), n, `round ${round + 1}`, s.name.padEnd(9), id.padEnd(16), x.failed ? `FAILED ${x.failed}` : `${x.ms.toFixed(2)} ms, ${x.rps.toFixed(1)}/s${x.crowded ? ` alone, 16 together: ${x.crowded.slice(0, 150)}` : x.alone ? " alone" : ""}`, `(${Math.round((performance.now() - t) / 1000)} s)`);
          // The question given up may still be running, or the server gone: start again for the next one.
          if (x.failed || x.crowded) await server.stop(), (server = await startServer(s));
        }
        r.busyMB.push(Math.round(await memory(server.child.pid)));
      } catch (e) {
        Object.assign(result, kept); // half a round does not count
        throw e;
      } finally {
        await server.stop();
      }
      done.push(`${round}:${s.id}`);
      writeFileSync(partFile, JSON.stringify({ versions, rounds, seconds, done, result }));
    }
  }
  for (const r of Object.values(result.systems)) {
    for (const key of ["startMs", "idleMB", "busyMB"]) r[key] = median(r[key]);
    for (const [id, all] of Object.entries(r.scenarios)) {
      const good = all.filter((x) => !x.failed);
      if (good.length <= all.length / 2) {
        r.scenarios[id] = { failed: all.find((x) => x.failed).failed };
        continue;
      }
      const of = (key) => good.map((x) => x[key]);
      if (good.some((x) => x.alone)) {
        r.scenarios[id] = { ms: median(of("ms")), p95: null, rps: 1000 / median(of("ms")), alone: true, ...(good.some((x) => x.crowded) && { crowded: good.find((x) => x.crowded).crowded }), rpsRounds: of("rps").map((x) => Math.round(x * 1000) / 1000) };
        continue;
      }
      r.scenarios[id] = { ms: median(of("ms")), p95: median(of("p95")), rps: median(of("rps")), rpsRounds: of("rps").map((x) => Math.round(x * 10) / 10) };
    }
  }
  mkdirSync(join(HERE, "results"), { recursive: true });
  const file = join(HERE, "results", `${name}.json`);
  writeFileSync(file, JSON.stringify(result, null, 2) + "\n");
  rmSync(partFile, { force: true });
  print(result);
  console.log(`\n${file}`);
}

function print(result) {
  const list = Object.values(result.systems);
  const table = (title, cell) => {
    console.log(`\n${title}\n| | ${list.map((s) => `${s.name} ${s.version}`).join(" | ")} |\n| --- |${" ---: |".repeat(list.length)}`);
    for (const [id, { title }] of Object.entries(SCENARIOS)) console.log(`| ${title} | ${list.map((s) => (!s.scenarios[id] ? "–" : s.scenarios[id].failed ? "failed" : cell(s.scenarios[id]))).join(" | ")} |`);
  };
  table("Requests per second, 16 at a time", (x) => (x.rps < 10 ? x.rps.toFixed(x.rps < 1 ? 2 : 1) : Math.round(x.rps).toLocaleString("en")));
  table("Milliseconds, one at a time (median)", (x) => x.ms.toFixed(x.ms < 10 ? 2 : 0));
  table("Milliseconds, 16 at a time (95th percentile)", (x) => (x.p95 === null ? "–" : x.p95.toFixed(x.p95 < 10 ? 1 : 0)));
  console.log(`\nStart ms: ${list.map((s) => `${s.name} ${s.startMs}`).join(", ")}\nMemory MB (idle / after): ${list.map((s) => `${s.name} ${s.idleMB} / ${s.busyMB}`).join(", ")}\nMeasures still unsteady after three tries: ${result.unsteady}. Connections closed while waiting: ${JSON.stringify(result.reconnects)}`);
}

/* ------------------------------------------------------------------ commands */

const [command, arg] = process.argv.slice(2);
if (command === "install") {
  mkdirSync(WORK, { recursive: true });
  for (const s of systems) {
    const inside = s.id !== "strapi"; // its installer makes the folder
    if (inside) mkdirSync(s.dir, { recursive: true }), writeFileSync(join(s.dir, "package.json"), JSON.stringify(s.manifest ?? { name: `bench-${s.id}`, private: true }));
    await new Promise((ok, no) => spawn(s.install.join(" "), { cwd: inside ? s.dir : WORK, stdio: "inherit", shell: true }).once("exit", (code) => (code ? no(new Error(`${s.name}: ${code}`)) : ok())));
  }
} else if (command === "seed") await seed(Number(arg ?? 10_000));
else if (command === "seed-one") await seedOne(systems[0], Number(arg));
else if (command === "stingray") {
  // "cache" and "text", those named are on: Stingray's own options, on the data already there.
  const s = systems.find((x) => x.id === "stingray");
  const on = process.argv.slice(3);
  await (postgres.server ? postgres : { restore }).restore(s);
  await withServer(s, ({ call }) => s.configure(call, { cache: on.includes("cache"), text: on.includes("text") }));
  if (postgres.server) await postgres.keepFresh(s);
  else if (existsSync(freshFile(s))) keepFresh(s);
}
else if (command === "check") await check();
else if (command === "measure") await measure(Number(arg ?? 3));
else if (command === "print") print(JSON.parse(readFileSync(arg, "utf8")));
else console.error("install | seed <posts> | stingray [cache] [text] | check | measure <rounds> | print <file>"), process.exit(1);
