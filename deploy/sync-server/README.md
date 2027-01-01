# `orc` Sync Server Deployment Template

Lightweight, local-first Tier 1 configuration sync server (`orc serve`) backed by Node.js built-in `node:http` and a unified SQL storage layer supporting SQLite (`node:sqlite`, WAL mode, default), PostgreSQL (`pg`), and MySQL 8+ (`mysql2`).

## Quick Start (Docker Compose)

1. Generate an operator bootstrap token (used only when enrolling new devices via `POST /api/v1/devices/register`):

```bash
export ORC_SYNC_BOOTSTRAP_TOKEN="$(openssl rand -hex 32)"
```

2. Build and start the container from `deploy/sync-server/`:

```bash
docker compose up -d --build
```

3. Verify the liveness endpoint:

```bash
curl -sS http://127.0.0.1:8787/api/v1/healthz
```

## Read-Only Web UI & Token Auth

By default `orc serve` exposes a read-only Web UI at `/` and `/ui` backed by `GET`-only `/api/v1/ui/*` endpoints. Pass `--no-ui` to disable both the UI shell and `/api/v1/ui/*` routes.

Two authentication modes are supported:

- **`ui_token` mode (recommended for shared read-only viewing)**: set `--ui-token <token>` or `ORC_SYNC_UI_TOKEN` (customizable via `--ui-token-env`). Only that dedicated token is accepted by the UI; bootstrap and device tokens are rejected for UI login.
- **`server_token` mode (default when `ORC_SYNC_UI_TOKEN` is empty)**: UI login accepts either `ORC_SYNC_BOOTSTRAP_TOKEN` or a registered device token (verified read-only without updating `last_seen_at`).

Auth & security notes:

- UI endpoints accept `Authorization: Bearer <token>` or an `HttpOnly; SameSite=Strict` session cookie (`orc_ui_session`, marked `Secure` over HTTPS / `X-Forwarded-Proto: https`). Tokens in URL query parameters are never accepted.
- Device token hashes (`token_hash`) are never exposed in `/api/v1/ui/devices`.
- Non-`GET` requests to read-only UI data endpoints return `405 Method Not Allowed`.

## Reverse Proxy & TLS Termination

By default `docker-compose.yml` binds `127.0.0.1:8787`. Always place a TLS-terminating reverse proxy (such as Caddy, Nginx, or Traefik) in front of `orc-sync` before exposing it across a network.

Example Caddy snippet:

```caddyfile
orc-sync.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

## Bootstrapping a Client Workstation

On your first machine (pushing existing domains, provider references, and allowlisted settings):

```bash
orc sync bootstrap \
  --server https://orc-sync.example.com \
  --token "$ORC_SYNC_BOOTSTRAP_TOKEN" \
  --device "$(hostname)" \
  --exclude-domains private-local

orc sync push
```

On a new machine:

```bash
orc sync bootstrap \
  --server https://orc-sync.example.com \
  --token "$ORC_SYNC_BOOTSTRAP_TOKEN" \
  --device "$(hostname)"
```

After bootstrapping, review the reported missing machine-local `defaultCwd` bindings (`orc domain config <slug> --cwd <path>`) and configure local API credentials (`secrets.json` or your external credential helper).

## Routine Sync & Conflict Resolution

```bash
# Check sync config, server health, pending changes, and unresolved conflicts
orc sync status

# Run pull-then-push sync
orc sync now

# Inspect and resolve manual conflicts (when --conflict-strategy manual is used)
orc sync conflicts
orc sync resolve <conflictId> --choose local
orc sync resolve <conflictId> --choose remote
```

## Database Backends (SQLite / PostgreSQL / MySQL)

Configure the storage backend with `--db-url <url>` or the `ORC_SYNC_DB_URL` environment variable. When set, `ORC_SYNC_DB_URL` takes precedence over `ORC_SYNC_DATA_DIR` / `--data-dir`. Embedded credentials and sensitive query parameters in database URLs are redacted in logs and `--json` output.

| Backend | URL format | Driver dependency | Notes |
| --- | --- | --- | --- |
| SQLite (default) | `sqlite:///data/orc-sync.db`, `file:/data/orc-sync.db`, `:memory:` | Built-in `node:sqlite` | Uses WAL mode for file-backed databases |
| PostgreSQL | `postgres://user:password@host:5432/orc_sync` (or `postgresql://...`) | Optional `pg` | Uses `BIGSERIAL`, `RETURNING seq`, and `pg_advisory_xact_lock` |
| MySQL 8+ | `mysql://user:password@host:3306/orc_sync` | Optional `mysql2` | Uses InnoDB, `BIGINT AUTO_INCREMENT`, row-alias upsert, and `sync_write_lock` (`FOR UPDATE`) |

Install the optional driver package when running with PostgreSQL or MySQL:

```bash
# PostgreSQL
pnpm add pg

# MySQL 8+
pnpm add mysql2
```

Schema tables (`sync_devices`, `sync_entities`, `sync_changelog`, and `sync_write_lock` on MySQL) are created automatically at server startup.

## Security Boundaries & Backups

- **No plaintext secrets are ever synced**: Only `providers.apiKeyEnv` / `secretRef` and `credential_helpers` definitions cross the wire. Payloads containing raw API keys, tokens, passwords, or private keys are rejected server-side.
- **Machine-local fields stay local**: `defaultCwd`, `isActive`, and local UI layout state are stripped from sync payloads and never overwrite another host's workspace paths.
- **Hashed device tokens**: `sync_devices.token_hash` stores only SHA-256 hashes of per-device Bearer tokens; clients store their issued token exclusively in `SecretStore`.
- **SQLite backups**: Back up `/data/orc-sync.db` using SQLite online backup (`sqlite3 /data/orc-sync.db ".backup '/backup/orc-sync.db'"`) while running in WAL mode.
- **PostgreSQL / MySQL backups**: Use standard logical backups (`pg_dump` or `mysqldump --single-transaction`).
