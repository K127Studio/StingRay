# Stingray project

```sh
npm run dev     # server on http://localhost:4000, restarts when extensions/ or .env change
npm start       # production
```

Admin panel: http://localhost:4000/admin/ (set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env` before the first start).

Going online: set `NODE_ENV=production`, `PUBLIC_URL` and, behind a proxy, `STINGRAY_TRUST_PROXY`. Full guide: https://github.com/K127Studio/StingRay/blob/main/docs/deploy.md

## Folders

- `.env`: settings (`JWT_SECRET`, `STINGRAY_PORT`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `PUBLIC_URL`, …).
- `data/`: SQLite database, media, logs. Not in git.
- `migrations/`: schema history written by the admin. Commit it.
- `extensions/hooks/`: lifecycle hooks, one module or an array per file.
- `extensions/endpoints/`: custom routes mounted under `/custom`.
- `extensions/apps/`: apps, one folder each, installed from *Apps* in the admin.

Extensions are TypeScript run by Node directly: import types with `import type`, and import helpers from `stingray-cms`:

```ts
import { HttpError, type HookModule } from "stingray-cms";
```

Update the engine with `npm update stingray-cms`.
