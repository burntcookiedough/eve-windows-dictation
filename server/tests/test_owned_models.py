"""Removing downloaded models deletes only folders Eve created, using synthetic caches."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import threading
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

from fastapi import HTTPException
import pytest

import app as app_module
from config import Settings
from transcription import model_download, owned_models
from transcription.engines import whisper
from transcription.model_runtime import ModelRuntime
from transcription.owned_models import RECORD_FILE_NAME, claim_new_download, remove_owned_models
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
    claim_new_download(repo_id)
    return _write_model(hub, repo_id, size)


def _record(hub: Path) -> dict[str, list[int]]:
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
    record["repos"][LARGE][2] -= 1  # the folder no longer matches: someone recreated it
    record_path.write_text(json.dumps(record), encoding="utf-8")

    result = remove_owned_models({"medium"})

    assert result.removed == ["small"]
    assert result.kept_in_use == ["medium"]
    assert result.failed == []
    assert result.freed_bytes == 102
    assert not small.exists()
    assert list(cache.glob("*.eve-removing-*")) == []
    assert medium.exists() and large.exists() and tiny.exists() and other_app.exists()
    assert set(_record(cache)) == {MEDIUM}


def test_a_recreated_folder_is_kept_even_with_the_old_creation_time(cache: Path, monkeypatch) -> None:
    small = _download(cache, SMALL)
    claimed_creation_time = _record(cache)[SMALL][2]
    shutil.rmtree(small)
    _write_model(cache, SMALL)  # another tool recreates the folder
    real_lstat = os.lstat

    class Tunneled:
        """NTFS tunneling can hand a recreated folder the old creation time."""

        def __init__(self, info: os.stat_result) -> None:
            self._info = info

        def __getattr__(self, name: str):
            return claimed_creation_time if name == "st_ctime_ns" else getattr(self._info, name)

    def lstat(path, *args, **kwargs):
        info = real_lstat(path, *args, **kwargs)
        # The recreated folder keeps the old creation time wherever it is moved.
        return Tunneled(info) if Path(os.fspath(path)).name.startswith(small.name) else info

    monkeypatch.setattr(owned_models.os, "lstat", lstat)
    result = remove_owned_models(set())
    monkeypatch.undo()

    assert result.removed == []
    assert small.exists()


def test_a_folder_swapped_after_the_check_is_put_back_whole(cache: Path, monkeypatch) -> None:
    small = _download(cache, SMALL)
    real_identity = owned_models._folder_identity
    swapped: list[Path] = []

    def identity_then_swap(path: Path):
        identity = real_identity(path)
        if path == small and not swapped:
            shutil.rmtree(small)
            _write_model(cache, SMALL)
            (small / "other-app.txt").write_text("keep", encoding="utf-8")
            swapped.append(path)
        return identity

    monkeypatch.setattr(owned_models, "_folder_identity", identity_then_swap)
    result = remove_owned_models(set())

    assert swapped and result.removed == []
    assert (small / "other-app.txt").exists()
    assert list(cache.glob("*.eve-removing-*")) == []
    assert SMALL not in _record(cache)


def test_a_folder_that_cannot_be_fully_deleted_is_put_back_for_a_retry(cache: Path, monkeypatch) -> None:
    small = _download(cache, SMALL)
    monkeypatch.setattr(owned_models.shutil, "rmtree", lambda *_args, **_kwargs: None)

    result = remove_owned_models(set())

    assert result.failed == ["small"] and result.removed == []
    assert small.exists()
    assert list(cache.glob("*.eve-removing-*")) == []
    assert SMALL in _record(cache)


def test_a_folder_another_tool_creates_during_the_claim_is_never_recorded(cache: Path, monkeypatch) -> None:
    small = _repo_dir(cache, SMALL)
    real_identity = owned_models._folder_identity

    def identity_then_other_tool_wins(path: Path):
        identity = real_identity(path)
        small.mkdir()  # another tool creates the real folder before Eve renames its own into place
        return identity

    monkeypatch.setattr(owned_models, "_folder_identity", identity_then_other_tool_wins)
    claim_new_download(SMALL)

    assert small.exists()
    assert SMALL not in _record(cache)
    assert list(cache.glob("*.eve-claiming-*")) == []


def test_a_claimed_folder_is_recorded_with_its_own_identity(cache: Path) -> None:
    claim_new_download(SMALL)

    assert _record(cache)[SMALL] == owned_models._folder_identity(_repo_dir(cache, SMALL))
    assert list(cache.glob("*.eve-claiming-*")) == []


def test_a_record_naming_a_repo_outside_the_catalog_removes_nothing(cache: Path) -> None:
    other_app = _write_model(cache, "someone/other-model")
    record_path = cache.parent / "profile" / RECORD_FILE_NAME
    info = os.lstat(other_app)
    identity = [info.st_dev, info.st_ino, info.st_ctime_ns]
    record_path.write_text(json.dumps({"version": 1, "repos": {"someone/other-model": identity}}), encoding="utf-8")

    assert remove_owned_models(set()).removed == []
    assert other_app.exists()


def test_nothing_is_recorded_or_removed_without_an_eve_profile(cache: Path, monkeypatch) -> None:
    monkeypatch.delenv("MURMUR_SETTINGS_FILE")
    small = _download(cache, SMALL)

    assert remove_owned_models(set()).removed == []
    assert small.exists()


def test_an_eve_owned_folder_a_loaded_local_path_uses_is_kept(cache: Path) -> None:
    small = _download(cache, SMALL)

    result = remove_owned_models({str(small / "snapshots" / "abc123")})

    assert result.removed == []
    assert result.kept_in_use == ["small"]
    assert small.exists()


def test_an_in_use_repo_id_matches_without_regard_to_case(cache: Path) -> None:
    small = _download(cache, SMALL)

    result = remove_owned_models({SMALL.swapcase()})

    assert result.removed == []
    assert result.kept_in_use == ["small"]
    assert small.exists()


def test_whisper_claims_the_folder_before_downloading(cache: Path, monkeypatch) -> None:
    folder_existed_at_download: list[bool] = []

    def download(repo_id: str, **_kwargs) -> str:
        # If Eve has not claimed the folder yet, another tool creates it first.
        folder_existed_at_download.append(_repo_dir(cache, repo_id).exists())
        _repo_dir(cache, repo_id).mkdir(parents=True, exist_ok=True)
        return str(_write_model(cache, repo_id) / "snapshots" / "abc123")

    monkeypatch.setattr(model_download.shutil, "disk_usage", lambda _path: SimpleNamespace(free=10 * 1024**3))
    monkeypatch.setattr(whisper, "snapshot_download", download)
    monkeypatch.setattr(whisper, "WhisperModel", lambda *_args, **_kwargs: object())

    whisper.WhisperEngine(Settings(whisper_model="small", whisper_device="cpu", whisper_compute_type="int8"))

    assert folder_existed_at_download == [True]
    assert set(_record(cache)) == {SMALL}


@pytest.mark.asyncio
async def test_a_cancelled_removal_keeps_model_changes_waiting_until_it_finishes() -> None:
    adapter = _Adapter()
    runtime = ModelRuntime(adapter=adapter, initial=_config("small"))
    await runtime.start()
    entered, release = threading.Event(), threading.Event()

    def slow_removal(_in_use) -> None:
        entered.set()
        assert release.wait(5)

    removal = asyncio.create_task(runtime.run_while_idle(slow_removal))
    assert await asyncio.to_thread(entered.wait, 2)
    removal.cancel()
    await asyncio.sleep(0.05)
    change = asyncio.create_task(
        runtime.prepare_and_activate(_config("tiny"), persist=lambda: None, publish=lambda: None)
    )
    try:
        await asyncio.sleep(0.1)
        assert [p.model for p in adapter.prepared] == ["small"]
    finally:
        release.set()
        await change
        with pytest.raises(asyncio.CancelledError):
            await removal
        await runtime.shutdown()
    assert [p.model for p in adapter.prepared] == ["small", "tiny"]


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


@pytest.mark.asyncio
async def test_the_folder_a_loaded_model_was_read_from_is_kept(cache: Path) -> None:
    small = _download(cache, SMALL)
    adapter = _Adapter()
    runtime = ModelRuntime(adapter=adapter, initial=_config("systran/faster-whisper-small"))
    await runtime.start()
    loaded = adapter.prepared[0]
    loaded._info = replace(loaded._info, model_path=str(small / "snapshots" / "abc123"))
    try:
        result = await runtime.run_while_idle(remove_owned_models)
    finally:
        await runtime.shutdown()

    assert result.removed == []
    assert result.kept_in_use == ["small"]
    assert small.exists()
