/**
 * Did a change make another question slower? Many forms of question, asked to two or more versions of Stingray in turn,
 * on the same records: node benchmarks/shapes.mjs 0.4.0 .
 *
 * A version is one on npm, a .tgz, or "." for the code here (build it first). With BENCH_POSTGRES also on PostgreSQL.
 * Ends with an error when the last version is slower than the first. Add a form here before making it faster.
 */
import { execFileSync, execSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { addressOf, server as postgres } from "./postgres.mjs";
import * as stingray from "./systems/stingray.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORK = resolve(process.env.BENCH_DIR ?? join(HERE, ".work"), "shapes");
const POSTS = Number(process.env.POSTS ?? 100_000);
const ROUNDS = Number(process.env.ROUNDS ?? 3);
/** Slower by this much, and by this many milliseconds: less than that changes from one run to the next. */
const WORSE = 1.4, WORSE_MS = 0.4;

/* ------------------------------------------------------------------ the questions */

const select = ["title", "slug", "category", "views", "published"];
const ask = (model, body) => (i) => ["POST", `/api/${model}/query`, body(i)];
const page = (body) => ask("post", (i) => ({ select, limit: 25, orderBy: { published: "desc" }, ...body(i) }));
const some = (i, n) => 1 + ((i * 7919) % n);
const category = (i) => `cat-${i % 20}`;
const tag = (i) => 1 + (i % 200);
const FORMS = {
  "by id": (i) => ["GET", `/api/post/${some(i, POSTS)}`],
  "by slug": ask("post", (i) => ({ where: { slug: `post-${some(i, POSTS)}` }, limit: 1 })),
  "latest 25": page(() => ({})),
  "of a category": page((i) => ({ where: { category: category(i) } })),
  "of a category, counted": page((i) => ({ where: { category: category(i) }, count: true })),
  "no index, many match": page((i) => ({ where: { views: { _gt: 50_000 + i } } })),
  "no index, few match": page((i) => ({ where: { views: i * 7 } })),
  "order without index": page((i) => ({ orderBy: { views: "desc" }, offset: i })),
  "halfway through the pages": page((i) => ({ offset: POSTS / 2 + i })),
  "author by name": page((i) => ({ where: { author: { name: `Author ${1 + (i % 100)}` } } })),
  "author with 3 old posts": page(() => ({ where: { author: { name: "Rare" } } })),
  "common tag": page((i) => ({ where: { tags: { id: tag(i) } } })),
  "common tag by name": page((i) => ({ where: { tags: { name: `Tag ${tag(i)}` } } })),
  "common tag, counted": page((i) => ({ where: { tags: { id: tag(i) } }, count: true })),
  "tag on 3 old posts": page(() => ({ where: { tags: { name: "Rare" } } })),
  "tag on no post": page(() => ({ where: { tags: { name: "Empty" } } })),
  "tag on the oldest 8%": page(() => ({ where: { tags: { name: "Old" } } })),
  "common tag, order without index": page((i) => ({ where: { tags: { id: tag(i) } }, orderBy: { views: "desc" } })),
  "without a tag": page((i) => ({ where: { _not: { tags: { id: tag(i) } } } })),
  "tag and category": page((i) => ({ where: { tags: { id: tag(i) }, category: category(i) } })),
  "two tags and category, counted": page((i) => ({ where: { _and: [{ tags: { id: tag(i) } }, { tags: { id: tag(i + 1) } }], category: category(i) }, count: true })),
  "tag or category": page((i) => ({ where: { _or: [{ tags: { name: "Rare" } }, { category: category(i) }] } })),
  "one of two rare tags": page(() => ({ where: { _or: [{ tags: { name: "Rare" } }, { tags: { name: "Empty" } }] } })),
  "author of a post": ask("author", (i) => ({ where: { posts: { slug: `post-${some(i, POSTS)}` } }, limit: 25 })),
  "rare text": page((i) => ({ where: { title: { _contains: `number ${POSTS / 5 + i * 37}` } } })),
  "common text": page(() => ({ where: { title: { _contains: "number" } } })),
  "text and category": page((i) => ({ where: { title: { _contains: `${3000 + i}` }, category: category(i) } })),
  "text of two letters": page((i) => ({ where: { title: { _contains: `${10 + (i % 90)}` } } })),
  "25 with author and tags": page((i) => ({ offset: 25 * i, include: { author: { select: ["name"] }, tags: { select: ["name"] } } })),
  "10 authors, latest 5 posts": ask("author", (i) => ({ limit: 10, offset: 10 * (i % 10), include: { posts: { select: ["title"], limit: 5, orderBy: { published: "desc" } } } })),
  create: (i, run) => ["POST", "/api/post", { title: `new ${run} ${i}`, slug: `new-${run}-${i}`, category: "written", views: -1, published: "2019-01-01T00:00:00.000Z", body: "x".repeat(900), author_id: 1 + (i % 100), tags: [1, 2, 3] }],
  update: (i) => ["PATCH", `/api/post/${some(i, POSTS)}`, { category: category(some(i, POSTS)) }],
};
/** Records that benchmark data does not have: few links, none, and many that are all at the end of the order. */
const EDGES = [
  "INSERT INTO tag (id, name) VALUES (301, 'Rare'), (302, 'Old'), (303, 'Empty')",
  "INSERT INTO author (id, name) VALUES (301, 'Rare')",
  `INSERT INTO post_tag_links (post_id, tag_id) SELECT id, 302 FROM post ORDER BY published LIMIT ${Math.round(POSTS * 0.08)}`,
  "INSERT INTO post_tag_links (post_id, tag_id) SELECT id, 301 FROM post ORDER BY published LIMIT 3",
  "UPDATE post SET author_id = 301 WHERE id IN (SELECT id FROM post ORDER BY published LIMIT 3)",
  "ANALYZE",
];

/* ------------------------------------------------------------------ the versions */

const names = process.argv.slice(2);
if (names.length < 1) console.error("node benchmarks/shapes.mjs <version> [<version>…]: 0.4.0, a .tgz, or . for the code here"), process.exit(1);

function install(name, i) {
  const base = join(WORK, `${i}-${POSTS}`), dir = join(base, "stingray");
  const from = name === "." ? join(WORK, execFileSync(process.execPath, [npm(), "pack", "--ignore-scripts", "--silent", "--pack-destination", WORK], { cwd: join(HERE, ".."), encoding: "utf8" }).trim()) : existsSync(name) ? resolve(name) : `stingray-cms@${name}`;
  rmSync(join(dir, "node_modules", "stingray-cms"), { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"name":"shapes","private":true}');
  rmSync(join(dir, "package-lock.json"), { force: true });
  execFileSync(process.execPath, [npm(), "install", from, "--no-audit", "--no-fund", "--silent"], { cwd: dir });
  return { name, base, dir };
}
const npm = () => process.env.npm_execpath ?? join(execSync("npm root -g", { encoding: "utf8" }).trim(), "npm", "bin", "npm-cli.js");
const fill = (base, onPostgres) => execFileSync(process.execPath, [join(HERE, "run.mjs"), "seed", String(POSTS)], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => onPostgres || k !== "BENCH_POSTGRES")), BENCH_DIR: base, ONLY: "stingray" }, stdio: ["ignore", "ignore", "inherit"] });

