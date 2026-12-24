//! Cross-source aggregates are bit-identical however the sources are visited.
//!
//! Float addition is not associative, so every sum must fold the sources in one
//! canonical order: (exchange, market) storage strings, bytewise. `/history` and
//! the live path must both land on exactly that fold; nothing here is approximate.
//!
//! The PostgreSQL test is opt-in: a disposable `TEST_DATABASE_URL` (database name
//! contains "test"). It only uses session-private temporary tables:
//!   TEST_DATABASE_URL=... cargo test -p cvd-server aggregate_determinism -- --ignored --test-threads=1

use super::*;
use serde_json::value::RawValue;

const T0: i64 = 1_700_000_000 - 1_700_000_000 % 3600 + 59;
const STEPS: usize = 5;
/// Bucket without any volume: prices fall back to the same-time mean.
const NO_VOLUME: usize = 4;

/// Every active BTC contract source in canonical order.
const SOURCES: [(Exchange, Market); 4] = [
    (Exchange::Binance, Market::Coinm),
    (Exchange::Binance, Market::Usdm),
    (Exchange::Binance, Market::UsdmUsdc),
    (Exchange::Coinbase, Market::Usdc),
];
const CANONICAL: [usize; 4] = [0, 1, 2, 3];
/// `Market` declaration order: the plausible wrong order the values must expose.
const DECLARED: [usize; 4] = [1, 2, 3, 0];
/// Sources with a row in every bucket, so each can be the requested one.
const SELECTED: [usize; 2] = [1, 3];

const KEYS: [&str; 10] = ["ac", "ad", "abvb", "asvb", "agb", "ags", "apo", "apc", "aph", "apl"];
type Aggregates = [f64; 10];

/// Storage column order: open, high, low, close, delta, cvd, buy base, sell base, buy quote, sell quote.
type Row = [f64; 10];
const OPEN: usize = 0;
const HIGH: usize = 1;
const LOW: usize = 2;
const CLOSE: usize = 3;
const DELTA: usize = 4;
const CVD: usize = 5;
const BUY_BASE: usize = 6;
const SELL_BASE: usize = 7;
const BUY_QUOTE: usize = 8;
const SELL_QUOTE: usize = 9;

/// `ROWS[bucket][source]`: usdm_usdc has no row yet in bucket 0 and is carried
/// over in bucket 2; coinbase has no volume in bucket 3; nobody has in bucket 4.
static ROWS: [[Option<Row>; 4]; STEPS] = [
    [
        Some([60064.8, 60066.3, 60014.8, 60016.3, 89.8, 0.1, 6.3, 7.3, 638.7, 217.2]),
        Some([60060.9, 60062.4, 60036.4, 60037.9, -558.6, 0.2, 3.1, 6.6, 370.8, 274.0]),
        None,
        Some([60072.9, 60074.4, 60062.5, 60064.0, 178.4, 0.3, 1.5, 4.9, 376.1, 936.4]),
    ],
    [
        Some([60001.9, 60032.3, 60000.4, 60030.8, 113.8, 1.0, 6.2, 1.1, 876.2, 780.1]),
        Some([60092.9, 60094.4, 60004.3, 60005.8, 368.9, 1e16, 4.9, 4.0, 270.5, 534.5]),
        Some([60087.9, 60089.4, 60086.3, 60087.8, 685.0, -1e16, 2.5, 4.1, 505.1, 10.6]),
        Some([60083.2, 60096.2, 60081.7, 60094.7, 551.4, 3.0, 5.8, 8.6, 186.7, 330.6]),
    ],
    [
        Some([60005.1, 60094.1, 60003.6, 60092.6, 520.7, 1.5, 4.0, 6.1, 786.0, 448.3]),
        Some([60099.9, 60101.4, 60083.4, 60084.9, 531.1, 1e16, 4.7, 2.0, 808.6, 861.9]),
        None,
        Some([60096.9, 60098.4, 60047.1, 60048.6, -742.5, 0.25, 1.2, 1.3, 198.3, 554.3]),
    ],
    [
        Some([60058.4, 60073.1, 60056.9, 60071.6, -571.9, 0.5, 4.6, 8.7, 598.5, 598.0]),
        Some([60052.3, 60053.8, 60022.4, 60023.9, -197.7, 3e16, 7.7, 0.8, 677.8, 622.6]),
        Some([60093.5, 60095.0, 60038.1, 60039.6, -881.8, -3e16, 1.5, 1.8, 242.6, 424.6]),
        Some([99999.9, 100001.4, 99998.4, 99999.9, 0.0, 0.75, 0.0, 0.0, 0.0, 0.0]),
    ],
    [
        Some([60093.9, 60095.4, 59999.5, 60001.0, 0.0, 1.25, 0.0, 0.0, 0.0, 0.0]),
        Some([60013.4, 60014.9, 60006.0, 60007.5, 0.0, -2e16, 0.0, 0.0, 0.0, 0.0]),
        Some([60011.5, 60089.8, 60010.0, 60088.3, 0.0, 2e16, 0.0, 0.0, 0.0, 0.0]),
        Some([60010.7, 60091.9, 60009.2, 60090.4, 0.0, 0.5, 0.0, 0.0, 0.0, 0.0]),
    ],
];

