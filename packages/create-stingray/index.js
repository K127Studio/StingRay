#!/usr/bin/env node
/* npm create stingray@latest <dir> — scaffolds a Stingray project. Node built-ins only. */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Engine version range written into new projects. Bump it when stingray-cms ships a new minor. */
const ENGINE_RANGE = "^0.1.0";
const ENGINE = "stingray-cms";
/** Editor-only types for extensions: hono matches the engine's own range. */
const DEV_DEPENDENCIES = { "@types/node": "^22.18.0", hono: "^5.0.1" };

const usage = `Usage: npm create stingray@latest <project-folder> [-- --no-install]

Options:
  --no-install   do not run npm install`;

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith("-"));
const install = !args.includes("--no-install");

if (!target) {
  console.error(usage);
  process.exit(1);
}

const dir = resolve(target);
if (existsSync(dir) && !statSync(dir).isDirectory()) {
  console.error(`[create-stingray] ${dir} is a file: pick a new folder.`);
  process.exit(1);
}
if (existsSync(dir) && readdirSync(dir).length > 0) {
  console.error(`[create-stingray] ${dir} is not empty: pick a new folder.`);
  process.exit(1);
}

const template = join(dirname(fileURLToPath(import.meta.url)), "template");
mkdirSync(dir, { recursive: true });
cpSync(template, dir, { recursive: true });
// npm drops .gitignore files from published packages, so the template ships it as _gitignore.
renameSync(join(dir, "_gitignore"), join(dir, ".gitignore"));
for (const folder of ["migrations", "data"]) {
  mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, folder, ".gitkeep"), "");
}

let name = basename(dir).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[._-]+/, "") || "stingray-app";
// A project named like its own dependency makes npm refuse to install it.
if (name === ENGINE) name = `${ENGINE}-app`;
const pkg = {
  name,
  version: "0.1.0",
  private: true,
  type: "module",
  scripts: { dev: "stingray dev", start: "stingray start" },
  dependencies: { [ENGINE]: ENGINE_RANGE },
  devDependencies: DEV_DEPENDENCIES,
};
writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");

writeFileSync(
  join(dir, ".env"),
  [
    "# Stingray settings. Keep this file out of git.",
    `JWT_SECRET=${randomBytes(32).toString("hex")}`,
    "STINGRAY_PORT=4000",
    "# First admin user, created at the first start when both are set:",
    "ADMIN_EMAIL=",
    "ADMIN_PASSWORD=",
    "",
  ].join("\n"),
);

if (install) {
  console.log("[create-stingray] installing dependencies…");
  const r = spawnSync("npm install", { cwd: dir, stdio: "inherit", shell: true });
  if (r.status !== 0) {
    console.error("[create-stingray] npm install failed: run it yourself in the project folder.");
    process.exit(r.status ?? 1);
  }
}

const cd = relative(process.cwd(), dir) || ".";
console.log(`
Stingray project ready in ${dir}

Next steps:
  cd ${cd.includes(" ") ? `"${cd}"` : cd}
${install ? "" : "  npm install\n"}  set ADMIN_EMAIL and ADMIN_PASSWORD in .env
  npm run dev

Panel: http://localhost:4000/stingray/`);
