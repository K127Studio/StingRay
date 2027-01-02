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

The panel is at http://localhost:4000/stingray/, the API at http://localhost:4000 (`/openapi.json`, `/graphql`).

## How it fits in a project

- **The panel, `/stingray/`**, is for the people who build and run the project: they model data, manage APIs, keys and settings. Its *roles and users* are only about who may enter the panel.
- **Your site** (Next.js or anything else), with its own `/admin` or `/backend` if it needs one, calls Stingray's APIs with an API key kept on its server.
- **The users of your site** are ordinary data: a `website_user` model, a `website_user_role` model, or whatever the project needs. Stingray gives each model its APIs and knows nothing special about them; what a user of the site may do is decided by the site.

### Panel roles

*Roles & users → Roles*: for each section (content, media, schema & APIs, API keys, webhooks, automations, apps, roles & users, settings, backups) a role has *no access*, *view*, or *view and change*. Content can also be set *model by model*, with row filters, preset values and hidden or read-only fields. `admin` can do everything; a new project also has `developer` (models, APIs, keys, content, media, webhooks and automations, but no settings, apps, users or backups) and `viewer` (read-only), both editable. Nobody can hand out more access than they have. `public` is not for people: it is what API requests without a key may do.

A webhook receives every record of its model and an automation can change any model, so give those sections only to people who may see all the content.

### API keys

*API keys* gives a key, per model or for all models, `read`, `create`, `update`, `delete`, and:

- `drafts`: also returns records that are not published yet;
- `publish`: approves records of models with the approval workflow.

*Last used* tells which keys are still in use, and is saved at most once a minute. Expiry, revocation, scopes, allowed addresses and rate limits are checked on every request.

*Media library* is a separate line: with it a key can use `GET /media`, `POST /media` (multipart, field `file`), `POST /media/:id/replace`, `PATCH /media/:id`, `DELETE /media/:id` and `/media/folders`.

```ts
const [file] = await stingray.upload(new File([bytes], "photo.jpg", { type: "image/jpeg" }), { alt: "A manta ray" });
```

### Passwords of your site's users

The **Password** field type stores a hash (scrypt), never the text. The API never returns it, and it cannot be filtered or sorted. Leave it out, or empty, in an update to keep the current one. To sign a user in, your server asks:

```
POST /api/website_user/verify
{ "where": { "email": "ada@example.com" }, "password": "…" }
```

It answers with the record, or `401 Wrong credentials`, the same for an unknown user and a wrong password. Ten wrong tries lock that record for 15 minutes. The session (cookie, JWT) is up to your site. Lifecycle hooks (your own code) that run before a write receive the password as typed; apps never receive password fields.

## Features

Each one is turned on per model in the panel's schema builder (Schema → model → *Publishing & search*, or a field's *Rules*), unless noted.

### Drafts, publishing and approval

With **Drafts & publishing** on, a record is `draft`, `in_review` or `published` (column `_status`). Anonymous API requests and keys without `drafts` only see published records; people who can open the content in the panel see all of them. Editing a published record keeps the changes, translations included, aside, in `_draft`, until they are published, so the live version never shows half-done work.

| Route | What it does |
| --- | --- |
| `POST /api/:model/:id/draft` | Save changes as a draft |
| `DELETE /api/:model/:id/draft` | Discard the pending changes |
| `POST /api/:model/:id/publish` | Publish now, or `{ "at": "2027-01-01T09:00:00Z" }` to schedule (checked every 30 s) |
| `POST /api/:model/:id/unpublish` | Back to draft |
| `DELETE /api/:model/:id/schedule` | Cancel a scheduled publication |
| `POST /api/:model/:id/submit` | Submit for review (`{ "note": "…" }`) |
| `POST /api/:model/:id/request-changes` | Send back to the editor (`{ "comment": "…" }`) |

With **Approval workflow** on, only admins, the roles listed under *Who can publish* and API keys with `publish` can publish; others with update access save drafts and submit them. The same actions exist as GraphQL mutations (`saveDraft_posts`, `publish_posts(id, at)`, `unpublish_posts`, `cancelSchedule_posts`, `submit_posts`, `requestChanges_posts`) and as SDK methods (`saveDraft`, `publish`, `unpublish`, `cancelSchedule`, `submitForReview`, `requestChanges`). Publishing emits `publish` / `unpublish` events to webhooks, realtime and automations.

The admin's **Review** page lists what is waiting for approval and what is scheduled.

### Preview

