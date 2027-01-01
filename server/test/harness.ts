import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dropDatabase, newDatabase } from "./db.js";

/** A real Stingray on an empty folder, for the tests of what extensions and apps get. */

const root = fileURLToPath(new URL("../..", import.meta.url));
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until(check: () => unknown, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await check()) return true;
  return false;
}

/** A port the system says is free: some are reserved, on Windows above all, and a random one may be among them. */
export const freePort = () =>
  new Promise<number>((done, fail) => {
    const probe = createServer().once("error", fail);
    probe.listen(0, () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });

/** `files`: extensions to write before the start, by path inside extensions/. */
export async function startServer(name: string, files: Record<string, string>, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), `stingray-${name}-`));
  const database = newDatabase(dir);
  const port = await freePort();
  const B = `http://localhost:${port}`;
  const admin = { email: `admin@${name}.test`, password: randomBytes(12).toString("hex") };
  let output = "";
  let token = "";
  for (const d of ["media", "migrations"]) mkdirSync(join(dir, d), { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    const at = join(dir, "extensions", path);
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, text);
  }
  const child = spawn(process.execPath, ["--conditions=stingray-source", "--import", import.meta.resolve("tsx"), join(root, "server", "src", "index.ts")], {
    cwd: dir,
    env: {
      ...process.env,
      STINGRAY_PORT: String(port),
      STINGRAY_DB: database,
      STINGRAY_DATA_DIR: dir,
      STINGRAY_MEDIA_DIR: join(dir, "media"),
      STINGRAY_MIGRATIONS_DIR: join(dir, "migrations"),
      STINGRAY_EXTENSIONS_DIR: join(dir, "extensions"),
      STINGRAY_APPS_DIR: join(dir, "apps"),
      STINGRAY_APP_REGISTRIES: "none",
      STINGRAY_SCHEDULER_INTERVAL_MS: "100",
      JWT_SECRET: randomBytes(32).toString("hex"),
      ADMIN_EMAIL: admin.email,
      ADMIN_PASSWORD: admin.password,
      PUBLIC_URL: B,
      ...env,
    },
  });
  child.stdout!.on("data", (d) => (output += d));
  child.stderr!.on("data", (d) => (output += d));

  async function call(method: string, path: string, body?: unknown, as = token): Promise<{ status: number; json: any }> {
    const form = body instanceof FormData;
    const headers: Record<string, string> = body === undefined || form ? {} : { "content-type": "application/json" };
    if (as) headers.authorization = `Bearer ${as}`;
    const res = await fetch(B + path, { method, headers, body: body === undefined ? undefined : form ? body : JSON.stringify(body) });
    const text = await res.text();
    try {
      return { status: res.status, json: JSON.parse(text) };
    } catch {
      return { status: res.status, json: text || null };
    }
  }
  const ok = async (method: string, path: string, body?: unknown, as?: string) => {
    const r = await call(method, path, body, as);
    assert.ok(r.status < 300, `${method} ${path}: ${r.status} ${JSON.stringify(r.json).slice(0, 300)}\n${output.slice(-1500)}`);
    return r.json;
  };
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((r) => child.once("exit", r));
      child.kill();
      await exited;
    }
    await dropDatabase(database);
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  };
  if (!(await until(async () => (await fetch(`${B}/health`).then((r) => r.status, () => 0)) === 200, 30_000))) {
    await stop();
    throw new Error(output);
  }
  token = (await ok("POST", "/auth/login", admin)).accessToken;
  return {
    database,
    admin,
    B,
    dir,
    call,
    ok,
    stop,
    output: () => output,
    /** Calls a service by name from inside an endpoint (needs RUN_ENDPOINT): run("activityLog.write", "ACTION", {…}). */
    run: async (service: string, ...args: unknown[]) => (await ok("POST", "/custom/run", { name: service, args })).result,
  };
}

/** An endpoint that calls any service: what an extension can do, seen from a test. */
export const RUN_ENDPOINT = `export default (router, services) => {
  router.post("/run", async (c) => {
    const { name, args } = await c.req.json();
    const fn = name.split(".").reduce((o, k) => o?.[k], services);
    return c.json({ result: (await fn(...args)) ?? null });
  });
  router.post("/upload", async (c) => c.json(await services.media.upload(new File([await c.req.text()], "note.txt", { type: "text/plain" }), "a note")));
};`;

export interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  text: string;
  body: any;
}
/** Another company's server: keeps what it receives and answers with `answer` ([status, body]). */
export async function startSite(answer: (request: Received) => [number, unknown] = () => [200, {}]) {
  const received: Received[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const part of req) text += part;
    const request = { path: req.url!, headers: req.headers, text, body: text ? JSON.parse(text) : null };
    received.push(request);
    const [status, body] = answer(request);
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received, close: () => (server.closeAllConnections(), server.close()) };
}
