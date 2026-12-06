"""Conservative, model-independent F0 checks for the singing pipeline."""
from __future__ import annotations

import hashlib
from importlib.metadata import version
import json
import os
from pathlib import Path
import time
from zipfile import BadZipFile

import numpy as np
from scipy import signal

VERSION = "1"
SR = 16000
HOP = 160


def _runs(mask):
    edges = np.diff(np.r_[False, np.asarray(mask, dtype=bool), False].astype(np.int8))
    return list(zip(np.flatnonzero(edges == 1), np.flatnonzero(edges == -1)))


def _semitones(a, b):
    return np.abs(12 * np.log2(np.maximum(a, 1) / np.maximum(b, 1)))


def suspect_frames(f0):
    """Flag discontinuities for review, not for unconditional correction."""
    f0 = np.asarray(f0, dtype=np.float64)
    suspect = np.zeros(len(f0), dtype=bool)
    voiced = f0 > 0
    jumps = np.flatnonzero(voiced[1:] & voiced[:-1] & (_semitones(f0[1:], f0[:-1]) > 2.5))
    suspect[jumps] = True
    suspect[jumps + 1] = True
    for left, right in _runs(~voiced):
        if 0 < left < right < len(f0) and right - left <= 16:
            suspect[left - 1:right + 1] = True
    return suspect


def review_windows(suspect):
    windows = []
    n = len(suspect)
    for left, right in _runs(suspect):
        left, right = max(0, left - 85), min(n, right + 85)
        if windows and left <= windows[-1][1] + 20:
            windows[-1] = (windows[-1][0], max(right, windows[-1][1]))
        else:
            windows.append((left, right))
    return windows


def _frame(audio, index):
    center = int(index) * HOP
    frame = audio[max(0, center - 512):min(len(audio), center + 512)]
    if len(frame) < 128:
        return np.zeros(128, dtype=np.float64)
    return frame.astype(np.float64, copy=False)


def _periodicity(audio, index, hz):
    frame = _frame(audio, index)
    lag = SR / max(float(hz), 1)
    if lag >= len(frame) // 2:
        return 0.0
    t = np.arange(int(np.ceil(lag)), len(frame), dtype=float)
    a = frame[t.astype(int)]
    b = np.interp(t - lag, np.arange(len(frame)), frame)
    a, b = a - a.mean(), b - b.mean()
    return float(np.dot(a, b) / (np.linalg.norm(a) * np.linalg.norm(b) + 1e-12))


def repair_track(audio, primary, reference, confidence, reviewed):
    """Keep the primary unless independent evidence supports a local change."""
    primary = np.asarray(primary, dtype=np.float64)
    reference = np.asarray(reference, dtype=np.float64)
    confidence = np.asarray(confidence, dtype=np.float64)
    reviewed = np.asarray(reviewed, dtype=bool)
    n = len(primary)
    if any(len(x) != n for x in (reference, confidence, reviewed)):
        raise ValueError("音高轨迹长度不一致")
    if not all(np.isfinite(x).all() for x in (audio, primary, reference, confidence)):
        raise ValueError("音频或音高轨迹含非有限值")
    result = primary.copy()
    corrected = np.zeros(n, dtype=bool)
    bridged = np.zeros(n, dtype=bool)
    conflict = (reviewed & (primary > 0) & (reference >= 50) & (reference <= 1100)
                & (confidence >= .7) & (_semitones(primary, reference) >= 1.8))
    for left, right in _runs(conflict):
        if not 2 <= right - left <= 120:
            continue
        for i in range(left, right):
            alt = _periodicity(audio, i, reference[i])
            old = _periodicity(audio, i, primary[i])
            if alt >= .35 and alt - old >= .08:
                result[i] = reference[i]
                corrected[i] = True

    # Bridge only short, energetic onset dropouts near an independently found
    # pitch error. Genuine pauses and noisy consonants must not become vowels.
    reliable = (reviewed & (reference > 0) & (confidence >= .6)
                & (_semitones(result, reference) < 1))
    for left, right in _runs(primary <= 0):
        if not (0 < left < right < n and right - left <= 12):
            continue
        if corrected[max(0, left - 20):min(n, right + 20)].sum() < 2:
            continue
        before = np.flatnonzero(reliable[max(0, left - 16):left]) + max(0, left - 16)
        after = np.flatnonzero(reliable[right:min(n, right + 16)]) + right
        if not len(before) or not len(after):
            continue
        a, b = int(before[-1]), int(after[0])
        if b - a > 36 or _semitones(result[a], result[b]) > 3:
            continue
        anchor_rms = min(np.sqrt(np.mean(_frame(audio, a) ** 2)),
                         np.sqrt(np.mean(_frame(audio, b) ** 2)))
        evidence = []
        for i in range(left, right):
            frame = _frame(audio, i)
            power = np.abs(np.fft.rfft(frame * np.hanning(len(frame)))) ** 2 + 1e-12
            hz = np.fft.rfftfreq(len(frame), 1 / SR)
            rms = float(np.sqrt(np.mean(frame ** 2)))
            flatness = float(np.exp(np.log(power).mean()) / power.mean())
            low_ratio = float(power[hz < 2000].sum() / power.sum())
            evidence.append(rms >= max(.001, anchor_rms * .025)
                            and flatness < .18 and low_ratio > .75)
        if not all(evidence):
            continue
        phase = np.linspace(0, 1, b - a + 1)
        smooth = phase * phase * (3 - 2 * phase)
        result[a:b + 1] = np.exp(np.log(result[a]) * (1 - smooth) + np.log(result[b]) * smooth)
        bridged[a:b + 1] = True

    changed = np.abs(result - primary) > 1e-6
    return result, {"changedFrames": int(changed.sum()),
                    "pitchErrorFrames": int(corrected.sum()),
                    "onsetFrames": int(bridged.sum()),
                    "bridgedZeroFrames": int(((primary <= 0) & (result > 0)).sum())}


