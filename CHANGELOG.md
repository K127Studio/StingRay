# Changelog

Changes to the `stingray-cms` package. Update a project with `npm update stingray-cms`, then restart it: the database brings itself up to date.

## 0.5.1

### Added

- **Cloudflare D1** (experimental), for a Stingray in a Cloudflare Container: `STINGRAY_DB=d1+http://…`. `stingray-cms/cloudflare` has what the Worker beside it needs to lend it D1 and R2, without access keys. See *Cloudflare D1* in the README.

## 0.5.0

0.4.0 was not published on npm: its changes, below, come with this version.

### Added

- **Facets.** `"facets": ["color", "tags"]` in a query counts the records found by the values of a field or relation, in `meta.facets`. See *Facets* in the README.
- `STINGRAY_DB_TIMEOUT`: a slow SQLite query is stopped after 60 seconds, with HTTP 503. Before, it went on to the end and nobody else was answered meanwhile. `0` takes the limit away.

### Changed

- **On SQLite a slow question no longer holds up the others.** It is asked to a process beside the server, which also reads large tables faster. With 100,000 records and two searches without an index always running, a record by its slug came after 490 ms and now after 1.4; those searches take 56 ms instead of 510.
- **On SQLite, heavy filters asked again are kept in memory as compressed bitmaps**, in the way of Roaring, while nobody writes in their tables. With 100,000 records: two tags together from 91 ms to 1.6, three facets of a tag from 750 to 5, a tag that only the oldest records have from 130 to 5. Until they are ready, and after each write, the database answers as before.
- **The cache keeps an answer from the second time it is asked for**, not the first: questions that nobody repeats do not push out the useful ones, and cost less. The same question asked by many at the same moment is answered once.
- **How a page is looked for is decided in one place, from what the database holds.** With a filter through a relation, Stingray counts how many records it leads to and starts from them when they are few, or goes through the records in order when they are many. It now does so for every kind of relation, for `_or`, and for the total. With 100,000 records on SQLite: an author with 3 old posts from 250 ms to 1, a common tag ordered by a field without an index from 140 to 10, the total of a common tag from 36 to 10. The answers are the same.
- On SQLite, queries asked over and over are kept ready instead of being prepared each time.
- On PostgreSQL the relations of a page, and its total, are asked together when connections are free, and queries asked often are prepared once for each connection.

## 0.4.0

### Added

- **PostgreSQL.** Stingray runs on SQLite, as before, or on PostgreSQL. *Settings → Database* moves everything from one to the other and back while the server runs, or set `STINGRAY_DB=postgres://…`. See *SQLite or PostgreSQL* in the README.

### Changed

- **Extensions: `db` answers with a promise.** Add `await` to `db.all`, `db.get`, `db.run`, `db.insert`, `db.transaction` and `cache.invalidateModel`. Without it `db.get(…)` is a promise and not the record. `db.kind` says which database is in use.
- `npm create stingray@latest` (0.1.2) starts new projects on the latest version.
- A promise that fails with nobody waiting for it is written in the log and no longer stops the server.

### Fixed

- **A filter through a many-to-many relation that few records match is fast with many records.** Posts with a new tag, or products of an almost empty collection, made the database read every record: with 1 million records, 8 seconds on SQLite, while the server answered nobody else. Now it takes a few milliseconds, with any model.
- Two requests at the same moment can no longer use the same invitation, reset link, recovery code or refresh token twice, get past the limit of sign-in attempts, or create two records of a singleton.

## 0.3.2

### Added

- **Text index.** *TEXT INDEX* on a string or text field (`"textIndex": true`) keeps `_contains`, `_startsWith` and `_endsWith` fast with many records, from three characters up. With 100,000 records, a text that only one title contains is found in about 1 ms instead of 230. Off by default: turn it on where you search.

## 0.3.1

### Changed

- SQLite keeps up to 64 MB of the database in memory instead of 2 (`STINGRAY_DB_CACHE_MB`). Searches that
  no index can help, such as text inside a title, no longer read the disk again every time.
- Related lists (`include` and nested GraphQL fields) are cut to their limit by the database, for every model:
  asking 10 authors for 5 posts each no longer reads all their posts.

### Fixed

- Many-to-many lists in `include` follow the `orderBy` asked for, or the default order of the model, as GraphQL already did.

## 0.3.0

### Added

- **Indexes.** *INDEX* on a field, and *Indexes* on a model for several columns together, also unique: filters and sorting stay fast with many records. They are part of the schema, so they travel with schema as code, follow renames and are recorded as migrations.
- **Indexes that make themselves**: on a model's default order, and on the second side of many-to-many relations. Existing projects get them at the first start, which on very large tables takes a little longer.

