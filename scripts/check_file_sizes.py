#!/usr/bin/env python3
"""Cap source file length. Files already over a cap may only shrink."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]
BASELINE_PATH = "scripts/file-size-baseline.json"
PRODUCTION_CAP = 800
TEST_CAP = 1200

PRODUCTION_ROOTS = ("app/src/", "server/src/", "scripts/")
TEST_ROOTS = ("app/tests/", "server/tests/")
SKIPPED_PRODUCTION_DIRS = {"fixtures", "vendor", "generated"}
SOURCE_SUFFIXES = {
    ".cjs",
    ".cs",
    ".css",
    ".html",
    ".js",
    ".jsx",
    ".mjs",
    ".nsh",
    ".ps1",
    ".psm1",
    ".py",
    ".svelte",
    ".ts",
    ".tsx",
}


def default_cap(name: str) -> int | None:
    """Return the cap for a repo-relative path, or None if it is not checked."""

    path = PurePosixPath(name)
    if path.suffix.lower() not in SOURCE_SUFFIXES:
        return None
    if name.startswith(TEST_ROOTS):
        return TEST_CAP
    if not name.startswith(PRODUCTION_ROOTS):
        return None
    if ".test." in path.name or (
        name.startswith("scripts/")
        and path.name.startswith("test_")
        and path.suffix == ".py"
    ):
        return TEST_CAP
    if SKIPPED_PRODUCTION_DIRS.intersection(path.parts[:-1]):
        return None
    return PRODUCTION_CAP


def count_lines(path: Path) -> int:
    content = path.read_bytes()
    return content.count(b"\n") + bool(content and not content.endswith(b"\n"))


def measure(root: Path) -> dict[str, int]:
    """Count lines in every checked file that Git tracks or would add."""

    listed = subprocess.run(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        cwd=root,
        check=True,
        capture_output=True,
    ).stdout.decode("utf-8")
    return {
        name: count_lines(root / name)
        for name in sorted(filter(None, listed.split("\0")))
        if default_cap(name) is not None and (root / name).is_file()
    }


def read_baseline(path: Path) -> dict[str, int]:
    caps = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(caps, dict) or not all(type(cap) is int for cap in caps.values()):
        raise ValueError("expected an object that maps paths to line counts")
    return caps


def lowered_baseline(
    caps: dict[str, int], sizes: dict[str, int]
) -> dict[str, int]:
    """Lower or drop entries to match the tree. Never raise or add one."""

    return {
        name: min(cap, sizes[name])
        for name, cap in sorted(caps.items())
        if name in sizes and sizes[name] > default_cap(name)
    }


def main(argv: list[str] | None = None, *, root: Path = ROOT) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--update",
        action="store_true",
        help="lower baseline caps to match files that shrank",
    )
    args = parser.parse_args(argv)

    try:
        caps = read_baseline(root / BASELINE_PATH)
    except (OSError, ValueError) as error:
        print(f"Cannot read {BASELINE_PATH}: {error}", file=sys.stderr)
        return 1

    sizes = measure(root)
    lowered = lowered_baseline(caps, sizes)
    if args.update:
        (root / BASELINE_PATH).write_text(
            json.dumps(lowered, indent=2) + "\n", encoding="utf-8", newline="\n"
        )
    elif lowered != caps:
        print(
            f"{BASELINE_PATH} has caps that can be lowered. "
            "Run: python scripts/check_file_sizes.py --update"
        )

    failures = [
        (name, lines, caps.get(name, default_cap(name)))
        for name, lines in sizes.items()
        if lines > caps.get(name, default_cap(name))
    ]
    if not failures:
        print(f"File size check passed: {len(sizes)} files.")
        return 0

    print("File size check failed:", file=sys.stderr)
    for name, lines, cap in failures:
        print(f"  {name}: {lines} lines, cap {cap}", file=sys.stderr)
    print(
        "Split the file or remove lines until it fits. Caps in "
        f"{BASELINE_PATH} only go down; if you moved a listed file, rename its entry.",
        file=sys.stderr,
    )
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
