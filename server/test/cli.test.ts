import { before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** On Windows the server can hold its folder open for a moment after `dev` has exited, so deleting is retried. */
const removeDir = (dir: string) => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });

const root = fileURLToPath(new URL("../..", import.meta.url));
const bin = join(root, "bin", "stingray.js");
// The CLI runs the compiled engine: build it from the current source so the tests never check a stale dist/.
before(() => {
  const r = spawnSync("npm run build:server", { cwd: root, shell: true, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

test("--version prints the engine version", () => {
  const r = spawnSync(process.execPath, [bin, "--version"], { encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), version);
});

test("unknown command prints usage and exits 1", () => {
  const r = spawnSync(process.execPath, [bin, "foo"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Usage: stingray/);
});

test("start runs in a project without .env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stingray-cli-"));
  const port = String(40000 + Math.floor(Math.random() * 10000));
  const env = { ...process.env, STINGRAY_PORT: port };
  delete env.JWT_SECRET;
  const child = spawn(process.execPath, [bin, "start"], { cwd: dir, env });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  try {
    let status = 0;
    for (let i = 0; i < 60 && status !== 200; i++) {
      await new Promise((r) => setTimeout(r, 250));
      status = await fetch(`http://localhost:${port}/openapi.json`).then((r) => r.status, () => 0);
    }
    assert.equal(status, 200, log);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((r) => child.once("exit", r));
      child.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dev restarts when an extension changes, and stops cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stingray-dev-"));
  mkdirSync(join(dir, "extensions", "endpoints"), { recursive: true });
  const port = String(40000 + Math.floor(Math.random() * 10000));
  const env = { ...process.env, STINGRAY_PORT: port };
  const child = spawn(process.execPath, [bin, "dev"], { cwd: dir, env });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const statusOf = (path: string) => fetch(`http://localhost:${port}${path}`).then((r) => r.status, () => 0);
  const waitFor = async (path: string) => {
    for (let i = 0; i < 80; i++) {
      if ((await statusOf(path)) === 200) return 200;
      await new Promise((r) => setTimeout(r, 250));
    }
    return 0;
  };
  try {
    assert.equal(await waitFor("/openapi.json"), 200, log);
    writeFileSync(join(dir, "extensions", "endpoints", "hi.mjs"), 'export default (r) => r.get("/hi", (c) => c.json({ hi: 1 }));\n');
    assert.equal(await waitFor("/custom/hi"), 200, log);
  } finally {
    const exited = new Promise((r) => child.once("exit", r));
    child.kill("SIGTERM");
    await exited;
    await removeDir(dir);
  }
  // The server must be gone with the watcher: nothing may keep the port.
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await statusOf("/openapi.json"), 0, "server still running after dev exited");
});

/** Runs `stingray dev` in a fresh folder; returns helpers and a stop() that waits for exit. */
function devIn(setup: (dir: string) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "stingray-dev-"));
  setup(dir);
  const port = String(40000 + Math.floor(Math.random() * 10000));
  const env = { ...process.env, STINGRAY_PORT: port };
  const child = spawn(process.execPath, [bin, "dev"], { cwd: dir, env });
  const out = { log: "" };
  child.stdout.on("data", (d) => (out.log += d));
  child.stderr.on("data", (d) => (out.log += d));
  const statusOf = (path: string, p = port) => fetch(`http://localhost:${p}${path}`).then((r) => r.status, () => 0);
  const waitFor = async (path: string, p = port) => {
    for (let i = 0; i < 80; i++) {
      if ((await statusOf(path, p)) === 200) return 200;
      await new Promise((r) => setTimeout(r, 250));
    }
    return 0;
  };
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      await exited;
    }
    await removeDir(dir);
  };
  return { dir, port, out, waitFor, stop };
}

test("dev picks up an extensions folder created after start", async () => {
  const d = devIn();
  try {
    assert.equal(await d.waitFor("/openapi.json"), 200, d.out.log);
    mkdirSync(join(d.dir, "extensions", "endpoints"), { recursive: true });
    writeFileSync(join(d.dir, "extensions", "endpoints", "late.mjs"), 'export default (r) => r.get("/late", (c) => c.json({ late: 1 }));\n');
    assert.equal(await d.waitFor("/custom/late"), 200, d.out.log);
  } finally {
    await d.stop();
  }
});

test("dev restarts when .env changes", async () => {
  const d = devIn((dir) => writeFileSync(join(dir, ".env"), "PUBLIC_URL=http://a.test\n"));
  try {
    assert.equal(await d.waitFor("/openapi.json"), 200, d.out.log);
    writeFileSync(join(d.dir, ".env"), "PUBLIC_URL=http://b.test\n");
    for (let i = 0; i < 40 && !/\.env changed/.test(d.out.log); i++) await new Promise((r) => setTimeout(r, 250));
    assert.match(d.out.log, /\.env changed: restarting/);
    assert.equal(await d.waitFor("/openapi.json"), 200, d.out.log);
  } finally {
    await d.stop();
  }
});
