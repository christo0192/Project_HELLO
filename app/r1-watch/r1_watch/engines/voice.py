"""``pb_identity_voice``: speaker embeddings for voice continuity (design sections 3 and 4, A4/A7).

Two interchangeable models sit behind ``VoiceEmbedder``; the setting ``R1_WATCH_VOICE_ENGINE``
picks one (``ecapa`` by default until the section-12 evaluation chooses):

- ``ecapa``: SpeechBrain ECAPA-TDNN ``speechbrain/spkrec-ecapa-voxceleb`` (Apache-2.0), 192-d.
- ``redimnet2``: ReDimNet2 ``b3-vox2-lm`` from ``PalabraAI/redimnet2`` (MIT code and weights), 192-d.

Neither project publishes an ONNX file, so ``tools/export_voice_models.py`` exports each one ONCE in
a Docker build stage (and in CI) from checksummed sources. The exported graph takes the model's own
features for exactly one 3 s window; the features are computed here in numpy, a line-by-line port of
each model's front end (SpeechBrain ``Fbank`` + sentence mean normalisation; ReDimNet2 ``MelBanks``
for ``feat_type`` pt, or ``TFMelBanks`` for ``feat_type`` tf, which the pinned ``b3-vox2-lm``
checkpoint uses).
The export step proves the port: it fails the build unless ``onnx(numpy_frontend(wav))`` matches the
original PyTorch model on test signals (cosine >= 0.999). A sidecar ``voice_<engine>.json`` written by
the export names the front end, its parameters and the input shape; this module refuses a sidecar it
does not understand.

Audio, features and embeddings exist only in memory for one call (``continuity.py``).
"""

from __future__ import annotations

import json
import os
from collections.abc import Mapping
from typing import Any, Protocol

import numpy as np

SAMPLE_RATE = 16_000
WINDOW_S = 3.0
WINDOW_SAMPLES = int(SAMPLE_RATE * WINDOW_S)
VOICE_ENGINES = ("ecapa", "redimnet2")
DEFAULT_VOICE_ENGINE = "ecapa"
FRONTENDS = ("speechbrain_fbank", "redimnet_mel", "redimnet_tf")


def model_files(engine: str) -> tuple[str, str]:
    return f"voice_{engine}.onnx", f"voice_{engine}.json"


# ── front ends (pure numpy ports) ───────────────────────────────────────────


def hamming_periodic(n: int) -> np.ndarray:
    """``torch.hamming_window(n)`` (periodic=True)."""
    k = np.arange(n, dtype=np.float64)
    return 0.54 - 0.46 * np.cos(2.0 * np.pi * k / n)


def _window_in_fft(win_length: int, n_fft: int) -> np.ndarray:
    """``torch.stft`` centres a shorter window inside the FFT length."""
    w = hamming_periodic(win_length)
    if win_length == n_fft:
        return w
    left = (n_fft - win_length) // 2
    out = np.zeros(n_fft)
    out[left : left + win_length] = w
    return out


def power_spectrogram(x: np.ndarray, n_fft: int, win_length: int, hop: int, pad_mode: str) -> np.ndarray:
    """|STFT|^2 with ``center=True`` like ``torch.stft``: [frames, n_fft // 2 + 1] (float64)."""
    pad = n_fft // 2
    xp = np.pad(x.astype(np.float64), (pad, pad), mode="reflect" if pad_mode == "reflect" else "constant")
    n_frames = 1 + (len(xp) - n_fft) // hop
    idx = np.arange(n_fft)[None, :] + hop * np.arange(n_frames)[:, None]
    frames = xp[idx] * _window_in_fft(win_length, n_fft)[None, :]
    spec = np.fft.rfft(frames, n=n_fft, axis=1)
    return spec.real**2 + spec.imag**2


def _sb_to_mel(hz: np.ndarray | float) -> np.ndarray:
    return 2595.0 * np.log10(1.0 + np.asarray(hz, dtype=np.float64) / 700.0)


def _sb_to_hz(mel: np.ndarray) -> np.ndarray:
    return 700.0 * (10.0 ** (mel / 2595.0) - 1.0)


