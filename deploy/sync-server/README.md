# `orc` Sync Server Deployment Template

Lightweight, local-first Tier 1 configuration sync server (`orc serve`) backed by Node.js built-in `node:http` and `node:sqlite` (WAL mode, zero external HTTP framework dependencies).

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

## Security Boundaries & Backups

- **No plaintext secrets are ever synced**: Only `providers.apiKeyEnv` / `secretRef` and `credential_helpers` definitions cross the wire. Payloads containing raw API keys, tokens, passwords, or private keys are rejected server-side.
- **Machine-local fields stay local**: `defaultCwd`, `isActive`, and local UI layout state are stripped from sync payloads and never overwrite another host's workspace paths.
- **Hashed device tokens**: `orc-sync.db` stores only SHA-256 hashes of per-device Bearer tokens; clients store their issued token exclusively in `SecretStore`.
- **SQLite backups**: Back up `/data/orc-sync.db` using SQLite online backup (`sqlite3 /data/orc-sync.db ".backup '/backup/orc-sync.db'"`) while running in WAL mode.
