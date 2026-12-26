#!/usr/bin/env python3
"""Fail when the coordinator's lock file resolves a crate to a version the main
workspace does not use.

The coordinator is its own workspace with its own Cargo.lock, and it shares the
SDK, serde and serde_json with the host and the server. Built from different
versions, the two sides could read or write the same JSON differently, and
nothing would say so. Every registry crate the coordinator locks must therefore
be locked at the same version in the main workspace.

To fix a difference, in crates/browser-coordinator:
    cargo update -p <crate> --precise <version in the main Cargo.lock>
or update the main workspace to match, then regenerate the licence notices
(scripts/third-party-licenses.py).
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
PACKAGE = re.compile(r'\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"\n(source = "[^"]+"\n)?')


def locked(path):
    """Registry crates of a lock file: name -> set of versions."""
    crates = {}
    for name, version, source in PACKAGE.findall(path.read_text()):
        if source:
            crates.setdefault(name, set()).add(version)
    return crates


def main():
    main_lock = locked(ROOT / "Cargo.lock")
    coordinator = locked(ROOT / "crates/browser-coordinator/Cargo.lock")
    if not coordinator:
        sys.exit("check-lock-versions: no registry crates found in the coordinator's Cargo.lock")
    differing = []
    for name in sorted(coordinator):
        other = main_lock.get(name)
        if other is None:
            differing.append(f"  {name} {sorted(coordinator[name])}: not in the main workspace at all")
        elif not coordinator[name] <= other:
            differing.append(f"  {name}: coordinator {sorted(coordinator[name])}, main workspace {sorted(other)}")
    if differing:
        print("check-lock-versions: the coordinator locks versions the main workspace does not use:")
        print("\n".join(differing))
        print(__doc__.split("To fix", 1)[1].join(["To fix", ""]).rstrip())
        sys.exit(1)
    print(f"check-lock-versions: {len(coordinator)} shared crates, same versions in both lock files")


if __name__ == "__main__":
    main()
