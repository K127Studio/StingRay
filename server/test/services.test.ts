// What extensions/endpoints receive besides the records: email, activity log, secrets and media library.
// On a real server with a temporary database and a small SMTP server.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { RUN_ENDPOINT, startServer, until } from "./harness.js";

let server: Awaited<ReturnType<typeof startServer>>;
const ok: typeof server.ok = (...args) => server.ok(...args);
const run: typeof server.run = (...args) => server.run(...args);

/** The least an SMTP client needs. Keeps the messages it is given. */
const mails: string[] = [];
const smtp = createServer((socket) => {
  let data: string | null = null;
  socket.write("220 test\r\n");
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    for (const line of chunk.toString().split(/(?<=\r\n)/)) {
      if (data !== null) {
        data += line;
        if (!data.endsWith("\r\n.\r\n")) continue;
        mails.push(data);
        data = null;
        socket.write("250 ok\r\n");
      } else if (/^DATA/i.test(line)) {
        data = "";
        socket.write("354 go on\r\n");
      } else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
      else socket.write("250 ok\r\n");
    }
  });
});

const logsDir = () => join(server.dir, "data", "logs");
const logged = () => (existsSync(logsDir()) ? readdirSync(logsDir()).flatMap((f) => readFileSync(join(logsDir(), f), "utf8").trim().split("\n")).map((line) => JSON.parse(line)) : []);

/** Hooks get the services too. */
const HOOKS = `export default {
  model: "notes",
  async beforeCreate({ data }, { query, SYSTEM_CTX, HttpError }) {
    if ((await query(SYSTEM_CTX, "notes", { where: { title: data.title } })).data.length) throw new HttpError(409, "That title is taken");
  },
  async afterCreate({ result }, { createRecord, SYSTEM_CTX }) {
    if (result.title === "first") await createRecord(SYSTEM_CTX, "notes", { title: "made by a hook" });
  },
};`;

before(async () => {
  await new Promise<void>((done) => smtp.listen(0, "127.0.0.1", done));
  server = await startServer("services", { "endpoints/test.mjs": RUN_ENDPOINT, "hooks/notes.mjs": HOOKS });
});

after(async () => {
  smtp.close();
  await server?.stop();
});

test("hooks receive the same services as endpoints", async () => {
  await ok("PUT", "/system/models/notes", { model: { name: "notes", fields: [{ name: "title", type: "string" }], relations: [] } });
  await ok("POST", "/api/notes", { title: "first" });
  const again = await server.call("POST", "/api/notes", { title: "first" });
  assert.deepEqual([again.status, again.json.error], [409, "That title is taken"]);
  assert.ok(await until(async () => (await ok("POST", "/api/notes/query", {})).data.length === 2));
});

test("an extension sends email with the settings of the panel", async () => {
  assert.deepEqual(await run("email.problems"), ["Email sending is switched off."]);
  await run("email.save", {
    enabled: true,
    method: "smtp",
    sender: { fromName: "Shop", fromAddress: "shop@example.com", replyTo: "" },
    methods: { smtp: { host: "127.0.0.1", port: String((smtp.address() as AddressInfo).port), security: "none", username: "" } },
    secrets: { smtp: { password: { action: "clear" } } },
  });
  assert.deepEqual(await run("email.problems"), []);
  assert.equal((await ok("GET", "/system/email")).config.sender.fromName, "Shop", "the panel shows what the extension saved");
  await run("email.send", { to: "you@example.com", subject: "Hello from the shop", body: "It works" });
  assert.equal(mails.length, 1);
  assert.match(mails[0], /Subject: Hello from the shop/);

  // Only what is given changes.
  await run("email.save", { enabled: false, sender: { fromName: "Store" } });
  const config = await run("email.config");
  assert.deepEqual([config.enabled, config.method, config.sender.fromName, config.sender.fromAddress, config.methods.smtp.host], [false, "smtp", "Store", "shop@example.com", "127.0.0.1"]);
});

test("secrets are encrypted and readable only by the server", async () => {
  const stored = await run("secrets.apply", "", { action: "replace", value: " my-key " });
  assert.match(stored, /^enc:v1:/);
  assert.equal(await run("secrets.resolve", stored), "my-key");
  assert.equal(await run("secrets.apply", stored, { action: "keep" }), stored);
  assert.deepEqual(await run("secrets.state", stored), { stored: true, unreadable: false, fromEnv: false });
});

test("an extension adds and removes files of the media library", async () => {
  const file = await ok("POST", "/custom/upload", "hello");
  assert.equal(await (await fetch(server.B + file.url)).text(), JSON.stringify("hello"));
  assert.equal((await run("media.get", file.id)).alt, "a note");
  await run("media.delete", file.id);
  assert.equal((await fetch(server.B + file.url)).status, 404);
  const folder = await run("media.createFolder", "Site");
  assert.deepEqual((await run("media.folders")).map((f: any) => f.id), [folder.id]);
});

test("an extension writes in the activity log, with its own actor", async () => {
  await run("activityLog.write", "BEFORE_IT_IS_ON");
  assert.deepEqual(await run("activityLog.status"), { enabled: false, driver: "local" });
  await run("activityLog.setEnabled", true);
  await run("activityLog.write", "SAVE_PRODUCT", { id: 7, password: "x" }, { actor: { id: "u1", email: "ann@example.com", role: "EDITOR" }, ip: "203.0.113.9", userAgent: "Test" });
  const lines = logged();
  assert.equal(lines.some((l) => l.action === "BEFORE_IT_IS_ON"), false);
  const line = lines.find((l) => l.action === "SAVE_PRODUCT");
  assert.equal(line.actor, "ann@example.com (#u1 EDITOR)");
  assert.equal(line.ip, "203.0.113.9");
  assert.deepEqual(line.details, { id: 7 });
  assert.equal(line.source, "extension", "the name of the person is what the extension says, not what Stingray checked");
  await ok("PUT", "/system/email", {});
  assert.equal(logged().some((l) => l.source === undefined), true, "Stingray's own lines have no source");
});

test("switching the activity log off writes a last line that says so", async () => {
  await run("activityLog.setEnabled", true);
  await run("activityLog.setEnabled", false);
  await run("activityLog.write", "TOO_LATE");
  assert.equal(logged().at(-1).action, "ACTIVITY_LOG_OFF");
});
