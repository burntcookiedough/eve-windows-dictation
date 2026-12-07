"""Run and score real-time public WAV replays against an owned localhost server."""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import statistics
import subprocess
import sys
import tempfile
import time
import wave
from collections import defaultdict
from contextlib import asynccontextmanager, nullcontext
from dataclasses import dataclass
from functools import partial
from itertools import pairwise
from pathlib import Path
from urllib.request import ProxyHandler, build_opener

import psutil
from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.perf_regression_benchmark import replay_trial
from scripts.sim_acceptance.owned_process import launch_owned_process
from scripts.sim_acceptance.score import (
    LONG_CAPTURE_DURATION_S,
    MAX_SAMPLE_GAP_S,
    ORIGINAL_RETAINED_CANDIDATE,
    SAMPLE_BOUNDARY_TOLERANCE_S,
    add_candidate_argument,
    load_clips,
    resolve_candidate,
    score_text,
    trial_record,
    write_evidence,
)
from scripts.validation_harness import normalize_text

GIB = 1024**3
HTTP = build_opener(ProxyHandler({}))
IDLE_WINDOW_S = 120
IDLE_SAMPLE_BUFFER_S = 5
IDLE_EXTENSION_LIMIT_S = 15
LONG_RSS_MEDIAN_WINDOW_S = 60
REPLAY_ERRORS = (OSError, TimeoutError, RuntimeError, WebSocketException)
LOCAL_REPLAY_CONNECT = partial(connect, proxy=None)


def get_json(port, endpoint):
    if not 0 < port <= 65535 or not endpoint.startswith("/"):
        raise ValueError("QA HTTP address is invalid")
    with HTTP.open(f"http://127.0.0.1:{port}{endpoint}", timeout=3) as response:
        return json.load(response)


def has_loopback_listener(process, port):
    if type(port) is not int or not 0 < port <= 65535:
        return False
    try:
        return (process.is_running()
                and any(conn.status == psutil.CONN_LISTEN and conn.laddr.ip == "127.0.0.1"
                        and conn.laddr.port == port for conn in process.net_connections("tcp4"))
                and process.is_running())
    except (psutil.Error, OSError):
        return False


ProcessIdentity = tuple[int, float]


def process_identity(process) -> ProcessIdentity:
    return process.pid, process.create_time()


def owned_process_tree(root):
    # The pinned psutil uses this same parent map for Process.children().
    # One snapshot supplies the edges for both groups.
    snapshot_started = time.time()
    by_parent = defaultdict(list)
    for pid, parent in psutil._ppid_map().items():
        by_parent[parent].append(pid)

    tree = [(root, process_identity(root), None)]
    seen = {root.pid}
    for process, identity, _ in tree:
        for pid in by_parent[process.pid]:
            if pid in seen:
                continue
            try:
                child = psutil.Process(pid)
                child_identity = process_identity(child)
            except psutil.NoSuchProcess:
                continue
            # The child must have existed at snapshot start and belong to
            # this lifetime of its parent.
            if not identity[1] <= child_identity[1] <= snapshot_started:
                continue
            seen.add(pid)
            tree.append((child, child_identity, identity))
    return tree


@dataclass(frozen=True, slots=True)
class ProcessSample:
    stamp: float
    cpu_by_process: dict[ProcessIdentity, float]
    rss_by_group: dict[str, dict[ProcessIdentity, int]]

    @property
    def rss(self) -> int:
        return sum(sum(group.values()) for group in self.rss_by_group.values())