fn time(step: usize) -> i64 {
    T0 + 60 * step as i64
}

fn bar(step: usize, r: &Row) -> Bar {
    Bar::from(models::BarRow {
        time: time(step),
        price_open: r[OPEN],
        price_high: r[HIGH],
        price_low: r[LOW],
        price_close: r[CLOSE],
        delta_usdt: r[DELTA],
        cvd_usdt: r[CVD],
        buy_volume_base: r[BUY_BASE],
        sell_volume_base: r[SELL_BASE],
        buy_volume_usdt: r[BUY_QUOTE],
        sell_volume_usdt: r[SELL_QUOTE],
        trades: 1,
    })
}

/// Reference fold of one bucket, visiting the sources in `order`.
fn fold(step: usize, order: &[usize]) -> Aggregates {
    let sum = |values: Vec<f64>| values.into_iter().fold(0.0, |total, v| total + v);
    let rows: Vec<&Row> = order.iter().filter_map(|&s| ROWS[step][s].as_ref()).collect();
    let column = |c: usize| sum(rows.iter().map(|r| r[c]).collect());
    let base = |r: &Row| r[BUY_BASE] + r[SELL_BASE];
    let volume = sum(rows.iter().map(|r| base(r)).collect());
    let price = |c: usize| {
        if volume > 0.0 {
            sum(rows.iter().map(|r| r[c] * base(r)).collect()) / volume
        } else {
            column(c) / rows.len() as f64
        }
    };
    let latest = |s: usize| ROWS[..=step].iter().rev().find_map(|bucket| bucket[s]).map(|r| r[CVD]);
    [
        sum(order.iter().filter_map(|&s| latest(s)).collect()),
        column(DELTA),
        column(BUY_BASE),
        column(SELL_BASE),
        column(BUY_QUOTE),
        column(SELL_QUOTE),
        price(OPEN),
        price(CLOSE),
        rows.iter().map(|r| r[HIGH]).fold(f64::NEG_INFINITY, f64::max),
        rows.iter().map(|r| r[LOW]).fold(f64::INFINITY, f64::min),
    ]
}

fn assert_bits(label: &str, got: &Aggregates, want: &Aggregates) {
    for ((key, got), want) in KEYS.iter().zip(got).zip(want) {
        assert_eq!(got.to_bits(), want.to_bits(), "{label} {key}: got {got:?}, want {want:?}");
    }
}

/// State whose shards hold `ROWS`: the newest bucket open, the others closed.
async fn seeded() -> AppState {
    let state = tests::state().await;
    for (s, (exchange, market)) in SOURCES.into_iter().enumerate() {
        let shard = pick_shard(&state, exchange, market, Symbol::Btc);
        for (step, bucket) in ROWS.iter().enumerate() {
            let Some(row) = &bucket[s] else { continue };
            if step + 1 == STEPS {
                *shard.live_bar_1m.write().await = Some(bar(step, row));
            } else {
                shard.hist_1m.write().await.push_back(bar(step, row));
            }
        }
    }
    state
}

