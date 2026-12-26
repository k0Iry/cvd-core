# cvd-core

A self-hosted web app for live BTC/ETH market data (Binance and Coinbase) with
indicators that run in your browser.

- The **server** collects exchange trades, builds bars from them (1m to 1h),
  stores the bars in PostgreSQL and serves the web page. Trades themselves are
  not stored.
- **Indicators** (CVD, Flow, or your own) are `.wasm` files you import in the
  browser. No server-side indicator plugin setup is needed.

![BTC 30-minute chart in cvd-core with CVD and Flow indicator panes](docs/images/overview.jpg)

*BTC 30m with the public CVD and Flow indicators. The extra price overlay is a
separately imported custom indicator and is not part of the public CVD/Flow release.*

## What you need

A Linux **amd64 or arm64** server with **Docker** (Compose v2). The server pulls a
prebuilt multi-arch image from `ghcr.io/k0iry/cvd-core`; no Git, Rust, Node or browser is
needed there.

## Deploy or upgrade

Follow the short guide — **[English](docs/deployment.md) · [简体中文](docs/deployment.zh-CN.md)**.
It covers upgrading an existing installation, a first install, and checking that
the app is running.

## Use indicators

1. Download CVD, Flow and Order Book from the current
   [`dev` pre-release](https://github.com/k0Iry/cvd-indicators/releases/tag/dev)
   — see the [download guide](https://github.com/k0Iry/cvd-indicators#use).
   [v0.1.0](https://github.com/k0Iry/cvd-indicators/releases/tag/v0.1.0) predates
   Order Book. Your own `.wasm` files work the same way.
2. Open the app, click **Indicators → Import**, choose the file, then enable it.

Your browser remembers imported indicators for this site. If you clear site
data or switch browser, import them again. Updating the server does not update
them: import a newer `.wasm` to replace one. No server restart is ever needed.

## Take a screenshot

**Screenshot** downloads a PNG of the current chart in one click, including the
order book panel when it is shown. The arrow beside it opens **Copy to
clipboard** and **Download PNG**.

Copying needs HTTPS (or `localhost`) and a browser that can copy images; if it
is unavailable or denied, the app says so and offers the download. Images are
created in your browser and are not uploaded.

## Supported markets

BTC and ETH on Binance spot (USDT/USDC), Binance perpetuals (USDT/USDC linear
and COIN-M), Coinbase USD spot and Coinbase USDC perpetuals. Details:
[instruments](docs/instruments.md).

## Operations notes

- **History:** `/history` pages come from PostgreSQL. For closed bars the
  database's recomputed cross-source aggregates are authoritative; live
  validity marks withdraw only bars whose inputs really differ, so paging
  back in a long-running session does not return empty pages.
- **Browser cache:** the chart keeps a soft cap of about 9,600 bars. Past it,
  the oldest side outside the visible range is trimmed and re-fetched when
  you scroll back.
- **Long outages:** sources recover long gaps on their own. If one reports
  `needs_backfill`, see [backfill](docs/backfill.md).

## For developers

- Write your own indicator: see the
  [authoring guide](https://github.com/k0Iry/cvd-indicators/blob/master/docs/authoring.md)
  and the [plugin format reference](docs/plugin-wasm-v1.md).
- `/history`, `/ws` and `/book` formats: [base-data wire](docs/frontend-plugins.md#base-data-wire).
- Checks, each one command that CI also runs (the output directory must be outside
  the source tree or under `target/`):

  ```sh
  bash scripts/lint-gate.sh ../cvd-lint                               # rustfmt, clippy -D warnings, licence notices
  bash scripts/wasm-foundation-gate.sh --browser=none ../cvd-wasm     # workspace + coordinator tests
  bash scripts/pg-gate.sh ../cvd-pg                                   # database tests, own disposable cluster
  bash scripts/node-unit-gate.sh ../cvd-node                          # frontend unit tests
  ```

  `pg-gate.sh` needs PostgreSQL's `initdb`, `postgres` and `pg_ctl` (`CVD_PG_BIN`
  if they are not found) and an ordinary user: PostgreSQL does not run as root.
  After changing a dependency, run `python3 scripts/third-party-licenses.py` and
  commit `THIRD_PARTY_LICENSES.txt`; the lint gate checks that it matches.
  `crates/browser-coordinator` is its own workspace with its own `Cargo.lock`;
  the lint gate also checks that it locks the same versions as the main one
  (`scripts/check-lock-versions.py` says how to fix a difference).
  The browser checks are in [frontend-plugins.md](docs/frontend-plugins.md) and
  [plugin-wasm-v1.md](docs/plugin-wasm-v1.md#7-host-foundation-gate).
- License: Apache-2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
