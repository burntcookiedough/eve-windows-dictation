"""Tests for release/build configuration expectations."""

from __future__ import annotations

import asyncio
import os
import importlib.util
import json
from pathlib import Path
import socket
import subprocess
import sys
import tomllib

from fastapi import FastAPI, WebSocket
import pytest
import uvicorn
from websockets.asyncio.client import connect as ws_connect


ROOT = Path(__file__).resolve().parents[2]


def _load_package_json() -> dict:
    package_path = ROOT / "app" / "package.json"
    with package_path.open("r", encoding="utf-8") as handle:
        return json.load(handle)


def _load_server_pyproject() -> dict:
    with (ROOT / "server" / "pyproject.toml").open("rb") as handle:
        return tomllib.load(handle)


def _load_server_lock() -> dict:
    with (ROOT / "server" / "uv.lock").open("rb") as handle:
        return tomllib.load(handle)


def _extract_targets(target_value: object) -> list[str]:
    if isinstance(target_value, str):
        return [target_value]
    targets: list[str] = []
    if isinstance(target_value, list):
        for entry in target_value:
            if isinstance(entry, str):
                targets.append(entry)
            elif isinstance(entry, dict):
                target = entry.get("target")
                if isinstance(target, str):
                    targets.append(target)
    return targets


def _extract_publish_providers(publish_value: object) -> list[str]:
    providers: list[str] = []
    if isinstance(publish_value, dict):
        provider = publish_value.get("provider")
        if isinstance(provider, str):
            providers.append(provider)
    if isinstance(publish_value, list):
        for entry in publish_value:
            if isinstance(entry, dict):
                provider = entry.get("provider")
                if isinstance(provider, str):
                    providers.append(provider)
    return providers


def test_electron_builder_windows_target_is_nsis_web() -> None:
    package_json = _load_package_json()
    win_config = package_json.get("build", {}).get("win", {})
    targets = _extract_targets(win_config.get("target"))
    assert "nsis-web" in targets


def test_nsis_web_identity_and_data_retention_are_explicit() -> None:
    package_json = _load_package_json()
    build = package_json.get("build", {})
    nsis_web = build.get("nsisWeb", {})

    assert package_json.get("name") == "murmur"
    assert build.get("appId") == "io.github.burntcookiedough.eve"
    assert build.get("productName") == "Eve"
    assert build.get("executableName") == "Eve"
    assert nsis_web == {
        "guid": "0204d005-75b3-5b31-b1f6-ef2831e2b204",
        "oneClick": True,
        "deleteAppDataOnUninstall": False,
        "artifactName": "Eve.Web.Setup.${version}.${ext}",
        "shortcutName": "Eve",
        "uninstallDisplayName": "Eve ${version}",
        "include": "build/installer.nsh",
    }


def test_main_build_enters_through_identity_bootstrap() -> None:
    build_script = (ROOT / "app" / "scripts" / "build-main.js").read_text(
        encoding="utf-8"
    )
    bootstrap = (ROOT / "app" / "src" / "main" / "bootstrap.ts").read_text(
        encoding="utf-8"
    )
    bootstrap_core = (
        ROOT / "app" / "src" / "main" / "bootstrap-core.ts"
    ).read_text(encoding="utf-8")

    assert "src/main/bootstrap.ts" in build_script
    assert "requestSingleInstanceLock" in bootstrap_core
    assert "setPath('userData'" in bootstrap_core
    assert "import('./index.js')" in bootstrap
    assert "await bootstrapApplication" in bootstrap


def test_electron_builder_publish_includes_github() -> None:
    package_json = _load_package_json()
    publish = package_json.get("build", {}).get("publish")
    providers = _extract_publish_providers(publish)
    assert "github" in providers


def test_electron_builder_publish_targets_release_repository() -> None:
    package_json = _load_package_json()
    publish = package_json.get("build", {}).get("publish")
    github_publishers = [
        entry
        for entry in publish
        if isinstance(entry, dict) and entry.get("provider") == "github"
    ]
    assert github_publishers == [
        {
            "provider": "github",
            "owner": "burntcookiedough",
            "repo": "eve-windows-dictation",
            "publishAutoUpdate": False,
        }
    ]


