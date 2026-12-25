# Apps

Apps are ready-made features you install in the admin (**Apps**) and connect to the models you choose. They are not part of Stingray: they live in [StingRayApps](https://github.com/K127Studio/StingRayApps), which also has the guide, the templates and the test tools for writing your own. Use automations for simple "when this, do that" rules; use apps for code you want to reuse and share.

## Using apps

1. **Available** lists the catalog. Open an app to see what it does, what it costs, who made it and what it is allowed to do, then **Install**. Stingray downloads it and checks every file against the catalog.
2. Fill in **Settings**. Some apps have a button that takes you to their maker's site to sign up, and brings you back connected. Secrets are encrypted and never sent back to the browser.
3. In **Models**, connect the app to a model and choose when it runs: at which events and, if you like, only for the records that meet a condition. Without events it runs only when you press **Run on a record**, or when an extension of yours asks (`services.apps.run`).
4. **Runs** shows what it did, with errors. Failed background runs can be retried.

Nothing updates by itself: a new version shows an **Update** button, with any new permission it asks for. **Remove** deletes files, settings, connections and history; what the app wrote in your records stays.

Paid apps are paid on their maker's site. Stingray never handles the payment.

> An app is code that runs inside the Stingray process. Permissions limit what Stingray does for it, and tell you what it means to do, but they are not a sandbox: malicious code could go around them. Install only apps you trust.

Apps that write or translate use the AI of **Settings → AI**: they need no key of their own, and never see yours.

## Where apps come from

| Source | Place |
| --- | --- |
| Project | `extensions/apps/<folder>/`: private apps, or one you are developing |
| npm | a dependency of your project named `stingray-app-*` or `@scope/stingray-app-*` |
| Catalog | downloaded into `data/apps` when you install |

If two have the same id, the first in this list wins. Code runs only after an app is installed.

## Settings

| Variable | |
| --- | --- |
| `STINGRAY_APP_REGISTRIES` | Addresses of the catalogs, comma-separated. `none` turns the online catalog off. |
| `STINGRAY_APPS_DIR` | Where installed apps go. Default `data/apps`. |

The catalog is read when an admin opens **Apps**, at most every ten minutes. Installed apps keep working when it cannot be reached.

Backups do not hold the files of apps. After restoring one on a new server, the app says "files missing": **Download again** brings them back, with settings and connections as they were.

Apps that connect to a vendor's site need the right `PUBLIC_URL`: people come back to `PUBLIC_URL/stingray/_/app-connect/callback`.

Some apps ask to see who changes records: IP address, device and account. Behind a proxy, set `STINGRAY_TRUST_PROXY` (see [deploy.md](deploy.md)), or they see the proxy's address. Passwords, tokens and cookies are never passed on. The same goes for the **Password** fields of your models: no app receives them, not even while a record is being saved.

An app that runs before a save can add something to the answer of the API without saving it, for example a text written by AI. It comes next to `data`, under the id of the app (in GraphQL, in `extensions.apps`), and not in bulk calls:

```json
{ "data": { "id": 1, "title": "Runner" }, "apps": { "ai-text": { "text": "A light shoe for…" } } }
```