Give the model a **Preview URL**, the page of your site that shows a record, for example `https://example.com/blog/{slug}?preview={token}`. `{field}` takes a value of the record and `{token}` a signed token valid one hour. The admin's *Preview* button saves the draft and opens that URL; your page then loads the record with its pending changes:

```
GET /preview/posts/42?token=…&richText=html
```

### Rich text

The **Rich text** field type stores a ProseMirror/Tiptap JSON document (`{ "type": "doc", "content": [...] }`) and is edited in the admin with a toolbar (headings, lists, quotes, code, links, images from the media library). Queries return the JSON; add `"richText": "html"` to the query payload (or the GraphQL argument) for sanitized HTML. Unknown node types and unsafe links (`javascript:` and the like) are refused when saving.

### Full-text search

**Full-text search** keeps an index of the chosen text, rich text and enum fields, translations included. Every word must appear, as a prefix; without `orderBy`, the best matches come first.

```json
POST /api/posts/query
{ "search": "manta ray", "limit": 10 }
```

### Facets

`facets` counts the records found by the values of a field, or of a `belongsTo` or `manyToMany` relation: what a shop shows beside its products.

```json
POST /api/products/query
{ "where": { "tags": { "id": 3 } }, "count": true, "facets": ["color", "tags"] }
```

`meta.facets` has the most frequent values first, at most 100 for each: `{ "color": [{ "value": "red", "count": 12 }], "tags": [{ "value": 3, "count": 40 }] }`. For a relation the value is the key of the related record. Counts follow the whole filter and the permissions of who asks, and leave out records without a value. JSON, text, rich text, media and component fields cannot be counted. While others write, records, total and facets may be a moment apart.

### Validation and conditional fields

A field's **Rules** set limits checked by the API on every write: `min` / `max` for numbers, `minLength` / `maxLength`, `format` (`email`, `url`, `slug`) and `pattern` (a regular expression the whole value must match) for text, with an optional custom error message.

*Show only when* makes a field conditional: `event_date` shown only when `kind` equals `event`. The admin hides the field while the condition is false, and a required conditional field is only required while its condition holds.

### Singletons

A **Singleton** model has one record, for site settings or a home page: `GET /api/:model/single` and `PUT /api/:model/single` (creates it the first time). GraphQL: `site_single` and `upsert_site`. SDK: `getSingle`, `putSingle`.

### Media library

Folders (nested), title, alt text and caption on every file, a **focal point** (click the image) that `fit=cover` crops keep in frame (`/media/12/photo.jpg?w=600&h=600&fit=cover`), and *Replace file*, which keeps the media id so every record using it shows the new file. A file shows the records that use it, wherever it is in them (a media field, a rich text, an address inside a JSON), and *Not used by any record* lists the files you can delete.

### Invitations

*Roles & users → Invite* (people of the panel, not users of your site) creates the user without a password and emails a link, valid seven days, to `/stingray/accept-invite` where they choose one. Without email configured, the admin gets the link to pass on.

### Backups

*Settings → Backups* backs up the **database**, the **media files**, or **both**: on a schedule (every N hours, keeping the last N) or on demand, on the server disk (`data/backups`) or in the media storage (S3 / R2). A database backup is a consistent copy of the SQLite file, taken while the API runs. A backup with media is a `.tar.gz` with `manifest.json`, `stingray.db` (when included) and every file under `media/`, read from whichever storage driver holds it. Restoring takes a safety backup of the same content first.

### Automations

