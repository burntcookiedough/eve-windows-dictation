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
