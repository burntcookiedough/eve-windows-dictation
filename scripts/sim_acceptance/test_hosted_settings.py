"""Checks that the hosted harness configures published and current builds alike."""

import json
import tempfile
import unittest
from pathlib import Path

from scripts.sim_acceptance import hosted


def legacy_delivery(settings):
    """The app's migration rule for the legacy delivery flags (settings-migration.ts)."""
    if not settings["autoPaste"]:
        return "copy_only" if settings["autoCopy"] else "history_only"
    return "paste_keep_clipboard" if settings["restoreClipboardAfterPaste"] else "paste_leave_text"


class HostedSettingsTest(unittest.TestCase):
    def test_each_delivery_choice_means_the_same_in_both_settings_shapes(self):
        for name, settings in hosted.DELIVERY_SETTINGS.items():
            with self.subTest(name=name):
                self.assertEqual(settings["delivery"], name)
                self.assertEqual(legacy_delivery(settings), name)

    def test_a_new_profile_seeds_raw_text_and_clipboard_restore_for_both_builds(self):
        with tempfile.TemporaryDirectory() as directory:
            profile = Path(directory)
            hosted.candidate_settings(profile)
            seeded = json.loads((profile / "settings.json").read_text(encoding="utf-8"))

        self.assertEqual(
            {key: seeded[key] for key in ("delivery", "autoCopy", "autoPaste", "restoreClipboardAfterPaste")},
            hosted.DELIVERY_SETTINGS["paste_keep_clipboard"],
        )
        self.assertEqual(seeded["dictationMode"], "raw")
        self.assertFalse(seeded["appendPeriod"])
        self.assertFalse(seeded["spokenLineBreaks"])
        self.assertTrue(seeded["serverAutoStart"])

    def test_an_existing_profile_is_reset_to_clipboard_restore_in_both_shapes(self):
        with tempfile.TemporaryDirectory() as directory:
            profile = Path(directory)
            stale = {"delivery": "copy_only", "autoCopy": True, "autoPaste": True, "holdToTalk": True}
            (profile / "settings.json").write_text(json.dumps(stale), encoding="utf-8")
            hosted.candidate_settings(profile)
            repaired = json.loads((profile / "settings.json").read_text(encoding="utf-8"))

        self.assertEqual(repaired, {**stale, **hosted.DELIVERY_SETTINGS["paste_keep_clipboard"]})

    def test_runtime_updates_set_every_key_and_tolerate_rejected_legacy_keys(self):
        expression = hosted.update_settings_expression(hosted.DELIVERY_SETTINGS["paste_leave_text"])

        for key, value in hosted.DELIVERY_SETTINGS["paste_leave_text"].items():
            self.assertIn(json.dumps([key, value]), expression)
        self.assertIn("try { await window.murmurMain.updateSetting(key, value); } catch {}", expression)


if __name__ == "__main__":
    unittest.main()
