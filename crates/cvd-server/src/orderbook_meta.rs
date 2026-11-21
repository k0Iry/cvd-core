//! Official instrument price increment (tick size) for live book sources.
//!
//! One bounded refresh task per subscribed [`BookKey`] (owned by the hub entry,
//! aborted with the last subscriber) reads the venue's instrument metadata via
//! the [`BookFeed`] adapter, identifies the EXACT native instrument and
//! publishes a [`TickState`] on a per-key `watch` channel. Book frames only
//! read the latest state; no request is ever made per frame. Metadata never
//! affects book synchronization or live status.
//!
//! Sources (exact native identity, decimal string, never guessed/observed):
//! - Binance spot / spot_usdc: `api/v3/exchangeInfo?symbol=` PRICE_FILTER.tickSize
//! - Binance usdm / usdm_usdc: `fapi/v1/exchangeInfo` PRICE_FILTER.tickSize
//! - Binance coinm: `dapi/v1/exchangeInfo` PRICE_FILTER.tickSize
//! - Coinbase Exchange spot: `products/<id>` quote_increment
//! - Coinbase DRB usdc perp: `public/get_instrument` tick_size; a non-empty
//!   (or absent) `tick_size_steps` means a non-uniform grid => unavailable.
//!
//! Cache: a hub-wide per-key last-success record bounds REST under demand
//! churn (a fresh record younger than [`META_REFRESH`] is reused for the SAME
//! key only). Transport failures keep a value until [`META_MAX_AGE`] after
//! its fetch, then drop it; malformed/missing/non-uniform answers drop it
//! immediately (never resurrected from an older record).
use anyhow::{bail, Result};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::watch;
use tokio::time::{Duration, Instant};

use super::{BookFeed, BookKey, Venue};
use crate::types::Market;

pub const META_REFRESH: Duration = Duration::from_secs(600);
pub const META_MAX_AGE: Duration = Duration::from_secs(1800);
pub const META_TIMEOUT: Duration = Duration::from_secs(10);
pub const META_RETRY: Duration = Duration::from_secs(30);
pub const META_MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TickState {
    Loading,
    Available(String),
    Unavailable,
}

impl TickState {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Loading => "loading",
            Self::Available(_) => "available",
            Self::Unavailable => "unavailable",
        }
    }
    pub fn tick(&self) -> Option<&str> {
        match self {
            Self::Available(t) => Some(t),
            _ => None,
        }
    }
}

/// Per-key last successful fetch (hub-wide, keyed exactly).
pub type MetaCache = Arc<Mutex<HashMap<BookKey, (Instant, String)>>>;

/// Canonical exact decimal: trims trailing fractional zeros ("0.01000000" ->
/// "0.01", "1.00" -> "1"); rejects anything not a positive plain decimal.
pub fn canonical_tick(s: &str) -> Option<String> {
    let t = match s.split_once('.') {
        Some((i, f)) => {
            let f = f.trim_end_matches('0');
            if f.is_empty() {
                i.to_string()
            } else {
                format!("{i}.{f}")
            }
        }
        None => s.to_string(),
    };
    (s.split_once('.').is_none_or(|(_, f)| !f.is_empty()) && cvd_indicator_sdk::book::valid_tick_size(&t)).then_some(t)
}

/// Production metadata URL for a key's native instrument.
pub fn meta_url(key: BookKey, native: &str) -> String {
    match key.venue() {
        Venue::Drb => format!("https://drb.coinbase.com/api/v2/public/get_instrument?instrument_name={native}"),
        Venue::Coinbase => format!("https://api.exchange.coinbase.com/products/{native}"),
        Venue::Spot => format!("https://api.binance.com/api/v3/exchangeInfo?symbol={}", native.to_ascii_uppercase()),
        Venue::Futures if key.market == Market::Coinm => "https://dapi.binance.com/dapi/v1/exchangeInfo".into(),
        Venue::Futures => "https://fapi.binance.com/fapi/v1/exchangeInfo".into(),
    }
}

