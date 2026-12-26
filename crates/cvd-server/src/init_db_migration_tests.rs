//! Startup schema regressions for `init_db`: empty and current `bars` schemas
//! start, old incompatible ones are refused with nothing changed.
//!
//! Database tests are opt-in: `TEST_DATABASE_URL` must point at a disposable
//! test database (database name must contain "test"). Each test creates a unique
//! private schema and drops it afterwards. Run e.g.
//!   TEST_DATABASE_URL=... cargo test -p cvd-server init_db_migration_tests -- --include-ignored --test-threads=1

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

/// The columns a retired release added to the old schema, before tightening.
const NULLABLE_COLUMNS_DDL: &str = r#"
    ALTER TABLE bars
        ADD COLUMN price_open DOUBLE PRECISION,
        ADD COLUMN price_high DOUBLE PRECISION,
        ADD COLUMN price_low DOUBLE PRECISION,
        ADD COLUMN buy_volume_base DOUBLE PRECISION,
        ADD COLUMN sell_volume_base DOUBLE PRECISION,
        ADD COLUMN buy_volume_usdt DOUBLE PRECISION NOT NULL DEFAULT 0,
        ADD COLUMN sell_volume_usdt DOUBLE PRECISION NOT NULL DEFAULT 0
"#;

/// The tightening that completed that upgrade: the current schema, in another column order.
const TIGHTEN_COLUMNS_DDL: &str = r#"
    ALTER TABLE bars
        ALTER COLUMN price_open SET NOT NULL,
        ALTER COLUMN price_high SET NOT NULL,
        ALTER COLUMN price_low SET NOT NULL,
        ALTER COLUMN buy_volume_base SET NOT NULL,
        ALTER COLUMN sell_volume_base SET NOT NULL,
        ALTER COLUMN buy_volume_base SET DEFAULT 0,
        ALTER COLUMN sell_volume_base SET DEFAULT 0
"#;

/// Marker table left behind by releases that ran the upgrade.
const OLD_MARKER_DDL: &str = r#"
    CREATE TABLE cvd_schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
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

async fn execute(db: &PgPool, sql: &str) {
    sqlx::query(sql).execute(db).await.unwrap();
}

async fn relation_exists(db: &PgPool, name: &str) -> bool {
    sqlx::query_scalar("SELECT to_regclass($1) IS NOT NULL").bind(name).fetch_one(db).await.unwrap()
}

/// Every marker row with its row version.
async fn markers(db: &PgPool) -> Vec<(String, String, String)> {
    sqlx::query_as("SELECT name, applied_at::text, xmin::text FROM cvd_schema_migrations ORDER BY name")
        .fetch_all(db)
        .await
        .unwrap()
}

/// Every column of `bars` as (name, type, nullable, default), in table order.
async fn all_columns(db: &PgPool) -> Vec<(String, String, String, Option<String>)> {
    sqlx::query_as(
        "SELECT column_name::text, data_type::text, is_nullable::text, column_default::text
         FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'bars' ORDER BY ordinal_position",
    )
    .fetch_all(db)
    .await
    .unwrap()
}

/// Every row of `bars` as JSON with its row version, whatever the columns are.
async fn raw_rows(db: &PgPool) -> Vec<(String, String)> {
    sqlx::query_as("SELECT to_jsonb(bars)::text, xmin::text FROM bars ORDER BY time").fetch_all(db).await.unwrap()
}

/// (column, is_nullable, column_default) for the columns old schemas lacked.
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

const CURRENT_ROW: &str = r#"
    INSERT INTO bars (exchange, market, symbol, tf, time, price_open, price_high, price_low, price_close,
        delta_usdt, cvd_usdt, buy_volume_base, sell_volume_base, buy_volume_usdt, sell_volume_usdt, trades)
    VALUES ('binance','spot','BTC','1m',59, 1,3,0.5,2, 10,10, 4,1, 8,2, 7)
