from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from scripts.check_file_sizes import BASELINE_PATH, main


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    # Hosted Windows runners report TEMP as an 8.3 short path.
    root = Path(os.path.realpath(tmp_path))
    subprocess.run(["git", "init", "--quiet"], cwd=root, check=True)
    (root / "scripts").mkdir()
    write_baseline(root, {})
    return root


def write(root: Path, name: str, lines: int, *, newline: str = "\n") -> Path:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(f"x{newline}".encode() * lines)
    return path


def write_baseline(root: Path, caps: dict[str, int]) -> None:
    (root / BASELINE_PATH).write_text(json.dumps(caps), encoding="utf-8")


def read_baseline(root: Path) -> dict[str, int]:
    return json.loads((root / BASELINE_PATH).read_text(encoding="utf-8"))


@pytest.mark.parametrize(
    ("name", "cap"),
    [
        ("app/src/main/index.ts", 800),
        ("app/src/renderer/View.svelte", 800),
        ("app/src/main/native/helper.cs", 800),
        ("server/src/engine.py", 800),
        ("scripts/release.ps1", 800),
        ("scripts/sim_acceptance/replay.py", 800),
        ("app/tests/clipboard.test.ts", 1200),
        ("app/tests/fixtures/controls-fixture.ts", 1200),
        ("server/tests/test_engine.py", 1200),
        ("scripts/sim_acceptance/test_replay.py", 1200),
        ("scripts/hooks/guard.test.mjs", 1200),
    ],
)
def test_new_file_may_reach_its_cap_but_not_pass_it(
    repo: Path, capsys: pytest.CaptureFixture[str], name: str, cap: int
) -> None:
    write(repo, name, cap)
    assert main([], root=repo) == 0

    write(repo, name, cap + 1)
    assert main([], root=repo) == 1

    error = capsys.readouterr().err
    assert f"{name}: {cap + 1} lines, cap {cap}" in error
    assert "Split the file" in error


@pytest.mark.parametrize(
    "name",
    [
        "app/src/vendor/library.js",
        "app/src/shared/generated/schema.ts",
        "scripts/sim_acceptance/fixtures/corpus.py",
        "server/src/uv.lock",
        "scripts/file-list.json",
        "scripts/AGENTS.md",
        "app/build/installer.nsh",
        "docs/protocol.py",
    ],
)
def test_files_outside_the_ratchet_are_not_counted(repo: Path, name: str) -> None:
    write(repo, name, 5000)

    assert main([], root=repo) == 0


def test_ignored_files_are_not_counted(repo: Path) -> None:
    (repo / ".gitignore").write_text("local/\n", encoding="utf-8")
    write(repo, "scripts/local/scratch.py", 5000)

    assert main([], root=repo) == 0


def test_crlf_and_unterminated_last_lines_count_once(repo: Path) -> None:
    path = write(repo, "server/src/engine.py", 800, newline="\r\n")
    assert main([], root=repo) == 0

    path.write_bytes(path.read_bytes() + b"x")
    assert main([], root=repo) == 1


@pytest.mark.parametrize(("lines", "status"), [(900, 0), (850, 0), (700, 0), (901, 1)])
def test_baselined_file_may_stay_or_shrink_but_not_grow(
    repo: Path, lines: int, status: int
) -> None:
    write_baseline(repo, {"server/src/engine.py": 900})
    write(repo, "server/src/engine.py", lines)

    assert main([], root=repo) == status
    assert read_baseline(repo) == {"server/src/engine.py": 900}


def test_shrunk_file_reports_how_to_lower_its_cap(
    repo: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    write_baseline(repo, {"server/src/engine.py": 900})
    write(repo, "server/src/engine.py", 850)

    assert main([], root=repo) == 0
    assert "python scripts/check_file_sizes.py --update" in capsys.readouterr().out


def test_update_lowers_caps_and_drops_entries_no_longer_needed(repo: Path) -> None:
    write_baseline(
        repo,
        {
            "server/src/shrunk.py": 900,
            "server/src/small.py": 900,
            "server/src/deleted.py": 900,
            "server/tests/test_small.py": 1300,
        },
    )
    write(repo, "server/src/shrunk.py", 850)
    write(repo, "server/src/small.py", 800)
    write(repo, "server/tests/test_small.py", 1200)

    assert main(["--update"], root=repo) == 0
    assert read_baseline(repo) == {"server/src/shrunk.py": 850}


def test_update_never_raises_a_cap_or_adds_a_file(repo: Path) -> None:
    write_baseline(repo, {"server/src/grown.py": 900})
    write(repo, "server/src/grown.py", 950)
    write(repo, "server/src/new.py", 801)

    assert main(["--update"], root=repo) == 1
    assert read_baseline(repo) == {"server/src/grown.py": 900}


@pytest.mark.parametrize(
    "content", [None, "not json", "[]", '{"server/src/engine.py": "900"}']
)
def test_unreadable_baseline_fails(repo: Path, content: str | None) -> None:
    if content is None:
        (repo / BASELINE_PATH).unlink()
    else:
        (repo / BASELINE_PATH).write_text(content, encoding="utf-8")

    assert main([], root=repo) == 1


def test_committed_tree_satisfies_the_committed_baseline() -> None:
    assert main([]) == 0