def test_windows_packaging_never_publishes_implicitly() -> None:
    package_json = _load_package_json()
    package_script = package_json.get("scripts", {}).get("package:win", "")
    assert "--publish never" in package_script


def test_release_verification_targets_eve_with_legacy_payload_name() -> None:
    contents = (ROOT / "scripts" / "release-verify.ps1").read_text(
        encoding="utf-8"
    )
    assert '"Eve.Web.Setup.$ExpectedVersion.exe"' in contents
    assert '"Eve.exe"' in contents
    assert '"murmur-$ExpectedVersion-x64.nsis.7z"' in contents


def test_release_sync_pins_python_excludes_dev_and_checks_runtime_abi() -> None:
    release_sync = "uv sync --python 3.11 --no-dev --extra release --frozen"
    for relative_path in (
        "AGENTS.md",
        "docs/development/building.md",
        "docs/installer-dependencies.md",
    ):
        assert release_sync in (ROOT / relative_path).read_text(encoding="utf-8")

    runtime_script = (ROOT / "scripts" / "prepare-python-runtime.ps1").read_text(
        encoding="utf-8"
    )
    assert 'Join-Path $serverPath ".venv\\Scripts\\python.exe"' in runtime_script
    assert "$venvAbi = Get-PythonAbi -PythonPath $venvPython" in runtime_script
    assert "Release .venv/runtime Python ABI mismatch" in runtime_script
    mismatch_index = runtime_script.index("Release .venv/runtime Python ABI mismatch")
    replace_index = runtime_script.index(
        'Remove-Item -LiteralPath $runtimePath -Recurse -Force'
    )
    assert mismatch_index < replace_index


def test_release_extra_is_cpu_whisper_closure() -> None:
    project = _load_server_pyproject()["project"]
    extras = project["optional-dependencies"]

    assert extras["release"] == ["murmur[whisper]"]
    assert set(extras) == {"whisper", "release"}
    assert all("nemotron" not in dependency for values in extras.values() for dependency in values)

    murmur = next(
        package
        for package in _load_server_lock()["package"]
        if package["name"] == "murmur"
    )
    assert murmur["optional-dependencies"]["release"] == [
        {"name": "faster-whisper"},
    ]

    locked_versions = {
        package["name"]: package["version"]
        for package in _load_server_lock()["package"]
        if package["name"] in {"faster-whisper", "torch"}
    }
    assert locked_versions == {
        "faster-whisper": "1.2.1",
    }

    # The packaging filters do not strip Qt, so it must stay out of the lock.
    locked_names = {package["name"] for package in _load_server_lock()["package"]}
    assert not {name for name in locked_names if name.startswith(("pyside", "shiboken"))}


def test_server_uses_plain_uvicorn_with_explicit_websockets_runtime() -> None:
    pyproject = _load_server_pyproject()
    deps = pyproject["project"]["dependencies"]
    dev_deps = pyproject["dependency-groups"]["dev"]

    assert "uvicorn>=0.32.0" in deps
    assert not any(dep.startswith("uvicorn[") for dep in deps)
    assert "websockets>=16.0" in deps
    assert not any(dep.startswith("websockets") for dep in dev_deps)

    lock = _load_server_lock()
    murmur = next(pkg for pkg in lock["package"] if pkg["name"] == "murmur")
    assert {"name": "uvicorn"} in murmur["dependencies"]
    assert {"name": "websockets"} in murmur["dependencies"]
    locked_names = {pkg["name"] for pkg in lock["package"]}
    for unused in ("httptools", "uvloop", "watchfiles"):
        assert unused not in locked_names
        assert importlib.util.find_spec(unused) is None

    cfg = uvicorn.Config(lambda scope, receive, send: None, host="127.0.0.1", port=0)
    cfg.load()
    assert cfg.http_protocol_class.__name__ == "H11Protocol"
    assert cfg.ws_protocol_class.__name__ == "WebSocketProtocol"


