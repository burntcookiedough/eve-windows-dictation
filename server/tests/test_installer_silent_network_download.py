"""Behavioral checks for hosted silent nsis-web HTTP download and failure handling."""
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import urllib.error
import urllib.request

import pytest

ROOT = Path(__file__).resolve().parents[2]
LIFECYCLE_SCRIPT = ROOT / "scripts/installer-lifecycle-ci.ps1"
pytestmark = pytest.mark.skipif(os.name != "nt", reason="Windows silent-download harness")

FUNCTIONS = [
    "Assert-PathWithin",
    "Get-UninstallKeyPath",
    "Get-MachineUninstallKeyPath",
    "Assert-RegistryState",
    "Get-SilentDownloadServerScript",
    "Start-SilentDownloadServer",
    "Stop-SilentDownloadServer",
    "Assert-SilentDownloadServerOutcome",
    "Assert-NoInstallLeftBehind",
    "Invoke-SilentNetworkDownloadAttempt",
]


def ps_literal(value) -> str:
    return "'" + str(value).replace("'", "''") + "'"


def extract_and_run_ps(body: str, timeout: int = 30) -> subprocess.CompletedProcess[str]:
    names_array = ",".join(ps_literal(name) for name in FUNCTIONS)
    loader = f"""
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile({ps_literal(LIFECYCLE_SCRIPT)}, [ref]$tokens, [ref]$errors)
if ($errors.Count) {{ throw 'Lifecycle script failed to parse.' }}
$wanted = @({names_array})
$defs = $ast.FindAll({{ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -in $wanted }}, $false)
if ($defs.Count -ne $wanted.Count) {{ throw "Expected $($wanted.Count) functions, found $($defs.Count)." }}
foreach ($def in $defs) {{ Invoke-Expression $def.Extent.Text }}
$script:ProductGuid = '0204d005-75b3-5b31-b1f6-ef2831e2b204'
$script:SilentDownloadServer = $null
"""
    return subprocess.run(
        ["pwsh", "-NoProfile", "-Command", loader + "\n" + body],
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def make_synthetic_installer(
    tmp_path: Path,
    url: str,
    exit_code: int,
    *,
    fetch: bool = True,
    write_file_rel: str | None = None,
) -> Path:
    stub_dir = tmp_path / "stub"
    stub_dir.mkdir(parents=True, exist_ok=True)
    client_py = tmp_path / "synthetic_client.py"
    client_py.write_text(
        """
import sys
import urllib.error
import urllib.request
from pathlib import Path

url = sys.argv[1]
exit_code = int(sys.argv[2])
do_fetch = sys.argv[3] == "1"
write_rel = sys.argv[4]
install_dir = ""
for arg in sys.argv[5:]:
    if arg.startswith("/D="):
        install_dir = arg[3:]

if do_fetch:
    try:
        with urllib.request.urlopen(url, timeout=10) as resp:
            resp.read()
    except Exception:
        pass

if write_rel and install_dir:
    target = Path(install_dir) / write_rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(b"synthetic leftover")

sys.exit(exit_code)
""".strip(),
        encoding="utf-8",
    )
    stub_cmd = stub_dir / "Eve.Web.Setup.0.9.0-beta.6.cmd"
    stub_cmd.write_text(
        f'@echo off\r\n"{sys.executable}" "{client_py}" "{url}" {exit_code} {"1" if fetch else "0"} "{write_file_rel or ""}" %*\r\nexit /b %ERRORLEVEL%\r\n',
        encoding="ascii",
    )
    return stub_cmd


def test_server_serves_fails_and_drops_connections(tmp_path):
    payload = tmp_path / "murmur-0.9.0-beta.6-x64.nsis.7z"
    expected_bytes = b"eve-payload-" * 30
    payload.write_bytes(expected_bytes)
    server_dir = tmp_path / "server"
    script_out = tmp_path / "serve.py"

    extract_script = extract_and_run_ps(
        f"[System.IO.File]::WriteAllText({ps_literal(script_out)}, (Get-SilentDownloadServerScript), [System.Text.UTF8Encoding]::new($false))"
    )
    assert extract_script.returncode == 0, extract_script.stderr

    mode_file = server_dir / "mode.txt"
    stats_file = server_dir / "stats.jsonl"
    ready_file = server_dir / "ready.port"
    server_dir.mkdir()
    mode_file.write_text("ok", encoding="utf-8")

    proc = subprocess.Popen(
        [sys.executable, "-I", str(script_out), str(payload), str(mode_file), str(stats_file), str(ready_file)]
    )
    try:
        deadline = 10.0
        while not ready_file.exists() and deadline > 0:
            assert proc.poll() is None
            import time

            time.sleep(0.05)
            deadline -= 0.05
        assert ready_file.exists(), "Server did not write ready.port"
        port = int(ready_file.read_text(encoding="utf-8").strip())
        base = f"http://127.0.0.1:{port}"

        with urllib.request.urlopen(f"{base}/{payload.name}", timeout=5) as resp:
            assert resp.status == 200
            assert resp.read() == expected_bytes

        with pytest.raises(urllib.error.HTTPError) as wrong_path:
            urllib.request.urlopen(f"{base}/wrong.7z", timeout=5)
        assert wrong_path.value.code == 404

        mode_file.write_text("fail", encoding="utf-8")
        with pytest.raises(urllib.error.HTTPError) as fail_err:
            urllib.request.urlopen(f"{base}/{payload.name}", timeout=5)
        assert fail_err.value.code == 404

        mode_file.write_text("drop", encoding="utf-8")
        with pytest.raises((http.client.IncompleteRead, ConnectionError, urllib.error.URLError)):
            with urllib.request.urlopen(f"{base}/{payload.name}", timeout=5) as resp:
                body = resp.read()
                if len(body) < len(expected_bytes):
                    raise ConnectionError("short read")

        events = [json.loads(line) for line in stats_file.read_text(encoding="utf-8").splitlines() if line.strip()]
        assert events[0]["status"] == 200 and events[0]["bytesSent"] == len(expected_bytes) and events[0]["dropped"] is False
        assert events[1]["status"] == 404
        assert events[2]["status"] == 404 and events[2]["mode"] == "fail"
        assert events[3]["status"] == 200 and events[3]["dropped"] is True and 0 < events[3]["bytesSent"] < len(expected_bytes)
    finally:
        proc.terminate()
        proc.wait(timeout=5)


@pytest.mark.parametrize(
    "fetch,sibling_7z,expected_error",
    [
        (True, False, None),
        (False, False, "received no download request"),
        (True, True, "must not contain a local .nsis.7z payload"),
    ],
)
def test_attempt_succeeds_only_when_server_delivers_full_payload(tmp_path, fetch, sibling_7z, expected_error):
    payload = tmp_path / "murmur-0.9.0-beta.6-x64.nsis.7z"
    payload.write_bytes(b"eve-payload-" * 30)
    install_dir = tmp_path / "install"
    stub = make_synthetic_installer(tmp_path, "__PORT_URL__", 0, fetch=fetch)
    if sibling_7z:
        (stub.parent / payload.name).write_bytes(b"local sibling")

    result = extract_and_run_ps(
        f"""
$script:RunRoot = {ps_literal(tmp_path)}
$server = Start-SilentDownloadServer -PayloadPath {ps_literal(payload)} -WorkDir {ps_literal(tmp_path / 'srv')} -PythonExe {ps_literal(sys.executable)}
try {{
    $stubPath = {ps_literal(stub)}
    $content = (Get-Content -LiteralPath $stubPath -Raw).Replace('__PORT_URL__', "http://127.0.0.1:$($server.Port)/{payload.name}")
    Set-Content -LiteralPath $stubPath -Value $content -NoNewline
    Invoke-SilentNetworkDownloadAttempt -Installer $stubPath -InstallDir {ps_literal(install_dir)} -Mode 'ok' -ExpectedExitCode 0 -Server $server -TimeoutSeconds 30
}} finally {{
    Stop-SilentDownloadServer
}}
"""
    )
    if expected_error is None:
        assert result.returncode == 0, result.stdout + result.stderr
    else:
        assert result.returncode != 0
        assert expected_error in result.stderr


@pytest.mark.parametrize("mode", ["fail", "drop"])
@pytest.mark.parametrize("exit_code", [0, 1, 2, 3])
def test_failure_case_catches_wrong_exit_code(tmp_path, mode, exit_code):
    payload = tmp_path / "murmur-0.9.0-beta.6-x64.nsis.7z"
    payload.write_bytes(b"eve-payload-" * 30)
    install_dir = tmp_path / "install"
    stub = make_synthetic_installer(tmp_path, "__PORT_URL__", exit_code, fetch=True)

    result = extract_and_run_ps(
        f"""
$script:RunRoot = {ps_literal(tmp_path)}
$server = Start-SilentDownloadServer -PayloadPath {ps_literal(payload)} -WorkDir {ps_literal(tmp_path / 'srv')} -PythonExe {ps_literal(sys.executable)}
try {{
    $stubPath = {ps_literal(stub)}
    $content = (Get-Content -LiteralPath $stubPath -Raw).Replace('__PORT_URL__', "http://127.0.0.1:$($server.Port)/{payload.name}")
    Set-Content -LiteralPath $stubPath -Value $content -NoNewline
    Invoke-SilentNetworkDownloadAttempt -Installer $stubPath -InstallDir {ps_literal(install_dir)} -Mode {ps_literal(mode)} -ExpectedExitCode 2 -Server $server -TimeoutSeconds 30
}} finally {{
    Stop-SilentDownloadServer
}}
"""
    )
    if exit_code == 2:
        assert result.returncode == 0, result.stdout + result.stderr
    else:
        assert result.returncode != 0
        assert f"returned exit code {exit_code}; expected 2" in result.stderr


@pytest.mark.parametrize(
    "leftover,expected_error",
    [
        ("clean", None),
        ("file", "left 1 file(s) behind"),
        ("hkcu", "registry entry remains"),
        ("hklm", "registry entry remains"),
        ("shortcut", "Start Menu shortcut behind"),
    ],
)
def test_assert_no_install_left_behind_catches_leftovers(tmp_path, leftover, expected_error):
    install_dir = tmp_path / "install"
    install_dir.mkdir()
    hkcu_mock = tmp_path / "reg-hkcu"
    hklm_mock = tmp_path / "reg-hklm"
    appdata = tmp_path / "appdata"
    start_menu = appdata / "Microsoft/Windows/Start Menu/Programs"
    start_menu.mkdir(parents=True)

    if leftover == "file":
        (install_dir / "Eve.exe").write_bytes(b"leftover")
    elif leftover == "hkcu":
        hkcu_mock.write_text("leftover", encoding="utf-8")
    elif leftover == "hklm":
        hklm_mock.write_text("leftover", encoding="utf-8")
    elif leftover == "shortcut":
        (start_menu / "Eve.lnk").write_bytes(b"leftover")

    result = extract_and_run_ps(
        f"""
$env:APPDATA = {ps_literal(appdata)}
function Get-UninstallKeyPath {{ return {ps_literal(hkcu_mock)} }}
function Get-MachineUninstallKeyPath {{ return {ps_literal(hklm_mock)} }}
Assert-NoInstallLeftBehind -InstallDir {ps_literal(install_dir)}
"""
    )
    if expected_error is None:
        assert result.returncode == 0, result.stdout + result.stderr
    else:
        assert result.returncode != 0
        assert expected_error in result.stderr