### Changed

- On models with soft delete or drafts, queries no longer go through the index on `deleted_at` or `_status`, which could hide a better one. SQLite's statistics on the indexes are kept up to date.
- A field made `UNIQUE` while some records have the same value answers `409` with the reason, not `500`.
- `npm create stingray@latest` (0.1.1) starts new projects on this version: it was still installing 0.1.

## 0.2.0

Stingray does more of what every project needs, and knows nothing about yours: AI, conditions, languages and media work with any model.

**Before updating:** two things changed for code that uses Stingray. Webhooks are signed differently, and `email.setEnabled` is gone (see *Changed*). The apps Auto Translate and AI Text need their version 2.

### Added

- **Settings → AI.** One provider for the whole project (Gemini, OpenAI or any server that speaks its format, Cloudflare Workers AI, Google Translate) and a second one for when it fails. Apps and extensions ask to write or to translate without knowing which it is, and without keys of their own. The page counts what was used, by month and by who asked.
- **One way to write conditions.** Webhooks, automations and connections of apps take the same filters as queries, with `_changed` (these fields changed) and `_became` (the record did not match before, now it does).
- **Webhooks that say only what changed.** *Send: only which record* leaves the content out of the message. Every message now also has the `id`, the `changed` fields and `by`: who did it (a person, an API key, an app, Stingray).
- **Every language inside a field.** For projects whose columns hold `{"en": …, "it": …}`, at the top or anywhere inside a JSON: tick *Every language inside* on the field, and apps can translate it.
- **Where a file is used.** The media library shows the records that use a file and lists the ones nothing uses. Also `GET /system/media/:id/usage` and `GET /system/media?unused=1`.
- **Extensions can use what the engine already does.** Endpoints and hooks receive the same services, now also `email`, `ai`, `apps` (run an installed app on a record), `activityLog`, `secrets` and `media`. A hook knows which app is writing (`event.app`).
- **Apps** can use the AI (permission `ai`), keep notes about a record (`services.records.notes`), and be connected without events, to run only when a person or an extension asks.

### Changed

- **Webhook signature**: `X-Stingray-Signature` is the HMAC of `<X-Stingray-Timestamp>.<body>`, not of the body alone, so an old message cannot be sent again. Receivers have to check it that way.
- **Webhooks keep trying for three days** when the receiver does not answer: after 10 seconds, 20, 40, then at most an hour apart.
- **Extensions**: `email.save()` changes only what it is given, so `email.setEnabled(false)` is now `email.save({ enabled: false })`.
- **Switching the activity log off leaves a trace.** The switch itself (`ACTIVITY_LOG_OFF`) and the next 30 operations are still written. Lines written by an extension say so.

### Fixed

- After restoring a backup made by an older version, the tables of the system are brought up to date at once, without a restart.

## 0.1.1

The query cache is now safe to keep for as long as you like, and reading with an API key no longer writes to the database every time. **Update if any of your models has *Caching* on**, above all if roles have row filters (see *Security*).

### Fixed: old answers in the cache

With *Caching* on, a write dropped only the answers that listed the written model or *included* it. These kept the old data until the cache time ran out (60 seconds unless you changed it):

- **filters on a relation**, also nested in `_and`, `_or`, `_not`, `_some`, `_none` or inside an `include`: "tags of the published articles" did not notice an article being published;
- **records changed by a deletion**: with an author deleted, their articles still showed the author; with an article deleted, its comments were still listed. The same when emptying the trash;
- **media fields** pointing to a file that was deleted;
- **polymorphic relations** that accept any model;
- **computed fields** whose SQL reads other tables;
- **join tables that are also a model**, and tables changed by **database triggers**.

Stingray now records which tables each answer was really built from, and works out from the foreign keys and triggers of the database which tables each write changes. Only the answers that read one of those are dropped; the others stay.

Also:

- answers that depend on the current time (a computed field with `date('now')`, a role filter with `$now`) are kept 60 seconds at most, whatever the cache time of the model;
- an extension that changed the rows it got from `query()` also changed the cached answer. It now gets its own copy.

### Security

- A role's **row filter on a relation** ("only articles of public authors") kept showing a row from the cache after the related record had changed and the row should have disappeared, for as long as the cache time. The same for row filters with `$now`. Models without *Caching* were not affected.

### Changed

- **API keys**: *Last used* is saved once a minute instead of on every request, so a read no longer costs a write. The date in the panel can be up to a minute behind. Expiry, revocation, scopes, allowed addresses and rate limits are still checked on every request.
- **Extensions**: `cache.invalidateModel(name)` also drops the answers of the records that the database deletes or empties along with that model's, so one call is enough after your own SQL.

## 0.1.0

First release.
