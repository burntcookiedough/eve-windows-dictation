"""Behavioral tests for scripts/installer-visual-capture.ps1 window event capture."""
from collections.abc import Mapping
import os
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = Path(__file__).parent / "fixtures" / "installer-visual-capture.ps1"
VISUAL_SCRIPT = ROOT / "scripts" / "installer-visual-capture.ps1"


def is_hosted_windows_ci(
    os_name: str | None = None,
    env: Mapping[str, str] | None = None,
) -> bool:
    """Return True only on a disposable GitHub-hosted Windows CI runner."""
    current_os = os.name if os_name is None else os_name
    current_env = os.environ if env is None else env
    return (
        current_os == "nt"
        and current_env.get("GITHUB_ACTIONS") == "true"
        and current_env.get("RUNNER_ENVIRONMENT") == "github-hosted"
    )


pytestmark = pytest.mark.skipif(os.name != "nt", reason="Windows PowerShell visual capture harness")


def _run_fixture(tmp_path: Path, mode: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            "pwsh",
            "-NoProfile",
            "-File",
            str(FIXTURE),
            "-VisualScript",
            str(VISUAL_SCRIPT),
            "-Root",
            str(tmp_path),
            "-Mode",
            mode,
        ],
        capture_output=True,
        text=True,
        timeout=35,
    )


@pytest.mark.skipif(
    not is_hosted_windows_ci(),
    reason="Native Win32/WinEventHook desktop tests run only on hosted Windows CI",
)
@pytest.mark.parametrize(
    ("mode", "expected_proof"),
    [
        ("immediate-download", "VISUAL_PROOF=immediate-download-recorded"),
        ("unrelated-pid", "VISUAL_PROOF=unrelated-pid-filtered"),
        ("launch-failure", "VISUAL_PROOF=launch-failure-cleaned-up"),
    ],
)
def test_installer_visual_capture_arms_events_before_launch(tmp_path, mode, expected_proof):
    result = _run_fixture(tmp_path, mode)
    assert result.returncode == 0, result.stdout + result.stderr
    assert expected_proof in result.stdout


@pytest.mark.parametrize(
    ("mode", "expected_proof"),
    [
        ("readiness-timeout-cleanup", "VISUAL_PROOF=readiness-timeout-cleanup"),
        ("readiness-invalid-json-cleanup", "VISUAL_PROOF=readiness-invalid-json-cleanup"),
        ("readiness-incomplete-rejected", "VISUAL_PROOF=readiness-incomplete-rejected"),
        ("readiness-atomic-handoff", "VISUAL_PROOF=readiness-atomic-handoff"),
    ],
)
def test_ready_child_handoff_and_cleanup_without_desktop(tmp_path, mode, expected_proof):
    result = _run_fixture(tmp_path, mode)
    assert result.returncode == 0, result.stdout + result.stderr
    assert expected_proof in result.stdout


def test_hosted_windows_ci_gate_rejects_local_and_self_hosted_runs():
    assert not is_hosted_windows_ci("nt", {})
    assert not is_hosted_windows_ci("nt", {"GITHUB_ACTIONS": "true"})
    assert not is_hosted_windows_ci("nt", {"GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "self-hosted"})
    assert not is_hosted_windows_ci("posix", {"GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "github-hosted"})
    assert is_hosted_windows_ci("nt", {"GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "github-hosted"})

    env = {
        k: v
        for k, v in os.environ.items()
        if k not in ("GITHUB_ACTIONS", "RUNNER_ENVIRONMENT")
    }
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            str(Path(__file__)),
            "-k",
            "test_installer_visual_capture_arms_events_before_launch",
            "-rs",
        ],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "3 skipped" in result.stdout
