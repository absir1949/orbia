# Orbia on any Linux server

One server, Docker, one command. This is also what the Droplet, cloud-init and
Hetzner-style installs use.

The script downloads this repository's Compose file and pulls
`ghcr.io/absir1949/orbia:latest`. See [docs/INSTALL.md](../../docs/INSTALL.md).

## Requirements

- A Linux server (Ubuntu 22.04/24.04 or Debian 12 are what we assume) with
  **2 GB of RAM, 1 vCPU and 10 GB of disk** at least. 4 GB and 2 vCPU for a
  team of about twenty.
- [Docker Engine](https://docs.docker.com/engine/install/) with the Compose
  plugin (`docker compose version` works), and `curl`.
- For HTTPS: a domain whose DNS A record points at the server, and ports 80
  and 443 open.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/absir1949/orbia/main/deploy/vps/install.sh | bash
```

The script asks for a domain (empty means plain http on the server's IP, for a
trial). To skip the question:

```bash
ORBIA_DOMAIN=wiki.example.com ORBIA_YES=1 bash -c "$(curl -fsSL https://raw.githubusercontent.com/absir1949/orbia/main/deploy/vps/install.sh)"
```

It checks Docker, downloads [`docker-compose.yml`](docker-compose.yml) into
`/opt/folio` (or `~/folio` when you are not root), **generates the database
password and `ORBIA_SECRET`**, writes them to a `.env` readable only by its
owner, starts the stack from `ORBIA_IMAGE`, and waits until the app is
healthy. Then open the address it prints; the first account is the
administrator. Running it again keeps your `.env` and secrets.

Read the script before you run it: [`install.sh`](install.sh). Options are
environment variables (`ORBIA_DIR`, `ORBIA_PORT`, `ORBIA_IMAGE`,
`ORBIA_RAW_BASE`); the list is at the top of the file.

Without a domain the address is plain `http://<ip>:4870`. Orbia then does not
mark its cookies HTTPS-only, so signing in works, but do not expose such an
instance to the internet.

## Settings

Everything is in `.env` next to the compose file ([`.env.example`](.env.example)
lists them). After editing, apply with `docker compose up -d`.

| Variable | Default | What it does |
|---|---|---|
| `PUBLIC_URL` | set by the script | The address people open. Must match the browser, including `https`. |
| `POSTGRES_PASSWORD` | generated | Applied when the database is first created. |
| `ORBIA_SECRET` | generated | Encrypts saved Git tokens and personal AI keys. **Never change it.** |
| `ORBIA_DOMAIN` | empty | Domain for the bundled Caddy (automatic HTTPS). |
| `ORBIA_IMAGE` | `ghcr.io/absir1949/orbia:latest` | Image the script runs. `:latest` moves when a publish marks it latest. A `vX.Y.Z` tag exists only after that release tag is pushed. |
| `ORBIA_PORT`, `ORBIA_BIND` | `4870`, `0.0.0.0` | Port, and which addresses may reach it. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_ALLOWED_DOMAINS` | empty | "Sign in with Google". |
| `CURSOR_API_KEY` | empty | Shared AI assistant key. |

Your own reverse proxy works too: set `ORBIA_BIND=127.0.0.1`, no domain, and
forward to `127.0.0.1:4870`, passing the `Upgrade` and `Connection` headers.

## Update

```bash
cd /opt/folio && ./install.sh update
```

It takes a backup, pulls the newest image and restarts. The database migrates
itself on start. By hand: `docker compose pull && docker compose up -d`.

## Backup and restore

```bash
cd /opt/folio && ./install.sh backup
```

writes `backups/orbia-db-<date>.sql` and `backups/orbia-data-<date>.tgz`: the
database and the data volume (the Git repositories and uploads). Both are
needed. Copy them off the server. Restore is described in
[docs/INSTALL.md](../../docs/INSTALL.md#backup-and-restore).

## Check it

```bash
node deploy/smoke.mjs https://wiki.example.com   # fresh instance only
```

## Uninstall

`cd /opt/folio && docker compose down` stops it and keeps the data. Add
`--volumes` to delete every page and account.