/// Exact tick for `native` from a venue metadata body; `Err` = unavailable.
pub fn parse_tick(key: BookKey, native: &str, body: &str) -> Result<String> {
    let v: serde_json::Value = serde_json::from_str(body)?;
    let raw = match key.venue() {
        Venue::Spot | Venue::Futures => {
            let syms = v["symbols"].as_array().ok_or_else(|| anyhow::anyhow!("no symbols"))?;
            let mut hit = syms.iter().filter(|s| s["symbol"].as_str() == Some(native));
            let (Some(s), None) = (hit.next(), hit.next()) else { bail!("native instrument not exactly once") };
            let filters = s["filters"].as_array().ok_or_else(|| anyhow::anyhow!("no filters"))?;
            let mut pf = filters.iter().filter(|f| f["filterType"].as_str() == Some("PRICE_FILTER"));
            let (Some(f), None) = (pf.next(), pf.next()) else { bail!("PRICE_FILTER not exactly once") };
            f["tickSize"].as_str().ok_or_else(|| anyhow::anyhow!("tickSize not a string"))?.to_string()
        }
        Venue::Coinbase => {
            if v["id"].as_str() != Some(native) {
                bail!("product id mismatch");
            }
            v["quote_increment"].as_str().ok_or_else(|| anyhow::anyhow!("quote_increment not a string"))?.to_string()
        }
        Venue::Drb => {
            let r = &v["result"];
            if v["jsonrpc"].as_str() != Some("2.0") || r["instrument_name"].as_str() != Some(native) {
                bail!("instrument mismatch");
            }
            // Uniform grid only: steps must be present and empty.
            if r["tick_size_steps"].as_array().is_none_or(|a| !a.is_empty()) {
                bail!("non-uniform or unknown tick_size_steps");
            }
            // The number is taken as its RAW JSON lexeme (never through f64),
            // so a valid decimal keeps its exact digits/width; exponent and
            // other non-plain forms fail `canonical_tick` => unavailable.
            #[derive(serde::Deserialize)]
            struct Raw<'a> {
                #[serde(borrow)]
                result: RawRes<'a>,
            }
            #[derive(serde::Deserialize)]
            struct RawRes<'a> {
                #[serde(borrow)]
                tick_size: Option<&'a serde_json::value::RawValue>,
            }
            let raw: Raw = serde_json::from_str(body)?;
            let Some(t) = raw.result.tick_size else { bail!("tick_size missing") };
            match &r["tick_size"] {
                serde_json::Value::Number(_) => t.get().to_string(),
                serde_json::Value::String(s) => s.clone(),
                _ => bail!("tick_size missing"),
            }
        }
    };
    canonical_tick(&raw).ok_or_else(|| anyhow::anyhow!("tick not an exact positive decimal"))
}

/// Refresh loop for ONE key (aborted with the subscription).
pub async fn run_meta(
    feed: Arc<dyn BookFeed>,
    key: BookKey,
    native: &'static str,
    tx: watch::Sender<TickState>,
    cache: MetaCache,
) {
    let cached = || cache.lock().unwrap_or_else(|p| p.into_inner()).get(&key).cloned();
    loop {
        let prior = cached();
        if let Some((at, t)) = prior.as_ref().filter(|(at, _)| at.elapsed() < META_REFRESH) {
            tx.send_replace(TickState::Available(t.clone()));
            tokio::time::sleep_until(*at + META_REFRESH).await;
            continue;
        }
        let wait = match tokio::time::timeout(META_TIMEOUT, feed.instrument(key, native)).await {
            Ok(Ok(body)) => match parse_tick(key, native, &body) {
                Ok(t) => {
                    cache.lock().unwrap_or_else(|p| p.into_inner()).insert(key, (Instant::now(), t.clone()));
                    tx.send_replace(TickState::Available(t));
                    META_REFRESH
                }
                Err(_) => {
                    cache.lock().unwrap_or_else(|p| p.into_inner()).remove(&key);
                    tx.send_replace(TickState::Unavailable);
                    META_RETRY.max(META_REFRESH / 4)
                }
            },
            // Transport failure / timeout: keep a value only within max age.
            _ => {
                match prior.filter(|(at, _)| at.elapsed() < META_MAX_AGE) {
                    Some((_, t)) => tx.send_replace(TickState::Available(t)),
                    None => {
                        cache.lock().unwrap_or_else(|p| p.into_inner()).remove(&key);
                        tx.send_replace(TickState::Unavailable)
                    }
                };
                META_RETRY
            }
        };
        tokio::time::sleep(wait).await;
    }
}

#[cfg(test)]
#[path = "orderbook_meta_tests.rs"]
mod tests;