async def test_plain_uvicorn_serves_fastapi_websocket_loopback() -> None:
    app = FastAPI()

    @app.websocket("/ws/ping")
    async def ws_ping(websocket: WebSocket) -> None:
        await websocket.accept()
        message = await websocket.receive_text()
        await websocket.send_text(f"echo:{message}")
        await websocket.close()

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    sock.listen(16)
    port = sock.getsockname()[1]

    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
    server = uvicorn.Server(config)
    serve_task = asyncio.create_task(server.serve(sockets=[sock]))
    try:
        async with asyncio.timeout(10):
            while not server.started:
                if serve_task.done():
                    serve_task.result()
                    raise AssertionError("uvicorn exited before startup")
                await asyncio.sleep(0.01)
            async with ws_connect(f"ws://127.0.0.1:{port}/ws/ping", proxy=None) as client:
                await client.send("hello")
                assert await client.recv() == "echo:hello"
    finally:
        server.should_exit = True
        await asyncio.wait_for(serve_task, timeout=10)
        sock.close()


def test_release_verification_requires_only_the_shipped_model_closure() -> None:
    contents = (ROOT / "scripts" / "release-verify.ps1").read_text(
        encoding="utf-8"
    )
    assert 'Join-Path $sitePackages "faster_whisper"' in contents
    assert '$_.Name -eq "torch"' in contents
    assert "import faster_whisper, ctranslate2" in contents
    assert "find_spec('torch') is None" in contents
    assert "CUDA runtime DLLs found in CPU base" in contents
    assert "discover_models" in contents
    assert "Assert-NoPath" in contents
    assert 'src\\transcription\\engines\\nemotron.py' in contents
    assert 'src\\transcription\\nemotron_runtime.py' in contents
    assert "Unsupported model-runtime packages" in contents
    assert "torchaudio" in contents
    assert "nemo.collections.asr" not in contents


def test_release_verification_requires_one_supported_model_catalog_entry() -> None:
    contents = (ROOT / "scripts" / "release-verify.ps1").read_text(
        encoding="utf-8"
    )
    assert 'from transcription.factory import discover_models' in contents
    assert 'if len(models) != 1 or models[0]["id"] != "whisper"' in contents
    assert 'throw "Packaged Faster-Whisper catalog mismatch:' in contents
    assert 'Write-Step "Checking packaged Faster-Whisper catalog"' in contents
    assert "discover_engines" not in contents
    assert '$requiredEngineProperties = @("whisper", "nemotron")' not in contents
    assert "$env:MURMUR_ENGINE_PREFERENCE_MODE" not in contents


def test_release_verification_waits_for_the_packaged_model_runtime() -> None:
    contents = (ROOT / "scripts" / "release-verify.ps1").read_text(
        encoding="utf-8"
    )

    assert "function Wait-For-ReadyHealth" in contents
    assert 'function Get-OptionalProperty' in contents
    assert '$engineStatus -eq "ready"' in contents
    assert '(Get-OptionalProperty $engineInfo "model") -eq $ExpectedModel' in contents
    assert '$downloadStatus -eq "ready"' in contents
    assert 'throw "Packaged model preparation failed:' in contents
    assert 'throw "Packaged model download failed:' in contents