class ProcessSamples:
    def __init__(self, process, server_identity: ProcessIdentity | None = None):
        try:
            self.root = psutil.Process(process) if isinstance(process, int) else process
        except (psutil.Error, OSError):
            self.root = None
        self.server_identity = server_identity
        self.samples = []
        self.sample_errors = 0

    def sample(self):
        try:
            if self.root is None or not self.root.is_running():
                raise psutil.NoSuchProcess(self.root.pid if self.root else -1)
            tree = owned_process_tree(self.root)
            # Headless replay passes the owned server as the root.
            server = tree[0][1] if self.server_identity is None else self.server_identity
            server_processes = set()
            cpu_by_process = {}
            rss_by_group = {"app": {}, "server": {}}
            for process, identity, parent in tree:
                if identity == server or parent in server_processes:
                    server_processes.add(identity)
                group = "server" if identity in server_processes else "app"
                with process.oneshot():
                    cpu = process.cpu_times()
                    cpu_by_process[identity] = cpu.user + cpu.system
                    rss_by_group[group][identity] = process.memory_info().rss
            if server not in server_processes:
                raise psutil.NoSuchProcess(server[0])
            for process, _, _ in tree:
                if not process.is_running():
                    raise psutil.NoSuchProcess(process.pid)
            self.samples.append(ProcessSample(time.perf_counter(), cpu_by_process, rss_by_group))
        except (psutil.Error, OSError):
            self.sample_errors += 1

    async def collect(self, stop):
        while not stop.is_set():
            await asyncio.to_thread(self.sample)
            try:
                await asyncio.wait_for(stop.wait(), timeout=1)
            except TimeoutError:
                continue
        await asyncio.to_thread(self.sample)

    @asynccontextmanager
    async def watch(self):
        stop = asyncio.Event()
        collection = asyncio.create_task(self.collect(stop))
        try:
            yield
        finally:
            stop.set()
            await collection

    def covered(self, samples, started, ended):
        return bool(samples and not self.sample_errors and
                    abs(samples[0].stamp - started) <= SAMPLE_BOUNDARY_TOLERANCE_S and
                    abs(samples[-1].stamp - ended) <= SAMPLE_BOUNDARY_TOLERANCE_S and
                    all(after.stamp - before.stamp <= MAX_SAMPLE_GAP_S
                        for before, after in pairwise(samples)))

    def _idle_totals(self) -> tuple[float, float, bool]:
        """Accumulate valid seconds and CPU time across continuous matching-process-set intervals."""
        valid_time = 0.0
        cpu_time = 0.0
        has_gap = False
        for before_sample, after_sample in pairwise(list(self.samples)):
            before, after = before_sample.cpu_by_process, after_sample.cpu_by_process
            interval = after_sample.stamp - before_sample.stamp
            if interval > MAX_SAMPLE_GAP_S:
                has_gap = True
            elif before.keys() == after.keys():
                valid_time += interval
                cpu_time += sum(after[key] - before[key] for key in after)
        return valid_time, cpu_time, has_gap

    def idle(self, started, ended):
        valid_time, cpu_time, _ = self._idle_totals()
        covered = ended - started >= IDLE_WINDOW_S and self.covered(self.samples, started, ended)
        peak = max((sample.rss for sample in self.samples), default=None)
        return {
            "idle_rss_gib": peak / GIB if peak is not None else None,
            "idle_cpu_pct": 100 * cpu_time / valid_time / (os.cpu_count() or 1)
            if covered and valid_time >= IDLE_WINDOW_S else None,
            "idle_cpu_valid_s": valid_time,
            "idle_sample_count": len(self.samples),
            "idle_sample_errors": self.sample_errors,
            "idle_rss_window_covered": covered,
        }

    def long(self, capture_start, stop_time, ended):
        window = ([sample for sample in self.samples if capture_start <= sample.stamp <= ended]
                  if capture_start is not None and ended is not None else [])
        window_summary = summarize_long_rss_window(window, capture_start, stop_time, ended)
        covered = (bool(window) and stop_time is not None and capture_start <= stop_time <= ended
                   and abs(stop_time - capture_start - LONG_CAPTURE_DURATION_S) <= SAMPLE_BOUNDARY_TOLERANCE_S
                   and self.covered(window, capture_start, ended))
        peak = max((sample.rss for sample in window), default=None)
        minute5 = minute30 = None
        growth = None
        if covered:
            first = rss_window_samples(window, capture_start + 300)
            last = rss_window_samples(window, stop_time)
            if first is not None and last is not None:
                growth = long_rss_growth_pct(first, last)
                if growth is not None:
                    minute5, minute30 = first, last
        identities = sorted({identity for sample in window for identity in sample.cpu_by_process})
        instance_ids = {identity: index for index, identity in enumerate(identities, start=1)}
        return {
            "long_peak_rss_gib": peak / GIB if peak is not None else None,
            "long_rss_growth_pct": growth,
            "long_sample_count": len(self.samples),
            "long_window_sample_count": len(window),
            "long_sample_errors": self.sample_errors,
            "long_rss_window_covered": covered,
            "long_rss_window": window_summary,
            "long_rss_breakdown": {
                group: summarize_group_rss(group, window, minute5, minute30, instance_ids)
                for group in ("app", "server")
            },
        }


