"""Verify corpus archive reuse and download integrity."""

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts.sim_acceptance import prepare_corpus


class CorpusDownloadTests(unittest.TestCase):
    def test_restored_archive_with_wrong_digest_is_replaced_before_use(self):
        correct = b"verified archive"
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            cached = root / "fixture.zip"
            cached.write_bytes(b"corrupt cached archive")
            pin = {"filename": cached.name, "url": "https://example.invalid/fixture.zip",
                   "sha256": hashlib.sha256(correct).hexdigest()}

            def download(args, **kwargs):
                partial = Path(args[args.index("--output") + 1])
                partial.write_bytes(correct)
                return subprocess.CompletedProcess(args, 0, stdout="200")

            with patch.object(prepare_corpus.subprocess, "run", side_effect=download) as curl:
                archive = prepare_corpus.source_file(root, pin)
                self.assertEqual(archive, cached)
                self.assertEqual(archive.read_bytes(), correct)
                curl.assert_called_once()

    def test_download_only_and_preparation_share_verified_archives(self):
        files = {"test-clean": "clean.tar.gz", "test-other": "other.tar.gz", "noise": "noise.zip"}
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            archives = root / "archives"
            prepared = root / "prepared"
            source_manifest = root / "sources.json"
            source_manifest.write_text(json.dumps({
                name: {"filename": filename, "url": f"https://example.invalid/{filename}",
                       "sha256": hashlib.sha256(filename.encode()).hexdigest()}
                for name, filename in files.items()
            }), encoding="utf-8")

            def download(args, **kwargs):
                partial = Path(args[args.index("--output") + 1])
                partial.write_bytes(partial.stem.encode())
                return subprocess.CompletedProcess(args, 0, stdout="200")

            with (patch.object(prepare_corpus, "SOURCES", source_manifest),
                  patch.object(prepare_corpus.subprocess, "run", side_effect=download) as curl,
                  patch.object(sys, "argv", ["prepare_corpus.py", "--root", str(archives),
                                             "--download-only"]),
                  patch.object(prepare_corpus, "speech_index", return_value=[]) as speech_index,
                  patch.object(prepare_corpus, "choose_quick", return_value=[])):
                prepare_corpus.main()
                self.assertEqual({path.name for path in archives.iterdir()}, set(files.values()))
                self.assertEqual(curl.call_count, 3)
                prepare_corpus.prepare(prepared, "close-quiet", True, archives=archives)
                speech_index.assert_called_once_with(archives / files["test-clean"], "test-clean",
                                                     prepared / "public-flac")
                self.assertEqual(curl.call_count, 3)
                self.assertEqual({path.name for path in archives.iterdir()}, set(files.values()))
                self.assertTrue((prepared / "manifest.json").is_file())

    def test_invalid_completed_partial_is_discarded_before_retry(self):
        correct = b"verified archive"
        for result in ((0, "206"), (22, "416"), (33, "200")):
            with self.subTest(result=result), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                partial = root / "fixture.zip.part"
                partial.write_bytes(b"corrupt archive")
                pin = {"filename": "fixture.zip", "url": "https://example.invalid/fixture.zip",
                       "sha256": hashlib.sha256(correct).hexdigest()}

                completed = iter([subprocess.CompletedProcess([], result[0], stdout=result[1])])

                def simulated_download(args, *, partial=partial, completed=completed, **kwargs):
                    first = next(completed, None)
                    if first is not None:
                        return first
                    self.assertFalse(partial.exists())
                    partial.write_bytes(correct)
                    return subprocess.CompletedProcess(args, 0, stdout="200")

                with patch.object(prepare_corpus.subprocess, "run", side_effect=simulated_download) as download:
                    self.assertEqual(prepare_corpus.source_file(root, pin).read_bytes(), correct)
                self.assertEqual(download.call_count, 2)

    def test_mirror_fallback_recovers_when_primary_url_fails_and_verifies_digest(self):
        correct = b"verified mirror archive"
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pin = {
                "filename": "fixture.tar.gz",
                "url": "https://primary.invalid/fixture.tar.gz",
                "mirrors": ["https://mirror.invalid/fixture.tar.gz"],
                "sha256": hashlib.sha256(correct).hexdigest(),
            }
            seen_urls = []

            def download(args, **kwargs):
                url = args[-1]
                seen_urls.append(url)
                partial = Path(args[args.index("--output") + 1])
                if url == pin["url"]:
                    partial.write_bytes(b"partial timeout bytes")
                    return subprocess.CompletedProcess(args, 28, stdout="000")
                partial.write_bytes(correct)
                return subprocess.CompletedProcess(args, 0, stdout="200")

            with patch.object(prepare_corpus.subprocess, "run", side_effect=download):
                archive = prepare_corpus.source_file(root, pin)
            self.assertEqual(archive.read_bytes(), correct)
            self.assertEqual(seen_urls, [pin["url"], pin["url"], pin["mirrors"][0]])

    def test_mirror_fallback_rejects_wrong_digest_from_all_urls(self):
        correct = b"verified mirror archive"
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            pin = {
                "filename": "fixture.tar.gz",
                "url": "https://primary.invalid/fixture.tar.gz",
                "mirrors": ["https://mirror.invalid/fixture.tar.gz"],
                "sha256": hashlib.sha256(correct).hexdigest(),
            }

            def download(args, **kwargs):
                partial = Path(args[args.index("--output") + 1])
                partial.write_bytes(b"tampered bytes")
                return subprocess.CompletedProcess(args, 0, stdout="200")

            with patch.object(prepare_corpus.subprocess, "run", side_effect=download):
                with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
                    prepare_corpus.source_file(root, pin)
            self.assertFalse((root / pin["filename"]).exists())