mkdirSync(WORK, { recursive: true });
const versions = names.map(install);
const targets = [];
// One database for all of them, asked one at a time. First, because filling it empties the file of the version that does.
if (postgres) fill(versions[0].base, true);
for (const v of versions) {
  fill(v.base, false);
  const db = new DatabaseSync(stingray.dbFile(v.dir));
  for (const sql of EDGES) db.exec(sql);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  targets.push({ ...v, on: "sqlite" });
}
if (postgres) {
  const client = new pg.Client({ connectionString: addressOf({ id: "stingray" }) });
  await client.connect();
  for (const sql of EDGES) await client.query(sql);
  await client.query("VACUUM ANALYZE");
  await client.end();
  for (const v of versions) targets.push({ ...v, on: "postgres", address: addressOf({ id: "stingray" }) });
}

/* ------------------------------------------------------------------ measuring */

const median = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];
const headers = { ...stingray.headers(), "content-type": "application/json" };
async function start(t, port) {
  t.url = `http://127.0.0.1:${port}`;
  t.child = spawn(process.execPath, stingray.start, { cwd: t.dir, stdio: "ignore", env: { ...process.env, NODE_ENV: "production", ...stingray.env(port, t.address) } });
  for (let i = 0; i < 100; i++) {
    if (await fetch(t.url + stingray.health).then((r) => r.ok, () => false)) return;
    await wait(150);
  }
  throw new Error(`${t.name} on ${t.on} does not start`);
}
async function time(t, make, run) {
  const times = [];
  let answer;
  const until = performance.now() + 200;
  for (let i = 0; i < 400 && (i < 4 || performance.now() < until); i++) {
    const [method, path, body] = make(i, run);
    const from = performance.now();
    const r = await fetch(t.url + path, { method, headers, body: body && JSON.stringify(body) });
    const text = await r.text();
    times.push(performance.now() - from);
    if (!r.ok) throw new Error(`${t.name} on ${t.on}: ${method} ${path} ${r.status} ${text.slice(0, 200)}`);
    if (i === 1 && method === "POST" && path.endsWith("/query")) answer = JSON.stringify([JSON.parse(text)].map((x) => [x.meta.total, x.data.map((d) => [d.id, d.slug ?? d.name])]));
  }
  return { ms: median(times.slice(1)), answer };
}

let failed = 0;
try {
  for (const [i, t] of targets.entries()) await start(t, 48700 + i);
  for (const on of new Set(targets.map((t) => t.on))) {
    const list = targets.filter((t) => t.on === on);
    console.log(`\n${on === "sqlite" ? "SQLite" : "PostgreSQL"}, ${POSTS.toLocaleString("en")} records, milliseconds\n${"".padEnd(34)}${list.map((t) => t.name.split(/[\\/]/).pop().padStart(10)).join("")}`);
    const measure = async (form, make, rounds) => {
      const ms = list.map(() => []), answers = list.map(() => "");
      for (let round = 0; round < rounds; round++)
        for (const k of round % 2 ? [...list.keys()].reverse() : list.keys()) {
          const x = await time(list[k], make, `${Date.now()}-${k}`);
          ms[k].push(x.ms), (answers[k] = x.answer);
        }
      return { ms: ms.map(median), same: new Set(answers).size === 1 };
    };
    const isWorse = ([first, ...rest]) => rest.length > 0 && rest.at(-1) > first * WORSE && rest.at(-1) > first + WORSE_MS;
    for (const [form, make] of Object.entries(FORMS)) {
      let x = await measure(form, make, ROUNDS);
      // Once more before saying so.
      if (isWorse(x.ms)) x = await measure(form, make, ROUNDS * 2);
      const worse = isWorse(x.ms);
      if (worse || !x.same) failed++;
      console.log(`${form.padEnd(34)}${x.ms.map((v) => v.toFixed(2).padStart(10)).join("")}${worse ? "  SLOWER" : ""}${x.same ? "" : "  OTHER ANSWER"}`);
    }
  }
} finally {
  for (const t of targets) t.child?.kill();
}
console.log(failed ? `\n${failed} to look at` : "\nNothing slower");
process.exitCode = failed ? 1 : 0;
