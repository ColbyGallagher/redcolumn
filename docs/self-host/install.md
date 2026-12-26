# Installing the self-hosted server

This guide installs the redcolumn server on a Linux host with Docker and Docker Compose. It runs three containers:

- **postgres** — PostgreSQL 17 for state, accounts, sessions, and the event log.
- **server** — the redcolumn server (`@nb/server`) and the built web app, running as a non-root user.
- **caddy** — TLS termination and reverse proxy for HTTPS and WebSockets (`wss://`).

All persistent data lives in four Docker named volumes: `pgdata`, `blobs`, `caddy_data`, and `caddy_config`.

## Prerequisites

- A Linux host with Docker Engine and Docker Compose v2 (`docker compose version`).
- A hostname that client machines can resolve to the server (for example `review.northbridge.example` or `review.lan.internal`).
- Ports `80` and `443` available on the host.
- A TLS setup for that hostname — see [TLS configuration](tls.md) before starting.

## 1. Prepare the deployment directory

Clone the repository (or check out a release tag) on the server host and move into the deploy directory:

```bash
git clone https://github.com/ColbyGallagher/redcolumn.git
cd redcolumn/services/server/deploy
```

Create `.env` from the template and restrict its permissions so other local users cannot read the database password:

```bash
cp .env.example .env
chmod 600 .env
```

Generate a strong URL-safe database password (for example with `openssl rand -hex 24`) and edit `.env`:

```dotenv
REDCOLUMN_DOMAIN=review.northbridge.example
CADDY_MODE=org-ca

POSTGRES_DB=redcolumn
POSTGRES_USER=redcolumn
POSTGRES_PASSWORD=<generated-password>
DATABASE_URL=postgres://redcolumn:<generated-password>@postgres:5432/redcolumn

ALLOWED_ORIGINS=https://review.northbridge.example
COOKIE_SECURE=true
TRUST_PROXY=1
BLOB_DIR=/var/lib/redcolumn/blobs
```

Keep `COOKIE_SECURE=true` on any HTTPS deployment.

`TRUST_PROXY` makes per-IP rate limiting and session IP records use the client address from `X-Forwarded-For` instead of the proxy's:

| Value | Use it when |
|---|---|
| `false` (default) | Clients connect to the server directly, with no reverse proxy |
| `1` | One reverse proxy is in front, such as the Caddy in `compose.yaml` |
| `2`, `3`, … | That many proxies are chained, for example a load balancer in front of Caddy |
| `10.0.0.5,172.16.0.0/12` | You would rather name the proxies by IP address or CIDR range (`loopback`, `linklocal` and `uniquelocal` also work) |

Set it no higher than the number of proxies that really are there: each extra hop is an address a client can make up to get around rate limits. A hop count also assumes the server's port is reachable only through the proxy; if clients can connect to it directly, list the proxy addresses instead. `true` is read as `1`.

With more than one proxy, check that the one in front of Caddy is listed in Caddy's `trusted_proxies`; otherwise Caddy replaces `X-Forwarded-For` and every client appears to have that proxy's address.

## 2. Configure TLS

Choose one of the three supported Caddy TLS modes and complete its setup in [TLS configuration](tls.md):

| `CADDY_MODE` | Best for |
|---|---|
| `org-ca` | Organisations with an internal CA whose root is already trusted by client devices |
| `dns01` | Private LANs using a real domain name and ACME DNS-01 (no inbound internet access required) |
| `internal-ca` | LAN trials using Caddy's built-in local CA (requires installing Caddy's root certificate on clients) |

## 3. Build and start the stack

```bash
docker compose up -d --build
```

Check that all three services are healthy:

```bash
docker compose ps
```

The server applies pending SQL migrations automatically on startup (`AUTO_MIGRATE=true`). Confirm the health and readiness endpoints respond inside the stack:

```bash
docker compose exec server node -e "fetch('http://127.0.0.1:3000/readyz').then(async r => console.log(r.status, await r.text()))"
```

Expected output:

```text
200 {"ok":true}
```

## 4. Create the initial admin account

Create the first administrator account with `redcolumn-admin`. Passwords are never accepted as a command-line flag; pipe the password over stdin (`--password-stdin`) or pass it via the `REDCOLUMN_ADMIN_PASSWORD` environment variable:

```bash
printf '%s\n' '<initial-admin-password>' | docker compose exec -T server \
  redcolumn-admin create-admin \
    --email ada@northbridge.example \
    --name "Ada Lovelace" \
    --password-stdin
```

## 5. Verify the installation

Run the built-in integrity check:

```bash
docker compose exec server redcolumn-admin verify
```