def summarize_long_rss_window(
    window: list[ProcessSample],
    capture_start: float | None,
    stop_time: float | None,
    ended: float | None,
) -> dict[str, float | None]:
    """Summarize sampled Long window bounds and gaps without wall-clock timestamps."""
    return {
        "duration_s": ended - capture_start if capture_start is not None and ended is not None else None,
        "sampled_s": window[-1].stamp - window[0].stamp if window else None,
        "stop_elapsed_s": stop_time - capture_start if stop_time is not None and capture_start is not None else None,
        "start_gap_s": window[0].stamp - capture_start if window and capture_start is not None else None,
        "end_gap_s": ended - window[-1].stamp if window and ended is not None else None,
        "max_gap_s": max((after.stamp - before.stamp for before, after in pairwise(window)), default=None),
    }


def rss_window_samples(
    window: list[ProcessSample],
    end: float,
    duration_s: float = LONG_RSS_MEDIAN_WINDOW_S,
) -> list[ProcessSample] | None:
    start = end - duration_s
    selected = [sample for sample in window if start <= sample.stamp <= end]
    if (not selected
            or abs(selected[0].stamp - start) > MAX_SAMPLE_GAP_S
            or abs(selected[-1].stamp - end) > MAX_SAMPLE_GAP_S):
        return None
    return selected


def median_rss_bytes(readings: list[int]) -> int | None:
    return round(statistics.median(readings)) if readings else None


def long_rss_growth_pct(
    minute5: list[ProcessSample],
    minute30: list[ProcessSample],
) -> float | None:
    if not minute5 or not minute30:
        return None
    first = statistics.median(sample.rss for sample in minute5)
    last = statistics.median(sample.rss for sample in minute30)
    if first <= 0:
        return None
    return 100 * (last - first) / first


def summarize_group_rss(group: str, window: list[ProcessSample],
                        minute5: list[ProcessSample] | None,
                        minute30: list[ProcessSample] | None,
                        instance_ids: dict[ProcessIdentity, int]):
    group_peak = None
    process_peaks = {}
    for sample in window:
        readings = sample.rss_by_group[group]
        group_total = sum(readings.values())
        group_peak = group_total if group_peak is None else max(group_peak, group_total)
        for identity, rss in readings.items():
            process_peaks[identity] = max(process_peaks.get(identity, 0), rss)
    first = (median_rss_bytes([sum(sample.rss_by_group[group].values()) for sample in minute5])
             if minute5 is not None else None)
    last = (median_rss_bytes([sum(sample.rss_by_group[group].values()) for sample in minute30])
            if minute30 is not None else None)
    return {
        "peak_bytes": group_peak,
        "minute5_bytes": first,
        "minute30_bytes": last,
        "processes": [
            {
                "pid": identity[0],
                "instance_id": instance_ids[identity],
                "peak_bytes": process_peaks[identity],
                "minute5_bytes": (
                    median_rss_bytes([
                        sample.rss_by_group[group][identity]
                        for sample in minute5 if identity in sample.rss_by_group[group]
                    ])
                    if minute5 is not None else None
                ),
                "minute30_bytes": (
                    median_rss_bytes([
                        sample.rss_by_group[group][identity]
                        for sample in minute30 if identity in sample.rss_by_group[group]
                    ])
                    if minute30 is not None else None
                ),
            }
            for identity in sorted(process_peaks)
        ],
    }


