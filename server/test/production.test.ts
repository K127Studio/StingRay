import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkEnv } from "../src/configcheck.js";
import { clientAddress } from "../src/http/ip.js";
import { freePort } from "./harness.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const strong = randomBytes(32).toString("hex");
const admin = { email: "admin@prod.test", password: "a-real-password" };

/** A server on its own temporary folder; stop() sends the stop request and returns the exit code. */
async function start(env: Record<string, string> = {}, setup: (dir: string) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "stingray-prod-"));
  mkdirSync(join(dir, "data", "backups"), { recursive: true });
  setup(dir);
  const port = await freePort();
  const child = spawn(process.execPath, ["--conditions=stingray-source", "--import", import.meta.resolve("tsx"), join(root, "server", "src", "index.ts")], {
    cwd: dir,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, NODE_ENV: "", STINGRAY_ENV: "", STINGRAY_PORT: String(port), JWT_SECRET: strong, ADMIN_EMAIL: admin.email, ADMIN_PASSWORD: admin.password, ...env },
  });
  const out = { log: "" };
  child.stdout!.on("data", (d) => (out.log += d));
  child.stderr!.on("data", (d) => (out.log += d));
  const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) break;
    await sleep(150);
  }
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json().catch(() => null)) as any };
  };
  return {
    dir, base, out, exited, call,
    stop: () => (child.connected && child.send("shutdown"), exited),
    cleanup: async () => {
      if (child.exitCode === null) child.kill("SIGKILL");
      await exited;
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    },
  };
}

test("client address: only the entry written by a trusted proxy counts", () => {
  assert.equal(clientAddress("10.0.0.1", "1.1.1.1", 0), "10.0.0.1", "no proxy trusted: the header is ignored");
  assert.equal(clientAddress("10.0.0.1", "1.1.1.1", 1), "1.1.1.1");
  assert.equal(clientAddress("10.0.0.1", "6.6.6.6, 1.1.1.1", 1), "1.1.1.1", "the client's own claim is on the left");
  assert.equal(clientAddress("10.0.0.1", "6.6.6.6, 1.1.1.1, 10.0.0.9", 2), "1.1.1.1");
  assert.equal(clientAddress("10.0.0.1", "1.1.1.1", 2), "10.0.0.1", "fewer entries than proxies");
  assert.equal(clientAddress("10.0.0.1", "nonsense", 1), "10.0.0.1");
  assert.equal(clientAddress("10.0.0.1", "1.1.1.1:5555", 1), "1.1.1.1");
  assert.equal(clientAddress("10.0.0.1", "[2001:db8::1]:443", 1), "2001:db8::1");
});

test("settings check: weak secrets stop production, warn in development", () => {
  const bad = (env: Record<string, string>) => checkEnv(env).errors.length;
  assert.equal(bad({ NODE_ENV: "production", JWT_SECRET: strong }), 0);
  assert.equal(bad({ NODE_ENV: "production" }), 1);
  assert.equal(bad({ STINGRAY_ENV: "production" }), 1);
  assert.equal(bad({ NODE_ENV: "production", JWT_SECRET: "short" }), 1);
  assert.equal(bad({ NODE_ENV: "production", JWT_SECRET: "change-me-to-a-long-random-string" }), 1);
  assert.equal(bad({ NODE_ENV: "production", JWT_SECRET: strong, ADMIN_PASSWORD: "change-me" }), 1);
  assert.equal(bad({ JWT_SECRET: "change-me-to-a-long-random-string", PUBLIC_URL: "https://cms.example.com" }), 1, "public server without NODE_ENV");
  assert.equal(bad({ STINGRAY_TRUST_PROXY: "yes" }), 1);
  const dev = checkEnv({ JWT_SECRET: "change-me-to-a-long-random-string", PUBLIC_URL: "http://localhost:4000" });
  assert.equal(dev.errors.length, 0);
  assert.equal(dev.warnings.length, 1);
});

test("the server refuses to start in production with the example secret", async () => {
  const s = await start({ NODE_ENV: "production", JWT_SECRET: "change-me-to-a-long-random-string" });
  try {
    assert.equal(await s.exited, 1);
    assert.match(s.out.log, /refusing to start: JWT_SECRET is still the example value/);
    assert.ok(!existsSync(join(s.dir, "data", "stingray.db")), "stops before the database is created");
  } finally {
    await s.cleanup();
  }
});

