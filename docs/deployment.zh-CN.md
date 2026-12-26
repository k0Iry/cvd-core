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
服务器需要能访问[网络](#网络)一节列出的交易所。

查看当前运行的版本（升级前后各看一次）：

```bash
curl -fsS http://127.0.0.1:8080/meta | python3 -c 'import json,sys; m=json.load(sys.stdin); print(m.get("version"), m.get("commit"))'
```

`commit` 是构建该镜像的提交（即镜像标签 `sha-<commit>`）；没有这个字段的旧版本会输出
`None None`。服务器日志的第一行也会打印同样的信息。

已有部署继续使用自己的 `compose.yaml`。当前版本的 compose 增加了日志轮转、更长的停止
等待时间、只读容器，以及不带管理员权限的应用数据库角色；如需采用，见
[采用当前的 compose 文件](#采用当前的-compose-文件)。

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

编辑 `.env`，将 `POSTGRES_PASSWORD` 和 `CVD_DB_PASSWORD` 设为两个不同的、足够长且适合放入 URL 的
随机密码（例如各用 `openssl rand -hex 24` 生成一个）。前者属于数据库管理员；服务器使用后者，
以一个只拥有自身数据表的角色连接。然后启动：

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
| `set_aside_pending_bars` | 启动时从队列中移开的记录：上次运行留下的一条无法解析的记录，以及排在它之后（含同一批）的所有数据源的记录。无法解析的记录之后的内容一律不写入，所以数据库里不会出现“缺口之后”的 K 线。这是一个跨重启保留的累计数，不影响 `healthy`。 | 关注 `sources` 下的各数据源。已有存储 K 线的数据源从最后一根之后恢复，其余部分从交易所获取。没有任何存储 K 线的数据源：如果每条被移开的记录都能确定属于哪个数据源，它从自己被移开的 K 线起点恢复；只要有一条无法确定归属，这类数据源就进入 `needs_backfill`，并在 `detail` 中说明。不要为了消除这个状态而删除该记录：它可能是某个数据源最初几根 K 线的唯一记录。删除前需要先确认什么，见 [backfill](backfill.md#when-a-source-shows-needs_backfill)；在此之前请让它留在原处。这些记录连同原因按原始字节保存在 outbox 文件的 `set_aside_pending_bars` 表中（`id`、`payload`、`reason`、`set_aside_at_ms`），可用任意 SQLite 客户端查看。 |
| `refused_bars` | 自启动起，数值不是有限数的已收盘 K 线数量。它们不会被存储，对应时间段按无效发布；该数据源进入 `needs_backfill` 并注明原因，因此 `healthy` 为 `false`。 | 重启：该数据源会从最后一根已存储的 K 线重新播种。不重启而只做 re-arm，会在同一位置再次停下。 |

数据库拒绝写入（宕机、变慢、缺表、违反约束）时，记录绝不会被移出队列：它们留在
`pending_bars` 中，保持顺序，一直重试到写入为止。启动阶段会报告该失败并继续重试。

镜像内置的健康检查使用 `/livez`。

## 网络

入站：容器监听 8080 端口，compose 文件只把它发布在 `127.0.0.1` 上。其他访问请通过反向代理。

出站：服务器需要以公共 HTTPS 和 WebSocket 访问下列主机。无法访问时，对应数据源会在
`/health` 中表现为不断重连或一直处于恢复中。

| 主机 | 端口 | 用途 |
| --- | --- | --- |
| `api.binance.com`、`fapi.binance.com`、`dapi.binance.com` | 443 | Binance 现货、U 本位、币本位：历史回放、品种信息与盘口快照 |
| `stream.binance.com` | 9443 | Binance 现货实时成交与盘口 |
| `fstream.binance.com`、`dstream.binance.com` | 443 | Binance U 本位、币本位实时成交与盘口 |
| `api.exchange.coinbase.com`、`ws-feed.exchange.coinbase.com` | 443 | Coinbase 现货历史与实时成交 |
| `drb.coinbase.com`、`streams.drb.coinbase.com` | 443 | Coinbase USDC 永续 |
| `history.deribit.com` | 443 | Coinbase USDC 永续：长时间中断后的恢复 |

页面本身不会请求任何其他主机：指标在浏览器中运行，来自你导入的文件。

## 反向代理与缓存

有两个路径是 WebSocket，必须按 WebSocket 代理：`/ws`（图表）和 `/book`（订单簿）。其余都是
普通 HTTP。nginx 示例：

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

`/ws` 每 15 秒发送一次心跳帧，读取超时只要大于这个间隔，空闲的图表连接就不会断开。缺少
升级头时两个 WebSocket 都连不上，图表和订单簿面板都不会更新。

服务器会限制单个 WebSocket 客户端能占用的资源：

| 限制 | 数值 | 触发后 |
| --- | --- | --- |
| 客户端发送的单条消息 | 1024 字节 | 关闭连接 |
| 单个连接发送的消息数 | 每个 10 秒窗口 40 条 | 以“违反策略”关闭帧关闭连接 |
| 同时打开的图表连接（`/ws`） | 256 | 之后的升级请求返回 `503` 和 `Retry-After`，直到有连接关闭 |
| 同时打开的订单簿连接（`/book`） | 128 | 同上 |
| 向不读取数据的客户端发送 | 10 秒 | 断开连接 |

页面本身远低于这些限制：一个标签页占用一个图表连接（打开订单簿时再多一个），每 15 秒发送
一次 ping，并会自动重连。消息数按固定窗口计数，而不是滚动区间：跨越前一个窗口末尾和后一个
窗口开头的突发最多可达 80 条。`/health` 中的 `open_sockets` 给出当前连接数。连接数限制针对整个
服务器，而不是按地址：在反向代理之后，所有客户端的地址都是代理的地址；如果页面开放给不认识
的人使用，请在代理上按客户端限制。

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

收到 `SIGTERM` 或 `SIGINT` 后，服务器会在 8 秒内尝试优雅停止。compose 文件给它 30 秒
（`stop_grace_period`），给 PostgreSQL 一分钟完成检查点。Docker 默认的 10 秒在慢磁盘上
余量很小；如果用其他方式运行，请至少给 15 秒。

- 退出码 `0` 表示正常停止；非零表示 outbox 中仍有保留的 K 线、停止超时或发生错误，
  请查看日志。
- 不会把未收盘的当前分钟强制写成不完整 K 线，也不保证保存该分钟的数据。
- 保留 PostgreSQL 和 SQLite outbox 数据卷，包括可能存在的 `-wal` 文件。重启时会先
  写入 outbox 中的数据，再恢复种子状态。不要重置游标，并观察 `/health`。

## 日志与资源限制

**日志。** 不加设置时，Docker 会无限保留容器日志。compose 文件为每个服务保留 5 个 10 MB 的
文件。该设置在创建容器时生效，对已在运行的容器无效。

**内存。** 默认不设上限：上限过低会导致容器被杀，而合适的数值取决于有多少人使用页面、加载
多少历史。要设置上限，请在正常使用一天之后（期间打开过订单簿）查看容器的实际占用：

```bash
docker stats --no-stream
```

然后在 `.env` 中把 `CVD_MEM_LIMIT` 和 `POSTGRES_MEM_LIMIT` 设为所见数值的至少两倍（例如
`CVD_MEM_LIMIT=1g`），再执行 `docker compose up -d`。服务器因触及上限被杀不会丢失任何已存储
或已排队的数据：它会重启并像平常停止后一样恢复。PostgreSQL 另有 1 GB 共享内存（`shm_size`）。

**容器的权限。** 服务器以非特权用户运行，放弃全部 capability，不能提升权限；除 `/app/data`
（outbox）和 `/tmp` 外，文件系统为只读。

## 采用当前的 compose 文件

适用于用较早的 `compose.yaml` 建立的部署。这里的步骤都不是必须的；服务器本身不关心以哪个
角色连接。

1. 先[备份](#备份与恢复)。
2. 在 `.env` 中新增 `CVD_DB_PASSWORD=`，填入一个新的、适合放入 URL 的随机密码。
   `POSTGRES_PASSWORD` 保持不变。
3. 用当前的 `compose.yaml` 替换原文件。如果你改过服务名、数据卷、端口或数据库名，请把这些
   改动带过来：数据卷必须是你已有的那些。
4. 在数据库照常运行且健康的前提下，针对这个正在运行的数据库单独执行角色步骤：

   ```bash
   docker compose run --rm --no-deps postgres-roles
   ```

   `--no-deps` 很重要。不加的话，Compose 会先按新文件调整 `postgres` 服务，也就是在你想
   单独尝试的步骤之前重建数据库容器。加上之后只运行角色步骤，无论它成功还是中止，服务器
   都照原样继续运行。
5. 成功后再执行 `docker compose up -d`。此时 PostgreSQL 会被重建（它的日志和停止设置变了，
   数据卷保留），服务器会重启并以 `cvd` 重新连接。

**角色步骤会改什么、绝不会做什么。** 它在一个事务里创建角色 `cvd`（可登录，无管理员权限），
用一条注释把它标记为本应用的角色，允许它使用该数据库和 `public` 模式，并在 `bars` 表属于
管理员时把所有者改为 `cvd`。它在每次 `up` 时都会运行，之后只是重新设置该角色的密码。

- 除 `bars` 之外的任何表它都不碰，无论属于谁。
- 如果已存在名为 `cvd` 的角色且没有它的标记，它会停止并且不做任何改动：那个角色可能是别人
  的。如果这个角色确实就是给本服务器用的，请自己声明后再执行一次该步骤：

  ```bash
  docker compose exec postgres psql -U cvdadmin -d cvd \
    -c "COMMENT ON ROLE cvd IS 'cvd-core application role (compose postgres-roles)'"
  ```

- 如果 `bars` 的所有者既不是管理员也不是 `cvd`，它会停止并且不做任何改动。

检查结果：

```bash
docker compose exec postgres psql -U cvdadmin -d cvd -c '\du cvd' -c '\dt'
```

**回退。** 恢复原来的 `compose.yaml` 并执行 `docker compose up -d` 即可，这就足够了：
服务器重新以管理员连接，并像以前一样工作。它恢复的是连接方式，而不是数据库先前的状态：
角色 `cvd` 仍然存在，`bars` 仍归它所有，管理员照样可以读写。请保持原样。删除一个角色或它
拥有的对象，是关乎整个数据库的决定（这个角色可能早已存在，或者现在已拥有其他对象），不属于
回退的一部分。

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
