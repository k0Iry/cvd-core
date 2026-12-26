//! Numbers the page and the coordinator must agree on. The page is JavaScript
//! and cannot import them, so its copies are held to the Rust ones here.

use cvd_indicator_sdk::live_window::{LIVE_REPLACE_DEPTH, LIVE_REPLACE_SLACK};

fn page_source() -> String {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../static/js/app.js");
    std::fs::read_to_string(path).unwrap_or_else(|e| panic!("{path}: {e}"))
}

/// The value of `const NAME = <integer>` in the page, which must occur once.
fn page_constant(source: &str, name: &str) -> usize {
    let declaration = format!("const {name} = ");
    let mut found = source.lines().filter_map(|line| line.strip_prefix(declaration.as_str()));
    let value = found.next().unwrap_or_else(|| panic!("app.js does not declare `{declaration}<integer>`"));
    assert!(found.next().is_none(), "app.js declares {name} more than once");
    value.trim().parse().unwrap_or_else(|_| panic!("app.js {name} is `{value}`, not an integer"))
}

#[test]
fn the_page_patches_in_place_exactly_as_deep_as_every_live_window_reaches() {
    // Deeper, and the page would patch a correction that a live session with no
    // context cannot replace, and that the coordinator's per-token snapshot
    // (sched.rs `SNAP`, this same constant) does not cover. Shallower only
    // costs recomputation, but the two are meant to be one number.
    assert_eq!(page_constant(&page_source(), "LIVE_REPLACE_DEPTH"), LIVE_REPLACE_DEPTH);
    assert_eq!(LIVE_REPLACE_DEPTH, 1 + LIVE_REPLACE_SLACK);
}

#[test]
fn a_changed_or_missing_page_constant_is_noticed() {
    assert_eq!(page_constant("const A = 1\nconst LIVE_REPLACE_DEPTH = 65\n", "LIVE_REPLACE_DEPTH"), 65);
    for broken in ["", "const LIVE_REPLACE_DEPTH = 1 + 64\n", "const LIVE_REPLACE_DEPTH = 65\nconst LIVE_REPLACE_DEPTH = 65\n"] {
        let source = broken.to_string();
        assert!(std::panic::catch_unwind(|| page_constant(&source, "LIVE_REPLACE_DEPTH")).is_err(), "{broken:?}");
    }
}