class EntitySpanTests(unittest.TestCase):
    def test_pronoun_one_is_not_annotated_as_number(self):
        cases = (
            "PLEASED WITH EVERY ONE PRESENT MONSIEUR",
            "EVERY ONE COULD OBSERVE HIS AGITATION",
            "YOU LOVE ANY ONE FORGIVE ME",
            "EVERY ONE OF THEM COULD HELP ANY ONE OF US",
            "NO ONE COULD TELL THEM APART FROM ONE ANOTHER",
        )
        for text in cases:
            with self.subTest(text=text):
                self.assertEqual([span for span in prepare_corpus.entity_spans(text) if span[2] == "number"], [])

    def test_real_numbers_and_names_remain_annotated(self):
        text = "EVERY ONE OF THEM BOUGHT ONE HUNDRED AND TWENTY ONE BOOKS AND ONE MAP IN FRANCE"
        spans = prepare_corpus.entity_spans(text)
        words = prepare_corpus.normalize_text(text).split()
        extracted = [(" ".join(words[start:end]), kind) for start, end, kind in spans]
        self.assertEqual(
            extracted,
            [
                ("one hundred and twenty one", "number"),
                ("one", "number"),
                ("france", "name-or-term"),
            ],
        )

    def test_determiners_before_single_cardinal_keep_the_number(self):
        for prefix in ("every", "any", "no", "each", "which", "this"):
            with self.subTest(prefix=prefix):
                self.assertEqual(
                    prepare_corpus.entity_spans(f"{prefix} one car garage in France"),
                    [[1, 2, "number"], [5, 6, "name-or-term"]],
                )

    def test_multiword_number_after_pronoun_prefix_remains_annotated(self):
        text = "EVERY ONE HUNDRED MILES LOUIS SAW TWENTY ONE SHIPS"
        spans = prepare_corpus.entity_spans(text)
        words = prepare_corpus.normalize_text(text).split()
        extracted = [(" ".join(words[start:end]), kind) for start, end, kind in spans]
        self.assertEqual(
            extracted,
            [
                ("one hundred", "number"),
                ("louis", "name-or-term"),
                ("twenty one", "number"),
            ],
        )