def speechbrain_fbank_matrix(n_fft: int, n_mels: int, f_min: float, f_max: float, sample_rate: int) -> np.ndarray:
    """SpeechBrain ``Filterbank`` triangular matrix, [n_fft // 2 + 1, n_mels]."""
    mel = np.linspace(_sb_to_mel(f_min), _sb_to_mel(f_max), n_mels + 2)
    hz = _sb_to_hz(mel)
    band = (hz[1:] - hz[:-1])[:-1]
    central = hz[1:-1]
    all_freqs = np.linspace(0, sample_rate // 2, n_fft // 2 + 1)
    slope = (all_freqs[None, :] - central[:, None]) / band[:, None]
    fb = np.maximum(0.0, np.minimum(slope + 1.0, -slope + 1.0))
    return fb.T


def speechbrain_fbank(wav: np.ndarray, p: Mapping[str, Any]) -> np.ndarray:
    """SpeechBrain ``Fbank`` (+ ``InputNormalization(sentence, std_norm=False)``): [frames, n_mels]."""
    spec = power_spectrogram(wav, int(p["n_fft"]), int(p["win_length"]), int(p["hop_length"]), "constant")
    fb = speechbrain_fbank_matrix(int(p["n_fft"]), int(p["n_mels"]), float(p["f_min"]), float(p["f_max"]), int(p["sample_rate"]))
    mel = spec @ fb
    amin, top_db = float(p["amin"]), float(p["top_db"])
    x_db = 10.0 * np.log10(np.maximum(mel, amin)) - 10.0 * np.log10(max(amin, float(p.get("ref_value", 1.0))))
    x_db = np.maximum(x_db, x_db.max() - top_db)
    x_db = x_db - x_db.mean(axis=0, keepdims=True)
    return x_db.astype(np.float32)


def _htk_to_mel(hz: np.ndarray | float) -> np.ndarray:
    return 2595.0 * np.log10(1.0 + np.asarray(hz, dtype=np.float64) / 700.0)


def _htk_to_hz(mel: np.ndarray) -> np.ndarray:
    return 700.0 * (10.0 ** (mel / 2595.0) - 1.0)


def torchaudio_mel_matrix(n_freqs: int, f_min: float, f_max: float, n_mels: int, sample_rate: int) -> np.ndarray:
    """``torchaudio.functional.melscale_fbanks`` (htk, norm=None): [n_freqs, n_mels]."""
    all_freqs = np.linspace(0, sample_rate // 2, n_freqs)
    m_pts = np.linspace(_htk_to_mel(f_min), _htk_to_mel(f_max), n_mels + 2)
    f_pts = _htk_to_hz(m_pts)
    f_diff = f_pts[1:] - f_pts[:-1]
    slopes = f_pts[None, :] - all_freqs[:, None]
    down = (-1.0 * slopes[:, :-2]) / f_diff[:-1]
    up = slopes[:, 2:] / f_diff[1:]
    return np.maximum(0.0, np.minimum(down, up))


def redimnet_mel(wav: np.ndarray, p: Mapping[str, Any]) -> np.ndarray:
    """ReDimNet2 ``MelBanks`` (pt features, 'mn' norm): [n_mels, frames]."""
    x = wav.astype(np.float64)
    pad_right = p.get("pad_right_samples")
    if pad_right:
        x = np.pad(x, (0, int(pad_right)))
    if p.get("norm_signal"):
        x = (x - x.mean()) / (x.std() + 1e-6)
    if p.get("do_preemph", True):
        prev = np.concatenate([[x[1]], x[:-1]])  # reflect pad of one sample on the left
        x = x - 0.97 * prev
    spec = power_spectrogram(x, int(p["n_fft"]), int(p["win_length"]), int(p["hop_length"]), "reflect")
    fb = torchaudio_mel_matrix(int(p["n_fft"]) // 2 + 1, float(p["f_min"]), float(p["f_max"]), int(p["n_mels"]), int(p["sample_rate"]))
    mel = (spec @ fb).T + 1e-6
    logmel = np.log(mel)
    logmel = logmel - logmel.mean(axis=-1, keepdims=True)
    return logmel.astype(np.float32)


def scipy_hamming(n: int) -> np.ndarray:
    """``scipy.signal.windows.hamming(n)`` (symmetric), as ReDimNet2's TF front end builds it."""
    k = np.arange(n, dtype=np.float64)
    return 0.54 - 0.46 * np.cos(2.0 * np.pi * k / (n - 1))


def tf_dft_kernels(length: int, nfft: int) -> tuple[np.ndarray, np.ndarray]:
    """ReDimNet2 ``SpectralFeaturesTF.build``: windowed cos / sin kernels, [length, nfft // 2] float32.

    Bins 0 .. nfft/2 - 1 (the Nyquist bin is not used), window = symmetric Hamming cast to float32.
    """
    m = np.arange(0, nfft)
    real = np.asarray([np.cos(2 * np.pi * m * n / nfft) for n in range(nfft)]).astype("float32").T
    imag = np.asarray([np.sin(2 * np.pi * m * n / nfft) for n in range(nfft)]).astype("float32").T
    window = scipy_hamming(length).astype("float32")
    return real[:length, : nfft // 2] * window[:, None], imag[:length, : nfft // 2] * window[:, None]


def tf_filterbanks(low_freq: float, high_freq: float, nfilt: int, nfft: int, samplerate: int) -> np.ndarray:
    """ReDimNet2 ``features_tf.get_filterbanks`` exactly (its bin spacing included): [nfft, nfilt]."""

    def hz2mel(hz: Any) -> Any:
        return 2595 * np.log10(1 + hz / 700.0)

    melpoints = np.linspace(hz2mel(low_freq), hz2mel(high_freq), nfilt + 2)
    lower = melpoints[:-2].reshape(1, -1)
    center = melpoints[1:-1].reshape(1, -1)
    upper = melpoints[2:].reshape(1, -1)
    bins_mel = hz2mel(np.linspace(0, samplerate // 2, nfft))[1:].reshape(-1, 1)
    lower_slopes = (bins_mel - lower) / (center - lower)
    upper_slopes = (upper - bins_mel) / (upper - center)
    weights = np.maximum(0.0, np.minimum(lower_slopes, upper_slopes))
    return np.vstack([np.zeros((1, nfilt)), weights]).astype("float32")


def redimnet_tf(wav: np.ndarray, p: Mapping[str, Any]) -> np.ndarray:
    """ReDimNet2 ``TFMelBanks`` (``feat_type`` tf): [n_mels, frames].

    NormalizeAudio (biased std, eps) -> PreEmphasis 0.97 (reflect pad 1 left) -> conv1d with the
    windowed DFT kernels (stride hop, zero padding hop // 2 each side) -> real^2 + imag^2 clipped to
    [eps, 1/eps] -> mel weights clipped to [eps, 1/eps] -> + eps, log -> minus the mean over time.
    """
    eps = float(p.get("eps", 1e-8))
    x = wav.astype(np.float32).astype(np.float64)
    pad_right = p.get("pad_right_samples")
    if pad_right:
        x = np.pad(x, (0, int(pad_right)))
    if p.get("norm_signal"):
        x = (x - x.mean()) / (x.std() + float(p.get("norm_eps", eps)))
    if p.get("do_preemph", True):
        coef = float(p.get("preemph_coef", 0.97))
        prev = np.concatenate([[x[1]], x[:-1]])  # F.pad(x, (1, 0), "reflect")
        x = x - coef * prev
    x = x.astype(np.float32).astype(np.float64)
    length, hop, nfft = int(p["win_length"]), int(p["hop_length"]), int(p["n_fft"])
    pad = int(p.get("conv_padding", hop // 2))
    xp = np.pad(x, (pad, pad))
    n_frames = (len(xp) - length) // hop + 1
    idx = np.arange(length)[None, :] + hop * np.arange(n_frames)[:, None]
    frames = xp[idx]
    real_k, imag_k = tf_dft_kernels(length, nfft)
    real = frames @ real_k.astype(np.float64)
    imag = frames @ imag_k.astype(np.float64)
    power = np.clip(real**2 + imag**2, eps, 1 / eps)
    fb = tf_filterbanks(float(p["f_min"]), float(p["f_max"]), int(p["n_mels"]), nfft // 2, int(p["sample_rate"]))
    mel = np.clip(power @ fb.astype(np.float64), eps, 1 / eps).T + eps
    logmel = np.log(mel)
    logmel = logmel - logmel.mean(axis=-1, keepdims=True)
    return logmel.astype(np.float32)


def frontend(name: str, wav: np.ndarray, params: Mapping[str, Any]) -> np.ndarray:
    if name == "speechbrain_fbank":
        return speechbrain_fbank(wav, params)
    if name == "redimnet_mel":
        return redimnet_mel(wav, params)
    if name == "redimnet_tf":
        return redimnet_tf(wav, params)
    raise ValueError("voice_frontend_unknown")


# ── embedders ───────────────────────────────────────────────────────────────


class VoiceEmbedder(Protocol):
    name: str
    window_samples: int

    def embed(self, wav: np.ndarray) -> np.ndarray:
        """A unit-length speaker embedding of exactly ``window_samples`` float32 samples (16 kHz)."""

    def warm_up(self) -> None: ...


def unit(v: np.ndarray) -> np.ndarray:
    v = np.asarray(v, dtype=np.float32).reshape(-1)
    n = float(np.linalg.norm(v))
    return v / n if n > 0 else v


def read_sidecar(path: str, engine: str) -> dict[str, Any]:
    with open(path, encoding="utf-8") as fh:
        meta = json.load(fh)
    if not isinstance(meta, dict) or meta.get("engine") != engine or meta.get("frontend") not in FRONTENDS:
        raise RuntimeError("voice_sidecar_invalid")
    shape = meta.get("input_shape")
    if not isinstance(shape, list) or len(shape) != 3 or shape[0] != 1 or not all(isinstance(d, int) and d > 0 for d in shape):
        raise RuntimeError("voice_sidecar_invalid")
    if meta.get("window_samples") != WINDOW_SAMPLES or not isinstance(meta.get("params"), dict):
        raise RuntimeError("voice_sidecar_invalid")
    return meta


class OnnxVoiceEmbedder:
    """One exported model (ONNX Runtime, CPU, one thread). ``run`` is thread-safe in ORT."""

    def __init__(self, model_dir: str, engine: str, threads: int = 1) -> None:
        if engine not in VOICE_ENGINES:
            raise ValueError("voice_engine_unknown")
        onnx_name, meta_name = model_files(engine)
        onnx_path, meta_path = os.path.join(model_dir, onnx_name), os.path.join(model_dir, meta_name)
        if not os.path.isfile(onnx_path) or not os.path.isfile(meta_path):
            raise FileNotFoundError("voice_model_missing")
        meta = read_sidecar(meta_path, engine)
        import onnxruntime as ort  # native: only when the real engine is built

        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        options.inter_op_num_threads = 1
        self._session: Any = ort.InferenceSession(onnx_path, sess_options=options, providers=["CPUExecutionProvider"])
        inputs = self._session.get_inputs()
        if len(inputs) != 1:
            raise RuntimeError("voice_model_unexpected_inputs")
        self._input = inputs[0].name
        self.name = engine
        self.window_samples = WINDOW_SAMPLES
        self._frontend = str(meta["frontend"])
        self._params = dict(meta["params"])
        self._shape = tuple(meta["input_shape"])
        self.embed_dim = int(meta.get("embed_dim", 192))

    def features(self, wav: np.ndarray) -> np.ndarray:
        if wav.shape[0] != self.window_samples:
            raise ValueError("voice_window_length")
        feats = frontend(self._frontend, wav, self._params)[None]
        if feats.shape != self._shape:
            raise RuntimeError("voice_feature_shape")
        return feats

    def embed(self, wav: np.ndarray) -> np.ndarray:
        y = self._session.run(None, {self._input: self.features(wav)})[0]
        return unit(y)

    def warm_up(self) -> None:
        t = np.arange(self.window_samples) / SAMPLE_RATE
        self.embed((0.1 * np.sin(2 * np.pi * 180.0 * t)).astype(np.float32))
