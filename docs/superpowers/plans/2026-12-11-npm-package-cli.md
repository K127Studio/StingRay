# Stingray come package npm + CLI — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pubblicare il motore come package npm con un comando `stingray`, più un generatore `create-stingray`, così che `npm create stingray@latest my-app` dia un progetto funzionante.

**Architecture:** La root del repo resta il package del motore: il server viene compilato in `dist/`, l'admin viene compilato in `web/dist/` e i due vengono pubblicati insieme. Il progetto dell'utente contiene solo `.env`, `data/`, `migrations/` ed `extensions/` e dipende dal motore. Il generatore vive in `packages/create-stingray/` ed è un package separato, senza dipendenze.

**Tech Stack:** Node ≥ 22.18 (`node:sqlite`, `process.loadEnvFile`, type stripping per le estensioni `.ts` dell'utente), TypeScript `tsc`, Vite, Hono.

**Spec:** conversazione del 2026-12-11 (nessun documento di spec separato). Le decisioni sono riportate qui sotto.

## Global Constraints

- Nome del package motore: `stingray-cms` (`stingray` su npm è già preso, versione 0.0.7 di terzi). Comando: `stingray`. Generatore: `create-stingray` (libero).
- `engines.node`: `">=22.18.0"`. Serve il type stripping senza flag per le estensioni `.ts`.
- Le dipendenze `@dem-ui/*` vengono dal registry (`^0.3.0` core, `^0.1.0` icons-lucide/theme-glass). Sono usate solo da `web/`, quindi vanno in `devDependencies`.
- `pg` e `mysql2` passano a `optionalDependencies`: sono caricati con un `import()` dinamico in `server/src/core/database.ts`.
- Nel package pubblicato vanno solo `dist/`, `web/dist/`, `bin/`, `README.md` e `LICENSE`. Mai `data/`, `.env`, `migrations/`, `*.log`.
- Gli script di sviluppo del repo (`npm run dev`, `dev:api`, `dev:web`) devono continuare a funzionare come oggi.
- Le variabili d'ambiente esistenti (`STINGRAY_PORT`, `STINGRAY_DB`, `STINGRAY_*_DIR`, `JWT_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `PUBLIC_URL`) restano invariate, con percorsi relativi alla cartella del progetto (cwd).

## Review Focus

1. Comando lanciato da un'altra cartella (es. `node_modules/.bin/stingray`, cwd = progetto). L'admin deve venire servito dal package, non da `cwd/web/dist`. Test in Task 1.
2. Progetto senza `.env`. `stingray start` deve partire comunque (avviso su JWT_SECRET già esistente), senza crash su `loadEnvFile`. Test in Task 2.
3. `create-stingray` su una cartella esistente e non vuota. Deve rifiutare con exit code 1 senza sovrascrivere niente. Test in Task 4.
4. Estensione `.ts` dell'utente che importa `HttpError` da `stingray-cms`. Deve caricarsi dal motore compilato, senza tsx. Test in Task 3 (smoke test).
5. Comando sconosciuto (`stingray foo`). Deve stampare l'help ed uscire con exit code 1. Test in Task 2.

---

### Task 1: Build del server e percorso dell'admin indipendente dalla cwd

**Files:**
- Create: `tsconfig.build.json`, `server/src/paths.ts`
- Modify: `server/src/index.ts:119-126`, `package.json` (scripts `build`, `build:server`, `build:web`)
- Test: `server/test/paths.test.ts`

**Interfaces:**
- Produces: `export const PACKAGE_ROOT: string` e `export const ADMIN_DIST: string` in `server/src/paths.ts`. L'output della build è `dist/index.js` (entry del server) e `dist/public.js` (Task 3).

- [ ] **Step 1: Test che fallisce.** `node:test` con `tsx`. Il test `ADMIN_DIST points inside package root` verifica `ADMIN_DIST === join(PACKAGE_ROOT, "web", "dist")` e `existsSync(join(PACKAGE_ROOT, "package.json"))`. Poi fa `process.chdir(os.tmpdir())`, reimporta il modulo con un query string e verifica che il valore non cambi.
- [ ] **Step 2: Eseguirlo.** `node --import tsx --test server/test/paths.test.ts`. Expected: FAIL (modulo inesistente).
- [ ] **Step 3: Implementare `server/src/paths.ts`.** Parte da `dirname(fileURLToPath(import.meta.url))` e risale le cartelle fino a un `package.json` con `name === "stingray-cms"`. Il calcolo deve funzionare sia da `server/src/` (tsx) sia da `dist/` (compilato).
- [ ] **Step 4: Sostituire in `index.ts`.** `resolve("web/dist")` e `root: "web/dist"` diventano `ADMIN_DIST` (per `serveStatic` usare `root: relative(process.cwd(), ADMIN_DIST)`, perché `serveStatic` vuole un percorso relativo alla cwd).
- [ ] **Step 5: Creare `tsconfig.build.json`.** Estende `tsconfig.json`, con `include: ["server/src"]`, `rootDir: "server/src"`, `outDir: "dist"`, `module`/`moduleResolution`: `"NodeNext"`, `declaration: true`, `noEmit: false`, `lib: ["ES2023"]`. Script: `"build:server": "tsc -p tsconfig.build.json"`, `"build:web"` (vite attuale), `"build": "npm run build:web && npm run build:server"`.
- [ ] **Step 6: Verifica.** Test PASS. `npm run build` senza errori, `dist/index.js` esiste. `cd $TMP && STINGRAY_PORT=4555 node <repo>/dist/index.js`, poi `curl -s localhost:4555/admin/` restituisce l'HTML dell'admin.
- [ ] **Step 7: Commit.** `feat(build): compile server to dist, resolve admin from package root`

### Task 2: CLI `stingray`

**Files:**
- Create: `bin/stingray.js` (JS puro, `#!/usr/bin/env node`)
- Modify: `package.json` (`"bin": { "stingray": "bin/stingray.js" }`, `"name": "stingray-cms"`, rimuovere `"private": true`)
- Test: `server/test/cli.test.ts`

**Interfaces:**
- Consumes: `dist/index.js` (Task 1).
- Produces: i comandi `stingray start`, `stingray dev`, `stingray --version`, `stingray help`.

Comportamento:
- `start`: se esiste `cwd/.env` lo carica con `process.loadEnvFile`, poi fa `await import(pathToFileURL(<pkg>/dist/index.js))`.
- `dev`: avvia `node --watch-path=<cwd>/extensions [--watch-path=<cwd>/.env se esiste] <bin> start` con `stdio: "inherit"` e inoltra l'exit code.
- `--version`: legge la versione dal `package.json` del motore.
- Nessun argomento o `help`: stampa l'uso. Comando sconosciuto: stampa l'uso ed esce con 1.

- [ ] **Step 1: Test che falliscono.** Usano `spawnSync(process.execPath, [bin, ...])`.
  - `--version` stampa la versione di `package.json` (exit 0).
  - `foo` esce con 1 e lo stderr contiene `Usage: stingray`.
  - `start` in una tmp dir senza `.env`, con `STINGRAY_PORT` casuale, avviato con `spawn`: `fetch("/openapi.json")` restituisce 200, poi kill.
- [ ] **Step 2: Eseguirli.** Expected: FAIL.
- [ ] **Step 3: Implementare `bin/stingray.js`.**
- [ ] **Step 4: Verifica.** Dopo `npm run build:server`, i test passano.
- [ ] **Step 5: Commit.** `feat(cli): add stingray start/dev command`

### Task 3: API pubblica per le estensioni e preparazione alla pubblicazione

**Files:**
- Create: `server/src/public.ts`
- Modify: `extensions/hooks/example.ts`, `extensions/endpoints/example.ts` (import da `stingray-cms`), `package.json` (`exports`, `files`, `engines`, spostamento delle dipendenze), `tsconfig.json` (`paths: { "stingray-cms": ["./server/src/public.ts"] }` perché il repo stesso risolva l'import)
- Test: smoke test manuale con `npm pack` (step 4)

**Interfaces:**
- Produces: `stingray-cms` esporta il valore `HttpError` e i tipi `HookModule`, `AppEnv`, `StingrayServices`, `RequestContext`, `ModelDef`. `public.ts` non ha effetti collaterali: per `StingrayServices` (definito in `index.ts`) usare solo `export type`.
- `package.json`:
  - `"exports": { ".": { "types": "./dist/public.d.ts", "default": "./dist/public.js" } }`
  - `"files": ["dist", "web/dist", "bin"]`

- [ ] **Step 1: Creare `public.ts`, aggiornare gli import degli esempi.** Negli esempi gli import di soli tipi devono essere `import type` (lo richiede il type stripping di Node).
- [ ] **Step 2: Aggiornare `package.json`.** Applicare i vincoli globali (dipendenze, optionalDependencies, engines) e aggiungere `"prepublishOnly": "npm run typecheck && npm run build"`.
- [ ] **Step 3: Verifica nel repo.** `npm run typecheck` va a buon fine, `npm run dev` parte e carica gli hook di esempio (log all'avvio).
- [ ] **Step 4: Smoke test.**
  1. `npm pack`, poi in una tmp dir: `npm init -y`, `npm i <tgz>`.
  2. Copiare `extensions/hooks/example.ts` nella tmp dir.
  3. `npx stingray start`: il server parte e l'hook viene caricato senza errori di import.
  4. `tar -tf <tgz>` non contiene `data/`, `.env` né `migrations/`.
- [ ] **Step 5: Commit.** `feat(package): public extension API and publishable manifest`

### Task 4: Generatore `create-stingray`

**Files:**
- Create:
  - `packages/create-stingray/package.json` (`name: "create-stingray"`, `bin: { "create-stingray": "index.js" }`, `type: module`, `files: ["index.js", "template"]`, `engines` come il motore)
  - `packages/create-stingray/index.js`
  - `packages/create-stingray/template/` con `extensions/hooks/example.ts`, `extensions/endpoints/example.ts`, `_gitignore` (rinominato `.gitignore` alla copia, perché npm scarta i `.gitignore`), `README.md`
- Test: `packages/create-stingray/test/create.test.js`

**Interfaces:**
- Consumes: il nome del package `stingray-cms` e il comando `stingray` (Task 2–3).
- Produces: `npm create stingray@latest <dir>` genera:
  - `package.json` con `name = basename(dir)`, `type: module`, `scripts: { dev: "stingray dev", start: "stingray start" }`, `dependencies: { "stingray-cms": "^<versione del motore>" }`.
  - `.env` con `JWT_SECRET=<randomBytes(32) hex>`, `STINGRAY_PORT=4000`, `ADMIN_EMAIL=`, `ADMIN_PASSWORD=`.
  - le cartelle `migrations/` e `data/` vuote (con `.gitkeep`).
  - il template.
- Opzioni: `--no-install` salta `npm install`. Di default lo esegue nella cartella (`spawnSync("npm", ["install"], { shell: true })`). Alla fine stampa i passi successivi: `cd <dir>` e `npm run dev`.

- [ ] **Step 1: Test che falliscono.** Usano `spawnSync(node, [index.js, dir, "--no-install"])`.
  - La cartella viene creata con `package.json`, `.env` e `.gitignore`. `.env` contiene un `JWT_SECRET` di 64 caratteri hex. `package.json` ha `dependencies["stingray-cms"]`.
  - Due esecuzioni producono `JWT_SECRET` diversi.
  - Una cartella esistente e non vuota dà exit 1, e il file già presente resta invariato.
  - Senza argomento: exit 1 con l'uso.
- [ ] **Step 2: Eseguirli.** `node --test packages/create-stingray/test`. Expected: FAIL.
- [ ] **Step 3: Implementare `index.js`.** Solo moduli `node:`, nessuna dipendenza esterna.
- [ ] **Step 4: Verifica.** Test PASS. Test end-to-end:
  1. `node packages/create-stingray/index.js $TMP/demo --no-install`.
  2. `cd $TMP/demo && npm i <tgz del Task 3>`.
  3. `npm run dev`: l'admin risponde su `/admin/`.
- [ ] **Step 5: Commit.** `feat(create-stingray): project scaffolder`

### Task 5: Documentazione

**Files:**
- Modify: `README.md` (sezione "Quick start": `npm create stingray@latest my-app`, comandi della CLI, struttura del progetto, come importare da `stingray-cms` nelle estensioni, nota su Node ≥ 22.18 e `import type`)

- [ ] **Step 1: Scrivere la sezione.** Verifica: i comandi citati coincidono con quelli dei Task 2 e 4.
- [ ] **Step 2: Commit.** `docs: npm quick start`

La pubblicazione (`npm publish` di `stingray-cms` e `create-stingray`) è fuori da questo piano: la fa l'utente.
