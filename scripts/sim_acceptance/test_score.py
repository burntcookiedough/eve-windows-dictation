"""Regressions for empty attempts and proxy timing through the gate scorer."""

import hashlib
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from scripts.sim_acceptance import prepare_corpus, score
from scripts.sim_acceptance.score import CANDIDATE, ORIGINAL_RETAINED_CANDIDATE, assess, render, score_text

NEW_CANDIDATE = {
    "run_id": "45880000001",
    "artifact_id": "15110000002",
    "commit": "ab" * 20,
    "manifest_sha256": "cd" * 32,
}


class AcceptanceScoreTests(unittest.TestCase):
    def test_cli_defaults_to_the_published_beta_candidate(self):
        candidate = {"release_tag": "v0.9.0-beta.3",
                     "commit": "23f123f7a2823e07e409013cdaa2312ec5e8c25b",
                     "manifest_sha256": "4acb96288432d01e7d601085e1dbccb8872b932659552e63855b83c73cd6d450"}
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            evidence, report = root / "evidence.json", root / "report.md"
            evidence.write_text(json.dumps({"candidate": candidate, "config": "close-quiet"}), encoding="utf-8")
            args = ["score.py", "--output", str(report), str(evidence)]
            with patch("sys.argv", args):
                self.assertEqual(score.main(), 2)
            self.assertIn("published release `v0.9.0-beta.3`", report.read_text(encoding="utf-8"))
            with patch("sys.argv", [*args, "--lifecycle-run", "123"]):
                with self.assertRaises(SystemExit) as caught:
                    score.main()
                self.assertEqual(caught.exception.code, 2)

    def test_cli_scores_published_pr_evidence_against_its_pins(self):
        candidate = {"release_tag": "v0.9.0-beta.2", "commit": "ab" * 20, "manifest_sha256": "cd" * 32}
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            evidence, report = root / "evidence.json", root / "report.md"
            evidence.write_text(json.dumps({"candidate": candidate, "config": "close-quiet"}), encoding="utf-8")
            args = ["score.py", "--output", str(report), "--published-candidate", *candidate.values(), str(evidence)]
            with patch("sys.argv", args):
                self.assertEqual(score.main(), 2)
            self.assertIn("published release `v0.9.0-beta.2`", report.read_text(encoding="utf-8"))
            with patch("sys.argv", [*args, "--lifecycle-run", "123"]):
                with self.assertRaises(SystemExit) as caught:
                    score.main()
                self.assertEqual(caught.exception.code, 2)

    def test_cli_scores_the_new_candidate_across_the_full_hosted_matrix(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            evidence_files = []
            for config in score.CONFIGS[:4]:
                path = root / f"{config}.json"
                path.write_text(json.dumps({"candidate": NEW_CANDIDATE, "config": config}), encoding="utf-8")
                evidence_files.append(str(path))
            report = root / "report.md"
            pins = [NEW_CANDIDATE["run_id"], NEW_CANDIDATE["artifact_id"],
                    NEW_CANDIDATE["commit"].upper(), NEW_CANDIDATE["manifest_sha256"].upper()]
            args = ["score.py", "--output", str(report), "--candidate", *pins, *evidence_files]
            with patch("sys.argv", [*args, "--lifecycle-run", NEW_CANDIDATE["run_id"]]):
                self.assertEqual(score.main(), 2)  # Fixtures leave the measurement gates open.
            markdown = report.read_text(encoding="utf-8")
            for pin in NEW_CANDIDATE.values():
                self.assertIn(pin, markdown)
            with patch("sys.argv", [*args, "--lifecycle-run", ORIGINAL_RETAINED_CANDIDATE["run_id"]]):
                with self.assertRaisesRegex(ValueError, "Lifecycle run must match"):
                    score.main()

    def test_cli_binds_three_asset_release_evidence_to_the_checksums_file(self):
        candidate = {"release_tag": "v0.9.0-beta.4", "commit": "ab" * 20, "checksums_sha256": "cd" * 32}
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            evidence, report = root / "evidence.json", root / "report.md"
            evidence.write_text(json.dumps({"candidate": candidate, "config": "close-quiet"}), encoding="utf-8")
            args = ["score.py", "--output", str(report), str(evidence)]
            with patch("sys.argv", [*args, "--published-checksums-candidate", *candidate.values()]):
                self.assertEqual(score.main(), 2)
            self.assertIn("SHA256SUMS.txt SHA-256 `" + candidate["checksums_sha256"], report.read_text(encoding="utf-8"))
            with patch("sys.argv", [*args, "--published-candidate", *candidate.values()]):
                with self.assertRaisesRegex(ValueError, "Every evidence file"):
                    score.main()

    def test_rejects_evidence_that_does_not_match_the_exact_expected_tuple(self):
        evidence = {"candidate": NEW_CANDIDATE, "config": "close-quiet"}
        with self.assertRaisesRegex(ValueError, "Every evidence file"):
            render([evidence], None, None)
        mismatches = [{**NEW_CANDIDATE, key: ORIGINAL_RETAINED_CANDIDATE[key]} for key in NEW_CANDIDATE]
        mismatches.extend((None, {"commit": NEW_CANDIDATE["commit"]}, {**NEW_CANDIDATE, "extra": True}))
        for candidate in mismatches:
            with self.subTest(candidate=candidate):
                with self.assertRaisesRegex(ValueError, "Every evidence file"):
                    render([evidence, {"candidate": candidate, "config": "far-quiet"}], None, None,
                           expected_candidate=NEW_CANDIDATE)

    def test_cli_rejects_malformed_candidate_override(self):
        with tempfile.TemporaryDirectory() as temp:
            report = Path(temp) / "report.md"
            for field, malformed in (("run_id", "0"), ("artifact_id", "12.3"), ("commit", "g" * 40),
                                     ("manifest_sha256", "a" * 63)):
                with self.subTest(field=field):
                    pins = {**NEW_CANDIDATE, field: malformed}
                    with patch("sys.argv", ["score.py", "--output", str(report), "--candidate", *pins.values()]):
                        with self.assertRaises(SystemExit) as caught:
                            score.main()
                        self.assertEqual(caught.exception.code, 2)
                    self.assertFalse(report.exists())

    def test_observed_empty_and_unobservable_are_distinct(self):
        clip = {"reference": "Ship thirty cases", "entities": [[1, 2, "number"]]}
        self.assertEqual(score_text(clip, "")["word_errors"], 3)
        self.assertEqual(score_text(clip, "")["entities_exact"], 0)
        self.assertNotIn("word_errors", score_text(clip, None))

    def test_vocab_requires_exact_reference_position(self):
        clip = {"reference": "At nine Lucy named twenty one", "entities": [[4, 6, "number"]]}
        same_words = score_text(clip, "At 9 Lucy named twenty one")
        self.assertEqual(same_words["entities_exact"], 1)
        self.assertEqual(same_words["entities_literal_exact"], 1)
        normalized = score_text(clip, "At nine Lucy named 21")
        self.assertEqual(normalized["entities_exact"], 1)
        self.assertEqual(normalized["entities_literal_exact"], 0)
        swapped = score_text(clip, "At twenty one Lucy named nine")
        self.assertEqual(swapped["entities_exact"], 0)
        self.assertEqual(swapped["entities_literal_exact"], 0)

    def test_entity_scorer_accepts_normalization_artifacts_and_rejects_genuine_errors(self):
        # Category "a" cases from beta1-entity-scoring-audit.md: number formats,
        # titles, British spellings, and excluded indefinite-pronoun "one".
        artifact_cases = (
            ("WE SAW TEN AND TWELVE SHIPS", "We saw 10 and 12 ships.", 2, 0),
            ("THE SIXTH OF EIGHTEEN THIRTY", "The 6th of 1830.", 2, 0),
            ("WE SAW THREE CASES", "We saw 3wir cases.", 1, 0),
            ("IN EIGHTEEN FORTY EIGHT THEN EIGHTEEN FIFTY ONE AND EIGHTEEN FIFTY THREE",
             "In 1848, then 1851 and 1853.", 3, 0),
            ("SHIP NINETEEN AND FIFTEEN AND THIRTY CASES", "Ship 19 and 15 and 30 cases.", 3, 0),
            ("THE AMPHITHEATRE OPENED", "The amphitheater opened.", 1, 0),
        )
        for reference, hypothesis, expected_hits, expected_literal in artifact_cases:
            with self.subTest(reference=reference):
                clip = {"reference": reference, "entities": prepare_corpus.entity_spans(reference)}
                scored = score_text(clip, hypothesis)
                self.assertEqual(scored["entities_expected"], expected_hits)
                self.assertEqual(scored["entities_exact"], expected_hits)
                self.assertEqual(scored["entities_literal_exact"], expected_literal)

        title_and_spelling = {
            "reference": "Mr. Gray chose twenty one colours.",
            "entities": [[0, 1, "name-or-term"], [3, 5, "number"], [5, 6, "name-or-term"]],
        }
        scored = score_text(title_and_spelling, "Mister Gray chose 21 colors.")
        self.assertEqual(scored["entities_exact"], 3)
        self.assertEqual(scored["entities_literal_exact"], 0)

        pronoun_ref = "EVERY ONE COULD MEET LOUIS"
        pronoun_clip = {"reference": pronoun_ref, "entities": prepare_corpus.entity_spans(pronoun_ref)}
        self.assertEqual(pronoun_clip["entities"], [[4, 5, "name-or-term"]])
        pronoun_scored = score_text(pronoun_clip, "Everyone could meet Louis.")
        self.assertEqual(pronoun_scored["entities_expected"], 1)
        self.assertEqual(pronoun_scored["entities_exact"], 1)

        # Category "c" genuine recognition errors (plus category "b" rare variant)
        # from beta1-entity-scoring-audit.md must still fail.
        genuine_errors = (
            ("SHIP THIRTY CASES", "Ship third cases."),
            ("SHIP NINETEEN CASES", "Ship 19th cases."),
            ("SHIP FIFTEEN CASES", "Ship 15th cases."),
            ("HE LEFT FRANCE TODAY", "He left from today."),
            ("KING LOUIS ARRIVED", "King Louise arrived."),
            ("KING LOUIS ARRIVED", "King Luis arrived."),
        )
        for reference, hypothesis in genuine_errors:
            with self.subTest(reference=reference, hypothesis=hypothesis):
                clip = {"reference": reference, "entities": prepare_corpus.entity_spans(reference)}
                scored = score_text(clip, hypothesis)
                self.assertEqual(scored["entities_expected"], 1)
                self.assertEqual(scored["entities_exact"], 0)

    def test_report_gates_on_normalized_entities_at_85_pct_and_discloses_literal_score(self):
        passing_trials = [
            {"id": f"Q{index:02}", "mode": "quick", "reference_words": 10, "word_errors": 0,
             "entities_expected": 3, "entities_exact": 3, "entities_literal_exact": 2}
            for index in range(1, 21)
        ] + [
            {"id": "L01", "mode": "long", "duration_s": 1800, "reference_words": 100, "word_errors": 0,
             "entities_expected": 32, "entities_exact": 28, "entities_literal_exact": 28}
        ]
        report, _ = render([{"candidate": CANDIDATE, "config": "close-quiet", "trials": passing_trials}], None, None)
        self.assertIn("literal score disclosed", report)
        entity_row = next(
            line for line in report.splitlines()
            if line.startswith("| close-quiet | Names / numbers / terms |")
        )
        self.assertIn("| ≥ 85% exact |", entity_row)
        self.assertIn("Whisper-normalized: 95.652% (88/92,", entity_row)
        self.assertIn("literal 73.913% (68/92)", entity_row)
        self.assertTrue(entity_row.endswith("| PASS |"), entity_row)

        failing_trials = [
            {**row, "entities_exact": 2 if row["mode"] == "quick" else 28}
            for row in passing_trials
        ]
        gates = {row[1]: row for row in assess("close-quiet", {"trials": failing_trials})}
        self.assertEqual(gates["Names / numbers / terms"][4], "FAIL")
        self.assertIn("73.913% (68/92,", gates["Names / numbers / terms"][3])

        legacy_trials = [{key: value for key, value in row.items() if key != "entities_literal_exact"}
                         for row in passing_trials]
        for trials, label in (
            (legacy_trials, "literal"),
            ([*legacy_trials[:-1], passing_trials[-1]], "Whisper-normalized + literal"),
        ):
            with self.subTest(label=label):
                report, _ = render([{"candidate": CANDIDATE, "config": "close-quiet", "trials": trials}], None, None)
                entity_row = next(
                    line for line in report.splitlines()
                    if line.startswith("| close-quiet | Names / numbers / terms |")
                )
                self.assertIn(f"| {label}: 95.652% (88/92,", entity_row)
                self.assertTrue(entity_row.endswith("| PASS |"), entity_row)

    def test_missing_gpu_insertion_stays_open_when_replay_exceeds_limit(self):
        evidence = {"trials": [{"id": "Q01", "mode": "quick", "stop_to_final_ms": 900}]}
        rows = assess("gpu-close-quiet", evidence)
        status = {metric: value for _, metric, _, _, value in rows}
        self.assertEqual(status["Insertion / clipboard"], "OPEN")
        self.assertEqual(status["Quick stop → insert"], "OPEN")

    def test_partial_bad_trial_does_not_decide_rates_or_percentiles(self):
        trials = [
            {"id": "Q01", "mode": "quick", "reference_words": 10, "word_errors": 10,
             "entities_expected": 1, "entities_exact": 0, "stop_to_insert_ms": 4000},
            {"id": "Q02", "mode": "quick", "reference_words": 10, "entities_expected": 1},
        ]
        gates = {row[1]: row for row in assess("close-quiet", {"trials": trials})}
        for metric in ("Quick WER", "Names / numbers / terms", "Quick stop → insert"):
            self.assertEqual(gates[metric][4], "OPEN", metric)
        self.assertIn("2 attempted", gates["Quick WER"][3])
        self.assertIn("20 attempted reference words", gates["Quick WER"][3])
        self.assertIn("2 attempted entities", gates["Names / numbers / terms"][3])

    def test_confirmed_empty_trials_are_deletions_even_without_legacy_error_counts(self):
        trials = [
            {"id": f"Q{index:02}", "mode": "quick", "reference_words": 10,
             "entities_expected": 1, "empty": True, "output_observed": True}
            for index in range(1, 21)
        ]
        gates = {row[1]: row for row in assess("close-quiet", {"trials": trials})}
        self.assertEqual(gates["Quick WER"][4], "FAIL")
        self.assertIn("200/200", gates["Quick WER"][3])

    def test_long_heuristic_flags_short_repeat_and_single_word_survivor(self):
        clip = {"reference": "hello world a difficult passage ends here today", "entities": [],
                "chunks": [[0, 2], [2, 7], [7, 8]]}
        scored = score_text(clip, "hello world hello world passage today")
        self.assertEqual(scored["chunk_heuristic_repeated"], 1)
        self.assertEqual(scored["chunk_heuristic_missing"], 1)

    def test_legacy_long_clean_heuristic_leaves_strict_chunk_gate_open(self):
        long = {"id": "L01", "mode": "long", "duration_s": 1800, "chunks_expected": 2,
                "chunks_missing": 0, "chunks_repeated": 0}
        gates = {row[1]: row for row in assess("close-quiet", {"trials": [long]})}
        self.assertEqual(gates["Long chunks"][4], "OPEN")
        report, _ = render([{"candidate": CANDIDATE, "config": "close-quiet", "trials": [long]}], None, None)
        self.assertIn("| close-quiet | Legacy transcript alignment | 2 | 0 | 0 |", report)

    def test_long_rss_requires_coverage(self):
        evidence = {"resources": {"long_sample_count": 1, "long_peak_rss_gib": 1.0}}
        gates = {row[1]: row for row in assess("close-quiet", evidence)}
        self.assertEqual(gates["Long peak RSS"][4], "OPEN")

    def test_long_rss_uses_sampled_window_shape_to_pass_or_fail_and_rejects_gaps(self):
        valid_window = {
            "duration_s": 1803.0, "sampled_s": 1802.9, "stop_elapsed_s": 1800.1,
            "start_gap_s": 0.05, "end_gap_s": 0.05, "max_gap_s": 1.02,
        }
        passing = {"resources": {
            "long_peak_rss_gib": 1.125, "long_rss_growth_pct": 2.5,
            "long_sample_count": 1803, "long_window_sample_count": 1803,
            "long_sample_errors": 0, "long_rss_window": valid_window,
        }}
        gates = {row[1]: row for row in assess("far-moderate", passing)}
        self.assertEqual(gates["Long peak RSS"][4], "PASS")
        self.assertEqual(gates["Long RSS growth, minute 5 → 30"][4], "PASS")
        self.assertIn("1803.0s, max gap 1.02s, end gap 0.05s", gates["Long peak RSS"][3])

        failing = {"resources": {**passing["resources"], "long_peak_rss_gib": 2.6, "long_rss_growth_pct": 16.0}}
        gates = {row[1]: row for row in assess("close-quiet", failing)}
        self.assertEqual(gates["Long peak RSS"][4], "FAIL")
        self.assertEqual(gates["Long RSS growth, minute 5 → 30"][4], "FAIL")

        for bad_field, bad_value in (("end_gap_s", 3.5), ("max_gap_s", 3.0), ("stop_elapsed_s", 1790.0)):
            with self.subTest(bad_field=bad_field):
                claimed = {"resources": {
                    **passing["resources"], "long_rss_window_covered": True,
                    "long_rss_window": {**valid_window, bad_field: bad_value},
                }}
                gates = {row[1]: row for row in assess("far-moderate", claimed)}
                self.assertEqual(gates["Long peak RSS"][4], "OPEN")
                self.assertEqual(gates["Long RSS growth, minute 5 → 30"][4], "OPEN")
                self.assertIn("window coverage unverified", gates["Long peak RSS"][3])

    def test_robustness_preserves_positive_leak_and_forced_exit(self):
        evidence = {"candidate": CANDIDATE, "robustness": {
            "canary-off": {"status": "OPEN", "matches": 1, "canary_inserted": False},
            "cancel-capture": {"status": "PASS", "cancellation_phase_reached": True,
                               "close_request_sent": True, "exit_path": "forced-after-timeout"},
            "cancel-final": {"status": "PASS"},
            "immediate-stop": {"status": "PASS", "stop_in_window": False},
        }}
        report, _ = render([evidence], None, None)
        for metric, status in (("Canary omitted from logs with tracing off", "FAIL"),
                               ("Cancel during capture and next Quick", "FAIL"),
                               ("Cancel during finalization and next Quick", "OPEN"),
                               ("Immediate stop and next Quick", "OPEN")):
            row = next(line for line in report.splitlines() if metric in line)
            self.assertTrue(row.endswith(f"| {status} |"), row)

    def test_history_report_binds_verified_zip_to_its_workflow_run(self):
        for expected in (ORIGINAL_RETAINED_CANDIDATE, NEW_CANDIDATE):
            with self.subTest(commit=expected["commit"]):
                self.check_history_candidate(expected)

    def test_immediate_stop_scores_numeric_app_timing_even_with_a_claimed_pass(self):
        for measured, status in ((280, "PASS"), (None, "OPEN"), (400, "OPEN"), (True, "OPEN")):
            with self.subTest(measured=measured):
                observation = {"status": "PASS", "stop_in_window": True,
                               "stop_sent": True, "stop_key_observed": True,
                               "stop_elapsed_ms": 250, "stop_key_elapsed_ms": 260,
                               "app_stop_elapsed_ms": measured}
                evidence = {"candidate": CANDIDATE, "robustness": {"immediate-stop": observation}}
                report, _ = render([evidence], None, None)
                row = next(line for line in report.splitlines() if "Immediate stop and next Quick" in line)
                self.assertTrue(row.endswith(f"| {status} |"), row)

    def check_history_candidate(self, expected):
        with tempfile.TemporaryDirectory() as temp:
            artifact = Path(temp) / "history.zip"
            with zipfile.ZipFile(artifact, "w") as archive:
                archive.writestr("functional-history-evidence.json", json.dumps({
                    "overallStatus": "passed",
                    "candidateSource": {"runId": expected["run_id"], "artifactId": expected["artifact_id"]},
                    "candidateCommit": expected["commit"],
                    "manifestSha256": expected["manifest_sha256"],
                }))
            metadata = Path(temp) / "metadata.json"
            metadata.write_text(json.dumps({
                "id": 456, "name": "eve-retained-history-evidence-123",
                "workflow_run": {"id": 123},
                "digest": "sha256:" + hashlib.sha256(artifact.read_bytes()).hexdigest(),
                "size_in_bytes": artifact.stat().st_size,
            }), encoding="utf-8")
            self.assertEqual(score.verify_history("123", artifact, metadata, expected_candidate=expected), "123")
            other = NEW_CANDIDATE if expected == ORIGINAL_RETAINED_CANDIDATE else ORIGINAL_RETAINED_CANDIDATE
            with self.assertRaisesRegex(ValueError, "passing gate on the retained candidate"):
                score.verify_history("123", artifact, metadata, expected_candidate=other)
            with self.assertRaisesRegex(ValueError, "History artifact"):
                score.verify_history("124", artifact, metadata, expected_candidate=expected)
            artifact.write_bytes(artifact.read_bytes() + b"corrupt")
            with self.assertRaisesRegex(ValueError, "History artifact"):
                score.verify_history("123", artifact, metadata, expected_candidate=expected)

    def test_gpu_proxy_below_limit_keeps_editor_evidence_open(self):
        evidence = {"trials": [
            {"id": f"Q{index:02}", "mode": "quick", "stop_to_final_ms": 500}
            for index in range(1, 21)
        ]}
        rows = assess("gpu-close-quiet", evidence)
        quick = next(row for row in rows if row[1] == "Quick stop → insert")
        self.assertEqual(quick[4], "OPEN")
        gpu = {**evidence, "candidate": CANDIDATE, "config": "gpu-close-quiet"}
        cpu = {"candidate": CANDIDATE, "config": "close-quiet", "trials": [
            {"id": "Q01", "mode": "quick", "observed_insert_overhead_ms": 100}
        ]}
        report, _ = render([cpu, gpu], None, None)
        self.assertIn("| gpu-close-quiet | Quick | 20 | 500.000 / 500.000 | 600.000 / 600.000 |", report)