async def idle_resources(process, server_identity: ProcessIdentity | None = None):
    samples = ProcessSamples(process, server_identity=server_identity)
    started = time.perf_counter()
    async with samples.watch():
        await asyncio.sleep(IDLE_WINDOW_S + IDLE_SAMPLE_BUFFER_S)
        # Transient child-process spawns/exits invalidate adjacent CPU intervals; extend up to the cap until 120 valid s.
        for _ in range(IDLE_EXTENSION_LIMIT_S):
            valid_time, _, has_gap = samples._idle_totals()
            if samples.sample_errors or has_gap or valid_time >= IDLE_WINDOW_S:
                break
            await asyncio.sleep(1)
        ended = time.perf_counter()
    return samples.idle(started, ended)


async def wait_health(port, device, model, timeout, *, expected_version):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            health = await asyncio.to_thread(get_json, port, "/health")
        except OSError:
            health = {}
        runtime = health.get("runtime", {})
        engine = health.get("engine", {})
        if (health.get("status") == "healthy" and health.get("version") == expected_version
                and engine.get("status") == "ready" and runtime.get("effective_device") == device
                and (engine.get("info") or {}).get("model") == model
                and health.get("active_sessions") == 0):
            return health
        if engine.get("status") == "error":
            raise RuntimeError("Candidate model startup reported an error")
        await asyncio.sleep(1)
    raise RuntimeError("Candidate did not reach the required ready model and device")


async def run_replay(port, process, clips, result, result_file, audit=None):
    url = f"ws://127.0.0.1:{port}/transcribe"
    # A separate, excluded warm-up. One measurement is retained per declared clip.
    try:
        warmup = await replay_trial(url, clips[0], timeout=120, connect=LOCAL_REPLAY_CONNECT)
        result["warmup_ok"] = warmup["outcome"] == "success" and bool(warmup["text"])
    except REPLAY_ERRORS as error:
        result["warmup_ok"] = False
        result["warmup_fixture_gap"] = type(error).__name__
        if not await asyncio.to_thread(has_loopback_listener, process, port):
            result["replay_stopped_reason"] = "owned-listener-unavailable-after-warmup"
            write_evidence(result_file, result)
            return
    write_evidence(result_file, result)
    result["resources"].update(await idle_resources(process))
    write_evidence(result_file, result)
    for clip in clips:
        long_trial = clip["mode"] == "long"
        started = time.perf_counter()
        resources = ProcessSamples(process) if long_trial else None
        observation = {}
        transport_failed = False
        async with resources.watch() if resources else nullcontext():
            try:
                observation = await replay_trial(url, clip, timeout=180 if long_trial else 120,
                                                 connect=LOCAL_REPLAY_CONNECT)
                hypothesis = observation["text"] or ""
                fields = {"failed": observation["outcome"] != "success"}
                latency = observation["stop_to_final_text_ms"]
            except REPLAY_ERRORS as error:
                hypothesis = latency = None
                fields = {"fixture_gap": type(error).__name__}
                transport_failed = True
            elapsed_s = time.perf_counter() - started
        scored = trial_record(
            clip, hypothesis, output_observed=hypothesis is not None,
            elapsed_s=elapsed_s, stop_to_final_ms=latency, **fields,
        )
        result["trials"].append(scored)
        write_evidence(result_file, result)
        if resources:
            result["resources"].update(resources.long(
                observation.get("stream_started_at"), observation.get("stop_requested_at"),
                observation.get("final_received_at"),
            ))
            write_evidence(result_file, result)
        if audit is not None:
            audit.observe(clip, hypothesis, scored)
        print(f"{clip['id']}: replay finalized={latency is not None}", flush=True)
        if transport_failed and not await asyncio.to_thread(has_loopback_listener, process, port):
            result["replay_stopped_reason"] = "owned-listener-unavailable-after-trial"
            write_evidence(result_file, result)
            break


