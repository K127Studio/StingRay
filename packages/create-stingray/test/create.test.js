import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../index.js", import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
const secretOf = (dir) => readFileSync(join(dir, ".env"), "utf8").match(/^JWT_SECRET=(.*)$/m)?.[1];

test("scaffolds a project", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "cs-")), "my-app");
  const r = run(dir, "--no-install");
  assert.equal(r.status, 0, r.stderr);
  for (const f of ["package.json", ".env", ".gitignore", "README.md", "extensions/hooks/example.ts", "extensions/endpoints/example.ts", "migrations/.gitkeep", "data/.gitkeep"])
    assert.ok(existsSync(join(dir, f)), f);
  assert.match(secretOf(dir), /^[0-9a-f]{64}$/);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  assert.equal(pkg.name, "my-app");
  assert.equal(pkg.type, "module");
  assert.ok(pkg.dependencies["stingray-cms"]);
  assert.deepEqual(pkg.scripts, { dev: "stingray dev", start: "stingray start" });
  assert.match(r.stdout, /npm run dev/);
});

test("each project gets its own JWT secret", () => {
  const base = mkdtempSync(join(tmpdir(), "cs-"));
  run(join(base, "a"), "--no-install");
  run(join(base, "b"), "--no-install");
  assert.notEqual(secretOf(join(base, "a")), secretOf(join(base, "b")));
});

test("refuses a non-empty folder and leaves it untouched", () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-"));
  writeFileSync(join(dir, "keep.txt"), "mine");
  const r = run(dir, "--no-install");
  assert.equal(r.status, 1);
  assert.equal(readFileSync(join(dir, "keep.txt"), "utf8"), "mine");
  assert.ok(!existsSync(join(dir, "package.json")));
});

test("accepts an existing empty folder", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "cs-")), "empty");
  mkdirSync(dir);
  assert.equal(run(dir, "--no-install").status, 0);
});

test("no argument prints usage and exits 1", () => {
  const r = run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Usage: npm create stingray/);
});

test("gitignore keeps the whole data folder (db, backups, media) out of git", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "cs-")), "app");
  run(dir, "--no-install");
  spawnSync("git", ["init", "-q"], { cwd: dir });
  for (const f of ["data/stingray.db", "data/backups/stingray-1.db", "data/media/a.png", "data/logs/x.log"]) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), "x");
  }
  const r = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: dir, encoding: "utf8" });
  const tracked = r.stdout.split("\n").map((l) => l.slice(3)).filter(Boolean);
  assert.deepEqual(tracked.filter((f) => f.startsWith("data/")), ["data/.gitkeep"]);
  assert.ok(!tracked.includes(".env"));
});

test("a folder named like the engine gets a package name that does not clash", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "cs-")), "Stingray CMS");
  assert.equal(run(dir, "--no-install").status, 0);
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  assert.notEqual(pkg.name, "stingray-cms");
  assert.match(pkg.name, /^[a-z0-9][a-z0-9._-]*$/);
});

test("a target that is a file fails with a clear message", () => {
  const file = join(mkdtempSync(join(tmpdir(), "cs-")), "note.txt");
  writeFileSync(file, "mine");
  const r = run(file, "--no-install");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /is a file/);
  assert.doesNotMatch(r.stderr, /at .*index\.js/);
  assert.equal(readFileSync(file, "utf8"), "mine");
});

test("install runs without deprecation warnings", () => {
  const base = mkdtempSync(join(tmpdir(), "cs-"));
  // A fake npm that succeeds: the deprecation warning is printed asynchronously, only on the success path.
  const fakeBin = join(base, "bin");
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, "npm.cmd"), "@exit /b 0\r\n");
  writeFileSync(join(fakeBin, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const r = spawnSync(process.execPath, [cli, join(base, "app")], {
    encoding: "utf8",
    env: { ...process.env, [pathKey]: fakeBin + (process.platform === "win32" ? ";" : ":") + process.env[pathKey] },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /DEP0190/);
});

test("template ships editor types for extensions", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "cs-")), "app");
  run(dir, "--no-install");
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  assert.ok(pkg.devDependencies["@types/node"]);
  assert.ok(pkg.devDependencies.hono);
  const ts = JSON.parse(readFileSync(join(dir, "tsconfig.json"), "utf8"));
  assert.equal(ts.compilerOptions.noEmit, true);
  assert.equal(ts.compilerOptions.erasableSyntaxOnly, true);
});
