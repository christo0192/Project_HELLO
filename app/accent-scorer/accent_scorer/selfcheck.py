"""Build-time self-check, run by the Dockerfile with HF_HUB_OFFLINE=1 after the weights are baked.

It proves, inside the image and with no network, that every engine of the chain loads and runs: PyAV
decodes a synthetic stereo mp3 (the only container the service accepts), the Silero VAD bundled with faster-whisper runs, Praat (parselmouth)
finds F0 on a synthetic tone, the encoder loads from the baked cache at the pinned revision and one 1 s
window goes through it. Only synthetic signals; nothing is printed but "ok" lines.
"""

from __future__ import annotations

import os
import sys
import tempfile

import numpy as np

from . import scorer
from .config import MODEL_VERSION


def _stereo_mp3(path: str, seconds: float = 2.0) -> None:
    import av

    sr = 16000
    t = np.arange(int(seconds * sr)) / sr
    left = (0.3 * np.sin(2 * np.pi * 220 * t) * 32767).astype(np.int16)
    right = np.zeros_like(left)
    with av.open(path, "w", format="mp3") as out:
        stream = out.add_stream("libmp3lame", rate=sr, layout="stereo")
        frame = av.AudioFrame.from_ndarray(np.stack([left, right]), format="s16p", layout="stereo")
        frame.sample_rate = sr
        for packet in stream.encode(frame):
            out.mux(packet)
        for packet in stream.encode(None):
            out.mux(packet)


def main() -> int:
    if os.environ.get("HF_HUB_OFFLINE") != "1":
        print("selfcheck: HF_HUB_OFFLINE must be 1", file=sys.stderr)
        return 1
    z = np.load(scorer._HERE / "accent_model_v1.npz")
    assert str(z["model_version"]) == MODEL_VERSION == scorer.MODEL_VERSION, "model version mismatch"
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "s.audio")
        _stereo_mp3(p)
        left, right, nch = scorer._decode(p)
        assert nch == 2 and len(left) == len(right) and abs(len(left) - 32000) < 3200, "decode"
    print("selfcheck: decode ok")
    assert scorer._speech_segments(np.zeros(32000, np.int16)) == [], "vad"
    print("selfcheck: vad ok")
    tone = (0.3 * np.sin(2 * np.pi * 150 * np.arange(32000) / 16000)).astype(np.float32)
    assert scorer._f0_median(tone) is not None, "f0"
    print("selfcheck: f0 ok")
    st = scorer._load(None, 2)
    assert len(st["model"].encoder.layers) == st["layer"] + 1 == 17, "encoder layers"
    feat = scorer._pooled_layer(np.random.default_rng(0).standard_normal(16000).astype(np.float32) * 0.1, st)
    assert feat.shape == (2048,) and np.isfinite(feat).all(), "encoder"
    print("selfcheck: encoder ok (offline, pinned revision)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
