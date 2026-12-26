# 部署与升级

[English](deployment.md) · [README](../README.md)

需要 **amd64 或 arm64 Linux** 和 **Docker Compose v2**。预构建镜像
`ghcr.io/k0iry/cvd-core:latest` 支持两种架构，无需编译源码或登录镜像仓库。

## 升级

在**原有的** Compose 目录操作；如果平时带有 `-f` / `-p` 参数，继续使用相同参数。
保留 `.env`、服务名、网络和 PostgreSQL/outbox 数据挂载。先[备份](#备份与恢复)配置和数据，
切勿运行 `docker compose down -v`。

```bash
cd /path/to/your/cvd-core &&
docker compose pull cvd &&
docker compose up -d --no-deps --no-build cvd &&
docker compose logs --tail=50 cvd
```

重启后，Coinbase USDC 合约会从该来源自身已存的历史自动恢复，可能需要一段时间；
工具栏显示 `Source recovering`，完成后显示 `Source live`。请保留数据库和 outbox，不要重置。
服务器还需能访问公共 HTTPS `history.deribit.com`。

服务器只支持当前的 `bars` 表结构，不会迁移或回填旧结构；确认新版本运行正常前，请保留备份。

页面与服务器使用同一种数据格式，不支持其他版本；升级后请刷新所有已打开的页面。
升级服务器不会替换浏览器中已导入的指标。需要新版 Order Book 时，请重新下载并导入。

## 首次安装

**仅限全新安装：**不要用这些文件覆盖已有部署。

```bash
mkdir cvd-core && cd cvd-core &&
base=https://raw.githubusercontent.com/k0Iry/cvd-core/master &&
curl -fsSLo compose.yaml "$base/compose.yaml" &&
curl -fsSLo .env "$base/.env.example" &&
chmod 600 .env
```

编辑 `.env`，将 `POSTGRES_PASSWORD` 设为足够长、适合放入 URL 的随机密码
（例如用 `openssl rand -hex 24` 生成），然后启动：

```bash
docker compose config --quiet &&
docker compose pull &&
docker compose up -d --no-build &&
docker compose logs --tail=50 cvd
```

无需应用配置文件。容器内默认监听 8080，静态文件目录为 `/app/static`；
可用 `CVD_HTTP_ADDR`、`CVD_STATIC_DIR` 覆盖。在 `.env` 中设置 `CVD_IMAGE`
可选择已发布的镜像标签，默认使用 `latest`。

## 打开应用

先在服务器上检查：

```bash
curl -fsS http://127.0.0.1:8080/health && echo OK
```

`OK` 只表示服务器可访问；各数据源状态以工具栏为准（见[健康检查](#健康检查)）。

已有反向代理时，用原来的网址访问。否则在自己的电脑上运行以下命令并保持终端打开，
然后访问 `http://127.0.0.1:8080`：

```bash
ssh -N -L 8080:127.0.0.1:8080 user@server
```

升级后强制刷新页面（Ctrl+Shift+R / Cmd+Shift+R）。
指标操作见 [导入并启用](../README.md#use-indicators)。

## 健康检查

| 端点 | 含义 | 用途 |
| --- | --- | --- |
| `/livez` | 进程能响应 HTTP，不读取数据库、outbox 或数据源状态。 | 容器健康状态、是否重启 |
| `/health` | 以 JSON 返回数据源、恢复进度和待写入状态。 | 监控与告警 |

即使 `"healthy"` 为 `false`，`/health` 仍返回 HTTP 200，因此告警应检查该字段，而非
状态码。启动、数据源恢复或有 K 线等待写入时，它为 `false` 属正常现象，不要因此重启容器。

`/health` 中另有三个字段，与无法存储的 K 线有关：

| 字段 | 含义 | 处理 |
| --- | --- | --- |
| `outbox_delivery_blocked` | 不为 `null`：outbox 队首附近有一条记录无法解析，因此当前没有任何数据写入数据库。记录绝不会被跳过。采集和图表照常，K 线继续排队（`pending_bars` 增长）。此时 `healthy` 为 `false`。 | 重启。启动时会把这条记录连同排在它后面的全部记录移开；之后各数据源如何恢复见下一行。 |
| `set_aside_pending_bars` | 启动时从队列中移开的记录：上次运行留下的一条无法解析的记录，以及排在它之后（含同一批）的所有数据源的记录。无法解析的记录之后的内容一律不写入，所以数据库里不会出现“缺口之后”的 K 线。这是一个跨重启保留的累计数，不影响 `healthy`。 | 关注 `sources` 下的各数据源。已有存储 K 线的数据源从最后一根之后恢复，其余部分从交易所获取。没有任何存储 K 线的数据源：如果每条被移开的记录都能确定属于哪个数据源，它从自己被移开的 K 线起点恢复；只要有一条无法确定归属，这类数据源就进入 `needs_backfill`，并在 `detail` 中说明——请查看该记录，处理后删除并重启。这些记录连同原因按原始字节保存在 outbox 文件的 `set_aside_pending_bars` 表中（`id`、`payload`、`reason`、`set_aside_at_ms`），可用任意 SQLite 客户端查看。 |
| `refused_bars` | 自启动起，数值不是有限数的已收盘 K 线数量。它们不会被存储，对应时间段按无效发布；该数据源进入 `needs_backfill` 并注明原因，因此 `healthy` 为 `false`。 | 重启：该数据源会从最后一根已存储的 K 线重新播种。不重启而只做 re-arm，会在同一位置再次停下。 |

数据库拒绝写入（宕机、变慢、缺表、违反约束）时，记录绝不会被移出队列：它们留在
`pending_bars` 中，保持顺序，一直重试到写入为止。启动阶段会报告该失败并继续重试。

镜像内置的健康检查使用 `/livez`。

## 反向代理与缓存

服务器已对 HTML、CSS 和 JavaScript 进行 gzip 压缩，并设置 `Cache-Control`。反向代理
应原样传递，不要用 `expires` 或自定义缓存规则覆盖。

如果由 nginx 压缩，`gzip_types` 必须包含本服务器实际使用的 `text/javascript`；
只写 `application/javascript` 不会匹配：

```nginx
gzip_types text/css text/javascript;
```

源站不压缩 WASM。请在原有配置上补充 JavaScript 类型，保留代理已启用的 WASM 和
JSON 压缩。校验清单时使用解压后的模块字节。

客户端接受 gzip 且响应体达到 1024 字节的大小门槛时，服务器也会压缩 `/history`、
`/meta` 和 `/health` 的成功 JSON 响应；较小的响应和错误响应原样发送。请保留现有代理
配置，转发 `Accept-Encoding`，并保留 `Content-Encoding` 和 `Vary`。

`/history` 只有一种格式：每根 K 线的质量信息放在顶层稀疏数组 `quality_v1` 中；没有任何
质量证据时，不返回该字段。不提供 `quality` 查询参数。结构定义见
[`history_quality.rs`](../crates/cvd-server/src/history_quality.rs)。

图表 WebSocket `/ws` 始终每 15 秒发送一次心跳帧，反向代理的 WebSocket 读取超时应大于该间隔。

**静态文件版本自动生成。**源码中所有资源 URL 都使用固定占位标记 `?v=local-wasm-27`，
无需手动递增。构建时会将暂存副本中的标记改写为 `?v=local-wasm-<64 位十进制数字>`，
由全部暂存资源（含两个真实 `.wasm` 文件）的哈希得出。内容相同则标记不变，
任何字节变化都会产生新标记。

- 与 `index.html` 中 64 位数字标记一致的 URL 以 `immutable` 缓存一年；HTML、API 和其他 URL
  每次都重新验证。
- 直接从源码运行时，占位标记不会使用 `immutable`，所有资源每次都重新验证（`no-cache`）；
  不识别其他短版本号。
- 暂存文件应整套部署，之后不要再修改；需要改动时重新构建，避免不同内容共用同一标记。
- 服务器在启动时读取标记；替换文件后需要重启。

## 停止与重启

收到 `SIGTERM` 或 `SIGINT` 后，服务器会在限定时间内尝试优雅停止。容器的停止宽限期
应至少为 10 秒。

- 退出码 `0` 表示正常停止；非零表示 outbox 中仍有保留的 K 线、停止超时或发生错误，
  请查看日志。
- 不会把未收盘的当前分钟强制写成不完整 K 线，也不保证保存该分钟的数据。
- 保留 PostgreSQL 和 SQLite outbox 数据卷，包括可能存在的 `-wal` 文件。重启时会先
  写入 outbox 中的数据，再恢复种子状态。不要重置游标，并观察 `/health`。

## 备份与恢复

PostgreSQL 保存已入库的 K 线，SQLite outbox 保存已收盘但尚未写入 PostgreSQL 的 K 线。
两者是同一套数据，必须**一起**备份和恢复。

**备份**

1. 停止 `cvd` 以及写入该数据库的其他采集进程，等待其完全退出。使用逻辑导出时，
   PostgreSQL 可以继续运行；直接复制数据卷时，PostgreSQL 也要停止。
2. 在采集进程停止期间，备份 PostgreSQL **和**整个 outbox 目录（`/app/data`），
   包括可能存在的 `outbox.sqlite-wal` 和 `-shm` 文件。
3. 为两份备份标记相同时间，与 `.env` 一起存放在私密位置，然后重新启动 `cvd`。
   停止期间不会采集行情。

**恢复**

1. 保持 `cvd` 停止，并保留一份当前数据。
2. 用**同一次**备份恢复 PostgreSQL 和 outbox 目录。替换目录中的全部内容，避免残留
   较新的 `-wal` 或 `-shm` 文件，并确保 UID 10001 可写。直接复制的 PostgreSQL
   数据卷需要相同的主版本。
3. 先启动 PostgreSQL，再启动 `cvd`，并观察 `/health` 和工具栏。

不要混用不同时间的备份：较新的 outbox 中已清除的 K 线，可能不在较旧的数据库里。