test("behind a proxy, one visitor's wrong passwords do not lock out the others", async () => {
  const s = await start({ STINGRAY_TRUST_PROXY: "1" });
  try {
    const login = (forwarded: string, password = "wrong") => s.call("POST", "/auth/login", { ...admin, password }, { "x-forwarded-for": forwarded });
    // The attacker also makes up a different left-most address each time.
    for (let i = 0; i < 5; i++) assert.equal((await login(`7.7.7.${i}, 198.51.100.1`)).status, 401);
    assert.equal((await login("7.7.7.99, 198.51.100.1")).status, 429, "a made-up address does not reset the limit");
    assert.equal((await login("203.0.113.5", admin.password)).status, 200);
  } finally {
    await s.cleanup();
  }
});

test("a stop waits for running work, ends realtime streams and closes the database", async () => {
  let hits = 0;
  const slow = createServer((_req, res) => {
    hits++;
    setTimeout(() => res.end("ok"), 1500);
  });
  await new Promise<void>((r) => slow.listen(0, "127.0.0.1", () => r()));
  const s = await start({}, (dir) => writeFileSync(join(dir, "data", "backups", ".partial-stingray-x.db"), "cut short"));
  try {
    assert.ok(!existsSync(join(s.dir, "data", "backups", ".partial-stingray-x.db")), "leftovers of a cut-off backup are removed");
    const token = (await s.call("POST", "/auth/login", admin)).json.accessToken;
    const auth = { authorization: `Bearer ${token}` };
    await s.call("PUT", "/system/models/jobs", { model: { name: "jobs", fields: [{ name: "title", type: "string" }], relations: [] } }, auth);
    const a = await s.call("POST", "/system/automations", { name: "slow", trigger: { type: "event", model: "jobs", events: ["create"] }, actions: [{ type: "webhook", url: `http://127.0.0.1:${(slow.address() as any).port}/` }] }, auth);
    assert.equal(a.status, 201, JSON.stringify(a.json));

    const stream = await fetch(`${s.base}/realtime?models=jobs`, { headers: auth });
    const streamed = stream.text();
    await s.call("POST", "/api/jobs", { title: "one" }, auth);
    for (let i = 0; i < 40 && !hits; i++) await sleep(50);
    assert.equal(hits, 1, "the automation is in the middle of its webhook");

    const t = Date.now();
    assert.equal(await s.stop(), 0, s.out.log);
    const took = Date.now() - t;
    assert.ok(took < 7000, `stopped in ${took} ms`);
    assert.match(s.out.log, /\[stingray\] stopped/);
    assert.doesNotMatch(s.out.log, /still busy/);
    assert.match(await streamed, /"event":"create"/);

    const db = new DatabaseSync(join(s.dir, "data", "stingray.db"));
    assert.equal((db.prepare("SELECT status FROM _sr_automation_runs").get() as any)?.status, "success", "the automation finished before the exit");
    db.close();
    assert.ok(!existsSync(join(s.dir, "data", "stingray.db-wal")), "database closed cleanly");
  } finally {
    slow.close();
    await s.cleanup();
  }
});

test("a stop does not wait forever", async () => {
  const stuck = createServer(() => {});
  await new Promise<void>((r) => stuck.listen(0, "127.0.0.1", () => r()));
  const s = await start({ STINGRAY_SHUTDOWN_TIMEOUT_MS: "500" });
  try {
    const auth = { authorization: `Bearer ${(await s.call("POST", "/auth/login", admin)).json.accessToken}` };
    const a = await s.call("POST", "/system/automations", { name: "stuck", trigger: { type: "manual" }, actions: [{ type: "webhook", url: `http://127.0.0.1:${(stuck.address() as any).port}/` }] }, auth);
    s.call("POST", `/system/automations/${a.json.id}/run`, {}, auth).catch(() => {});
    await sleep(300);
    const t = Date.now();
    assert.equal(await s.stop(), 0);
    assert.ok(Date.now() - t < 4000);
    assert.match(s.out.log, /still busy after 500 ms/);
  } finally {
    stuck.closeAllConnections();
    stuck.close();
    await s.cleanup();
  }
});
