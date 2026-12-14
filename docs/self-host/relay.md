# Running a relay for Live Sessions

A relay lets a team hold Live Sessions without Microsoft accounts: one small server, on your own
network or host, that everyone in a session connects to. It has no dependencies beyond Node 24, no
database and no accounts. It is separate from the full self-hosted server in [install.md](install.md).

What it does:

- Keeps each session as a folder of files and tells everyone in the session the moment one changes
  (Server-Sent Events), so markups and chat appear for the others within a second.
- Never sees a session's key. Sessions on a relay are always end-to-end encrypted: the key is in the
  invite link after `#`, which browsers never send to a server. The relay stores the documents,
  markups, chat and Record as ciphertext.
- What it can read: file names (document names, `<attendee name> (<tag>).nbseat`), who made each file
  (a hash of a random key each browser keeps), and the small plain properties the app finds files by:
  an attendee's display name, email if given, the page they are on, and when they were last seen.
- Lets a file be changed only by the browser that made it (or the session's host), so attendees
  cannot overwrite each other's work, and lets only the host end a session (which deletes its files).
- Can also serve the built web app, so people only need its address.

## One command

From a checkout of the repository, with Node 24 and pnpm:

```sh
pnpm install --frozen-lockfile
pnpm build          # the web app, which the relay serves at /
pnpm relay          # http://localhost:8787, sessions kept in services/relay/relay-data
```

On the same computer, open `http://localhost:8787`, start a session in **Sessions** › **New session**
› **Start session**: the relay is chosen for you. Send the invite link to the others.

## On a network

Browsers only allow encryption on `https` (or `localhost`), so others need an https address for the
relay. Either:

- **Docker with Caddy** (Caddy makes and renews the certificate):

  ```sh
  cd services/relay/deploy
  RELAY_DOMAIN=relay.lan.internal docker compose up -d
  ```

  `tls internal` in `Caddyfile` makes Caddy its own certificate authority. Install its root
  certificate on each computer that joins (`docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt ./relay-root-ca.crt`,
  then see [tls.md](tls.md) for each system). With a public domain name, remove `tls internal` and
  Caddy gets a certificate from Let's Encrypt.

- **Your own certificate**: `pnpm relay -- --cert server.crt --key server.key --port 443`.

## Options

Each option can also be set in the environment.

| Option | Environment | Default | |
|---|---|---|---|
| `--port` | `RELAY_PORT` | `8787` | |
| `--host` | `RELAY_HOST` | `0.0.0.0` | |
| `--data` | `RELAY_DATA` | `relay-data` | Where sessions are kept. Back this folder up like any other files. |
| `--memory` | `RELAY_MEMORY=1` | off | Keep sessions in memory only (lost on restart). |
| `--web` | `RELAY_WEB` | the repository's `apps/web/dist`, if built | The web app to serve at `/`. |
| `--cert`, `--key` | `RELAY_TLS_CERT`, `RELAY_TLS_KEY` | | Serve https. |
| `--origins` | `RELAY_ALLOWED_ORIGINS` | `*` | Other web app origins allowed to call the relay (CORS). |
| `--max-file-mb` | `RELAY_MAX_FILE_MB` | `200` | Largest single file (a PDF). |
| `--max-total-gb` | `RELAY_MAX_TOTAL_GB` | `20` | All sessions together. |
| `--upload-timeout-min` | `RELAY_UPLOAD_TIMEOUT_MIN` | `15` | How long one upload may take to arrive; raise it for large files on a slow link. |
| `--session-burst` | `RELAY_SESSION_BURST` | `20` | Sessions one address may start at once; `0` turns the limit off. |
| `--sessions-per-hour` | `RELAY_SESSIONS_PER_HOUR` | `60` | How fast that allowance comes back (one start every minute by default). |
| `--max-streams` | `RELAY_MAX_STREAMS` | `5000` | Event streams open at once, all sessions together (each person in a session holds one); past it the relay answers 503. |
| `--trust-proxy` | `RELAY_TRUST_PROXY=1` | off | The relay is reachable only through a proxy (as in the compose file): count addresses from the last entry of `X-Forwarded-For`. Leave it off when clients reach the relay directly, or they could pick their own address. |

## Using a relay from another copy of the app

- **A web build on another address** (GitHub Pages, your intranet): build it with
  `VITE_RELAY_URLS=https://relay.example` so its Content Security Policy lets it connect, and
  optionally `VITE_RELAY_URL=https://relay.example` so the Start dialog offers it. Run the relay with
  `--origins https://app.example` to accept only that app.
- **The desktop app**: add the relay's https address in **Preferences › Servers**, reload, then start
  or join. The desktop app connects only to addresses listed there.

## Security notes

- Anyone with a session's invite link can join it, as with a OneDrive "anyone with the link" link.
  The host decides in the session what each person may do; the relay itself only knows links.
- Session and file IDs are 128-bit random values; a wrong one gets the same 404 as a deleted session.
- The relay never serves stored files as web pages (`application/octet-stream`, `nosniff`).
- Logs name what happened (a session made or removed, errors), never a link or file.
- Starting sessions is rate limited per address (a token bucket: `--session-burst` at once, then
  `--sessions-per-hour`); past it the relay answers 429 with `Retry-After`. IPv6 addresses count by
  their /64. Up to 10,000 addresses are remembered; past that the least recently seen is forgotten.
  Without `--trust-proxy` the address is the connection's, so behind a proxy that is not trusted
  every request counts against the proxy. Event streams are capped at 500 per session and
  `--max-streams` in all. Other requests (files) are limited only by the size limits; put the relay
  behind your firewall or a proxy that limits requests if it is reachable from the internet.
