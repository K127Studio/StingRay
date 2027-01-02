/**
 * Cloudflare's own D1 on this computer (workerd, through Miniflare), for the tests:
 *
 *   node scripts/d1-local.mjs 8799
 *   STINGRAY_TEST_D1=http://127.0.0.1:8799 npm test
 *
 * Every path is a database of its own, in memory.
 */
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const MANY = 400;
const handlers = stripTypeScriptTypes(readFileSync(new URL("../server/src/cloudflare.ts", import.meta.url), "utf8"));
const worker = `
import { d1Handler, r2Handler } from "./cloudflare.js";
const names = new Map();
let next = 0;
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/bucket/")) return r2Handler({ bucket: env.BUCKET })(request);
    if (!names.has(path)) {
      if (next === ${MANY}) return Response.json({ error: "no databases left: start it again" }, { status: 500 });
      names.set(path, next++);
    }
    return d1Handler(env["DB" + names.get(path)])(request);
  },
};`;
const port = Number(process.argv[2] ?? 8799);
const mf = new Miniflare(convertV4MiniflareOptions({
  host: "127.0.0.1",
  port,
  modules: [
    { type: "ESModule", path: "worker.js", contents: worker },
    { type: "ESModule", path: "cloudflare.js", contents: handlers },
  ],
  compatibilityDate: "2026-06-01",
  d1Databases: Object.fromEntries(Array.from({ length: MANY }, (_, i) => [`DB${i}`, `db-${i}`])),
  r2Buckets: ["BUCKET"],
}));
await mf.ready;
console.log(`D1 on http://127.0.0.1:${port}`);
