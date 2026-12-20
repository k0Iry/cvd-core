//! Startup migration regressions for `init_db` (legacy bars backfill behind a
//! version marker).
//!
//! Opt-in: `TEST_DATABASE_URL` must point at a disposable test database
//! (database name must contain "test"). Each test creates a unique private
//! schema and drops it afterwards. Run e.g.
//!   TEST_DATABASE_URL=... cargo test -p cvd-server init_db_migration_tests -- --ignored --test-threads=1

use super::*;
use futures::FutureExt;

/// Old pre-OHLC / pre-base-volume `bars` schema.
const LEGACY_BARS_DDL: &str = r#"
    CREATE TABLE bars (
        exchange TEXT NOT NULL,
        market TEXT NOT NULL,
        symbol TEXT NOT NULL,
        tf TEXT NOT NULL,
        time BIGINT NOT NULL,
        price_close DOUBLE PRECISION NOT NULL,
        delta_usdt DOUBLE PRECISION NOT NULL,
        cvd_usdt DOUBLE PRECISION NOT NULL,
        trades BIGINT NOT NULL,
        PRIMARY KEY (exchange, market, symbol, tf, time)
    )
"#;

async fn connect_in(url: &str, schema: &str) -> PgPool {
    let s = schema.to_string();
    PgPoolOptions::new()
        .max_connections(2)
        .after_connect(move |conn, _| {
            let s = s.clone();
            Box::pin(async move {
                sqlx::query(&format!("SET search_path TO \"{s}\"")).execute(conn).await?;
                Ok(())
            })
        })
        .connect(url)
        .await
        .unwrap()
}