Confirm you can reach the server over HTTPS from a client machine:

```bash
curl -fsS https://review.northbridge.example/healthz
```

Expected output:

```json
{"ok":true}
```

If you are using `CADDY_MODE=internal-ca`, install Caddy's root certificate on the client first — see [TLS configuration](tls.md#mode-3-caddy-internal-ca-for-lan-trials).

## 6. Work on a document together

1. Sign in at your server's address, choose **New project**, and invite people with **Members**. Admins can change anyone's markups, reviewers their own, and viewers none.
2. Choose **Documents** on the project, then **Add PDF…**. The upload resumes if the connection drops. The server reads the pages, then **Open** appears.
3. Open the document. It uses the same viewer and markup tools as a local file. The status at the bottom left shows whether your changes are saved, who else has the document open and on which page, and any change the server refused.

Documents on a server do not yet offer changes to the file (page operations, crop, flatten, redaction, OCR, forms and signing), takeoff and measuring, AI review, portals, sheet links, bookmarks, stitching, geospatial tools, importing markups, shared scales or custom columns, statuses and replies, or Live Sessions. The app leaves those commands out. Files opened from your computer are unchanged.

### After an interrupted stop

At each start the server settles what a stop cut off:

- PDFs it had not finished reading are read again. One that was being read at three stops, each attempt within an hour of the one before, is marked failed, so that it cannot keep the server from staying up. You can upload the file again to the same document under another revision label.
- An upload cut off while completing can be completed again if all of its bytes arrived. It is marked failed if only some did, or if its file had already been stored.
- The partly uploaded files of uploads untouched for seven days are deleted.

If a file cannot be found or read (for example, a drive that is not mounted), what depends on it is left as it is until a later start. The same happens to everything when another server is already using the database: the new one starts, but settles nothing.

The count of attempts is kept in `<BLOB_DIR>.pdf-attempts.json`, beside the blob directory, or in `<BLOB_DIR>/.pdf-attempts.json` when that file cannot be written. Backups leave it out. If neither can be written, PDFs left unfinished are not read again until one can.

### Database roles

The server reads document content through a database role, `redcolumn_reader`, that row-level security applies to. At each start it creates the role if needed and grants it read access to the protected tables only. The user in `DATABASE_URL` therefore needs to be a superuser, as in the bundled Postgres, or to have `BYPASSRLS` and `CREATEROLE`.

## Routine administration

- **Check migration status:**
  ```bash
  docker compose exec server redcolumn-admin migrate --check
  ```
- **Reset a user's password** (updates the argon2id hash and revokes all active sessions for that user):
  ```bash
  printf '%s\n' '<new-password>' | docker compose exec -T server \
    redcolumn-admin reset-password \
      --email ada@northbridge.example \
      --password-stdin
  ```
- **Turn on two-factor sign-in:** set `TOTP_ENCRYPTION_KEY` in `.env` (for example `openssl rand -hex 32`), keep it with your backups, and restart the server. People then turn two-factor on themselves under Account security. Do not change the key afterwards.
- **Turn on single sign-on (OIDC):** see [OpenID Connect setup](oidc.md).
- **Leave `DESKTOP_DIRECT_AUTH` off** (the default). On a server with a certificate that browsers trust, the desktop app signs in through the system browser. The setting is for a server whose self-signed certificate the browser would refuse: it adds sign-in routes that take the email and password from the app itself.
- **Choose who may create projects:** by default everyone with an account can, also somebody invited to one project as a viewer. Set `PROJECT_CREATION=admins` in `.env` and restart the server so that only server admins can. A server admin then creates a project and invites its project admin, who manages its members.
- **Connect an AI service for comment positions on new revisions** (off by default, and it sends drawing content to the service you choose): see [AI positions](ai-placement.md).
- **Help someone who lost their authenticator and recovery codes** (turns two-factor off for them and lifts any lockout):
  ```bash
  docker compose exec server redcolumn-admin reset-mfa --email ada@northbridge.example
  ```
- **Sign-in lockout:** after `AUTH_LOCKOUT_MAX_ATTEMPTS` failed sign-ins (default 5) an account is locked for `AUTH_LOCKOUT_DURATION_MS` (default 15 minutes). A locked account is answered exactly like a wrong password, so the sign-in screen never reveals which emails have accounts; the server log records `login_locked`. `reset-password` and `reset-mfa` lift a lock at once.
- **View server logs:**
  ```bash
  docker compose logs -f server caddy
  ```
- **Back up, restore, and upgrade:** see [Backup, restore, and upgrades](backup-restore.md).
