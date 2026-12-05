"""Removing downloaded models deletes only folders Eve created, using synthetic caches."""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from types import SimpleNamespace

from fastapi import HTTPException
import pytest

import app as app_module
from config import Settings
from transcription import model_download
from transcription.engines import whisper
from transcription.model_runtime import ModelRuntime
from transcription.owned_models import RECORD_FILE_NAME, record_new_download, remove_owned_models
from tests.test_model_runtime import _Adapter, _config

SMALL = "Systran/faster-whisper-small"
TINY = "Systran/faster-whisper-tiny"
MEDIUM = "Systran/faster-whisper-medium"
LARGE = "Systran/faster-whisper-large-v3"


@pytest.fixture
def cache(tmp_path, monkeypatch) -> Path:
    hub = tmp_path / "hub"
    profile = tmp_path / "profile"
    hub.mkdir()
    profile.mkdir()
    monkeypatch.setenv("HF_HUB_CACHE", str(hub))
    monkeypatch.setenv("MURMUR_SETTINGS_FILE", str(profile / "server-settings.json"))
    return hub


def _repo_dir(hub: Path, repo_id: str) -> Path:
    org, name = repo_id.split("/")
    return hub / f"models--{org}--{name}"


def _write_model(hub: Path, repo_id: str, size: int = 64) -> Path:
    snapshot = _repo_dir(hub, repo_id) / "snapshots" / "abc123"
    snapshot.mkdir(parents=True, exist_ok=True)
    (snapshot / "model.bin").write_bytes(b"x" * size)
    (snapshot / "config.json").write_text("{}", encoding="utf-8")
    return _repo_dir(hub, repo_id)


def _download(hub: Path, repo_id: str, size: int = 64) -> Path:
    with record_new_download(repo_id):
        return _write_model(hub, repo_id, size)


def _record(hub: Path) -> dict[str, int]:
    path = hub.parent / "profile" / RECORD_FILE_NAME
    return json.loads(path.read_text(encoding="utf-8"))["repos"] if path.exists() else {}


def test_only_folders_eve_creates_are_recorded(cache: Path) -> None:
    _download(cache, SMALL)
    _write_model(cache, TINY)  # already in the shared cache before Eve's download
    _download(cache, TINY)
    _download(cache, "someone/custom-whisper")

    assert set(_record(cache)) == {SMALL}


def test_removes_only_eve_owned_unused_models(cache: Path) -> None:
    small = _download(cache, SMALL, size=100)
    medium = _download(cache, MEDIUM)
    large = _download(cache, LARGE)
    tiny = _write_model(cache, TINY)
    other_app = _write_model(cache, "someone/other-model")
    record_path = cache.parent / "profile" / RECORD_FILE_NAME
    record = json.loads(record_path.read_text(encoding="utf-8"))
    record["repos"][LARGE] -= 1  # the folder no longer matches: someone recreated it
    record_path.write_text(json.dumps(record), encoding="utf-8")

    result = remove_owned_models({"medium"})

    assert result.removed == ["small"]
    assert result.kept_in_use == ["medium"]
    assert result.failed == []
    assert result.freed_bytes == 102
    assert not small.exists()
    assert medium.exists() and large.exists() and tiny.exists() and other_app.exists()
    assert set(_record(cache)) == {MEDIUM}


def test_a_record_naming_a_repo_outside_the_catalog_removes_nothing(cache: Path) -> None:
    other_app = _write_model(cache, "someone/other-model")
    record_path = cache.parent / "profile" / RECORD_FILE_NAME
    identity = os.lstat(other_app).st_ctime_ns
    record_path.write_text(json.dumps({"version": 1, "repos": {"someone/other-model": identity}}), encoding="utf-8")

    assert remove_owned_models(set()).removed == []
    assert other_app.exists()


def test_nothing_is_recorded_or_removed_without_an_eve_profile(cache: Path, monkeypatch) -> None:
    monkeypatch.delenv("MURMUR_SETTINGS_FILE")
    small = _download(cache, SMALL)

    assert remove_owned_models(set()).removed == []
    assert small.exists()


def test_whisper_download_records_the_folder_it_creates(cache: Path, monkeypatch) -> None:
    monkeypatch.setattr(model_download.shutil, "disk_usage", lambda _path: SimpleNamespace(free=10 * 1024**3))
    monkeypatch.setattr(
        whisper,
        "snapshot_download",
        lambda repo_id, **_kwargs: str(_write_model(cache, repo_id) / "snapshots" / "abc123"),
    )
    monkeypatch.setattr(whisper, "WhisperModel", lambda *_args, **_kwargs: object())

    whisper.WhisperEngine(Settings(whisper_model="small", whisper_device="cpu", whisper_compute_type="int8"))

    assert set(_record(cache)) == {SMALL}


def _endpoint():
    for route in app_module.create_app().routes:
        if getattr(route, "path", None) == "/models/remove-downloaded":
            return route.endpoint
    raise AssertionError("route missing")


@pytest.mark.asyncio
async def test_endpoint_refuses_while_loading_and_keeps_the_model_in_use(cache: Path, monkeypatch) -> None:
    small = _download(cache, SMALL)
    tiny = _download(cache, TINY)
    adapter = _Adapter()
    adapter.block_model = "small"
    runtime = ModelRuntime(adapter=adapter, initial=_config("small"))
    monkeypatch.setattr(app_module, "get_model_runtime", lambda: runtime)
    endpoint = _endpoint()

    start = asyncio.create_task(runtime.start())
    assert await asyncio.to_thread(adapter.started.wait, 2)
    with pytest.raises(HTTPException) as refused:
        await endpoint()
    assert refused.value.status_code == 409
    assert "loading" in refused.value.detail
    assert small.exists() and tiny.exists()

    adapter.release.set()
    await start
    try:
        assert await endpoint() == {
            "removed": ["tiny"],
            "kept_in_use": ["small"],
            "failed": [],
            "freed_bytes": 66,
        }
        assert small.exists() and not tiny.exists()
    finally:
        await runtime.shutdown()