def sentence_pairs(clips):
    """The #289 review pairs, with each clip used at most once as the tail."""
    quick = sorted((clip for clip in clips if clip["mode"] == "quick"), key=lambda clip: clip["id"])
    used_tails = set()
    for index, first in enumerate(quick):
        for tail in quick[index + 1:] + quick[:index]:
            if tail["id"] not in used_tails and 14 <= first["duration_s"] + tail["duration_s"] <= 25:
                used_tails.add(tail["id"])
                yield first, tail
                break


def write_sentence_pair(path, first, tail):
    with wave.open(str(path), "wb") as pair:
        pair.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        for clip in (first, tail):
            with wave.open(str(clip["audio"]), "rb") as source:
                if (source.getnchannels(), source.getsampwidth(), source.getframerate()) != (1, 2, 16000):
                    raise ValueError("Sentence pairs require mono 16 kHz PCM16 WAVs")
                pair.writeframes(source.readframes(source.getnframes()))


async def run_sentence_pairs(port, manifest, output):
    health = get_json(port, "/health")
    engine = health.get("engine", {})
    if (health.get("status") != "healthy" or engine.get("status") != "ready"
            or (engine.get("info") or {}).get("model") != "small"
            or health.get("runtime", {}).get("effective_device") != "cpu"):
        raise ValueError("Sentence-pair replay requires a ready CPU small server")

    pairs = (
        (config, first, tail)
        for config in ("close-quiet", "far-moderate")
        for first, tail in sentence_pairs(load_clips(manifest, config))
    )
    trials = []
    with tempfile.TemporaryDirectory() as directory:
        audio = Path(directory) / "pair.wav"
        for config, first, tail in pairs:
            pair_id = f"{config}-{first['id']}+{tail['id']}"
            write_sentence_pair(audio, first, tail)
            try:
                observation = await replay_trial(f"ws://127.0.0.1:{port}/transcribe", {"audio": audio},
                                                 timeout=120, connect=LOCAL_REPLAY_CONNECT)
            except REPLAY_ERRORS as error:
                row = {"id": pair_id, "dropped": 0, "doubled": False, "finalized": False,
                       "fixture_gap": type(error).__name__}
                trials.append(row)
                print(json.dumps(row), flush=True)
                break
            hypothesis = observation["text"] or ""
            reference = f"{first['reference']} {tail['reference']}"
            split = len(normalize_text(first["reference"]).split())
            end = split + len(normalize_text(tail["reference"]).split())
            score = score_text({"reference": reference, "entities": [], "chunks": [(0, split), (split, end)]},
                               hypothesis)
            # Keep the #289 length check for repeats with spelling differences.
            doubled = (score["chunk_heuristic_repeated"] > 0
                       or len(normalize_text(hypothesis).split()) > 1.3 * end)
            row = {"id": pair_id, "dropped": score["chunk_heuristic_missing"], "doubled": doubled,
                   "finalized": observation["outcome"] == "success"}
            trials.append(row)
            print(json.dumps(row), flush=True)
    summary = {"pairs": len(trials), "dropped": sum(row["dropped"] for row in trials),
               "doubled": sum(row["doubled"] for row in trials),
               "failed": sum(not row["finalized"] for row in trials)}
    write_evidence(output, {"summary": summary, "trials": trials})
    print(json.dumps(summary), flush=True)
    return bool(trials) and not (summary["dropped"] or summary["doubled"] or summary["failed"])


def verify_candidate_source(source, expected_commit):
    env = {key: value for key, value in os.environ.items() if not key.upper().startswith("GIT_")}

    def git(*args):
        # Git prints paths as UTF-8 regardless of the console code page.
        return subprocess.check_output(["git", "-C", source, *args], env=env, encoding="utf-8").strip()

    top_level = git("rev-parse", "--show-toplevel")
    if Path(top_level).resolve() != source.resolve():
        raise ValueError("GPU server source must be the candidate Git worktree root")
    head = git("rev-parse", "HEAD")
    changed = git("status", "--porcelain")
    if head != expected_commit or changed:
        raise ValueError("GPU server requires the clean verified candidate source commit")


