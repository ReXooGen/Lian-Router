# Running a local instance

This is a self-contained LianRouter checkout: one process, one PostgreSQL
database, its own `.env`, and its own console password. Everything below is
about running it on a single machine or a LAN — the shape the repository is set
up for by default.

## What "local" means here

- The gateway listens on loopback and, if you choose, your LAN. It is reachable
  from other machines only when you expose it deliberately — a tunnel, a reverse
  proxy, or a public base URL. See **Share access and tunnels** in
  [README.md](README.md).
- Console auth is a single password, `LIANROUTER_CONSOLE_PASSWORD`, settable
  from `.env` and changeable afterwards from Settings → Security Controls.
- PostgreSQL is external to the process. The default development setup points
  `DATABASE_URL` at a local server; nothing here provisions a database for you.
- Redis is optional when `REDIS_MODE=single_instance_local`, which is the
  simplest configuration for one machine.

## Running it

```bash
bun install
bun install --cwd dashboard
bun run setup          # schema + provider catalog
bun run dev            # http://localhost:12800/console
```

The console listens on `12800` by default. When a second instance is already
using that port, run this one on `12810` instead — `--port 12810` on the
launcher, or the matching `PORT` value in `.env` — so both can coexist on one
machine without a bind conflict.

### Overview controls

Compression is available on Local and VPS: **Prune tool output (RTK)** and
**PonyTail (system directive)** are separate, persisted per-tenant settings with
Lite, Full, and Ultra strengths. Both start off. RTK reduces successful text
tool results; PonyTail appends a minimal-change directive. Enabling either can
reduce answer quality; turn it off when needed.

**Remote Support** is Local-only and replaces the old Gateway Endpoint Tunnel
switch. The Local launcher and `bun run dev:local` enable Local mode; a manually
started native gateway must set `LIANROUTER_DEPLOYMENT_MODE=local`. Omitted or
`vps` disables the remote-support API and card. Only a platform-admin console
session may manage host-wide publishers.

Install cloudflared or Tailscale yourself; the gateway does not install them.
Cloudflared creates a temporary public URL that ends when the gateway stops.
Tailscale must already be logged in and uses private tailnet serving; only the
gateway-owned serve handler is stopped. Configure `TRUSTED_PROXY_CIDRS` for the
forwarding peer before relying on remote-client IP accounting.

## Deploying

This checkout is self-contained and has no deploy pipeline. Putting it anywhere
— another machine, a container host, a public server — is a separate,
deliberate act you perform yourself, with that deployment's own `.env`,
database, and release cadence. Nothing in this repository publishes, uploads, or
synchronises an instance on its own.

## Tests

```bash
bun run typecheck
bun run test
bun run dashboard:typecheck
bun run dashboard:test
```

Database-gated suites run when `LIANROUTER_TEST_DATABASE_URL` points at an
isolated database; otherwise they skip and report the reason.

That database's name must end in `_test` (`lianrouter_test`). A URL naming
anything else is refused before a single query runs, because the suites create
and delete tenants and console accounts: pointed at the database the gateway is
using, they delete the operator's own `admin` row and the console stops
accepting the password it was configured with.
