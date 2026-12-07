"""Exercise the replay observer against an isolated local protocol peer, not a speech model."""
import asyncio
import copy
import json
from pathlib import Path
import wave
import sys

import pytest
from websockets.asyncio.server import serve

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.perf_regression_benchmark import (
    DEFAULT_FRAME_SAMPLES, LEGACY_FRAME_SAMPLES, MAX_FRAME_SAMPLES,
    compare_records, frame_pacing_delay, load_manifest, main, make_record,
    measurement_policy_id_for_frame_samples, replay_trial, validate_url,
)
from scripts.validation_harness import BASE_FIXTURE_RECORD, load_records_file, validate_record_dict


def test_replay_rejects_remote_servers_and_fixture_provenance(tmp_path):
    """Explicit external test inputs cannot target remote services or pretend fixtures are artifacts."""
    for url in ('ws://example.com/transcribe', 'wss://localhost/transcribe',
                'ws://user:password@localhost/transcribe', 'ws://localhost/transcribe?secret=x'):
        with pytest.raises(ValueError):
            validate_url(url)
    manifest = {'record': copy.deepcopy(BASE_FIXTURE_RECORD), 'clips': [{}]}
    path = tmp_path / 'manifest.json'
    path.write_text(json.dumps(manifest), encoding='utf-8')
    with pytest.raises(ValueError, match='provenance'):
        load_manifest(path)


@pytest.mark.asyncio
async def test_replay_observes_real_protocol_receipt_and_leaves_outputs_unavailable(tmp_path):
    """Stream synthetic PCM through a real socket and observe separate first-partial/final boundaries."""
    audio = tmp_path / 'synthetic.wav'
    with wave.open(str(audio), 'wb') as wav:
        wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        wav.writeframes(b'\0\0' * 1600)
    reference = tmp_path / 'reference.txt'
    reference.write_text('safe test', encoding='utf-8')
    seen = {}

    async def peer(ws):
        start = json.loads(await ws.recv())
        seen['start'] = start
        await ws.send(json.dumps({'frame': 'control', 'type': 'ready'}))
        from audio.parser import parse_audio_frame
        frames = []
        partial_sent = False
        while True:
            message = await ws.recv()
            if isinstance(message, bytes):
                parsed = parse_audio_frame(message)
                frames.append((parsed.sequence, parsed.sample_count))
                if not partial_sent:
                    await ws.send(json.dumps({'frame': 'text', 'type': 'partial', 'text': 'safe'}))
                    partial_sent = True
            else:
                stop = json.loads(message)
                assert stop['type'] == 'stop'
                break
        seen['frames'] = frames
        await ws.send(json.dumps({'frame': 'text', 'type': 'final', 'text': 'safe test',
            'perf': {'session_id': start['trace_id'], 'lock_wait_ms': 1.25,
                     'model_inference_ms': 2.5}}))

    clip = {'audio': audio, 'reference': reference, 'duration': 0.1,
            'speaker_stratum': 'synthetic_peer', 'content_domain': 'general_english'}
    async with serve(peer, '127.0.0.1', 0) as server:
        port = server.sockets[0].getsockname()[1]
        observation = await replay_trial(f'ws://127.0.0.1:{port}/transcribe', clip)
    assert DEFAULT_FRAME_SAMPLES == 128
    assert seen['frames'] == [(seq, 128) for seq in range(12)] + [(12, 64)]
    assert sum(count for _, count in seen['frames']) == 1600
    assert observation['outcome'] == 'success'
    assert observation['first_partial_ms'] >= 0
    assert observation['stop_to_final_text_ms'] >= 0
    assert observation['stream_started_at'] < observation['stop_requested_at'] <= observation['final_received_at']
    assert observation['stop_to_final_text_ms'] == pytest.approx(
        (observation['final_received_at'] - observation['stop_requested_at']) * 1000)
    record = make_record(BASE_FIXTURE_RECORD, clip, observation, run_id='synthetic-test',
        trial_id='synthetic-01', repetition=1, repetitions=2, warmup=False, raw=True)
    assert validate_record_dict(record) == []
    assert record['trial_metadata']['evidence_type'] == 'replay'
    assert record['stage_timings']['measurement_policy_id'] == 'b4_replay_explicit_stop_v1_frame_128'
    assert record['stage_timings']['model_inference_ms'] == 2.5
    for stage in ('actual_insertion_ms', 'clipboard_write_ms', 'final_to_history_ms', 'final_to_display_ms'):
        assert record['stage_timings'][stage] is None
    assert record['evaluation']['wer'] == 0
    assert all(value is None for value in record['resources'].values())