def test_release_workflow_verifies_existing_draft_without_rebuilding() -> None:
    workflow_path = ROOT / ".github" / "workflows" / "release.yml"
    contents = workflow_path.read_text(encoding="utf-8")
    publish_step = contents.split(
        "- name: Publish the existing verified draft only", 1
    )[1]
    assert "workflow_dispatch:" in contents
    assert "production-release" in contents
    assert "publish_prerelease" in contents
    assert "release-artifacts.ps1 -Mode VerifyRelease" in contents
    assert 'gh api "repos/${{ github.repository }}/releases/$env:EXPECTED_RELEASE_ID"' in contents
    assert "'Accept: application/octet-stream'" in contents
    assert "gh release download" not in contents
    assert "draft=false" in contents
    assert "EXPECTED_RELEASE_ID: ${{ inputs.expected_release_id }}" in publish_step
    assert "PUBLISH_PRERELEASE: ${{ inputs.publish_prerelease }}" in publish_step
    assert 'gh api -X PATCH "repos/${{ github.repository }}/releases/$env:EXPECTED_RELEASE_ID"' in publish_step
    assert "-F draft=false -F prerelease=true -f make_latest=false" in publish_step
    assert "-F draft=false -F prerelease=false -f make_latest=true" in publish_step
    assert "gh release edit" not in contents
    allow_block = contents.split("allow_unsigned:", 1)[1].split("accepted_name_risk:", 1)[0]
    name_block = contents.split("accepted_name_risk:", 1)[1].split("permissions:", 1)[0]
    assert "default: false" in allow_block
    assert "default: false" in name_block
    for forbidden in ("push:", "package:win", "electron-builder", "softprops/action-gh-release", "gh release upload"):
        assert forbidden not in contents


def test_packaging_includes_relocatable_runtime() -> None:
    package_json = _load_package_json()
    resources = package_json.get("build", {}).get("extraResources", [])
    filters = [
        entry
        for resource in resources
        if isinstance(resource, dict)
        for entry in resource.get("filter", [])
        if isinstance(entry, str)
    ]
    assert ".runtime/**/*" in filters
    assert any(
        resource.get("from") == "resources/generated/legal"
        and resource.get("to") == "legal"
        for resource in resources
        if isinstance(resource, dict)
    )
    assert "!.venv/**/pip*" not in filters
    assert "!.venv/**/wheel*" not in filters
    assert "!.venv/**/setuptools*" not in filters
    assert "!.venv/Lib/site-packages/pip/**" in filters
    assert "!.venv/Lib/site-packages/wheel/**" in filters
    assert "!.venv/Lib/site-packages/setuptools/**" in filters
    assert "!.venv/Lib/site-packages/**/test/**" in filters
    assert "!.venv/Lib/site-packages/**/tests/**" in filters
    assert "!.venv/Lib/site-packages/**/*.lib" in filters
    assert "!.venv/Lib/site-packages/torch/include/**" not in filters
    assert "!.runtime/Lib/test/**" in filters


def test_packaging_includes_prebuilt_paste_helper() -> None:
    package_json = _load_package_json()
    build = package_json.get("build", {})
    files = build.get("files", [])
    resources = build.get("extraResources", [])

    assert "!resources/generated/**/*" in files
    assert any(
        isinstance(resource, dict)
        and resource.get("from") == "resources/generated/paste-helper.exe"
        and resource.get("to") == "paste-helper.exe"
        for resource in resources
    )


def test_bundled_defaults_are_hardware_neutral() -> None:
    settings = json.loads((ROOT / "server" / "settings.json").read_text(encoding="utf-8"))
    assert settings["engine"] == "whisper"
    assert settings["whisper_device"] == "auto"
    assert settings["whisper_compute_type"] == "auto"


