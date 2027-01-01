// How much memory SQLite may use: read from the connection the server itself opens.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = new URL("../src/lib/db/index.ts", import.meta.url).href;
const cacheSize = (value?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "stingray-dbmemory-"));
  try {
    const script = `const { database } = await import(${JSON.stringify(source)}); console.log("size " + (await database.getOne("PRAGMA cache_size")).cache_size); await database.close();`;
    const env = { ...process.env, STINGRAY_DB: join(dir, "db.sqlite"), JWT_SECRET: "test-secret-0123456789abcdef0123456789", STINGRAY_DB_CACHE_MB: value ?? "" };
    const out = execFileSync(process.execPath, ["--conditions=stingray-source", "--import", "tsx", "--input-type=module", "-e", script], { env, cwd: fileURLToPath(new URL("../..", import.meta.url)), encoding: "utf8" });
    return Number(/size (-?\d+)/.exec(out)![1]);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
};

test("SQLite gets 64 MB, or what STINGRAY_DB_CACHE_MB says", () => {
  assert.equal(cacheSize(), -64 * 1024);
  assert.equal(cacheSize("256"), -256 * 1024);
  // SQLite reads 0 as "no memory at all": a mistake must not make the server crawl.
  for (const wrong of ["0", "-5", "lots"]) assert.equal(cacheSize(wrong), -64 * 1024, wrong);
});