def test_comparison_does_not_accept_missing_evidence_or_mixed_settings():
    """Before/after comparisons enforce matching strata and do not approve optimizations from replay alone."""
    before = copy.deepcopy(BASE_FIXTURE_RECORD)
    after = copy.deepcopy(before)
    after['build_info']['commit'] = '1' * 40
    thresholds = {'minimum_samples': 20, 'latency_absolute_ms': 200,
                  'latency_relative': 0.10, 'wer_absolute': 0.01}
    result = compare_records([before], [after], thresholds)[0]
    assert result['checks']['p95_ms'] == 'unavailable'
    assert result['checks']['actual_insertion'] == 'manual_required'
    assert result['optimization_accepted'] is False
    after['configuration']['beam_size'] += 1
    with pytest.raises(ValueError, match='strata'):
        compare_records([before], [after], thresholds)
    with pytest.raises(ValueError, match='Duplicate'):
        compare_records([before, before], [after, after], thresholds)


@pytest.mark.parametrize('text,empty', [(None, False), ('', True), (' \t\n', True), ('safe speech', False)])
def test_only_observed_empty_finals_count_as_empty_results(tmp_path, text, empty):
    """A failed request has no observed output; whitespace finals are empty speech results."""
    reference = tmp_path / 'reference.txt'
    reference.write_text('safe speech', encoding='utf-8')
    clip = {'reference': reference, 'duration': 1.0,
            'speaker_stratum': 'synthetic_peer', 'content_domain': 'general_english'}
    observation = {'text': text, 'outcome': 'unexpected_failure' if text is None else 'success',
                   'first_partial_ms': None, 'last_audio_ms': None,
                   'stop_to_final_text_ms': None, 'server_perf': None}
    record = make_record(BASE_FIXTURE_RECORD, clip, observation, run_id='synthetic-test',
                         trial_id='empty-boundary', repetition=1, repetitions=2, warmup=False, raw=True)
    assert record['evaluation']['output_empty'] is empty
    from scripts.validation_harness import stratify_and_summarize
    summary = stratify_and_summarize([record])[0]
    assert summary.empty_on_expected_speech_count == int(empty)
    assert summary.unexpected_failures == int(text is None)


def test_manifest_fingerprints_exact_corpus_and_respects_external_paths(tmp_path):
    """Changed replay audio or references change the grouping identity before measurement."""
    audio = tmp_path / 'script.wav'
    with wave.open(str(audio), 'wb') as wav:
        wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        wav.writeframes(b'\0\0' * 1600)
    reference = tmp_path / 'reference.txt'
    reference.write_text('safe scripted speech', encoding='utf-8')
    record = copy.deepcopy(BASE_FIXTURE_RECORD)
    record['build_info'].update(commit='1' * 40, artifact_sha256='2' * 64)
    record['trial_metadata'].update(evidence_type='replay', warmup_policy='one_excluded_per_clip')
    manifest = {'record': record, 'clips': [{'audio': 'script.wav', 'reference': 'reference.txt',
        'speaker_stratum': 'synthetic_peer', 'content_domain': 'general_english'}]}
    path = tmp_path / 'manifest.json'
    path.write_text(json.dumps(manifest), encoding='utf-8-sig')
    before, clips = load_manifest(path)
    assert clips[0]['duration'] == 0.1
    reference.write_text('changed safe script', encoding='utf-8')
    after, _ = load_manifest(path)
    assert before['trial_metadata']['corpus_id'] != after['trial_metadata']['corpus_id']


def test_predeclared_guardrails_reject_slower_and_less_accurate_candidate():
    """A candidate cannot trade latency or quality regressions for an optimization claim."""
    before, after = [], []
    for index in range(20):
        old = copy.deepcopy(BASE_FIXTURE_RECORD)
        old['trial_metadata'].update(trial_id=f'trial-{index}', repetition_index=index, total_repetitions=20)
        old['stage_timings']['stop_to_final_text_ms'] = 500
        new = copy.deepcopy(old)
        new['build_info']['commit'] = '1' * 40
        new['stage_timings']['stop_to_final_text_ms'] = 800
        new['evaluation'].update(word_errors=2, wer=0.2, wer_fraction='2/10 = 20.0%')
        before.append(old)
        after.append(new)
    thresholds = {'minimum_samples': 20, 'latency_absolute_ms': 200,
                  'latency_relative': 0.10, 'wer_absolute': 0.01}
    checks = compare_records(before, after, thresholds)[0]['checks']
    assert checks['p50_ms'] == checks['p95_ms'] == checks['wer'] == 'fail'
    assert checks['cpu_ram'] == checks['actual_insertion'] == 'manual_required'


