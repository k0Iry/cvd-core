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

升级后，Coinbase USDC 合约会从该来源自身已存的历史自动回补（不使用旧 INTX 数据），
可能需要一段时间；工具栏显示 `Source recovering`，完成后显示 `Source live`。请保留
数据库和 outbox，无需重置或新建分段。服务器还需能访问公共 HTTPS `history.deribit.com`。

升级服务器不会替换浏览器中已导入的指标。需要新版 Order Book 时，请重新下载并导入。

<details>
<summary>仍在使用旧的源码构建或 TOML 配置？</summary>

只修改原有 Compose 文件中的 `cvd` 服务：

- 用 `image: ${CVD_IMAGE:-ghcr.io/k0iry/cvd-core:latest}` 替换
  `build:` / `pull_policy: never`。
- `cvd.toml` 和 `CVD_CONFIG` 已不再读取。如果旧 `[server]` 配置改过
  `http_addr` 或 `static_dir`，先将值移到 `CVD_HTTP_ADDR` 或 `CVD_STATIC_DIR`，
  再移除 `CVD_CONFIG` 和旧的配置/插件挂载。
- 执行上方升级命令，之后再删除旧配置文件；不要删除数据库或 outbox 存储。

</details>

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

镜像内置的健康检查使用 `/livez`。旧镜像没有 `/livez`，如果 Compose 文件可能运行旧镜像，
不要把这项检查复制进去。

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

**修改静态文件时：**所有资源 URL 共用一个版本标记，当前为 `?v=local-wasm-27`。
与 `index.html` 标记一致的 URL 以 `immutable` 缓存一年；HTML、API 和其他 URL
每次都重新验证。因此：

- JS、CSS、Worker、第三方库或受信任的 `.wasm` 文件只要有任何字节变化，就必须增大
  版本号。已发布的标记不得用于不同内容。
- 所有位置同时修改：`index.html`（含 import map）、模块导入、Worker URL 和两个
  `.wasm` URL。如果 `index.html` 中的标记不一致，长期缓存会被关闭。
- 服务器在启动时读取标记；替换 `index.html` 后需要重启。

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
