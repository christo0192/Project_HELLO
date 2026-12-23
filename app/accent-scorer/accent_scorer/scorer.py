"""Accent / MTI voice-fingerprint scorer, model xlsr16-s2-p5-v1 (frozen pass-5 main model).

score_candidate(audio_paths) runs the whole chain on one candidate's phone-call recordings:
decode -> candidate channel (left) -> voice-activity segments -> drop AI-voice leak segments ->
10 s windows -> XLS-R 300M hidden state 16 -> mean and SD over all frames of all calls ->
F0 estimate -> pitch removal -> standardise -> ridge.

Pass the recordings of ONE candidate in call order (oldest answered first); they are joined in that order,
exactly as in the research pipeline.

Privacy: `f0_median` is returned only for audits. It must NEVER be stored with the score, logged next to it,
or shown to anyone (owner rule: no pitch or sex proxy in any product surface).

Service copy (app/accent-scorer). Copied from the scorer core with NO change to the numeric chain (decode
resampling, channels, loudness frames, VAD, leak rule, windows, normalisation, encoder, pooling, F0, pitch
removal, ridge). The only additions, all outside the numbers:
  - `code`: a fixed short code next to the free-text `reason` (the service returns codes, never reasons);
  - no usable stereo recording left -> status `unusable` (final) instead of `failed`, code `mono_or_empty`
    (or `decode_failed` when every file failed to decode);
  - optional caps on the decoded duration of one file and of all files (`max_file_s`, `max_total_s`): over a
    cap the job stops with status `unusable`, code `too_long`;
  - optional `should_stop()` checked between files, before the VAD, between 10 s encoder windows and before
    F0: when it returns a code (`timeout` or `cancelled`) the job stops with status `failed` and that code;
  - the encoder is loaded with `local_files_only=True` when HF_HUB_OFFLINE=1 (the image bakes the weights);
  - `_decode` reads local files only (protocol_whitelist "file") and accepts only an MP3 container.
"""
from __future__ import annotations

import os
import pathlib
import time

import numpy as np

MODEL_VERSION = "xlsr16-s2-p5-v1"
SR = 16000
WINDOW_S = 10.0                     # encoder window (no overlap)
TAIL_MIN_S = 0.5                    # a last window shorter than this is skipped (unless it is the only one)
SEG_MIN_S = 0.3                     # VAD segments shorter than this are ignored
RMS_HOP, RMS_WIN = 160, 480         # 10 ms hop, 30 ms window, for channel loudness
LEAK_BOT_ACTIVE_SHARE = 0.8         # leak test 1: bot channel active in > 80% of the segment's 10 ms frames
LEAK_LEVEL_RATIO = 2.0              # leak test 2: candidate-channel median level * 2 < bot-channel median level (6 dB quieter)
VAD = dict(threshold=0.5, min_speech_duration_ms=150, min_silence_duration_ms=150, speech_pad_ms=30)
F0 = dict(time_step=0.01, pitch_floor=60.0, pitch_ceiling=400.0, min_voiced_frames=21)
ENCODER = "facebook/wav2vec2-xls-r-300m"

_HERE = pathlib.Path(__file__).resolve().parent
ALLOWED_CONTAINERS = ("mp3",)          # service copy: the only container _decode accepts
_state: dict = {}