"#;

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn empty_schema_is_created_without_marker_and_second_startup_is_idempotent() {
    with_private_schema(|_, _, db| async move {
        init_db(&db).await.unwrap();
        assert_final_columns(&owned_columns(&db).await);
        assert!(relation_exists(&db, "idx_bars_query").await, "existing index contract preserved");
        assert!(!relation_exists(&db, "cvd_schema_migrations").await, "no unused marker table");
        execute(&db, CURRENT_ROW).await;
        let before = (rows(&db).await, xmins(&db).await, all_columns(&db).await);

        // Second startup: data, row versions and columns untouched.
        init_db(&db).await.unwrap();
        assert_eq!((rows(&db).await, xmins(&db).await, all_columns(&db).await), before);
        assert_eq!(before.0, vec![(59, 1.0, 3.0, 0.5, 2.0, 4.0, 1.0, 8.0, 2.0)]);
        assert!(!relation_exists(&db, "cvd_schema_migrations").await);
    })
    .await;
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn previously_upgraded_database_starts_and_keeps_its_marker() {
    with_private_schema(|_, _, db| async move {
        for sql in [LEGACY_BARS_DDL, NULLABLE_COLUMNS_DDL, TIGHTEN_COLUMNS_DDL, OLD_MARKER_DDL, CURRENT_ROW] {
            execute(&db, sql).await;
        }
        execute(&db, "INSERT INTO cvd_schema_migrations (name) VALUES ('bars_legacy_backfill_v1')").await;
        let before = (raw_rows(&db).await, all_columns(&db).await, markers(&db).await);
        assert_eq!(before.2.len(), 1);

        init_db(&db).await.unwrap();
        assert_eq!((raw_rows(&db).await, all_columns(&db).await, markers(&db).await), before);
        assert!(relation_exists(&db, "idx_bars_query").await);
    })
    .await;
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn incompatible_schemas_are_refused_and_left_untouched() {
    const OLD_ROW: &str = r#"
        INSERT INTO bars (exchange, market, symbol, tf, time, price_close, delta_usdt, cvd_usdt, trades)
        VALUES ('binance','spot','BTC','1m',59, 100, 5, 5, 3)
    "#;
    let current = [LEGACY_BARS_DDL, NULLABLE_COLUMNS_DDL, TIGHTEN_COLUMNS_DDL, CURRENT_ROW];
    let changed = |ddl: &[&'static str]| [current.as_slice(), ddl].concat();
    let cases = [
        (vec![LEGACY_BARS_DDL, OLD_ROW], "missing column price_open"),
        (vec![LEGACY_BARS_DDL, NULLABLE_COLUMNS_DDL, OLD_ROW], "column price_open is nullable"),
        // The old marker is not proof of a usable schema.
        (
            vec![
                LEGACY_BARS_DDL,
                NULLABLE_COLUMNS_DDL,
                OLD_ROW,
                OLD_MARKER_DDL,
                "INSERT INTO cvd_schema_migrations (name) VALUES ('bars_legacy_backfill_v1')",
            ],
            "column price_open is nullable",
        ),
        (
            changed(&["ALTER TABLE bars ALTER COLUMN price_open TYPE REAL"]),
            "column price_open is real, expected double precision",
        ),
        (changed(&["ALTER TABLE bars DROP CONSTRAINT bars_pkey"]), "primary key is ()"),
        // ON CONFLICT cannot use a deferrable key, even INITIALLY IMMEDIATE.
        (
            changed(&["ALTER TABLE bars DROP CONSTRAINT bars_pkey,
                ADD PRIMARY KEY (exchange, market, symbol, tf, time) DEFERRABLE"]),
            "valid, non-deferrable primary key is ()",
        ),
        // A partitioned parent's key stays invalid until every partition's index is attached.
        (
            changed(&[
                "ALTER TABLE bars RENAME TO bars_part",
                "CREATE TABLE bars (LIKE bars_part INCLUDING DEFAULTS) PARTITION BY LIST (exchange)",
                "ALTER TABLE bars ATTACH PARTITION bars_part FOR VALUES IN ('binance')",
                "ALTER TABLE ONLY bars ADD PRIMARY KEY (exchange, market, symbol, tf, time)",
            ]),
            "valid, non-deferrable primary key is ()",
        ),
        // INCLUDE columns are not part of the key.
        (
            changed(&["ALTER TABLE bars DROP CONSTRAINT bars_pkey,
                ADD PRIMARY KEY (exchange, market, symbol, tf) INCLUDE (time)"]),
            "primary key is (exchange, market, symbol, tf), expected",
        ),
        (
            changed(&["ALTER TABLE bars DROP COLUMN cvd_usdt,
                ADD COLUMN cvd_usdt DOUBLE PRECISION NOT NULL GENERATED ALWAYS AS (delta_usdt) STORED"]),
            "column cvd_usdt is generated",
        ),
        (
            changed(&["ALTER TABLE bars ALTER COLUMN trades ADD GENERATED ALWAYS AS IDENTITY"]),
            "column trades is generated",
        ),
        (
            changed(&[
                "ALTER TABLE bars ADD COLUMN note TEXT NOT NULL DEFAULT ''",
                "ALTER TABLE bars ALTER COLUMN note DROP DEFAULT",
            ]),
            "extra column note is NOT NULL without a default",
        ),
        // The NOT NULL can also come from the column's domain.
        (
            changed(&[
                "CREATE DOMAIN note_text AS TEXT",
                "ALTER TABLE bars ADD COLUMN note note_text DEFAULT ''",
                "ALTER TABLE bars ALTER COLUMN note DROP DEFAULT",
                "ALTER DOMAIN note_text SET NOT NULL",
            ]),
            "extra column note is NOT NULL without a default",
        ),
    ];
    for (setup, problem) in cases {
        with_private_schema(|_, _, db| async move {
            for sql in setup {
                execute(&db, sql).await;
            }
            let marked = relation_exists(&db, "cvd_schema_migrations").await;
            let before = (raw_rows(&db).await, all_columns(&db).await);
            assert_eq!(before.0.len(), 1);

            // A retry is refused the same way: the first failure left nothing behind.
            for _ in 0..2 {
                let error = init_db(&db).await.unwrap_err().to_string();
                assert!(error.starts_with("incompatible bars table"), "{error}");
                assert!(error.contains(problem), "{problem}: {error}");
            }
            assert_eq!((raw_rows(&db).await, all_columns(&db).await), before, "{problem}");
            assert!(!relation_exists(&db, "idx_bars_query").await, "{problem}");
            assert_eq!(relation_exists(&db, "cvd_schema_migrations").await, marked, "{problem}");
        })
        .await;
    }
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn writable_variants_of_the_current_schema_start_and_accept_upserts() {
    with_private_schema(|_, _, db| async move {
        for sql in [
            LEGACY_BARS_DDL,
            NULLABLE_COLUMNS_DDL,
            TIGHTEN_COLUMNS_DDL,
            "CREATE DOMAIN tag_text AS TEXT DEFAULT 'none'",
            "ALTER TABLE bars DROP CONSTRAINT bars_pkey,
                ADD PRIMARY KEY (exchange, market, symbol, tf, time) INCLUDE (price_close),
                ALTER COLUMN trades ADD GENERATED BY DEFAULT AS IDENTITY,
                ADD COLUMN note TEXT,
                ADD COLUMN origin TEXT NOT NULL DEFAULT 'live',
                ADD COLUMN tag tag_text NOT NULL,
                ADD COLUMN id BIGINT GENERATED ALWAYS AS IDENTITY,
                ADD COLUMN spread DOUBLE PRECISION NOT NULL GENERATED ALWAYS AS (price_high - price_low) STORED",
            CURRENT_ROW,
        ] {
            execute(&db, sql).await;
        }
        let before = (raw_rows(&db).await, all_columns(&db).await);
        init_db(&db).await.unwrap();
        assert_eq!((raw_rows(&db).await, all_columns(&db).await), before);

        let conflict = "ON CONFLICT (exchange, market, symbol, tf, time) DO UPDATE SET trades = excluded.trades + 1";
        execute(&db, &format!("{CURRENT_ROW} {conflict}")).await;
        let trades: Vec<i64> = sqlx::query_scalar("SELECT trades FROM bars").fetch_all(&db).await.unwrap();
        assert_eq!(trades, [8]);
    })
    .await;
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn concurrent_startups_on_empty_and_current_schemas_all_succeed() {
    with_private_schema(|url, schema, db| async move {
        let others: Vec<PgPool> = futures::future::join_all((0..4).map(|_| connect_in(&url, &schema))).await;
        for result in futures::future::join_all(others.iter().map(init_db)).await {
            result.unwrap();
        }
        assert_final_columns(&owned_columns(&db).await);
        assert!(relation_exists(&db, "idx_bars_query").await);

        execute(
            &db,
            "INSERT INTO bars (exchange, market, symbol, tf, time, price_open, price_high, price_low, price_close,
                delta_usdt, cvd_usdt, trades)
             SELECT 'binance','spot','BTC','1m', g*60+59, 7, 7, 7, 7, 1, g, 1 FROM generate_series(0, 999) g",
        )
        .await;
        let before = raw_rows(&db).await;
        assert_eq!(before.len(), 1000);
        for result in futures::future::join_all(others.iter().map(init_db)).await {
            result.unwrap();
        }
        assert_eq!(raw_rows(&db).await, before, "startup must not rewrite rows");
        for p in others {
            p.close().await;
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "opt-in: requires TEST_DATABASE_URL (disposable test DB; unique private schema)"]
async fn startup_waits_for_the_lock_and_recovers_from_an_aborted_startup() {
    with_private_schema(|url, schema, db| async move {
        let mut aborted = db.begin().await.unwrap();
        sqlx::query(INIT_DB_LOCK_SQL).execute(&mut *aborted).await.unwrap();

        // Only the advisory lock is held, so only that lock can block this startup.
        let other = connect_in(&url, &schema).await;
        let startup = init_db(&other);
        tokio::pin!(startup);
        assert!(tokio::time::timeout(std::time::Duration::from_millis(500), &mut startup).await.is_err());
        assert!(!relation_exists(&db, "bars").await);

        // The lock holder dies halfway through its DDL.
        sqlx::query(LEGACY_BARS_DDL).execute(&mut *aborted).await.unwrap();
        aborted.rollback().await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(30), startup).await.expect("lock released").unwrap();
        assert_final_columns(&owned_columns(&db).await);
        assert!(relation_exists(&db, "idx_bars_query").await);
        other.close().await;
    })
    .await;
}

#[test]
fn bars_schema_check_reports_every_problem() {
    let column = |name: &str, data_type: &str| BarsColumn {
        name: name.into(),
        data_type: data_type.into(),
        not_null: true,
        writable: true,
        has_default: false,
    };
    let columns: Vec<BarsColumn> = BARS_COLUMNS.iter().map(|(name, data_type)| column(name, data_type)).collect();
    let key: Vec<String> = BARS_PRIMARY_KEY.iter().map(|name| name.to_string()).collect();
    check_bars_schema(&columns, &key).unwrap();

    // Column order and extra columns that inserts can omit do not matter: queries name their columns.
    let mut reordered = columns.clone();
    reordered.reverse();
    reordered.push(BarsColumn { not_null: false, ..column("note", "text") });
    reordered.push(BarsColumn { has_default: true, ..column("origin", "text") });
    reordered.push(BarsColumn { writable: false, has_default: true, ..column("id", "bigint") });
    check_bars_schema(&reordered, &key).unwrap();

    let mut broken = columns;
    broken.retain(|column| column.name != "price_open");
    for column in &mut broken {
        match column.name.as_str() {
            "price_high" => column.not_null = false,
            "time" => column.data_type = "integer".into(),
            "trades" => column.writable = false,
            _ => {}
        }
    }
    broken.push(column("note", "text"));
    let error = check_bars_schema(&broken, &key[..4]).unwrap_err().to_string();
    for problem in [
        "missing column price_open",
        "column price_high is nullable",
        "column time is integer, expected bigint",
        "column trades is generated",
        "extra column note is NOT NULL without a default",
        "primary key is (exchange, market, symbol, tf), expected (exchange, market, symbol, tf, time)",
        "No data was changed",
    ] {
        assert!(error.contains(problem), "{problem}: {error}");
    }
}

#[test]
fn init_db_lock_is_transaction_scoped() {
    assert!(INIT_DB_LOCK_SQL.contains("pg_advisory_xact_lock"));
}
