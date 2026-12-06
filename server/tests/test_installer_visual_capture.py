"""Behavioral tests for scripts/installer-visual-capture.ps1 window event capture."""
import os
from pathlib import Path
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = Path(__file__).parent / "fixtures" / "installer-visual-capture.ps1"
VISUAL_SCRIPT = ROOT / "scripts" / "installer-visual-capture.ps1"
pytestmark = pytest.mark.skipif(os.name != "nt", reason="Windows WinEventHook semantics")


@pytest.mark.parametrize(
    ("mode", "expected_proof"),
    [
        ("immediate-download", "VISUAL_PROOF=immediate-download-recorded"),
        ("unrelated-pid", "VISUAL_PROOF=unrelated-pid-filtered"),
        ("launch-failure", "VISUAL_PROOF=launch-failure-cleaned-up"),
    ],
)
def test_installer_visual_capture_arms_events_before_launch(tmp_path, mode, expected_proof):
    result = subprocess.run(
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
    assert result.returncode == 0, result.stdout + result.stderr
    assert expected_proof in result.stdout
