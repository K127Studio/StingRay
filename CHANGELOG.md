# Changelog

Changes to the `stingray-cms` package. Update a project with `npm update stingray-cms`, then restart it: nothing else to do, the database does not change.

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