def require_test_gpu():
    gpus = subprocess.check_output(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], text=True)
    if "RTX 3060 Laptop GPU" not in gpus:
        raise ValueError("The required RTX 3060 Laptop GPU is unavailable")


def gpu_owner(args):
    source = args.source.resolve()
    verify_candidate_source(source, ORIGINAL_RETAINED_CANDIDATE["commit"])
    owner = json.loads(args.pid_file.read_text(encoding="utf-8"))
    process = psutil.Process(owner["pid"])
    cwd = Path(process.cwd()).resolve()
    if not cwd.is_relative_to(source):
        raise ValueError("GPU server PID is outside the candidate checkout")
    command = process.cmdline()
    entry_point = (source / "server/src/main.py").resolve()
    if (not entry_point.is_relative_to(source) or len(command) < 2
            or not re.fullmatch(r"python(?:3(?:\.[0-9]+)?)?(?:\.exe)?", Path(process.exe()).name, re.IGNORECASE)
            or (cwd / command[1]).resolve() != entry_point):
        raise ValueError("GPU server PID does not launch the candidate entry point")
    if not has_loopback_listener(process, owner["port"]):
        raise ValueError("GPU server PID does not own the specified loopback listener")
    require_test_gpu()
    return owner, process


async def observe_gpu(args, candidate, owner, process, output, audit_path, *, expected_version):
    health = await wait_health(owner["port"], "cuda", "large-v3-turbo", 1800, expected_version=expected_version)
    if not await asyncio.to_thread(has_loopback_listener, process, owner["port"]):
        raise ValueError("GPU server no longer owns the specified loopback listener")
    if health["runtime"].get("pack_id"):
        raise ValueError("Development CUDA replay must use the system toolkit")
    clips = load_clips(args.manifest, "gpu-close-quiet")
    result = {
        "candidate": candidate, "config": "gpu-close-quiet", "method": "source-cuda-replay",
        "device": "cuda", "model": "large-v3-turbo", "gpu": "RTX 3060 Laptop GPU",
        "resources": {}, "trials": [],
    }
    write_evidence(output, result)
    audit = None
    if audit_path:
        from scripts.sim_acceptance.entity_audit import EntityAudit

        audit = EntityAudit(audit_path, "gpu-close-quiet", candidate)
    await run_replay(owner["port"], process, clips, result, output, audit)
    return result


async def wait_for_gpu_child(launcher, pid_file):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        if launcher.poll() is not None:
            raise RuntimeError("Launched GPU server exited during startup")
        try:
            owner = json.loads(pid_file.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError):
            await asyncio.sleep(.1)
            continue
        # A Windows venv redirector can launch the Python interpreter as a child.
        process = launcher if owner["pid"] == launcher.pid else next(
            (child for child in launcher.children(recursive=True) if child.pid == owner["pid"]), None,
        )
        if process is None or not await asyncio.to_thread(has_loopback_listener, process, owner["port"]):
            raise ValueError("Launched GPU server does not own the reported loopback listener")
        return owner, process
    raise RuntimeError("Launched GPU server did not publish its PID file")


async def watch_gpu_child(launcher, process):
    while launcher.poll() is None and process.is_running():
        await asyncio.sleep(.25)
    raise RuntimeError("Launched GPU server exited during replay")