def _crepe(audio, device):
    import torch
    import torchcrepe

    with torch.inference_mode():
        pitch, confidence = torchcrepe.predict(
            torch.from_numpy(np.array(audio, dtype=np.float32, copy=True))[None],
            SR, HOP, 50, 1100, "full", batch_size=128,
            device=device, return_periodicity=True)
        confidence = torchcrepe.filter.median(confidence, 3)
        pitch = torchcrepe.filter.mean(pitch, 3)
    return pitch[0].cpu().numpy(), confidence[0].cpu().numpy()


def _coarse(f0):
    minimum = 1127 * np.log(1 + 50 / 700)
    maximum = 1127 * np.log(1 + 1100 / 700)
    mel = 1127 * np.log(1 + f0 / 700)
    mel[mel > 0] = (mel[mel > 0] - minimum) * 254 / (maximum - minimum) + 1
    return np.rint(np.clip(mel, 1, 255)).astype(np.int32)


def _cache_key(audio, pipeline, method, radius, n):
    payload = {"version": VERSION,
               "implementation": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
               "dependencies": {key: version(key) for key in ("rvc-python", "torchcrepe", "torch")},
               "method": method, "radius": radius, "frames": n,
               "half": bool(pipeline.is_half), "padding": int(pipeline.t_pad)}
    weight = Path(pipeline.lib_dir) / "base_model" / "rmvpe.pt"
    if weight.exists():
        stat = weight.stat()
        payload["rmvpeWeight"] = [str(weight.resolve()), stat.st_size, stat.st_mtime_ns]
    digest = hashlib.sha256(json.dumps(payload, sort_keys=True).encode())
    digest.update(np.asarray(audio, dtype="<f4").tobytes())
    return digest.hexdigest()


def _save_cache(path, primary, repaired, reference, confidence, reviewed, report):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp-%d.npz" % os.getpid())
    try:
        np.savez_compressed(tmp, primary=primary, repaired=repaired, reference=reference,
                            confidence=confidence, reviewed=reviewed,
                            report=json.dumps(report, ensure_ascii=False))
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink()


def _load_cache(path, n):
    try:
        with np.load(path, allow_pickle=False) as data:
            primary, repaired = data["primary"], data["repaired"]
            if primary.shape != (n,) or repaired.shape != (n,):
                return None
            if not np.isfinite(primary).all() or not np.isfinite(repaired).all():
                return None
            if (primary < 0).any() or (repaired < 0).any():
                return None
            report = json.loads(str(data["report"]))
            if report.get("status") not in ("checked", "repaired"):
                return None
            return repaired, report
    except (OSError, ValueError, KeyError, EOFError, BadZipFile):
        return None


def attach(pipeline, cache_dir, report):
    """Wrap only this pipeline instance; never modify rvc-python on disk."""
    original = pipeline.get_f0
    report.update(mode="auto", version=VERSION, status="not_run")

    def get_f0(input_path, audio, p_len, shift, method, radius, inp_f0=None):
        started = time.monotonic()
        primary = None
        try:
            if method != "rmvpe" or inp_f0 is not None:
                report.update(status="skipped", reason="自动防错仅支持 RMVPE 且不叠加外部 F0")
                return original(input_path, audio, p_len, shift, method, radius, inp_f0)
            key = _cache_key(audio, pipeline, method, radius, p_len)
            path = Path(cache_dir) / (key + ".npz")
            cached = _load_cache(path, p_len)
            if cached is not None:
                repaired, saved_report = cached
                report.update(saved_report, cacheHit=True)
            else:
                _, primary = original(input_path, audio, p_len, 0, method, radius, None)
                primary = np.asarray(primary[:p_len], dtype=np.float64)
                if len(primary) != p_len:
                    raise ValueError("原始音高帧数与音频不匹配")
                suspects = suspect_frames(primary)
                windows = review_windows(suspects)
                reference = np.zeros(p_len, dtype=np.float64)
                confidence = np.zeros(p_len, dtype=np.float64)
                reviewed = np.zeros(p_len, dtype=bool)
                for left, right in windows:
                    pitch, certainty = _crepe(audio[left * HOP:right * HOP], pipeline.device)
                    count = min(right - left, len(pitch), len(certainty))
                    reference[left:left + count] = pitch[:count]
                    confidence[left:left + count] = certainty[:count]
                    reviewed[left:left + count] = True
                repaired, counts = repair_track(audio, primary, reference, confidence, reviewed)
                report.update(counts, status="repaired" if counts["changedFrames"] else "checked",
                              cacheHit=False, cacheKey=key, frames=p_len,
                              reviewedSeconds=round(float(reviewed.sum()) / 100, 2),
                              suspectIntervals=len(_runs(suspects)))
                try:
                    _save_cache(path, primary, repaired, reference, confidence, reviewed, report)
                except OSError as exc:
                    report["cacheWarning"] = str(exc)[:160]
            shifted = np.asarray(repaired, dtype=np.float64) * (2 ** (shift / 12))
            return _coarse(shifted), shifted
        except Exception as exc:
            if "out of memory" in str(exc).lower():
                raise
            report.update(status="fallback", reason="音高复核失败，保留原始曲线：" + str(exc)[:200],
                          cacheHit=False)
            if primary is not None:
                shifted = primary * (2 ** (shift / 12))
                return _coarse(shifted), shifted
            return original(input_path, audio, p_len, shift, method, radius, inp_f0)
        finally:
            report["analysisMs"] = round((time.monotonic() - started) * 1000)

    pipeline.get_f0 = get_f0