@pytest.mark.asyncio
async def test_replay_chunking_math_and_pacing_across_cadences(tmp_path):
    """Verify default 128-sample and 3200-sample chunking math, pacing delays, and invalid bounds."""
    total_samples = 3500
    audio = tmp_path / 'cadence.wav'
    with wave.open(str(audio), 'wb') as wav:
        wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        wav.writeframes(b'\0\0' * total_samples)
    reference = tmp_path / 'reference.txt'
    reference.write_text('safe test', encoding='utf-8')
    clip = {'audio': audio, 'reference': reference, 'duration': total_samples / 16000,
            'speaker_stratum': 'synthetic_peer', 'content_domain': 'general_english'}

    from audio.parser import parse_audio_frame
    observed_batches = []

    async def peer(ws):
        await ws.recv()
        await ws.send(json.dumps({'frame': 'control', 'type': 'ready'}))
        counts = []
        while True:
            message = await ws.recv()
            if isinstance(message, bytes):
                parsed = parse_audio_frame(message)
                assert parsed.sequence == len(counts)
                counts.append(parsed.sample_count)
            else:
                assert json.loads(message)['type'] == 'stop'
                break
        observed_batches.append(counts)
        await ws.send(json.dumps({'frame': 'text', 'type': 'final', 'text': 'safe test'}))

    async with serve(peer, '127.0.0.1', 0) as server:
        port = server.sockets[0].getsockname()[1]
        url = f'ws://127.0.0.1:{port}/transcribe'
        default_obs = await replay_trial(url, clip)
        legacy_obs = await replay_trial(url, clip, frame_samples=LEGACY_FRAME_SAMPLES)

    assert default_obs['outcome'] == 'success'
    assert legacy_obs['outcome'] == 'success'
    assert observed_batches == [
        [128] * 27 + [44],
        [3200, 300],
    ]
    assert default_obs['stop_requested_at'] - default_obs['stream_started_at'] >= 0.18
    assert legacy_obs['stop_requested_at'] - legacy_obs['stream_started_at'] >= 0.18
    assert frame_pacing_delay(10.0, 128, 10.0) == pytest.approx(0.008)
    assert frame_pacing_delay(10.0, 256, 10.008) == pytest.approx(0.008)
    assert frame_pacing_delay(10.0, 128, 10.020) == 0.0
    assert frame_pacing_delay(10.0, 3200, 10.0) == pytest.approx(0.200)

    connect_called = False

    def fail_if_connected(*_args, **_kwargs):
        nonlocal connect_called
        connect_called = True
        raise AssertionError('Invalid frame_samples must fail before connect')

    for bad_frame_samples in (0, -1, MAX_FRAME_SAMPLES + 1, True, 128.5):
        with pytest.raises(ValueError, match='frame_samples'):
            await replay_trial('ws://127.0.0.1:51717/transcribe', clip,
                               connect=fail_if_connected, frame_samples=bad_frame_samples)
    assert not connect_called