class ScoreStop(Exception):
    """Raised to end a job early with one fixed code (service copy: too_long, timeout, cancelled)."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _check_stop(should_stop):
    if should_stop is not None:
        code = should_stop()
        if code:
            raise ScoreStop(code)


def _load(model_path: str | None = None, threads: int | None = None):
    if "model" in _state:
        return _state
    import torch
    from transformers import AutoModel
    if threads:
        torch.set_num_threads(int(threads))
    z = np.load(model_path or os.environ.get("ACCENT_MODEL_PATH", str(_HERE / "accent_model_v1.npz")))
    m = {k: z[k] for k in z.files}
    layer = int(m["layer"])
    rev = str(m["encoder_revision"]) or None
    enc = AutoModel.from_pretrained(ENCODER, revision=rev, local_files_only=os.environ.get("HF_HUB_OFFLINE") == "1").eval()
    # Keep only the transformer layers needed for hidden state `layer`. hidden_states[k] is the input of layer k,
    # appended before that layer runs, so with layer+1 layers kept hidden_states[layer] is unchanged (the final
    # layer norm only touches the last entry, which we do not use).
    enc.encoder.layers = enc.encoder.layers[: layer + 1]
    _state.update(model=enc, params=m, layer=layer, torch=torch)
    return _state


def _decode(path: str, max_s: float | None = None):
    """Returns (left int16, right int16, source channels) at 16 kHz.

    Service copy: with `max_s`, decoding stops with ScoreStop("too_long") as soon as more than max_s seconds
    have been decoded (a decompression guard); under the cap the samples are exactly as before.
    Service copy: the file may only be read from the local disk (protocol_whitelist "file", so an HLS or
    concat playlist cannot pull remote or other local segments) and must be an MP3 container (the egress
    pipeline writes phone-<attempt>-egress.mp3), else ValueError (the caller counts it as a decode failure).
    The samples of an accepted file do not change: the format is still probed exactly as in the research
    run, so the same mp3 demuxer and the same decoder read it; the two checks only refuse other files.
    """
    import av
    c = av.open(str(path), options={"protocol_whitelist": "file"})
    try:
        if c.format.name not in ALLOWED_CONTAINERS:
            raise ValueError("container format not allowed")
        s = c.streams.audio[0]
        nch = s.codec_context.channels if hasattr(s.codec_context, "channels") else s.channels
        rs = av.AudioResampler(format="s16p", layout="stereo", rate=SR)
        chunks = []
        limit = int(max_s * SR) if max_s else None
        n = 0
        for frame in c.decode(s):
            for f in rs.resample(frame):
                chunks.append(f.to_ndarray())
                n += chunks[-1].shape[1]
                if limit is not None and n > limit:
                    raise ScoreStop("too_long")
        try:
            for f in rs.resample(None):
                chunks.append(f.to_ndarray())
        except Exception:
            pass
    finally:
        c.close()
    a = np.concatenate(chunks, axis=1)
    return a[0].astype(np.int16), a[1].astype(np.int16), int(nch)


def _frames_rms(x):
    n = (len(x) - RMS_WIN) // RMS_HOP + 1
    if n <= 0:
        return np.zeros(0, np.float32)
    idx = np.arange(RMS_WIN)[None, :] + RMS_HOP * np.arange(n)[:, None]
    # float16 round trip: the research pipeline stored these levels as float16
    return np.sqrt((x[idx].astype(np.float32) ** 2).mean(1)).astype(np.float16).astype(np.float32)


def _speech_segments(left_i16):
    from faster_whisper.vad import VadOptions, get_speech_timestamps
    x = left_i16.astype(np.float32) / 32768.0
    ts = get_speech_timestamps(x, VadOptions(**VAD))
    return [(t["start"] / SR, t["end"] / SR) for t in ts]


def _f0_median(x):
    import parselmouth
    p = parselmouth.Sound(x.astype(np.float64), SR).to_pitch(time_step=F0["time_step"], pitch_floor=F0["pitch_floor"], pitch_ceiling=F0["pitch_ceiling"])
    f = p.selected_array["frequency"]
    f = f[f > 0]
    return float(np.median(f)) if len(f) >= F0["min_voiced_frames"] else None


def _pooled_layer(x, st, should_stop=None):
    torch, enc, L = st["torch"], st["model"], st["layer"]
    ch = int(WINDOW_S * SR)
    s1 = s2 = None
    n = 0
    for i in range(0, len(x), ch):
        _check_stop(should_stop)                            # service copy: between 10 s windows
        c = x[i: i + ch]
        if len(c) < int(TAIL_MIN_S * SR) and i > 0:
            continue
        c = c.astype(np.float32)
        c = (c - c.mean()) / (c.std() + 1e-7)
        with torch.inference_mode():
            h = enc(torch.from_numpy(c)[None], output_hidden_states=True).hidden_states[L][0].numpy().astype(np.float64)
        if s1 is None:
            s1, s2 = np.zeros(h.shape[1]), np.zeros(h.shape[1])
        s1 += h.sum(0); s2 += (h ** 2).sum(0); n += len(h)
    mean = s1 / n
    sdv = np.sqrt(np.maximum(s2 / n - mean ** 2, 0))
    return np.concatenate([mean, sdv]).astype(np.float32)          # mean dims first, then SD dims


def _apply_model(feat, f0, p):
    f = np.log(f0) if f0 else float(p["f0_fill_log"])
    z = (feat.astype(np.float64) - p["mu"]) / p["sd"]
    b = (f - float(p["f0_mean_log"])) / float(p["f0_std_log"])
    z = z - np.array([1.0, b, b * b]) @ p["pitch_B"]
    return float(z @ p["beta"] + float(p["intercept"]))


def score_candidate(audio_paths: list[str], max_speech_s: float | None = None, model_path: str | None = None,
                    threads: int | None = None, should_stop=None, max_file_s: float | None = None,
                    max_total_s: float | None = None) -> dict:
    """Score one candidate from all of their call recordings (oldest first).

    max_speech_s: optional cap on the candidate speech used (first N seconds after leak removal); None = all,
    which is what the model was validated with.
    should_stop, max_file_s, max_total_s: service copy only (module docstring); None = the core's behaviour.
    """
    out = {"status": "failed", "score": None, "speech_seconds": 0.0, "calls": 0, "f0_median": None,
           "dropped_leak_seconds": 0.0, "model_version": MODEL_VERSION, "reason": None, "code": None}
    t0 = time.time()
    try:
        st = _load(model_path, threads)
        lefts, rights = [], []
        mono = 0
        total = 0
        for pth in audio_paths:
            _check_stop(should_stop)                        # service copy: between files
            try:
                l, r, nch = _decode(pth, max_file_s)
            except ScoreStop:
                raise
            except Exception as e:                          # one unreadable call is skipped, as in the research run
                out["reason"] = "decode failed for one call: %s" % type(e).__name__
                continue
            if nch < 2:
                out["reason"] = "mono recording skipped (candidate channel cannot be separated)"
                mono += 1
                continue
            lefts.append(l); rights.append(r)
            total += len(l)
            if max_total_s and total > int(max_total_s * SR):
                raise ScoreStop("too_long")
        out["calls"] = len(lefts)
        if not lefts:
            out["reason"] = out["reason"] or "no readable stereo recording"
            # service copy: nothing usable is left; final, never retried
            out.update(status="unusable", code="mono_or_empty" if mono or not audio_paths else "decode_failed")
            return out
        _check_stop(should_stop)
        left = np.concatenate(lefts); right = np.concatenate(rights)
        lrms, rrms = _frames_rms(left), _frames_rms(right)
        segs = [(s, e) for s, e in _speech_segments(left) if e - s >= SEG_MIN_S]
        thr = max(150.0, float(np.percentile(rrms, 95)) * 0.1) if len(rrms) else 150.0
        keep, drop = [], 0.0
        for s, e in segs:
            a, b = int(s * 100), int(e * 100)
            rr, ll = rrms[a:b].astype(np.float64), lrms[a:b].astype(np.float64)
            if len(rr) and (rr > thr).mean() > LEAK_BOT_ACTIVE_SHARE and np.median(ll) * LEAK_LEVEL_RATIO < np.median(rr):
                drop += e - s
                continue
            keep.append((s, e))
        out["dropped_leak_seconds"] = round(drop, 1)
        if not keep:
            out.update(status="too_short", reason="no candidate speech found")
            return out
        x = np.concatenate([left[int(s * SR): int(e * SR)] for s, e in keep]).astype(np.float32) / 32768.0
        if max_speech_s:
            x = x[: int(max_speech_s * SR)]
        out["speech_seconds"] = round(len(x) / SR, 1)
        if len(x) / SR < float(st["params"]["min_speech_s"]):
            out.update(status="too_short", reason="under %.0f s of candidate speech" % float(st["params"]["min_speech_s"]))
            return out
        feat = _pooled_layer(x, st, should_stop)
        _check_stop(should_stop)
        f0 = _f0_median(x)
        out["f0_median"] = f0                               # audit only: never store or show (see module docstring)
        out.update(status="ok", score=_apply_model(feat, f0, st["params"]), reason=out["reason"])
        out["seconds_taken"] = round(time.time() - t0, 1)
        return out
    except ScoreStop as e:                                  # service copy: a fixed code, never free text
        out.update(status="unusable" if e.code == "too_long" else "failed", score=None, f0_median=None,
                   reason=e.code, code=e.code)
        return out
    except Exception as e:
        out.update(status="failed", reason="%s: %s" % (type(e).__name__, str(e)[:200]), code="internal")
        return out
