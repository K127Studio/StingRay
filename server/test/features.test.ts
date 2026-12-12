import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wantsEvent } from "../src/core/eventmatch.js";
import { readTarGz, TarGzWriter } from "../src/core/tar.js";
import { richTextPlain, richTextToHtml, toRichText } from "../src/core/richtext.js";
import { checkRules, conditionMet } from "../src/core/validation.js";

test("webhooks: publish/unpublish reach update webhooks that did not choose them", () => {
  assert.equal(wantsEvent(["create", "update", "delete"], "publish"), true);
  assert.equal(wantsEvent(["create", "update", "delete"], "unpublish"), true);
  assert.equal(wantsEvent(["create"], "publish"), false);
  // An explicit choice wins: listing unpublish but not publish means no publish.
  assert.equal(wantsEvent(["update", "unpublish"], "publish"), false);
  assert.equal(wantsEvent(["update", "unpublish"], "unpublish"), true);
  assert.equal(wantsEvent(["publish"], "publish"), true);
  assert.equal(wantsEvent(["update"], "delete"), false);
});

test("backups: tar.gz round trip, long names, binary data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr-tar-"));
  try {
    const file = join(dir, "a.tar.gz");
    const longName = `media/${"x".repeat(150)}/photo.png`;
    const big = Buffer.alloc(300_000);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31) % 256;
    const entries: [string, Buffer][] = [
      ["manifest.json", Buffer.from('{"format":1}')],
      ["empty.txt", Buffer.alloc(0)],
      ["media/2026-12/a.png", Buffer.from([0, 1, 2, 255])],
      [longName, Buffer.from("long")],
      ["media/big.bin", big],
    ];
    const w = new TarGzWriter(file);
    for (const [name, data] of entries) await w.add(name, data);
    await w.close();

    const seen: [string, Buffer][] = [];
    await readTarGz(file, (name, data) => {
      seen.push([name, data]);
    });
    assert.deepEqual(
      seen.map(([n]) => n),
      entries.map(([n]) => n),
    );
    for (let i = 0; i < entries.length; i++) assert.ok(seen[i][1].equals(entries[i][1]), entries[i][0]);

    // The system tar reads it too (skipped where no tar is installed).
    const out = join(dir, "x");
    mkdirSync(out);
    const r = spawnSync("tar", [...(process.platform === "win32" ? ["--force-local"] : []), "-xzf", file, "-C", out], { encoding: "utf8" });
    if (r.status === 0) assert.equal(readFileSync(join(out, "media", "2026-12", "a.png")).length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backups: a truncated archive is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sr-tar-"));
  try {
    const file = join(dir, "a.tar.gz");
    const w = new TarGzWriter(file);
    await w.add("big.bin", Buffer.alloc(100_000, 7));
    await w.close();
    const bytes = readFileSync(file);
    const cut = join(dir, "cut.tar.gz");
    (await import("node:fs")).writeFileSync(cut, bytes.subarray(0, Math.floor(bytes.length / 2)));
    await assert.rejects(readTarGz(cut, () => {}));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rich text: plain text input, HTML escaping, unsafe content refused", () => {
  const doc = toRichText("Line one\nLine <two>", "body");
  assert.equal(richTextPlain(doc).trim(), "Line one\n\nLine <two>");
  assert.equal(richTextToHtml(doc), "<p>Line one</p><p>Line &lt;two&gt;</p>");
  assert.throws(() => toRichText({ type: "doc", content: [{ type: "script" }] }, "body"));
  assert.throws(() => toRichText({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] }] }] }, "body"));
  assert.throws(() => toRichText({ type: "doc", content: [{ type: "image", attrs: { src: "data:text/html,x" } }] }, "body"));
});

test("validation: rules and conditions", () => {
  assert.throws(() => checkRules({ name: "title", type: "string", validation: { minLength: 3 } }, "ab", "title"));
  assert.doesNotThrow(() => checkRules({ name: "title", type: "string", validation: { minLength: 3 } }, "abc", "title"));
  assert.throws(() => checkRules({ name: "slug", type: "string", validation: { format: "slug" } }, "Not a slug", "slug"));
  assert.throws(() => checkRules({ name: "n", type: "integer", validation: { min: 0 } }, -1, "n"));
  assert.throws(() => checkRules({ name: "code", type: "string", validation: { pattern: "[A-Z]{3}" } }, "ABCD", "code"));
  assert.equal(conditionMet({ field: "kind", op: "eq", value: "event" }, { kind: "event" }), true);
  assert.equal(conditionMet({ field: "kind", op: "eq", value: "event" }, { kind: "news" }), false);
  assert.equal(conditionMet({ field: "tags", op: "truthy" }, { tags: [] }), false);
  assert.equal(conditionMet({ field: "kind", op: "in", value: ["a", "b"] }, { kind: "b" }), true);
});