/// Unique empty private schema (no `init_db`); yields the URL, schema and a pool scoped to it.
async fn with_private_schema<F, Fut>(f: F)
where
    F: FnOnce(String, String, PgPool) -> Fut,
    Fut: std::future::Future<Output = ()>,
{
    let url = std::env::var("TEST_DATABASE_URL").expect("opt-in: set TEST_DATABASE_URL to a disposable test database");
    let admin = PgPoolOptions::new().max_connections(1).connect(&url).await.unwrap();
    let database: String = sqlx::query_scalar("SELECT current_database()").fetch_one(&admin).await.unwrap();
    assert!(database.contains("test"), "refusing non-test database {database:?}");
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let schema = format!("cvd_initdb_mig_{}_{}", std::process::id(), nanos);
    sqlx::query(&format!("CREATE SCHEMA \"{schema}\"")).execute(&admin).await.unwrap();
    let db = connect_in(&url, &schema).await;
    let outcome = std::panic::AssertUnwindSafe(f(url.clone(), schema.clone(), db.clone())).catch_unwind().await;
    db.close().await;
    let _ = sqlx::query(&format!("DROP SCHEMA \"{schema}\" CASCADE")).execute(&admin).await;
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

async fn marker_count(db: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM cvd_schema_migrations WHERE name = $1")
        .bind(BARS_LEGACY_BACKFILL_V1)
        .fetch_one(db)
        .await
        .unwrap()
}

/// (column, is_nullable, column_default) for the columns the migration owns.
async fn owned_columns(db: &PgPool) -> Vec<(String, String, Option<String>)> {
    sqlx::query_as(
        "SELECT column_name::text, is_nullable::text, column_default::text FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'bars'
           AND column_name IN ('price_open','price_high','price_low','buy_volume_base','sell_volume_base','buy_volume_usdt','sell_volume_usdt')
         ORDER BY column_name",
    )
    .fetch_all(db)
    .await
    .unwrap()
}

fn assert_final_columns(cols: &[(String, String, Option<String>)]) {
    assert_eq!(cols.len(), 7, "{cols:?}");
    for (name, nullable, default) in cols {
        assert_eq!(nullable, "NO", "{name} must be NOT NULL");
        if name.contains("volume") {
            assert!(default.as_deref().is_some_and(|d| d.starts_with('0')), "{name} default {default:?}");
        }
    }
}

type Row = (i64, f64, f64, f64, f64, f64, f64, f64, f64);

/// (time, open, high, low, close, buy_base, sell_base, buy_usdt, sell_usdt) ordered by time.
async fn rows(db: &PgPool) -> Vec<Row> {
    sqlx::query_as(
        "SELECT time, price_open, price_high, price_low, price_close, buy_volume_base, sell_volume_base, buy_volume_usdt, sell_volume_usdt
         FROM bars ORDER BY time",
    )
    .fetch_all(db)
    .await
    .unwrap()
}

/// Row versions; unchanged xmin proves no row was rewritten.
async fn xmins(db: &PgPool) -> Vec<String> {
    sqlx::query_scalar("SELECT xmin::text FROM bars ORDER BY time").fetch_all(db).await.unwrap()
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn fresh_schema_marks_migration_and_second_startup_is_idempotent() {
    with_private_schema(|_, _, db| async move {
        init_db(&db).await.unwrap();
        assert_eq!(marker_count(&db).await, 1);
        assert_final_columns(&owned_columns(&db).await);
        sqlx::query(
            "INSERT INTO bars (exchange, market, symbol, tf, time, price_open, price_high, price_low, price_close,
                delta_usdt, cvd_usdt, buy_volume_base, sell_volume_base, buy_volume_usdt, sell_volume_usdt, trades)
             VALUES ('binance','spot','BTC','1m',59, 1,3,0.5,2, 10,10, 4,1, 8,2, 7)",
        )
        .execute(&db)
        .await
        .unwrap();
        let before = (rows(&db).await, xmins(&db).await);

        // Second startup: data and row versions untouched, single marker.
        init_db(&db).await.unwrap();
        assert_eq!((rows(&db).await, xmins(&db).await), before);
        assert_eq!(marker_count(&db).await, 1);
        assert_eq!(before.0, vec![(59, 1.0, 3.0, 0.5, 2.0, 4.0, 1.0, 8.0, 2.0)]);
        let idx: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'idx_bars_query'")
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(idx, 1, "existing index contract preserved");
    })
    .await;
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn legacy_old_schema_is_backfilled_once_and_second_startup_skips_update() {
    with_private_schema(|_, _, db| async move {
        sqlx::query(LEGACY_BARS_DDL).execute(&db).await.unwrap();
        sqlx::query(
            "INSERT INTO bars (exchange, market, symbol, tf, time, price_close, delta_usdt, cvd_usdt, trades) VALUES
               ('binance','spot','BTC','1m',59, 100, 5, 5, 3),
               ('binance','spot','BTC','1m',119, 0, -1, 4, 1)",
        )
        .execute(&db)
        .await
        .unwrap();

        init_db(&db).await.unwrap();
        assert_eq!(marker_count(&db).await, 1);
        assert_final_columns(&owned_columns(&db).await);
        // Old schema had no USDT volumes: defaults 0 -> base volumes 0; OHLC from close.
        assert_eq!(
            rows(&db).await,
            vec![(59, 100.0, 100.0, 100.0, 100.0, 0.0, 0.0, 0.0, 0.0), (119, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)]
        );
        let delta: Vec<(f64, f64, i64)> =
            sqlx::query_as("SELECT delta_usdt, cvd_usdt, trades FROM bars ORDER BY time").fetch_all(&db).await.unwrap();
        assert_eq!(delta, vec![(5.0, 5.0, 3), (-1.0, 4.0, 1)], "previous data preserved");

        let before = (rows(&db).await, xmins(&db).await);
        init_db(&db).await.unwrap();
        assert_eq!((rows(&db).await, xmins(&db).await), before, "second startup must not rewrite rows");
        assert_eq!(marker_count(&db).await, 1);
    })
    .await;
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn legacy_nullable_columns_with_previous_data_are_backfilled_from_usdt_volumes() {
    with_private_schema(|_, _, db| async move {
        sqlx::query(LEGACY_BARS_DDL).execute(&db).await.unwrap();
        for ddl in [
            "ALTER TABLE bars ADD COLUMN price_open DOUBLE PRECISION",
            "ALTER TABLE bars ADD COLUMN price_high DOUBLE PRECISION",
            "ALTER TABLE bars ADD COLUMN price_low DOUBLE PRECISION",
            "ALTER TABLE bars ADD COLUMN buy_volume_base DOUBLE PRECISION",
            "ALTER TABLE bars ADD COLUMN sell_volume_base DOUBLE PRECISION",
            "ALTER TABLE bars ADD COLUMN buy_volume_usdt DOUBLE PRECISION NOT NULL DEFAULT 0",
            "ALTER TABLE bars ADD COLUMN sell_volume_usdt DOUBLE PRECISION NOT NULL DEFAULT 0",
        ] {
            sqlx::query(ddl).execute(&db).await.unwrap();
        }
        sqlx::query(
            "INSERT INTO bars (exchange, market, symbol, tf, time, price_close, delta_usdt, cvd_usdt, trades,
                price_open, price_high, price_low, buy_volume_base, sell_volume_base, buy_volume_usdt, sell_volume_usdt) VALUES
               ('binance','spot','BTC','1m',59, 50, 0,0,1, NULL,NULL,NULL,NULL,NULL, 100, 25),
               ('binance','spot','BTC','1m',119, 0, 0,0,1, NULL,NULL,NULL,NULL,NULL, 100, 25),
               ('binance','spot','BTC','1m',179, 10, 0,0,1, 9,12,8,3,4, 30, 40)",
        )
        .execute(&db)
        .await
        .unwrap();

        init_db(&db).await.unwrap();
        assert_final_columns(&owned_columns(&db).await);
        assert_eq!(
            rows(&db).await,
            vec![
                (59, 50.0, 50.0, 50.0, 50.0, 2.0, 0.5, 100.0, 25.0),
                (119, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 100.0, 25.0),
                (179, 9.0, 12.0, 8.0, 10.0, 3.0, 4.0, 30.0, 40.0),
            ]
        );
        let before = (rows(&db).await, xmins(&db).await);
        init_db(&db).await.unwrap();
        assert_eq!((rows(&db).await, xmins(&db).await), before);
        assert_eq!(marker_count(&db).await, 1);
    })
    .await;
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn concurrent_startups_on_legacy_schema_migrate_exactly_once() {
    with_private_schema(|url, schema, db| async move {
        sqlx::query(LEGACY_BARS_DDL).execute(&db).await.unwrap();
        sqlx::query("INSERT INTO bars (exchange, market, symbol, tf, time, price_close, delta_usdt, cvd_usdt, trades) SELECT 'binance','spot','BTC','1m', g*60+59, 7, 1, g, 1 FROM generate_series(0, 999) g")
            .execute(&db)
            .await
            .unwrap();
        let others: Vec<PgPool> = futures::future::join_all((0..4).map(|_| connect_in(&url, &schema))).await;
        let results = futures::future::join_all(others.iter().map(init_db)).await;
        for r in results {
            r.unwrap();
        }
        assert_eq!(marker_count(&db).await, 1);
        assert_final_columns(&owned_columns(&db).await);
        let bad: i64 = sqlx::query_scalar("SELECT count(*) FROM bars WHERE price_open <> 7 OR price_high <> 7 OR price_low <> 7")
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(bad, 0);
        let n: i64 = sqlx::query_scalar("SELECT count(*) FROM bars").fetch_one(&db).await.unwrap();
        assert_eq!(n, 1000);
        for p in others {
            p.close().await;
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn marked_schema_skips_legacy_backfill() {
    // Proves the marker gates the UPDATE: a NULL smuggled in after the marker
    // (constraint dropped) is left untouched by a later startup.
    with_private_schema(|_, _, db| async move {
        init_db(&db).await.unwrap();
        sqlx::query("ALTER TABLE bars ALTER COLUMN price_open DROP NOT NULL").execute(&db).await.unwrap();
        sqlx::query(
            "INSERT INTO bars (exchange, market, symbol, tf, time, price_open, price_high, price_low, price_close, delta_usdt, cvd_usdt, trades)
             VALUES ('binance','spot','BTC','1m',59, NULL, 1,1,1, 0,0,1)",
        )
        .execute(&db)
        .await
        .unwrap();
        init_db(&db).await.unwrap();
        let open: Option<f64> = sqlx::query_scalar("SELECT price_open FROM bars").fetch_one(&db).await.unwrap();
        assert_eq!(open, None, "marked schema must not rerun the backfill UPDATE");
    })
    .await;
}

#[test]
fn migration_marker_contract() {
    assert_eq!(BARS_LEGACY_BACKFILL_V1, "bars_legacy_backfill_v1");
    assert!(SCHEMA_MIGRATIONS_DDL.contains("CREATE TABLE IF NOT EXISTS cvd_schema_migrations"));
    assert!(INIT_DB_LOCK_SQL.contains("pg_advisory_xact_lock"), "lock must be transaction-scoped");
}