async fn live(state: &AppState, source: usize, step: usize) -> Aggregates {
    let (exchange, market) = SOURCES[source];
    let mut b = bar(step, &ROWS[step][source].expect("selected source has every bucket"));
    apply_live_aggregates(state, exchange, market, Symbol::Btc, Tf::M1, &mut b).await;
    [
        b.aggregate_cvd_usdt,
        b.aggregate_delta_usdt,
        b.aggregate_buy_volume_base,
        b.aggregate_sell_volume_base,
        b.aggregate_buy_volume_usdt,
        b.aggregate_sell_volume_usdt,
        b.aggregate_price_open,
        b.aggregate_price_close,
        b.aggregate_price_high,
        b.aggregate_price_low,
    ]
}

/// The fixture is only worth something while it covers exactly the active
/// sources and a wrong order really changes the bits of every summed field.
#[test]
fn fixture_covers_active_sources_and_exposes_a_wrong_order() {
    let mut active: Vec<(&str, &str)> = types::INSTRUMENTS
        .iter()
        .filter(|i| i.symbol == Symbol::Btc && !i.market.is_spot())
        .map(|i| (i.exchange.as_str(), i.market.as_str()))
        .collect();
    active.sort_unstable();
    assert_eq!(active, SOURCES.map(|(exchange, market)| (exchange.as_str(), market.as_str())));

    for step in 0..STEPS {
        let (right, wrong) = (fold(step, &CANONICAL), fold(step, &DECLARED));
        let sensitive: &[&str] = if step == NO_VOLUME { &["ac", "apo", "apc"] } else { &KEYS[..8] };
        for (i, key) in KEYS.iter().enumerate().filter(|(_, key)| sensitive.contains(key)) {
            assert_ne!(right[i].to_bits(), wrong[i].to_bits(), "bucket {step} {key} is order-insensitive");
        }
    }
}

#[tokio::test]
async fn live_aggregates_ignore_shard_map_order() {
    let mut state = seeded().await;
    for round in 0..64 {
        // Same shards, freshly keyed map: another iteration order.
        let shards = Arc::try_unwrap(std::mem::take(&mut state.shards)).ok().expect("sole owner");
        state.shards = Arc::new(shards.into_iter().collect());
        for source in SELECTED {
            for step in 0..STEPS {
                let want = fold(step, &CANONICAL);
                let got = live(&state, source, step).await;
                assert_bits(&format!("round {round} source {source} bucket {step}"), &got, &want);
            }
        }
    }
}

/// The hand-written orders must stay bytewise sorted, and every configured
/// instrument must reach its aggregate: a source missing from either constant
/// would silently drop out of the live sums.
#[tokio::test]
async fn aggregate_shards_visit_the_whole_inventory_in_storage_order() {
    assert!(Exchange::ALL.map(Exchange::as_str).is_sorted_by(|a, b| a < b));
    assert!(STORAGE_ORDERED_MARKETS.map(Market::as_str).is_sorted_by(|a, b| a < b));

    let state = tests::state().await;
    for symbol in types::INSTRUMENTS.iter().map(|i| i.symbol) {
        for (category, name) in [(MarketCategory::Spot, "spot"), (MarketCategory::Contract, "contract")] {
            let mut want: Vec<(&str, &str)> = types::INSTRUMENTS
                .iter()
                .filter(|i| i.symbol == symbol && i.category == name)
                .map(|i| (i.exchange.as_str(), i.market.as_str()))
                .collect();
            want.sort_unstable();
            let got: Vec<(&str, &str)> = aggregate_shards(&state, symbol, category)
                .map(|(exchange, market, _)| (exchange.as_str(), market.as_str()))
                .collect();
            assert_eq!(got, want, "{} {name}", symbol.as_str());
        }
    }
}

#[tokio::test]
async fn live_prices_without_matched_shards_are_the_current_ones() {
    let mut state = tests::state().await;
    state.shards = Arc::default();
    for step in [1, NO_VOLUME] {
        let row = ROWS[step][1].unwrap();
        let want = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, row[OPEN], row[CLOSE], row[HIGH], row[LOW]];
        assert_bits(&format!("bucket {step}"), &live(&state, 1, step).await, &want);
    }
}

