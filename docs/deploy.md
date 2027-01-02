# Going online

One server, one process, and a SQLite file or a [PostgreSQL](../README.md#sqlite-or-postgresql). Run a single instance with either: cache, rate limits and timers live in its memory. A SQLite file must sit on a local disk (not NFS or SMB). In a Cloudflare Container, a [D1](../README.md#cloudflare-d1).

## Settings

| Variable | Production value |
| --- | --- |
| `NODE_ENV` | `production`. Turns on the start-up checks below, hides internal errors and closes GraphQL introspection to anonymous callers. The Docker image sets it. |
| `JWT_SECRET` | Random, at least 32 characters: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Changing it signs everyone out and makes stored secrets (SMTP password, storage keys, 2FA) unreadable, unless `SETTINGS_ENCRYPTION_KEY` is set. |
| `SETTINGS_ENCRYPTION_KEY` | Optional, random: encrypts stored secrets independently of `JWT_SECRET`. Set it from the start and keep a copy with your backups. |
| `PUBLIC_URL` | `https://cms.example.com`: used in emailed links, OAuth callbacks (`/stingray/_/auth/oauth/<provider>/callback`) and HSTS. |
| `STINGRAY_TRUST_PROXY` | The number of proxies in front of the server. See below. |
| `STINGRAY_CORS_ORIGINS` | The sites that call the API from a browser, comma-separated. |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Only used while no admin exists. Remove the password afterwards. |
| `STINGRAY_SHUTDOWN_TIMEOUT_MS` | Optional, default `8000`. |
| `STINGRAY_APP_REGISTRIES` | Optional: catalogs of apps, comma-separated, or `none`. See [apps.md](apps.md). |

In production the server refuses to start when `JWT_SECRET` is missing, short or the example value, or when `ADMIN_PASSWORD` is the example value. Outside production it refuses the example `JWT_SECRET` if `PUBLIC_URL` is not a local address.

### Behind a proxy

Without `STINGRAY_TRUST_PROXY` the server sees the proxy's address for every visitor, so they all share the same rate limit and one person's wrong passwords lock sign-in for everybody. With it, the address comes from `X-Forwarded-For`, counted from the right:

- one proxy (Nginx, Caddy, or Cloudflare straight to the server): `1`
- Cloudflare, then Nginx: `2`

Do not set it higher than the real number, and do not leave the server's own port reachable from outside: in both cases a visitor could pretend to have any address.

### On the same domain as your site

Under `/stingray/` the server answers the panel and, at `/stingray/_/…`, every API the panel uses. If your site owns the rest of the domain, one rule is enough for the panel; the site's own server calls the API directly (`http://127.0.0.1:4000`). Set `PUBLIC_URL` to the domain.

Next.js, `next.config.js`:

```js
rewrites: async () => [
  { source: "/stingray/:path*", destination: "http://127.0.0.1:4000/stingray/:path*" },
],
```

Caddy:

```
example.com {
  reverse_proxy /stingray/* 127.0.0.1:4000
  reverse_proxy 127.0.0.1:3000
}
```

If browsers load images straight from Stingray, forward `/media/*` in the same way; if they call its API, `/api/*` too.

## Docker Compose

Point the domain's DNS at the server, then:

```sh
cat > .env <<END
DOMAIN=cms.example.com
JWT_SECRET=$(openssl rand -hex 32)
SETTINGS_ENCRYPTION_KEY=$(openssl rand -hex 32)
ADMIN_EMAIL=you@example.com
ADMIN_PASSWORD=choose-one
END
docker compose up -d --build
```

`compose.yaml` runs Stingray behind Caddy, which takes care of the HTTPS certificate. Data and migrations are in named volumes; `./extensions` is mounted read-only. To update: `git pull && docker compose up -d --build`.

## Without Docker

Node.js 22.18 or later. In the project folder, `npm ci --omit=dev`, then a systemd unit such as:

```ini
[Service]
WorkingDirectory=/srv/my-app
Environment=NODE_ENV=production
ExecStart=/usr/bin/node node_modules/stingray-cms/bin/stingray.js start
User=stingray
Restart=always
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target
```

Nginx in front (and `STINGRAY_TRUST_PROXY=1`):

```nginx
location / {
  proxy_pass http://127.0.0.1:4000;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  client_max_body_size 64m;     # uploads and imports
  proxy_buffering off;          # realtime stream
  proxy_read_timeout 1h;
}
```

Close port 4000 in the firewall.

## Moving the schema from development

Models are changed in the admin and stored in the database; `migrations/stingray.schema.json` is the matching export. On the production server, import that file in the admin's *Migrations* page: a dry run shows what will change first. Take a backup before.

## Stopping and restarting

On `SIGTERM` or `SIGINT` (or the PM2 `shutdown` message) the server takes no new requests, ends realtime streams, waits for open requests, webhooks, automations and backups, then closes the database. After `STINGRAY_SHUTDOWN_TIMEOUT_MS` it stops anyway; give the process manager a longer limit than that. Undelivered webhooks are kept and sent after the restart.

`GET /health` answers 200 when the server and its database work, 503 while it is stopping.

## Checklist

- [ ] HTTPS works and the server's own port is closed from outside
- [ ] `STINGRAY_TRUST_PROXY` matches the setup: *Settings → Security* should log your own address, not the proxy's
- [ ] Every person has the lowest panel role that is enough (*Roles & users*)
- [ ] Two-factor authentication required for admins (*Settings → Security*)
- [ ] Email configured and tested (*Settings → Email*)
- [ ] Automatic backups on, stored off the server (S3 / R2), and one restore tried
- [ ] `STINGRAY_CORS_ORIGINS` lists only your sites
