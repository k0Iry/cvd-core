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

After an upgrade, Coinbase USDC contracts backfill automatically from that same
source's own stored history (never old INTX data), which can take a while; the
toolbar shows `Source recovering` until `Source live`. Keep the database and
outbox — no reset or new segment is needed. The server must also reach
`history.deribit.com` (public HTTPS).

Server upgrades do not replace indicators stored in your browser. To get a newer
Order Book, download and import it again.

<details>
<summary>Upgrading an older source-build or TOML installation?</summary>

Change only the `cvd` service in your existing Compose file:

- Replace `build:` / `pull_policy: never` with
  `image: ${CVD_IMAGE:-ghcr.io/k0iry/cvd-core:latest}`.
- `cvd.toml` and `CVD_CONFIG` are no longer read. If the old `[server]` section
  changed `http_addr` or `static_dir`, move those values to `CVD_HTTP_ADDR` or
  `CVD_STATIC_DIR` first. Then remove `CVD_CONFIG` and the old config/plugin mounts.
- Run the upgrade commands above. Only afterwards remove obsolete config files;
  do not remove database or outbox storage.

</details>

## First install

**New installations only:** do not download these files over an existing deployment.

```bash
mkdir cvd-core && cd cvd-core &&
base=https://raw.githubusercontent.com/k0Iry/cvd-core/master &&
curl -fsSLo compose.yaml "$base/compose.yaml" &&
curl -fsSLo .env "$base/.env.example" &&
chmod 600 .env
```

Edit `.env` and set `POSTGRES_PASSWORD` to a long, URL-safe random password
(for example, generate one with `openssl rand -hex 24`). Then start:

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

The image's built-in health check uses `/livez`. Older images have no `/livez`, so
do not copy that check into a Compose file that may run one.

## Reverse proxy and caching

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

`/history` also accepts an opt-in `quality=compact-v1` query, which moves per-bar
quality into a compact top-level `quality_v1` array. The schema is in
[`history_quality.rs`](../crates/cvd-server/src/history_quality.rs). Without it the
original JSON format is unchanged, and WebSocket messages do not change either way.

**Static file versions are automatic.** In source, every asset URL carries the fixed
placeholder `?v=local-wasm-27`; do not bump it by hand. The build rewrites the staged
copy to `?v=local-wasm-<64 decimal digits>`, derived from a hash of all staged assets,
including both real `.wasm` files. The same content always gets the same token, and
any changed byte gets a new one.

- URLs with the token used by `index.html` are cached for a year as `immutable`;
  HTML, API responses and any other URL revalidate.
- Deploy the staged files as one set and do not edit them afterwards. Rebuild
  instead, so different bytes never share a token.
- The server reads the token at startup; restart it after replacing the files.

## Stopping and restarting

On `SIGTERM` or `SIGINT` the server attempts a graceful stop within a time limit.
Give the container a shutdown grace period of at least 10 seconds.

- Exit code `0` means a clean stop. Nonzero means bars were retained in the outbox,
  the stop timed out, or an error occurred; check the logs.
- The open minute is not forced out as a partial bar and is not guaranteed to be saved.
- Keep the PostgreSQL and SQLite outbox volumes, including any `-wal` file. On
  restart, the outbox is drained before seeding. Do not reset cursors; watch `/health`.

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
