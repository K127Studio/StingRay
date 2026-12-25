#!/usr/bin/env node
/* Stingray CLI. Runs the engine inside the project folder (cwd): data/, migrations/, extensions/ and .env live there. */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, watch } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const self = fileURLToPath(import.meta.url);

const usage = `Usage: stingray <command>

Commands:
  dev        start the server and restart it when extensions/ or .env change
  start      start the server
  help       show this message

Options:
  -v, --version   print the version

Run it from the project folder: .env, data/, migrations/ and extensions/ are read from there.`;

async function start() {
  const envFile = resolve(".env");
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const entry = join(root, "dist", "index.js");
  if (!existsSync(entry)) {
    console.error(`[stingray] ${entry} is missing: run "npm run build" in the engine first.`);
    process.exit(1);
  }
  await import(pathToFileURL(entry).href);
}

/* Own watcher instead of node --watch-path, which is not available on every platform:
   restarts the server when extensions/ or .env change. The project folder is watched
   (not recursively), so an extensions/ folder or .env created later is picked up too. */
function dev() {
  let child = null;
  let restarting = false;
  let stopping = false;
  const run = () => {
    // The ipc channel carries the stop request on Windows, where a signal would just kill the server.
    child = spawn(process.execPath, [self, "start"], { stdio: ["inherit", "inherit", "inherit", "ipc"] });
    child.on("exit", (code) => {
      child = null;
      if (stopping) process.exit(0);
      if (restarting) {
        restarting = false;
        run();
      } else if (code) console.error(`[stingray] server exited with code ${code}: waiting for a change to restart.`);
    });
  };
  const stopChild = () => {
    if (process.platform === "win32" && child.connected) child.send("shutdown");
    else child.kill();
  };
  let timer = null;
  const restart = (why) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      console.log(`[stingray] ${why} changed: restarting`);
      if (child) {
        restarting = true;
        stopChild();
      } else run();
    }, 150);
  };
  const watchers = new Map();
  const watchExtensions = () => {
    const dir = resolve("extensions");
    if (watchers.has(dir) || !existsSync(dir)) return;
    const w = watch(dir, { recursive: true }, (_e, file) => restart(join("extensions", String(file ?? ""))));
    w.on("error", () => {
      w.close();
      watchers.delete(dir);
    });
    watchers.set(dir, w);
  };
  watch(process.cwd(), (_e, file) => {
    if (file === ".env") restart(".env");
    if (file === "extensions") {
      watchExtensions();
      restart("extensions");
    }
  });
  watchExtensions();
  const stop = () => {
    stopping = true;
    if (child) stopChild();
    else process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  run();
}

const [command] = process.argv.slice(2);
switch (command) {
  case "start":
    await start();
    break;
  case "dev":
    dev();
    break;
  case "-v":
  case "--version":
    console.log(version);
    break;
  case undefined:
  case "help":
  case "-h":
  case "--help":
    console.log(usage);
    break;
  default:
    console.error(`Unknown command: ${command}\n\n${usage}`);
    process.exit(1);
}