async def run_gpu(args, *, candidate=None):
    if candidate is None:
        owner, process = await asyncio.to_thread(gpu_owner, args)
        await observe_gpu(args, ORIGINAL_RETAINED_CANDIDATE, owner, process, args.output, args.entity_audit,
                          expected_version="0.9.0-beta.1")
        return
    if args.pid_file is not None:
        raise ValueError("--candidate launches its own server and cannot use --pid-file")

    source = args.source.resolve()
    verify_candidate_source(source, candidate["commit"])
    expected_version = json.loads((source / "app/package.json").read_text(encoding="utf-8"))["version"]
    server = (source / "server").resolve()
    entry_point = (server / "src/main.py").resolve()
    if not server.is_relative_to(source) or not entry_point.is_relative_to(server) or not entry_point.is_file():
        raise ValueError("Candidate checkout must provide its own server entry point")
    python = server / (".venv/Scripts/python.exe" if os.name == "nt" else ".venv/bin/python")
    if not python.is_file():
        raise ValueError("Prepare the candidate server's development venv before replay")
    require_test_gpu()
    output_dir = args.output.resolve().parent
    output_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="eve-cuda-", dir=output_dir) as directory:
        scratch = Path(directory)
        pid_file = scratch / "server.pid"
        cache = output_dir / "hf"
        env = {**os.environ, "TEMP": str(scratch), "TMP": str(scratch),
               "HF_HOME": str(cache), "HF_HUB_CACHE": str(cache / "hub"),
               "HUGGINGFACE_HUB_CACHE": str(cache / "hub"), "HF_HUB_DISABLE_IMPLICIT_TOKEN": "1",
               "PYTHONNOUSERSITE": "1", "MURMUR_HOST": "127.0.0.1", "MURMUR_PORT": "0",
               "MURMUR_PID_FILE": str(pid_file), "MURMUR_SETTINGS_FILE": str(scratch / "settings.json"),
               "MURMUR_PERF_TRACE": "1", "MURMUR_WHISPER_MODEL": "large-v3-turbo", "MURMUR_WHISPER_DEVICE": "cuda"}
        for name in ("PYTHONPATH", "PYTHONHOME", "MURMUR_GPU_RUNTIME_DIR", "MURMUR_GPU_PACK_ID"):
            env.pop(name, None)
        with ((scratch / "server.log").open("wb") as log,
              launch_owned_process([str(python), "-B", str(entry_point)], cwd=server, env=env, stdout=log) as launcher):
            owner, process = await wait_for_gpu_child(launcher, pid_file)
            audit_path = scratch / "audit.json" if args.entity_audit else None
            replay_task = asyncio.create_task(observe_gpu(
                args, candidate, owner, process, scratch / "evidence.json", audit_path,
                expected_version=expected_version,
            ))
            watch_task = asyncio.create_task(watch_gpu_child(launcher, process))
            try:
                done, _ = await asyncio.wait((replay_task, watch_task), return_when=asyncio.FIRST_COMPLETED)
                if watch_task in done:
                    await watch_task
                result = await replay_task
                owns_listener = await asyncio.to_thread(has_loopback_listener, process, owner["port"])
                if not owns_listener or launcher.poll() is not None or result.get("replay_stopped_reason"):
                    raise RuntimeError("Launched GPU server was lost during replay")
                if audit_path is not None and audit_path.is_file():
                    write_evidence(args.entity_audit, json.loads(audit_path.read_text(encoding="utf-8")))
                write_evidence(args.output, result)
            finally:
                for task in (replay_task, watch_task):
                    task.cancel()
                await asyncio.gather(replay_task, watch_task, return_exceptions=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path)
    parser.add_argument("--pid-file", type=Path, help="PID file for the original candidate's external server")
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    add_candidate_argument(parser)
    parser.add_argument("--entity-audit", type=Path)
    parser.add_argument("--sentence-pairs", type=int, metavar="PORT", help="Replay #289 pairs on a local CPU small server")
    args = parser.parse_args()
    if args.sentence_pairs is not None:
        if any(value is not None for value in (args.source, args.pid_file, args.candidate, args.entity_audit)):
            parser.error("--sentence-pairs uses only --manifest and --output")
        return int(not asyncio.run(run_sentence_pairs(args.sentence_pairs, args.manifest, args.output)))
    if args.source is None:
        parser.error("--source is required for GPU replay")
    if (args.candidate is None) == (args.pid_file is None):
        parser.error("provide --candidate to launch a server, or --pid-file for the original candidate")
    candidate = resolve_candidate(parser, args.candidate) if args.candidate is not None else None
    asyncio.run(run_gpu(args, candidate=candidate))


if __name__ == "__main__":
    raise SystemExit(main())
