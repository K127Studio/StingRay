# StingRay
Database-first Headless BaaS &amp; API Engine for relational databases. Visually model schemas or introspect existing SQL DBs, then instantly expose deterministic-cached POST-query REST &amp; GraphQL APIs with granular RBAC, lifecycle hooks, HMAC webhooks, and auto-generated TypeScript SDKs.

## Quick start

Requires Node.js 22.18 or later.

```sh
npm create stingray@latest my-app
cd my-app
# set ADMIN_EMAIL and ADMIN_PASSWORD in .env
npm run dev
```

The admin panel is at http://localhost:4000/admin/, the API at http://localhost:4000 (`/openapi.json`, `/graphql`).

## CLI

The `stingray-cms` package installs the `stingray` command. Run it from the project folder.

| Command | What it does |
| --- | --- |
| `stingray dev` | Starts the server and restarts it when `extensions/` or `.env` change |
| `stingray start` | Starts the server |
| `stingray --version` | Prints the engine version |

## Project layout

```
my-app/
  .env                  JWT_SECRET, STINGRAY_PORT, ADMIN_EMAIL, ADMIN_PASSWORD, PUBLIC_URL…
  data/                 SQLite database, media, logs (not in git)
  migrations/           schema history written by the admin (commit it)
  extensions/hooks/     lifecycle hooks
  extensions/endpoints/ custom routes under /custom
```

Paths can be moved with `STINGRAY_DB`, `STINGRAY_MEDIA_DIR`, `STINGRAY_MIGRATIONS_DIR` and `STINGRAY_EXTENSIONS_DIR`.

## Extensions

Extensions are TypeScript files that Node runs directly, without a build step. Import types with `import type`, and import helpers from `stingray-cms`:

```ts
import { HttpError, type HookModule } from "stingray-cms";

const hooks: HookModule[] = [
  {
    model: "posts",
    beforeUpdate({ data, previous }) {
      if (previous?.status === "archived" && data?.status === "draft") throw new HttpError(422, "An archived post cannot go back to draft");
    },
  },
];

export default hooks;
```

`stingray-cms` exports `HttpError`, `SYSTEM_CTX`, `defineHooks` and the types `HookModule`, `HookEvent`, `ModelDef`, `RequestContext`, `AppEnv` and `StingrayServices`. Node's type stripping does not support `enum` or constructor parameter properties in extension files; the project's `tsconfig.json` (`erasableSyntaxOnly`) flags them in the editor and with `npx tsc`.

On Node 22, Node prints an `ExperimentalWarning` about type stripping at every start. It is harmless; to hide it, start with `NODE_OPTIONS=--disable-warning=ExperimentalWarning`.

## Developing Stingray itself

```sh
npm install
npm run dev        # API with tsx + admin with Vite
npm test
npm run build      # admin to web/dist, server to dist
```

`packages/create-stingray` is the project generator, published separately.