*Automations* runs actions when a record is created, updated, deleted, published or unpublished (optionally only when a [condition](#conditions) is met), on a schedule, or by hand. Actions run in order: send an email, call a webhook, update the record, create a record, publish, write to the run log. Text supports `{{record.title}}`, `{{previous.status}}`, `{{event}}`, `{{model}}`, `{{id}}` and `{{now}}`. Every run is logged.

### Conditions

Automations, webhooks and connections of apps can start only when a record meets a condition. It is the filter of the queries, plus two operators that look at the change:

```json
{ "_became": { "status": "published" }, "price": { "_gt": 10 }, "_changed": ["title", "price"] }
```

`_became`: the record did not match this before, now it does. `_changed`: at least one of these fields changed.

### AI

*Settings → AI* has one provider for the whole project: Gemini, OpenAI or any server that speaks its format (Ollama, OpenRouter, your own), Cloudflare Workers AI, or Google Translate, which only translates. A second one is asked when the first fails. Apps and extensions ask to write or to translate; keys stay encrypted in one place, and the page counts what was used and by whom.

### Languages

A model with languages keeps the main one in the record and the others beside it: queries take `locale`. If your columns already hold every language as JSON, `{"en": "Hello", "it": "Ciao"}`, at the top or inside a larger document, tick *Every language inside* on the field: queries return it as it is, and apps like Auto Translate know what to fill.

### Apps

*Apps* are ready-made features you install in the admin, set up and connect to any model, before or after its records are created, changed, deleted or published: automatic translation, checks before a delete, services of other companies. They live in their own repository, [StingRayApps](https://github.com/K127Studio/StingRayApps), with templates and a guide to write one. See [docs/apps.md](docs/apps.md).

### Indexes

With many records, a filter or a sort on a field without an index reads the whole table. *Schema → model → a field → INDEX* makes one; *Indexes* makes those on several columns:

```json
{
  "name": "posts",
  "fields": [{ "name": "slug", "type": "string", "index": true }, { "name": "category", "type": "string" }],
  "indexes": [{ "fields": ["category", "created_at"] }, { "fields": ["category", "slug"], "unique": true }]
}
```

- **The order counts**: first the columns compared with a value, then the one that sorts. `["category", "created_at"]` serves "the latest of a category", and filters on `category` alone, not a sort by `created_at` alone.
- **For related lists**, put the relation first: `["author_id", "published_at"]` serves "each author with their latest 5 posts".
- **`unique`** refuses two records with the same values together.
- **Already indexed**: the primary key, `UNIQUE` fields, relations (both sides of a many-to-many) and the model's default order.
- **Not indexable**: JSON, rich text, components, passwords and computed fields. An index does not help `_contains`, `_startsWith` and `_endsWith` either: those need a text index.
- **Text index**: *TEXT INDEX* on a string or text field (`"textIndex": true`) finds a piece of text anywhere in it, with `_contains`, `_startsWith` and `_endsWith`, without reading the whole table. The answers are the same as without; texts shorter than three characters do not use it. Meant for titles, names and codes: on long texts it can take as much room as the text itself, or more. To search by words, best matches first, use the full-text search.
- **Tables imported with introspection** are never altered: make their indexes where the table is made.

Each index makes writes a little slower and the file a little bigger: index what you filter and sort by, not everything.

### Caching

*Schema → model → Caching* keeps the answers to that model's queries in memory. The same question, from the same role, user or API key, is then answered without reading the database (`meta.cached` is `true`). An answer is kept from the second time it is asked for, so questions nobody repeats, such as those of a bot, do not push out the useful ones. The same question asked by many at the same moment is answered once for all.

**Cache TTL** is the longest an answer is kept, in seconds. It is not how old the data may get: a write drops at once every answer it changes, so a long time (`2592000`, 30 days) is fine for content that changes little. Dropped are the answers that read the written model in any way:

- as the model asked for, in an `include`, in a filter on a relation, in the row filter of a role, or in the SQL of a computed field;
- because the database changes other records with it: an author is deleted and their articles are left without one, an article is deleted along with its comments, a trigger updates a total.

Answers that change by themselves as time passes (a computed field with `date('now')`, a role filter with `$now`) are kept 60 seconds at most.

Stingray sees the writes that go through it: the panel, the APIs, hooks, apps and automations. For the others:

- **An extension that writes with its own SQL** (`await db.run`) says so afterwards, with the name of the model: `await cache.invalidateModel("posts")`.
- **Another program that writes to the database** is not seen. Restart Stingray, clear the cache from the dashboard, or keep the cache time short on those models.

The cache holds up to 10,000 answers, the oldest leave first, and starts empty at every restart.

### Collaboration

Opening a record in the admin takes an editing lock (renewed every 20 s): another admin sees who is editing and can take over, and the API refuses their writes meanwhile (HTTP 423). Every record has a *Comments* tab; review notes from the approval workflow appear there too.

### Webhooks

Webhooks receive `create`, `update`, `delete`, `publish` and `unpublish`. A webhook that listens to `update` and has not chosen `publish` or `unpublish` also receives them, so existing webhooks see publications, including scheduled ones.

```json
{ "event": "posts.update", "model": "posts", "id": 7, "changed": ["title"], "by": { "kind": "user", "id": 1, "name": null }, "timestamp": "…", "data": {}, "previous": {} }
```

With *Send: only which record*, `data` and `previous` are left out: enough to refresh a cache, and nothing private leaves. `by.kind` is `user`, `apiKey`, `app`, `public` or `system`, so a site can ignore its own changes. Add a [condition](#conditions) to hear only of some.

Check the signature before believing a message, and refuse old ones:

```js
const right = "sha256=" + createHmac("sha256", secret).update(`${headers["x-stingray-timestamp"]}.${rawBody}`).digest("hex");
```

If the receiver does not answer with a 2xx, Stingray tries again for three days.

## Security

- **Queries** are parameterized; field, relation and operator names are checked against the schema.
- **Panel**: every section is checked on the server by the level of the role; signing in with Google, GitHub or another provider only works for people who already have an account.
- **Stored secrets** (storage keys, OAuth client secrets, SMTP password, AI and app keys) are encrypted in the database and never sent back to the browser. Versions before this one kept storage and OAuth keys in clear: they are encrypted at the first start, but backups made earlier still hold them.
- **Roles**: hidden fields cannot be filtered, sorted or full-text searched; row filters apply to includes, relation filters and search.
- **Sign-in**: 5 wrong passwords for one account from one address, or 30 from one address, lock sign-in for 15 minutes; password-reset and invitation endpoints are limited too. Reset tokens are never returned by the API (without email they go to the server log).
- **Uploads** are served with `X-Content-Type-Options: nosniff` and a sandboxing CSP; anything that is not an image, video, audio or PDF is a download, so an uploaded HTML or SVG file cannot run scripts.
- **Panel** pages send a strict Content-Security-Policy and cannot be framed.
- **Limits**: request bodies 5 MB on the API (64 MB on admin routes, for uploads and imports); GraphQL queries at most 8 levels deep, 300 fields and 20 top-level fields; in production the GraphQL schema is not shown to anonymous callers.
- **CORS**: tokens travel in headers, never cookies, so CORS sends no credentials. Set `STINGRAY_CORS_ORIGINS` (comma-separated origins) to allow only your sites.

`server/test/security.test.ts` attacks a temporary server (SQL injection, access control, tokens, XSS, uploads, brute force, oversized requests) and fails if any attack gets through.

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
  extensions/apps/      your apps, installed from the admin
  extensions/endpoints/ custom routes under /custom
```

Paths can be moved with `STINGRAY_DB`, `STINGRAY_MEDIA_DIR`, `STINGRAY_MIGRATIONS_DIR` and `STINGRAY_EXTENSIONS_DIR`.

### SQLite or PostgreSQL

A new project keeps everything in one SQLite file: nothing to install, and fast. A site that needs a database server moves to PostgreSQL (tested with 18) when it wants to, and back.

- **From the panel**: *Settings → Database*, fill in the connection, *Test connection*, then *Move to PostgreSQL*. Models, content, users, settings and history are copied and counted table by table; only when everything matches does the server change over. Meanwhile content can be read, not changed (HTTP 503). The database left behind stays as it was. *Move to SQLite* does the same the other way.
- **From the environment**: `STINGRAY_DB=postgres://user:password@host:5432/name?schema=cms`. The panel then shows the database but cannot change it.

The choice made in the panel is in `data/database.json`, encrypted: it needs a lasting `JWT_SECRET` (or `SETTINGS_ENCRYPTION_KEY`). Stingray keeps to its own tables and to those you import: others in the same schema are left alone. Text indexes use the extension `pg_trgm`, which Stingray turns on when its user may do so.

Database backups are SQLite files with both, so a backup of one can be restored in the other. Views and triggers you made yourself are not part of a move. SQL you write yourself (computed fields, extensions) has to suit the database in use: `date('now')` is SQLite, `CURRENT_DATE` works in both.

SQLite keeps up to 64 MB of the database in memory, taken only as it reads. When the database is larger and the server has memory to spare, raise it with `STINGRAY_DB_CACHE_MB`.

With SQLite, a question that takes long is asked to a process beside the server, so the other requests do not wait for it. Processes start when they are needed (at most 4) and stop after five minutes without work. A question that takes more than 60 seconds there is stopped, with HTTP 503: `STINGRAY_DB_TIMEOUT` changes the seconds, `0` takes the limit away. Filters that are heavy and asked again, on tables that are not being written, are also kept in memory as compressed sets of records, up to 64 MB: crossing several of them, counting and facets then take a few milliseconds.

### Cloudflare D1

Experimental. For a Stingray in a [Cloudflare Container](https://developers.cloudflare.com/containers/), whose disk is empty at every start. The container asks the Worker in front of it, which has the bindings:

```ts
import { Container, ContainerProxy, getContainer } from "@cloudflare/containers";
import { d1Handler, r2Handler } from "stingray-cms/cloudflare";

export { ContainerProxy };
export class Stingray extends Container<Env> {
  defaultPort = 4000;
  envVars = { STINGRAY_DB: "d1+http://d1.stingray", JWT_SECRET: this.env.JWT_SECRET };
}
Stingray.outboundByHost = {
  "d1.stingray": (request, env) => d1Handler(env.DB)(request),
  "r2.stingray": (request, env) => r2Handler({ media: env.MEDIA })(request),
};
export default { fetch: (request, env) => getContainer(env.STINGRAY, "main").fetch(request) };
```

For R2, in *Settings → Storage*: endpoint `http://r2.stingray`, bucket `media`, and any text as the two keys.

D1 takes lists of statements, all or nothing, but has no transactions that read and then write, as Stingray does. So the server works on a SQLite copy beside it, made from D1 at every start, and each transaction is written to D1 before it counts here. What follows:

- **Reads do not go to D1**: they are as fast as with a local file. Every write waits for D1, and meanwhile so do the other requests.
- **One server at a time.** A second one on the same D1 takes the place of the first, which refuses to write and stops.
- **Only Stingray writes to D1.** Others may read it; what they change is not seen until the next start. Tables there have columns and primary keys; indexes, triggers and foreign keys work in the copy, and `_stingray_schema` keeps how to make them.
- **The start reads everything**, which takes longer and costs more as data grows: a few seconds for some tens of MB. It has to fit on the disk of the container.
- The limits of D1: 10 GB in all, 2 MB for a record, whole numbers up to 2^53, 100 columns.

On a server outside Cloudflare, put `d1Handler(env.DB, { token })` behind a Worker of yours, and the same token in `STINGRAY_D1_TOKEN`.

To bring a project here, make a database backup and restore it in the new one.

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

Hooks receive the same services as endpoints, below, as second argument: `afterUpdate(event, services)`. `event.app` is the id of the app that is writing, if one is.

A file in `extensions/endpoints` exports a function that receives the router and the engine's services:

```ts
import type { Hono } from "hono";
import type { AppEnv, StingrayServices } from "stingray-cms";

export default function register(router: Hono<AppEnv>, s: StingrayServices) {
  router.post("/contact", async (c) => {
    if (c.get("ctx").kind !== "apiKey") throw new s.HttpError(401, "An API key is required");
    const { email, message } = await c.req.json();
    await s.email.send({ to: "info@example.com", subject: "New message", body: message, replyTo: email });
    s.activityLog.write("CONTACT_MESSAGE", { email });
    return c.json({ ok: true });
  });
}
```

| Service | What it does |
| --- | --- |
| `query`, `findOne`, `createRecord`, `updateRecord`, `deleteRecord`, `bulk…` | Records, with the permissions of the context given (`SYSTEM_CTX`: all) |
| `email` | Sends with the settings of *Settings → Email*; reads and changes them |
| `ai` | `generate` and `translate` with the provider of *Settings → AI*; reads and changes those settings, tries them |
| `apps` | `run` an installed app on a record and get its answer; reads and changes its settings and connections |
| `activityLog` | Writes a line in the activity log; reads and changes its switch |
| `secrets` | Encrypts and reads API keys kept in the database |
| `media` | Adds, reads and deletes files of the media library; `usage(id)`: which records use a file; `inRecord(model, record)`: which files a record uses |
| `db`, `cache`, `publish` | SQL on the database, the query cache, change events |

`email`, `ai`, `apps`, `activityLog`, `secrets`, `media` and `db` check no permissions: the extension decides who may use them.

On Node 22, Node prints an `ExperimentalWarning` about type stripping at every start. It is harmless; to hide it, start with `NODE_OPTIONS=--disable-warning=ExperimentalWarning`.

## Updating

```sh
npm update stingray-cms
```

Then restart the server. What changed in each version: [CHANGELOG.md](https://github.com/K127Studio/StingRay/blob/main/CHANGELOG.md).

## Going online

[docs/deploy.md](docs/deploy.md) covers settings, HTTPS, Docker Compose, running behind a proxy (`STINGRAY_TRUST_PROXY`), stopping cleanly and a checklist. In production the server refuses to start with a missing, short or example `JWT_SECRET`.

## Developing Stingray itself

```sh
npm install
npm run dev        # API with tsx + admin with Vite
npm test
npm run build      # admin to web/dist, server to dist
```

`packages/create-stingray` is the project generator, published separately.