/// `/history` bars with each number kept as the text on the wire.
#[derive(Deserialize)]
struct Page {
    bars: Vec<HashMap<String, Box<RawValue>>>,
}

async fn fetch(client: &reqwest::Client, base: &str, source: usize, after: Option<usize>) -> Vec<(i64, Aggregates)> {
    let (exchange, market) = SOURCES[source];
    let mut url = format!(
        "{base}/history?exchange={}&market={}&symbol=BTC&tf=1m&series={CONTRACT_SERIES}&limit=10",
        exchange.as_str(),
        market.as_str()
    );
    if let Some(step) = after {
        url.push_str(&format!("&after={}", time(step)));
    }
    let response = client.get(&url).send().await.unwrap();
    let (status, body) = (response.status(), response.text().await.unwrap());
    assert!(status.is_success(), "{url}: {status} {body}");
    let page: Page = serde_json::from_str(&body).unwrap();
    page.bars
        .iter()
        .map(|b| (b["time"].get().parse().unwrap(), KEYS.map(|key| b[key].get().parse().unwrap())))
        .collect()
}

/// A fresh session with an empty temporary `bars`. One connection, so the table
/// and planner settings reach the handler.
async fn empty_bars() -> PgPool {
    let url = std::env::var("TEST_DATABASE_URL").expect("opt-in: set TEST_DATABASE_URL to a disposable test database");
    let db = PgPoolOptions::new().max_connections(1).connect(&url).await.unwrap();
    let database: String = sqlx::query_scalar("SELECT current_database()").fetch_one(&db).await.unwrap();
    assert!(database.contains("test"), "refusing non-test database {database:?}");
    sqlx::query("SET search_path TO pg_temp").execute(&db).await.unwrap();
    sqlx::query(
        "CREATE TEMP TABLE bars (exchange TEXT NOT NULL, market TEXT NOT NULL, symbol TEXT NOT NULL, \
         tf TEXT NOT NULL, time BIGINT NOT NULL, price_open DOUBLE PRECISION NOT NULL, \
         price_high DOUBLE PRECISION NOT NULL, price_low DOUBLE PRECISION NOT NULL, \
         price_close DOUBLE PRECISION NOT NULL, delta_usdt DOUBLE PRECISION NOT NULL, \
         cvd_usdt DOUBLE PRECISION NOT NULL, buy_volume_base DOUBLE PRECISION NOT NULL, \
         sell_volume_base DOUBLE PRECISION NOT NULL, buy_volume_usdt DOUBLE PRECISION NOT NULL, \
         sell_volume_usdt DOUBLE PRECISION NOT NULL, trades BIGINT NOT NULL, \
         PRIMARY KEY (exchange, market, symbol, tf, time))",
    )
    .execute(&db)
    .await
    .unwrap();
    db
}

async fn insert(db: &PgPool, source: usize, step: usize, row: &Row) {
    let mut insert = sqlx::query(
        "INSERT INTO bars (exchange, market, symbol, tf, time, price_open, price_high, price_low, price_close, \
         delta_usdt, cvd_usdt, buy_volume_base, sell_volume_base, buy_volume_usdt, sell_volume_usdt, trades) \
         VALUES ($1, $2, 'BTC', '1m', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 1)",
    )
    .bind(SOURCES[source].0.as_str())
    .bind(SOURCES[source].1.as_str())
    .bind(time(step));
    for &value in row {
        insert = insert.bind(value);
    }
    insert.execute(db).await.unwrap();
}

