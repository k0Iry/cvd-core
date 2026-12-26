# Deploy and upgrade

[简体中文](deployment.zh-CN.md) · [README](../README.md)

You need Linux **amd64 or arm64** and **Docker Compose v2**. The prebuilt image
`ghcr.io/k0iry/cvd-core:latest` supports both architectures; no source build or
registry login is needed.

## Upgrade

Use your **existing** Compose directory and the same `-f` / `-p` options, if any.
Keep your `.env`, service names, networks and PostgreSQL/outbox mounts. [Back up](#back-up-and-restore)
your configuration and data first; never run `docker compose down -v`.

```bash
cd /path/to/your/cvd-core &&
docker compose pull cvd &&
docker compose up -d --no-deps --no-build cvd &&
docker compose logs --tail=50 cvd
```

After a restart, Coinbase USDC contracts recover automatically from that same
source's own stored history, which can take a while; the toolbar shows
`Source recovering` until `Source live`. Keep the database and outbox; do not
reset them. The server must reach the exchanges listed under
[Network](#network).

To see which version is running, before and after:

```bash
curl -fsS http://127.0.0.1:8080/meta | python3 -c 'import json,sys; m=json.load(sys.stdin); print(m.get("version"), m.get("commit"))'
```

`commit` is the commit the image was built from (the `sha-<commit>` image tag);
versions before this field print `None None`. The first line of the server's log
says the same.

An existing deployment keeps its own `compose.yaml`. The current one adds log
rotation, a longer stop period, a read-only container and an application database
role without administrator rights; see
[Adopt the current compose file](#adopt-the-current-compose-file) if you want them.

The server supports only the current `bars` schema. It does not migrate or
backfill older ones; keep your backup until the new version runs correctly.

The page and server share one data format, with no support for other versions:
reload every open tab after an upgrade. Server upgrades do not replace indicators
stored in your browser. To get a newer Order Book, download and import it again.

## First install

**New installations only:** do not download these files over an existing deployment.

```bash
mkdir cvd-core && cd cvd-core &&
base=https://raw.githubusercontent.com/k0Iry/cvd-core/master &&
curl -fsSLo compose.yaml "$base/compose.yaml" &&
curl -fsSLo .env "$base/.env.example" &&
chmod 600 .env
```

Edit `.env` and set `POSTGRES_PASSWORD` and `CVD_DB_PASSWORD` to two different
long, URL-safe random passwords (for example, generate each with
`openssl rand -hex 24`). The first is the database administrator's; the server
connects with the second, as a role that owns its tables and nothing else. Then
start:

```bash
docker compose config --quiet &&
docker compose pull &&
docker compose up -d --no-build &&
docker compose logs --tail=50 cvd
```

No application config file is needed. The container listens on port 8080 and
serves `/app/static`. Optional overrides are `CVD_HTTP_ADDR` and `CVD_STATIC_DIR`;
`CVD_IMAGE` in `.env` selects a published image tag instead of `latest`.

## Open the app

Check locally on the server:

```bash
curl -fsS http://127.0.0.1:8080/health && echo OK
```

`OK` only means the server answers; check the toolbar for each source's status
(see [Health checks](#health-checks)).

Use your existing reverse-proxy URL. Otherwise, run this on your computer and
keep it open, then visit `http://127.0.0.1:8080`:

```bash
ssh -N -L 8080:127.0.0.1:8080 user@server
```

After an upgrade, hard-refresh the page (Ctrl+Shift+R / Cmd+Shift+R).
For indicators, follow [Import and enable](../README.md#use-indicators).

## Health checks

| Endpoint | Meaning | Use it for |
| --- | --- | --- |
| `/livez` | The process answers HTTP. Reads no database, outbox or source state. | Container health, restart decisions |
| `/health` | JSON with source, recovery and pending-write state. | Monitoring and alerts |

`/health` returns HTTP 200 even when `"healthy"` is `false`, so alert on that field,
not on the status code. It is normally `false` during startup, source recovery or
while bars wait to be written; do not restart the container for that.

Three more fields in `/health` are about bars that could not be stored:

| Field | Meaning | What to do |
| --- | --- | --- |
| `outbox_delivery_blocked` | Not `null`: a row at the head of the outbox cannot be read, so nothing is being written to the database. Rows are never skipped. Ingestion and the chart continue and bars keep being queued (`pending_bars` grows). `healthy` is `false`. | Restart. Start-up sets that row aside with everything queued behind it; see the next row for what each source does then. |
| `set_aside_pending_bars` | Rows a start-up took out of the queue: a row left by the previous run that cannot be read, and every row queued at or behind it, for all sources. Nothing queued behind an unreadable row is written, so the database never holds bars past a gap. A total that survives restarts; it does not change `healthy`. | Watch each source under `sources`. A source with a stored bar resumes after it and fetches the rest from the exchange. A source with no stored bar resumes where its set-aside bars begin, if every set-aside row can be attributed to a source. If one cannot, such a source is put in `needs_backfill` and says so in its `detail`. Do not delete that row to clear the state: it may be the only record of a source's first bars. See [backfill](backfill.md#when-a-source-shows-needs_backfill) for what to establish first; until then, leave it where it is. The rows are kept byte for byte, with the reason, in table `set_aside_pending_bars` of the outbox file (`id`, `payload`, `reason`, `set_aside_at_ms`); read them with any SQLite client. |
| `refused_bars` | Closed bars with a value that is not a finite number, since start. They are not stored and their buckets are published as invalid. The source is put in `needs_backfill` with the reason, so `healthy` is `false`. | Restart: the source is seeded again from its last stored bar. A re-arm without a restart stops again at the same point. |

A database that refuses a write (down, slow, a missing table, a constraint) never
moves a row out of the queue: the rows stay in `pending_bars`, in order, and are
retried until they are written. Start-up reports the failure and tries again.

The image's built-in health check uses `/livez`.

## Network

Inbound, the container listens on port 8080 and the compose file publishes it on
`127.0.0.1` only. Put a reverse proxy in front for anything else.

Outbound, the server needs public HTTPS and WebSocket access to these hosts. A
host that cannot be reached shows as a source that keeps reconnecting or
recovering in `/health`.

| Host | Port | Used for |
| --- | --- | --- |
| `api.binance.com`, `fapi.binance.com`, `dapi.binance.com` | 443 | Binance spot, USD-M and COIN-M: history replay, instrument and order-book snapshots |
| `stream.binance.com` | 9443 | Binance spot live trades and order book |
| `fstream.binance.com`, `dstream.binance.com` | 443 | Binance USD-M and COIN-M live trades and order book |
| `api.exchange.coinbase.com`, `ws-feed.exchange.coinbase.com` | 443 | Coinbase spot history and live trades |
| `drb.coinbase.com`, `streams.drb.coinbase.com` | 443 | Coinbase USDC perpetuals |
| `history.deribit.com` | 443 | Coinbase USDC perpetuals: recovery after a long gap |

The page itself makes no request to any other host: indicators run in the browser
from files you import.

## Reverse proxy and caching

Two paths are WebSockets and must be proxied as such: `/ws` (the chart) and `/book`
(the order book). Everything else is plain HTTP. For nginx:

```nginx
location ~ ^/(ws|book)$ {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 75s;
}
location / {
    proxy_pass http://127.0.0.1:8080;
}
```

`/ws` sends a heartbeat frame every 15 seconds, so any read timeout above that
keeps an idle chart connected. Without the upgrade headers neither WebSocket
connects, so the chart and the order-book panel do not update.

The server bounds what one WebSocket client can cost it:

| Limit | Value | When it is reached |
| --- | --- | --- |
| Message a client sends | 1024 bytes | the connection is closed |
| Messages from one connection | 40 per 10-second window | closed with a policy-violation close frame |
| Open chart sockets (`/ws`) | 256 | further upgrades get `503` with `Retry-After` until one closes |
| Open order-book sockets (`/book`) | 128 | the same |
| A send to a client that is not reading | 10 seconds | the connection is dropped |

The page stays far inside all of them: a tab holds one chart socket (and one more
with the order book open), sends a ping every 15 seconds and reconnects by itself.
The message limit counts in fixed windows, not over a rolling interval: a burst
across the end of one window and the start of the next can reach 80.
`/health` reports `open_sockets`. The connection limits are for the whole server,
not per address: behind a proxy every client has the proxy's address, so limit
per client there if you serve the page to people you do not know.

The server already gzips HTML, CSS and JavaScript and sets `Cache-Control`. Pass
both through; do not override them with `expires` or your own cache rules.

If nginx does the compression, `gzip_types` must include `text/javascript`, the type
this server sends; `application/javascript` alone does not match it:

```nginx
gzip_types text/css text/javascript;
```

The origin serves WASM uncompressed. Keep any existing proxy compression for
WASM and JSON; add the JavaScript MIME type to your list rather than replacing
it. Check the decoded module bytes against the manifest.

The server also gzips successful JSON from `/history`, `/meta` and `/health` when the
client accepts gzip and the body passes the 1024-byte size gate; smaller bodies and
errors are sent as they are. Keep your existing proxy settings, forward
`Accept-Encoding`, and preserve `Content-Encoding` and `Vary`.

`/history` has one format: per-bar quality is in a sparse top-level `quality_v1`
array, which is absent when no bar has quality evidence. There is no `quality`
query parameter. The schema is in
[`history_quality.rs`](../crates/cvd-server/src/history_quality.rs).

**Static file versions are automatic.** In source, every asset URL carries the fixed
placeholder `?v=local-wasm-27`; do not bump it by hand. The build rewrites the staged
copy to `?v=local-wasm-<64 decimal digits>`, derived from a hash of all staged assets,
including both real `.wasm` files. The same content always gets the same token, and
any changed byte gets a new one.

- URLs with the 64-digit token used by `index.html` are cached for a year as
  `immutable`; HTML, API responses and any other URL revalidate.
- When running from source, the placeholder is never `immutable`: every asset
  revalidates (`no-cache`). No other short version is recognized.
- Deploy the staged files as one set and do not edit them afterwards. Rebuild
  instead, so different bytes never share a token.
- The server reads the token at startup; restart it after replacing the files.

## Stopping and restarting

On `SIGTERM` or `SIGINT` the server attempts a graceful stop within 8 seconds.
The compose file gives it 30 (`stop_grace_period`), and PostgreSQL a minute to
finish its checkpoint. Docker's default of 10 seconds leaves the server little
room on a slow disk; if you run it another way, give it at least 15.

- Exit code `0` means a clean stop. Nonzero means bars were retained in the outbox,
  the stop timed out, or an error occurred; check the logs.
- The open minute is not forced out as a partial bar and is not guaranteed to be saved.
- Keep the PostgreSQL and SQLite outbox volumes, including any `-wal` file. On
  restart, the outbox is drained before seeding. Do not reset cursors; watch `/health`.

## Logs and resource limits

**Logs.** Docker keeps a container's log without limit unless told otherwise. The
compose file keeps five files of 10 MB per service. The setting takes effect when
a container is created, not on a running one.

**Memory.** No limit is set by default: a limit that is too low gets the
container killed, and the right number depends on how many people use the page
and how much history they load. To set one, look at what the containers use
after a day of normal use, including a period with the order book open:

```bash
docker stats --no-stream
```

Then set `CVD_MEM_LIMIT` and `POSTGRES_MEM_LIMIT` in `.env` to at least twice the
figures you saw (for example `CVD_MEM_LIMIT=1g`) and run `docker compose up -d`.
A server killed at its limit loses nothing that was stored or queued: it restarts
and recovers like after any stop. PostgreSQL additionally gets 1 GB of shared
memory (`shm_size`).

**What the container may do.** The server runs as an unprivileged user with every
capability dropped, cannot gain privileges, and has a read-only file system
except for `/app/data` (the outbox) and `/tmp`.

## Adopt the current compose file

For a deployment made with an earlier `compose.yaml`. Nothing here is required;
the server itself does not care which role it connects as.

1. [Back up](#back-up-and-restore) first.
2. Add `CVD_DB_PASSWORD=` to `.env` with a new random URL-safe password. Keep
   `POSTGRES_PASSWORD` as it is.
3. Replace `compose.yaml` with the current one. If you changed service names,
   volumes, ports or the database name in yours, carry those changes over: the
   volumes must be the ones you already have.
4. With your database running and healthy as it is, run the role step by itself,
   against that running database:

   ```bash
   docker compose run --rm --no-deps postgres-roles
   ```

   `--no-deps` matters. Without it Compose first brings the `postgres` service in
   line with the new file, which recreates the database container, before the
   step you meant to try on its own. With it, nothing but the role step runs and
   the server keeps running as before, whether the step succeeds or stops.
5. If it succeeded, run `docker compose up -d`. Expect PostgreSQL to be recreated
   now (its log and stop settings changed; the data volume is kept) and the
   server to restart and reconnect as `cvd`.

**What the role step changes, and what it never does.** In one transaction it
creates the role `cvd` (login, no administrator rights), marks it as this
application's with a comment, lets it use the database and the `public` schema,
and makes it the owner of the table `bars` if `bars` belongs to the administrator.
It runs at every `up` and then only sets the role's password again.

- It touches no table other than `bars`, whoever owns it.
- If a role named `cvd` already exists and does not carry its mark, it stops and
  changes nothing: that role may be someone else's. If the role is in fact meant
  for this server, say so yourself and run the step again:

  ```bash
  docker compose exec postgres psql -U cvdadmin -d cvd \
    -c "COMMENT ON ROLE cvd IS 'cvd-core application role (compose postgres-roles)'"
  ```

- If `bars` is owned by a role that is neither the administrator nor `cvd`, it
  stops and changes nothing.

Check the result:

```bash
docker compose exec postgres psql -U cvdadmin -d cvd -c '\du cvd' -c '\dt'
```

**Going back.** Restore the previous `compose.yaml` and run `docker compose up -d`.
That is sufficient: the server connects as the administrator again and works as
before. It restores the connection, not the earlier state of the database: the
role `cvd` still exists and still owns `bars`, which the administrator can read and
write all the same. Leave them. Removing a role or what it owns is a decision
about your database as a whole (the role may have existed before, or own other
things by now) and is not part of going back.

## Back up and restore

PostgreSQL holds the stored bars. The SQLite outbox holds closed bars that have not
reached PostgreSQL yet. They are one data set: back up and restore them **together**.

**Back up**

1. Stop `cvd` and any other collector writing to this database. Wait until it has
   exited. PostgreSQL can keep running for a logical dump; stop it too if you copy
   its data volume.
2. While collectors are stopped, back up PostgreSQL **and** the whole outbox
   directory (`/app/data`), including any `outbox.sqlite-wal` and `-shm` files.
3. Label both with the same time, keep `.env` with them in a private place, then
   start `cvd` again. Market data is not collected while it is stopped.

**Restore**

1. Keep `cvd` stopped, and keep a copy of the current data.
2. Restore PostgreSQL and the outbox directory from the **same** backup. Replace the
   directory's contents, so no newer `-wal` or `-shm` file remains, and keep it
   writable by UID 10001. A copied PostgreSQL volume needs the same major version.
3. Start PostgreSQL first, then `cvd`, and watch `/health` and the toolbar.

Do not mix backups from different times: bars already cleared from a newer outbox
can be missing from an older database.
