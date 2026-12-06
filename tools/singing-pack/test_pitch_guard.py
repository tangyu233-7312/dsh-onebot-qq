"""Focused audio-behavior checks; no CUDA or voice models required."""
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from zipfile import BadZipFile

import numpy as np
from scipy import signal

sys.path.insert(0, str(Path(__file__).parent / "python"))
import pitch_guard as guard


def tone(f0):
    samples = np.repeat(f0, guard.HOP)
    phase = np.cumsum(samples) * 2 * np.pi / guard.SR
    return (.1 * np.sin(phase)).astype(np.float32)


class PitchGuardTests(unittest.TestCase):
    def test_corrects_supported_pitch_error_without_changing_other_notes(self):
        reference = np.full(220, 200.)
        primary = reference.copy()
        primary[80:120] = 150
        result, report = guard.repair_track(tone(reference), primary, reference,
                                           np.full(220, .95), np.ones(220, bool))
        np.testing.assert_allclose(result, reference)
        self.assertEqual(report["pitchErrorFrames"], 40)

    def test_only_bridges_short_energetic_dropouts_with_adjacent_confirmed_error(self):
        reference = np.full(220, 200.)
        primary = reference.copy()
        primary[95:103] = 0
        primary[103:118] = 150
        clean = tone(reference)
        cases = {"voiced": clean, "silence": clean.copy(), "fricative": clean.copy()}
        cases["silence"][95 * guard.HOP:103 * guard.HOP] = 0
        rng = np.random.default_rng(42)
        noise = signal.sosfilt(signal.butter(4, 3000, btype="high", fs=guard.SR, output="sos"),
                               rng.normal(0, .1, 8 * guard.HOP))
        cases["fricative"][95 * guard.HOP:103 * guard.HOP] = noise
        for name, audio in cases.items():
            with self.subTest(name=name):
                result, report = guard.repair_track(audio, primary, reference,
                                                   np.full(220, .95), np.ones(220, bool))
                self.assertEqual(report["bridgedZeroFrames"], 8 if name == "voiced" else 0)
                if name != "voiced":
                    np.testing.assert_array_equal(result[95:103], 0)
        primary[103:118] = 200
        result, _ = guard.repair_track(clean, primary, reference,
                                      np.full(220, .95), np.ones(220, bool))
        np.testing.assert_array_equal(result[95:103], 0)

    def test_preserves_vibrato_slides_real_leaps_and_low_confidence(self):
        x = np.arange(240) / 100
        cases = [200 * 2 ** (.4 * np.sin(2 * np.pi * 6 * x) / 12),
                 np.linspace(180, 400, 240), np.r_[np.full(120, 200.), np.full(120, 400.)]]
        for primary in cases:
            with self.subTest(kind=float(primary[-1])):
                result, report = guard.repair_track(tone(primary), primary, primary,
                                                   np.full(240, .95), np.ones(240, bool))
                np.testing.assert_array_equal(result, primary)
                self.assertEqual(report["changedFrames"], 0)
        primary = np.full(240, 150.)
        result, _ = guard.repair_track(tone(np.full(240, 200.)), primary, np.full(240, 200.),
                                      np.full(240, .2), np.ones(240, bool))
        np.testing.assert_array_equal(result, primary)

    def test_detects_discontinuities_but_not_slow_slides(self):
        curve = np.full(200, 200.)
        curve[80:88] = 0
        curve[130:160] = 150
        suspects = guard.suspect_frames(curve)
        self.assertTrue(suspects[80:88].all())
        self.assertTrue(suspects[130])
        self.assertFalse(guard.suspect_frames(np.linspace(200, 400, 200)).any())
        self.assertTrue(any(a <= 80 and b > 160 for a, b in guard.review_windows(suspects)))

    def pipeline(self, directory, primary):
        calls = []

        def original(_path, _audio, _n, shift, _method, _radius, _external):
            calls.append(shift)
            shifted = primary * 2 ** (shift / 12)
            return guard._coarse(shifted), shifted

        return SimpleNamespace(get_f0=original, is_half=False, t_pad=0, device="cpu",
                               lib_dir=directory), calls

    def test_long_song_reuses_base_analysis_and_applies_shift_once(self):
        with tempfile.TemporaryDirectory() as directory:
            primary = np.full(36050, 200.)
            audio = tone(primary)
            first, calls = self.pipeline(directory, primary)
            report = {}
            guard.attach(first, directory, report)
            _, result = first.get_f0("input.wav", audio, len(primary), 4, "rmvpe", 3)
            np.testing.assert_allclose(result, primary * 2 ** (4 / 12))
            self.assertEqual(calls, [0])
            second, calls2 = self.pipeline(directory, primary)
            report2 = {}
            guard.attach(second, directory, report2)
            _, result2 = second.get_f0("other-model.wav", audio, len(primary), 12, "rmvpe", 3)
            np.testing.assert_allclose(result2, 400)
            self.assertEqual(calls2, [])
            self.assertTrue(report2["cacheHit"])
            cache = next(Path(directory).glob("*.npz"))
            cache.write_bytes(b"corrupt")
            _, rebuilt = second.get_f0("input.wav", audio, len(primary), 0, "rmvpe", 3)
            np.testing.assert_array_equal(rebuilt, primary)
            self.assertEqual(calls2, [0])
            self.assertFalse(report2["cacheHit"])
            with patch.object(guard.np, 'load', side_effect=BadZipFile('truncated zip')):
                self.assertIsNone(guard._load_cache(cache, len(primary)))

    def test_failed_review_returns_original_and_is_not_cached_as_success(self):
        with tempfile.TemporaryDirectory() as directory:
            primary = np.full(220, 200.)
            primary[80:100] = 150
            pipeline, calls = self.pipeline(directory, primary)
            report = {}
            guard.attach(pipeline, directory, report)
            with patch.object(guard, "_crepe", side_effect=RuntimeError("review unavailable")):
                _, result = pipeline.get_f0("input.wav", tone(primary), len(primary), 0, "rmvpe", 3)
            np.testing.assert_array_equal(result, primary)
            self.assertEqual(report["status"], "fallback")
            self.assertEqual(calls, [0])
            self.assertEqual(list(Path(directory).glob("*.npz")), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