/// `empty_bars` holding `ROWS` in the given physical order.
async fn stored(flipped: bool) -> PgPool {
    let db = empty_bars().await;
    let mut keys: Vec<(usize, usize)> = (0..STEPS).flat_map(|step| CANONICAL.map(|s| (step, s))).collect();
    if flipped {
        keys.reverse();
    }
    for (step, s) in keys {
        if let Some(row) = &ROWS[step][s] {
            insert(&db, s, step, row).await;
        }
    }
    db
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; session-private temporary tables)"]
async fn postgres_history_aggregates_match_live_bit_for_bit() {
    let live_state = seeded().await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for flipped in [false, true] {
        let db = stored(flipped).await;
        let mut state = tests::state().await;
        state.db = db.clone();
        let app = app_router(Arc::new(state));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        // Different join plans feed the aggregates in different row orders.
        for disabled in ["enable_nestloop", "enable_hashjoin"] {
            sqlx::query(&format!("SET {disabled} = off")).execute(&db).await.unwrap();
            for repeat in 0..8 {
                for source in SELECTED {
                    // The second page starts in bucket 2: usdm_usdc comes from the seed.
                    for (after, first) in [(None, 0), (Some(1), 2)] {
                        let label = format!("flipped {flipped} {disabled}=off repeat {repeat} source {source}");
                        let bars = fetch(&client, &base, source, after).await;
                        let times: Vec<i64> = bars.iter().map(|b| b.0).collect();
                        assert_eq!(times, (first..STEPS).map(time).collect::<Vec<_>>(), "{label}");
                        for (step, (_, got)) in (first..STEPS).zip(&bars) {
                            let want = fold(step, &CANONICAL);
                            assert_bits(&format!("{label} bucket {step} vs canonical"), got, &want);
                            let same = live(&live_state, source, step).await;
                            assert_bits(&format!("{label} bucket {step} vs live"), got, &same);
                        }
                    }
                }
            }
            sqlx::query(&format!("RESET {disabled}")).execute(&db).await.unwrap();
        }
        server.abort();
    }
}

/// One minute of the backfilled hour; one huge value per summed column makes
/// the rounding depend on the order of the additions.
fn minute(step: usize) -> Row {
    let mut row =
        [60000.0 + step as f64, 60100.0, 59900.0, 60001.0 + step as f64, 0.0, step as f64, 0.0, 0.0, 0.0, 0.0];
    for (i, column) in SUMMED.into_iter().enumerate() {
        row[column] = if step == 7 + 3 * i { 1e16 } else { 0.1 + 0.7 * ((step * (i + 3)) % 11) as f64 };
    }
    row
}
const SUMMED: [usize; 5] = [DELTA, BUY_BASE, SELL_BASE, BUY_QUOTE, SELL_QUOTE];

/// The manual 1h backfill adds the minutes in time order, whatever their
/// physical order, and a rerun leaves existing hours alone.
#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; session-private temporary tables)"]
async fn postgres_hourly_backfill_sums_in_time_order() {
    const BACKFILL: &str = include_str!("../scripts/backfill_1h_from_1m.sql");
    let ascending: Vec<usize> = (0..60).collect();
    let descending: Vec<usize> = (0..60).rev().collect();
    let shuffled: Vec<usize> = (0..60).map(|i| i * 11 % 60).collect();
    let sums = |order: &[usize]| SUMMED.map(|c| order.iter().fold(0.0_f64, |total, &step| total + minute(step)[c]));
    let want = sums(&ascending);
    for wrong in [&descending, &shuffled] {
        for (got, want) in sums(wrong).iter().zip(&want) {
            assert_ne!(got.to_bits(), want.to_bits(), "fixture is order-insensitive");
        }
    }

    for order in [&ascending, &descending, &shuffled] {
        let db = empty_bars().await;
        for &step in order {
            insert(&db, 1, step, &minute(step)).await;
        }
        for inserted in [1, 0] {
            let done = sqlx::raw_sql(BACKFILL).execute(&db).await.unwrap();
            assert_eq!(done.rows_affected(), inserted);
            let hours: Vec<models::BarRow> =
                sqlx::query_as("SELECT * FROM bars WHERE tf = '1h'").fetch_all(&db).await.unwrap();
            let [hour] = &hours[..] else { panic!("{} hours", hours.len()) };
            assert_eq!((hour.time, hour.trades), (time(59), 60));
            assert_eq!((hour.price_open, hour.price_close, hour.cvd_usdt), (60000.0, 60060.0, 59.0));
            let got = [
                hour.delta_usdt,
                hour.buy_volume_base,
                hour.sell_volume_base,
                hour.buy_volume_usdt,
                hour.sell_volume_usdt,
            ];
            assert_eq!(got.map(f64::to_bits), want.map(f64::to_bits), "got {got:?}, want {want:?}");
        }
    }
}
