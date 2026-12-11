import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("ADMIN_DIST points inside package root, whatever the cwd", async () => {
  const { PACKAGE_ROOT, ADMIN_DIST } = await import("../src/paths.js");
  assert.equal(ADMIN_DIST, join(PACKAGE_ROOT, "web", "dist"));
  assert.ok(existsSync(join(PACKAGE_ROOT, "package.json")));
  assert.equal(JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")).name, "stingray-cms");

  const before = process.cwd();
  process.chdir(tmpdir());
  try {
    const again = await import("../src/paths.js?cwd=tmp");
    assert.equal(again.ADMIN_DIST, ADMIN_DIST);
  } finally {
    process.chdir(before);
  }
});