@pytest.mark.asyncio
async def test_cli_records_frame_cadence_and_blocks_cross_cadence_compare(tmp_path):
    """CLI defaults to 128, allows 3200, writes cadence in report headers, and blocks mismatched compares."""
    ext_dir = tmp_path / 'external'
    ext_dir.mkdir()
    audio = ext_dir / 'sample.wav'
    with wave.open(str(audio), 'wb') as wav:
        wav.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        wav.writeframes(b'\0\0' * 320)
    reference = ext_dir / 'sample.txt'
    reference.write_text('safe speech', encoding='utf-8')

    template = copy.deepcopy(BASE_FIXTURE_RECORD)
    template['build_info'].update(commit='1' * 40, artifact_sha256='2' * 64, clean_tree=True)
    template['trial_metadata'].update(evidence_type='replay', warmup_policy='one_excluded_per_clip')
    manifest_before = ext_dir / 'manifest_before.json'
    manifest_before.write_text(json.dumps({
        'record': template,
        'clips': [{'audio': 'sample.wav', 'reference': 'sample.txt',
                   'speaker_stratum': 'synthetic_peer', 'content_domain': 'general_english'}],
    }), encoding='utf-8')

    after_template = copy.deepcopy(template)
    after_template['build_info']['commit'] = '3' * 40
    manifest_after = ext_dir / 'manifest_after.json'
    manifest_after.write_text(json.dumps({
        'record': after_template,
        'clips': [{'audio': 'sample.wav', 'reference': 'sample.txt',
                   'speaker_stratum': 'synthetic_peer', 'content_domain': 'general_english'}],
    }), encoding='utf-8')

    from audio.parser import parse_audio_frame
    seen_runs = []

    async def peer(ws):
        await ws.recv()
        await ws.send(json.dumps({'frame': 'control', 'type': 'ready'}))
        counts = []
        while True:
            message = await ws.recv()
            if isinstance(message, bytes):
                counts.append(parse_audio_frame(message).sample_count)
            else:
                assert json.loads(message)['type'] == 'stop'
                break
        seen_runs.append(counts)
        await ws.send(json.dumps({'frame': 'text', 'type': 'final', 'text': 'safe speech'}))

    out_default_before = ext_dir / 'default_before.ndjson'
    acc_default_before = ext_dir / 'default_before_acc.json'
    out_default_after = ext_dir / 'default_after.ndjson'
    out_legacy_after = ext_dir / 'legacy_after.ndjson'
    acc_legacy_after = ext_dir / 'legacy_after_acc.json'

    def run_cli(argv):
        return main(argv)

    async with serve(peer, '127.0.0.1', 0) as server:
        url = f'ws://127.0.0.1:{server.sockets[0].getsockname()[1]}/transcribe'
        for manifest, output, acc_out, extra in (
            (manifest_before, out_default_before, acc_default_before, []),
            (manifest_after, out_default_after, None, []),
            (manifest_after, out_legacy_after, acc_legacy_after, ['--frame-samples', '3200']),
        ):
            exit_code = await asyncio.to_thread(run_cli, [
                'replay', '--manifest', str(manifest), '--output', str(output),
                '--url', url, '--repetitions', '1',
                *(['--accuracy-output', str(acc_out)] if acc_out else []),
                *extra,
            ])
            assert exit_code == 0

    assert seen_runs == [
        [128, 128, 64], [128, 128, 64],
        [128, 128, 64], [128, 128, 64],
        [320], [320],
    ]
    default_records = load_records_file(out_default_before)
    legacy_records = load_records_file(out_legacy_after)
    assert all(r['stage_timings']['measurement_policy_id'] == 'b4_replay_explicit_stop_v1_frame_128' for r in default_records)
    assert all(r['stage_timings']['measurement_policy_id'] == 'b4_replay_explicit_stop_v1_frame_3200' for r in legacy_records)

    default_acc = json.loads(acc_default_before.read_text(encoding='utf-8'))
    legacy_acc = json.loads(acc_legacy_after.read_text(encoding='utf-8'))
    assert default_acc['policy_metadata']['replay_frame_samples'] == 128
    assert default_acc['policy_metadata']['replay_frame_cadence_ms'] == 8.0
    assert default_acc['strata'][0]['stratum_key']['measurement_policy_id'] == 'b4_replay_explicit_stop_v1_frame_128'
    assert legacy_acc['policy_metadata']['replay_frame_samples'] == 3200
    assert legacy_acc['policy_metadata']['replay_frame_cadence_ms'] == 200.0
    assert legacy_acc['strata'][0]['stratum_key']['measurement_policy_id'] == 'b4_replay_explicit_stop_v1_frame_3200'

    thresholds = {'minimum_samples': 20, 'latency_absolute_ms': 200,
                  'latency_relative': 0.10, 'wer_absolute': 0.01}
    with pytest.raises(ValueError, match='strata'):
        compare_records(default_records, legacy_records, thresholds)

    # Matching 128-sample runs compare cleanly.
    matched = compare_records(default_records, load_records_file(out_default_after), thresholds)
    assert matched[0]['stratum']['measurement_policy_id'] == 'b4_replay_explicit_stop_v1_frame_128'

    # Legacy pre-#400 3200-sample reports still compare with explicit --frame-samples 3200 runs, never with 128.
    pre_400_legacy = copy.deepcopy(default_records)
    for rec in pre_400_legacy:
        rec['stage_timings']['measurement_policy_id'] = 'b4_replay_explicit_stop_v1'
    with pytest.raises(ValueError, match='strata'):
        compare_records(pre_400_legacy, load_records_file(out_default_after), thresholds)
    matched_legacy = compare_records(pre_400_legacy, legacy_records, thresholds)
    assert matched_legacy[0]['stratum']['measurement_policy_id'] == 'b4_replay_explicit_stop_v1_frame_3200'

    # CLI rejects invalid --frame-samples before creating output.
    rejected_out = ext_dir / 'rejected.ndjson'
    assert main(['replay', '--manifest', str(manifest_before), '--output', str(rejected_out), '--frame-samples', '0']) == 1
    assert not rejected_out.exists()
    assert measurement_policy_id_for_frame_samples(DEFAULT_FRAME_SAMPLES) == 'b4_replay_explicit_stop_v1_frame_128'