def test_packaged_build_omits_server_settings_json_and_code_defaults_match(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    package_json = _load_package_json()
    resources = package_json.get("build", {}).get("extraResources", [])
    server_resource = next(
        resource
        for resource in resources
        if isinstance(resource, dict)
        and resource.get("from") == "../server"
        and resource.get("to") == "server"
    )
    assert "settings.json" not in server_resource.get("filter", [])

    import config

    for name in list(os.environ):
        if name.upper().startswith("MURMUR_"):
            monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("MURMUR_SETTINGS_FILE", str(tmp_path / "absent-settings.json"))
    dumped = config.Settings(_env_file=None).model_dump()
    assert dumped["engine"] == "whisper"
    assert dumped["whisper_model"] == "large-v3-turbo"
    assert dumped["whisper_device"] == "auto"
    assert dumped["whisper_compute_type"] == "auto"
    assert dumped["whisper_language"] == "en"


def test_ci_runs_app_and_server_tests() -> None:
    contents = (ROOT / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
    assert "bun test" in contents
    assert "uv run --no-sync pytest" in contents
    assert "timeout-minutes: 30" in contents


def test_server_manager_uses_portable_runtime_and_user_settings() -> None:
    services_dir = ROOT / "app" / "src" / "main" / "services"
    manager_contents = (services_dir / "server-manager.ts").read_text(encoding="utf-8")
    launch_env_contents = (services_dir / "server-launch-environment.ts").read_text(
        encoding="utf-8"
    )
    assert "path.join(serverDir, '.runtime', 'python.exe')" in launch_env_contents
    assert "path.join(serverDir, '.venv', 'Lib', 'site-packages')" in launch_env_contents
    assert "PYTHONPATH" in launch_env_contents
    assert "MURMUR_SETTINGS_FILE: options.settingsFilePath" in launch_env_contents
    assert "from './server-launch-environment.js'" in manager_contents
    assert "resolvePackagedServerCommand(" in manager_contents
    assert "buildServerLaunchEnvironment(" in manager_contents
    assert (
        "settingsFilePath: path.join(app.getPath('userData'), 'server-settings.json')"
        in manager_contents
    )


def test_release_verify_uses_packaged_runtime_and_controlled_environment() -> None:
    contents = (ROOT / "scripts" / "release-verify.ps1").read_text(encoding="utf-8")
    assert '.runtime\\python.exe' in contents
    assert '.venv\\Lib\\site-packages' in contents
    assert "MURMUR_SETTINGS_FILE" in contents
    assert "MURMUR_WHISPER_COMPUTE_TYPE" in contents
    assert "function Assert-SelfContainedRuntime" in contents
    assert "ConvertFrom-Json" in contents
    assert "sys.path entry resolves outside the runtime" in contents
    assert "Assert-SelfContainedRuntime -RuntimePath" in contents


def test_runtime_preparation_script_uses_uv_managed_python() -> None:
    contents = (ROOT / "scripts" / "prepare-python-runtime.ps1").read_text(encoding="utf-8")
    assert "uv python install" in contents
    assert "uv python find --managed-python --no-project --resolve-links" in contents
    assert "Remove-Item Env:VIRTUAL_ENV" in contents
    assert "$env:VIRTUAL_ENV = $previousVirtualEnv" in contents
    assert "Test-PathWithin -Path $pythonPath -Root $serverPath" in contents
    assert r"\.venv" in contents
    assert "Scripts" in contents
    assert "$pythonAbi =" in contents
    assert '"python$pythonAbi.dll"' in contents
    for required in ('"python.exe"', '"Lib"', '"DLLs"'):
        assert required in contents
    assert "function Assert-SelfContainedRuntime" in contents
    assert "ConvertFrom-Json" in contents
    assert "sys.path entry resolves outside the runtime" in contents


def test_version_check_includes_all_release_metadata() -> None:
    version = _load_package_json()["version"]
    completed = subprocess.run(
        [
            sys.executable,
            str(ROOT / "scripts" / "version.py"),
            "check",
            "--tag",
            f"v{version}",
        ],
        cwd=ROOT,
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode == 0, completed.stderr
    assert f"Version check passed: {version}" in completed.stdout

    dry_run = subprocess.run(
        [
            sys.executable,
            str(ROOT / "scripts" / "version.py"),
            "bump",
            version,
            "--dry-run",
        ],
        cwd=ROOT,
        check=False,
        capture_output=True,
        text=True,
    )
    assert dry_run.returncode == 0, dry_run.stderr
    dry_run_output = dry_run.stdout.replace("\\", "/")
    for path in (
        "app/package.json",
        "server/pyproject.toml",
        "server/src/version.py",
        "server/uv.lock",
        "README.md",
        "scripts/release-verify.ps1",
    ):
        assert path in dry_run_output
