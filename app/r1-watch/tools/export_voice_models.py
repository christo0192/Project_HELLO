"""One-time export of the speaker models to ONNX, with a parity gate (task B2).

    python tools/export_voice_models.py --dest <models dir> [--work <dir>] [--engines ecapa,redimnet2]

Runs ONLY where PyTorch is installed (the Dockerfile's ``voice-export`` stage and CI; see
``requirements-export.txt``). Neither SpeechBrain nor ReDimNet2 publishes an ONNX file, so this:

1. fetches the checksummed sources of ``models.json`` -> ``exports`` (weights, and for ReDimNet2 the
   model code at a pinned commit), verifying every sha256 and size;
2. builds the original PyTorch model and loads the weights strictly;
3. reads the model's own front-end settings from the instantiated PyTorch modules and refuses any
   setting the watcher's numpy port (``r1_watch/engines/voice.py``) does not implement;
4. exports the features -> embedding part for exactly one 3 s window (fixed shape, opset 17,
   TorchScript exporter);
5. PARITY GATE, on deterministic synthetic test signals (no recording of any person):
   - numpy front end vs the PyTorch front end: max absolute difference reported;
   - ONNX(numpy features) vs the original PyTorch model on the raw waveform: cosine >= 0.999;
   any failure exits 1 and writes nothing, so a build can never ship a model that differs from the
   original;
6. writes ``voice_<engine>.onnx`` and the sidecar ``voice_<engine>.json`` (front end, parameters,
   input shape, parity numbers, source checksums, library versions).
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path
from typing import Any

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tools"))

from fetch_models import fetch_entry, load_lock, sha256_of  # noqa: E402

from r1_watch.engines.voice import (  # noqa: E402
    SAMPLE_RATE,
    WINDOW_SAMPLES,
    frontend,
    hamming_periodic,
    model_files,
)

PARITY_COS_MIN = 0.999
OPSET = 17


def test_signals() -> list[np.ndarray]:
    """Deterministic synthetic 3 s signals: voiced-like harmonics, a chirp and low noise."""
    rng = np.random.default_rng(1234)
    t = np.arange(WINDOW_SAMPLES) / SAMPLE_RATE
    out = []
    for f0, depth in ((120.0, 0.4), (210.0, 0.6)):
        f = f0 * (1 + 0.08 * np.sin(2 * np.pi * 0.7 * t))
        phase = 2 * np.pi * np.cumsum(f) / SAMPLE_RATE
        x = sum((0.5 / k) * np.sin(k * phase) for k in range(1, 12))
        env = 1 - depth * (0.5 + 0.5 * np.sin(2 * np.pi * 3.1 * t))
        out.append((0.3 * x * env + 0.003 * rng.standard_normal(len(t))).astype(np.float32))
    chirp = np.sin(2 * np.pi * (100 * t + 600 * t**2)).astype(np.float32) * 0.2
    out.append(chirp)
    out.append((0.02 * rng.standard_normal(len(t))).astype(np.float32))
    return out


def cosine(a: np.ndarray, b: np.ndarray) -> float:
    a, b = a.reshape(-1), b.reshape(-1)
    return float(np.dot(a, b) / (np.linalg.norm(a) * np.linalg.norm(b)))


def fetch_sources(entry: dict[str, Any], work: Path) -> dict[str, str]:
    sums: dict[str, str] = {}
    for src in entry["sources"]:
        if not fetch_entry(src, work):
            raise SystemExit(f"source fetch failed: {src['file']}")
        sums[src["file"]] = src["sha256"]
    return sums


def export_onnx(torch: Any, module: Any, example: Any, path: Path) -> None:
    module.eval()
    with torch.no_grad():
        torch.onnx.export(
            module,
            (example,),
            str(path),
            input_names=["feats"],
            output_names=["embedding"],
            opset_version=OPSET,
            do_constant_folding=True,
            dynamo=False,
        )


def run_onnx(path: Path, feats: np.ndarray) -> np.ndarray:
    import onnxruntime as ort

    session = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    return session.run(None, {session.get_inputs()[0].name: feats.astype(np.float32)})[0]


# ── ECAPA (SpeechBrain) ─────────────────────────────────────────────────────


def build_ecapa(torch: Any, work: Path) -> tuple[Any, Any, dict[str, Any], Any]:
    from speechbrain.lobes.features import Fbank
    from speechbrain.lobes.models.ECAPA_TDNN import ECAPA_TDNN
    from speechbrain.processing.features import InputNormalization

    # The architecture of the model card's hyperparams.yaml (spkrec-ecapa-voxceleb).
    model = ECAPA_TDNN(
        input_size=80,
        channels=[1024, 1024, 1024, 1024, 3072],
        kernel_sizes=[5, 3, 3, 3, 1],
        dilations=[1, 2, 3, 4, 1],
        attention_channels=128,
        lin_neurons=192,
    )
    state = torch.load(str(work / "embedding_model.ckpt"), map_location="cpu", weights_only=True)
    result = model.load_state_dict(state, strict=False)
    missing = [k for k in result.missing_keys if not k.endswith("num_batches_tracked")]
    if missing or result.unexpected_keys:
        raise SystemExit(f"ecapa weights do not match the architecture: missing={missing} unexpected={result.unexpected_keys}")
    model.eval()
    fbank = Fbank(n_mels=80)
    norm = InputNormalization(norm_type="sentence", std_norm=False)
    stft, fb = fbank.compute_STFT, fbank.compute_fbanks
    window = stft.window.detach().cpu().numpy().astype(np.float64)
    checks = {
        "center": stft.center is True,
        "pad_mode": stft.pad_mode == "constant",
        "onesided": stft.onesided is True,
        "normalized": stft.normalized_stft is False,
        "window": window.shape[0] == stft.win_length and np.allclose(window, hamming_periodic(stft.win_length), atol=1e-6),
        "log_mel": fb.log_mel is True,
        "triangular": fb.filter_shape == "triangular",
        "power2": fb.power_spectrogram == 2,
        "no_deltas": not fbank.deltas and not fbank.context,
    }
    bad = [k for k, ok in checks.items() if not ok]
    if bad:
        raise SystemExit(f"ecapa front end has settings the numpy port does not implement: {bad}")
    params = {
        "sample_rate": int(fb.sample_rate),
        "n_fft": int(stft.n_fft),
        "win_length": int(stft.win_length),
        "hop_length": int(stft.hop_length),
        "n_mels": int(fb.n_mels),
        "f_min": float(fb.f_min),
        "f_max": float(fb.f_max),
        "amin": float(fb.amin),
        "ref_value": float(fb.ref_value),
        "top_db": float(fb.top_db),
    }

    def reference(wav: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        x = torch.from_numpy(wav[None].astype(np.float32))
        with torch.no_grad():
            feats = norm(fbank(x), torch.ones(1))
            emb = model(feats, torch.ones(1))
        return feats[0].numpy(), emb.reshape(-1).numpy()

    class FeatsToEmbedding(torch.nn.Module):
        def __init__(self, inner: Any) -> None:
            super().__init__()
            self.inner = inner

        def forward(self, feats: Any) -> Any:
            return self.inner(feats).reshape(1, -1)

    return FeatsToEmbedding(model), reference, params, "speechbrain_fbank"


# ── ReDimNet2 ───────────────────────────────────────────────────────────────


def build_redimnet2(torch: Any, work: Path) -> tuple[Any, Any, dict[str, Any], Any]:
    sys.path.insert(0, str(work / "redimnet2_src"))
    from redimnet2.layers import features as rfeat  # type: ignore[import-not-found]
    from redimnet2.layers import features_tf as rfeat_tf  # type: ignore[import-not-found]
    from redimnet2.redimnet2 import ReDimNet2Wrap  # type: ignore[import-not-found]

    path = str(work / "weights" / "b3-vox2-lm.pt")
    try:
        full = torch.load(path, map_location="cpu", weights_only=True)
    except Exception:  # noqa: BLE001 - the file is sha256-pinned; its config may hold plain classes
        full = torch.load(path, map_location="cpu", weights_only=False)
    config = dict(full["model_config"])
    if config.get("return_all_outputs"):
        raise SystemExit("redimnet2 config returns all outputs: not supported")
    wrap = ReDimNet2Wrap(**config)
    result = wrap.load_state_dict(full["state_dict"], strict=True)
    if result.missing_keys or result.unexpected_keys:
        raise SystemExit("redimnet2 weights do not match the architecture")
    wrap.eval()
    feat_type = config.get("feat_type", "pt")
    if isinstance(wrap.spec, rfeat.MelBanks):
        params, frontend_name = _redimnet_pt_params(wrap, rfeat, config)
    elif isinstance(wrap.spec, rfeat_tf.TFMelBanks):
        params, frontend_name = _redimnet_tf_params(wrap, rfeat_tf, config)
    else:
        raise SystemExit(
            f"redimnet2 feature front end {type(wrap.spec).__module__}.{type(wrap.spec).__name__} "
            f"(config feat_type={feat_type!r}) is not one the numpy port implements (MelBanks for pt, TFMelBanks for tf)"
        )
    params["pad_right_samples"] = int(wrap.pad_right_samples) if wrap.pad_right_samples else 0

    def reference(wav: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        x = torch.from_numpy(wav[None].astype(np.float32))
        with torch.no_grad():
            xin = x
            if wrap.pad_right_samples is not None:
                xin = torch.nn.functional.pad(x, (0, wrap.pad_right_samples), mode="constant")
            feats = wrap.spec(xin)
            emb = wrap(x)
        return feats[0].numpy(), emb.reshape(-1).numpy()

    class FeatsToEmbedding(torch.nn.Module):
        def __init__(self, inner: Any) -> None:
            super().__init__()
            self.w = inner

        def forward(self, feats: Any) -> Any:
            x = feats.unsqueeze(1)
            out = self.w.backbone(x)
            if out.ndim == 4:
                bs, c, f, t = out.size()
                out = out.reshape(bs, c * f, t)
            if self.w.before_pool_offset is not None:
                out = out[:, :, self.w.before_pool_offset :]
            out = self.w.bn(self.w.pool(out))
            out = self.w.linear(out)
            if self.w.bn2 is not None:
                out = self.w.bn2(out)
            return out.reshape(1, -1)

    return FeatsToEmbedding(wrap), reference, params, frontend_name


def _redimnet_pt_params(wrap: Any, rfeat: Any, config: dict[str, Any]) -> tuple[dict[str, Any], str]:
    """``feat_type`` pt: ``MelBanks`` (torchaudio MelSpectrogram)."""
    seq = list(wrap.spec.torchfbank)
    norm_signal = isinstance(seq[0], rfeat.NormalizeAudio)
    preemph = isinstance(seq[1], rfeat.PreEmphasis)
    mel = seq[2]
    spec = mel.spectrogram
    spec_params = dict(config.get("spec_params") or {"do_spec_aug": False, "do_preemph": True, "norm_signal": True})
    window = spec.window.detach().cpu().numpy().astype(np.float64)
    checks = {
        "spec_norm_mn": spec_params.get("spec_norm", "mn") == "mn",
        "center": spec.center is True,
        "pad_mode": spec.pad_mode == "reflect",
        "power2": float(spec.power) == 2.0,
        "normalized": not spec.normalized,
        "window": window.shape[0] == spec.win_length and np.allclose(window, hamming_periodic(spec.win_length), atol=1e-6),
        "htk": getattr(mel.mel_scale, "mel_scale", "htk") == "htk" and getattr(mel.mel_scale, "norm", None) is None,
        "preemph_097": (not preemph) or abs(float(seq[1].coef) - 0.97) < 1e-9,
    }
    bad = [k for k, ok in checks.items() if not ok]
    if bad:
        raise SystemExit(f"redimnet2 MelBanks front end has settings the numpy port does not implement: {bad}")
    return {
        "sample_rate": int(mel.sample_rate),
        "n_fft": int(mel.n_fft),
        "win_length": int(mel.win_length),
        "hop_length": int(mel.hop_length),
        "n_mels": int(mel.n_mels),
        "f_min": float(mel.f_min),
        "f_max": float(mel.f_max if mel.f_max is not None else mel.sample_rate // 2),
        "norm_signal": norm_signal,
        "do_preemph": preemph,
    }, "redimnet_mel"


def _redimnet_tf_params(wrap: Any, rfeat_tf: Any, config: dict[str, Any]) -> tuple[dict[str, Any], str]:
    """``feat_type`` tf: ``TFMelBanks`` (windowed-DFT conv kernels, ReDimNet2's own mel matrix).

    Every setting is read from the instantiated modules, and the module's own kernel and mel buffers
    are compared with the numpy port's, so a difference is named here before any parity number.
    """
    from r1_watch.engines.voice import scipy_hamming, tf_dft_kernels, tf_filterbanks

    spec = wrap.spec
    seq = list(spec.torchfbank)
    if len(seq) != 3:
        raise SystemExit(f"redimnet2 TFMelBanks: expected 3 stages, found {[type(m).__name__ for m in seq]}")
    norm_signal = isinstance(seq[0], rfeat_tf.NormalizeAudio)
    preemph = isinstance(seq[1], rfeat_tf.PreEmphasis)
    sf = seq[2]
    if not isinstance(sf, rfeat_tf.SpectralFeaturesTF):
        raise SystemExit(f"redimnet2 TFMelBanks: third stage is {type(sf).__name__}, not SpectralFeaturesTF")
    found = {
        "features": sf.features,
        "fft_mode": sf.fft_mode,
        "log_mels": sf.log_mels,
        "sqrt_real_imag": sf.sqrt_real_imag,
        "normalize_spectrogram": sf.normalize_spectrogram,
        "normalize_signal": sf.normalize_signal,
        "return_img": sf.return_img,
        "training": spec.training,
        "spec_eps": float(spec.eps),
        "sf_eps": float(sf.eps),
    }
    checks = {
        "features_melbanks": sf.features == "melbanks",
        "fft_abs": sf.fft_mode == "abs",
        "no_log_mels_inside": sf.log_mels is False,
        "no_sqrt": sf.sqrt_real_imag is False,
        "no_spec_norm": sf.normalize_spectrogram is False,
        "no_inner_signal_norm": sf.normalize_signal is False,
        "no_img": sf.return_img is False,
        "eval_mode": spec.training is False,
        "same_eps": abs(float(spec.eps) - float(sf.eps)) < 1e-15,
        "preemph_coef": (not preemph) or abs(float(seq[1].coef) - 0.97) < 1e-9,
    }
    length, hop, nfft = int(sf.length), int(sf.shift), int(sf.nfft)
    window = np.asarray(sf.window, dtype=np.float64)
    checks["window_sym_hamming"] = window.shape == (length,) and np.allclose(window, scipy_hamming(length).astype("float32"), atol=1e-7)
    real_k, imag_k = tf_dft_kernels(length, nfft)
    theirs_real = sf.real_kernel_pt.detach().cpu().numpy()[:, 0, :].T  # (nfft//2, 1, length) -> (length, nfft//2)
    theirs_imag = sf.image_kernel_pt.detach().cpu().numpy()[:, 0, :].T
    kdiff = max(float(np.max(np.abs(theirs_real - real_k))), float(np.max(np.abs(theirs_imag - imag_k))))
    checks["dft_kernels"] = theirs_real.shape == real_k.shape and kdiff < 1e-5
    fb = tf_filterbanks(float(sf.low_freq), float(sf.high_freq), int(sf.num_bins), nfft // 2, int(sf.samplerate))
    theirs_fb = sf.melbanks_pt.detach().cpu().numpy()[:, :, 0].T  # (n_mels, nfft//2, 1) -> (nfft//2, n_mels)
    fbdiff = float(np.max(np.abs(theirs_fb - fb))) if theirs_fb.shape == fb.shape else float("inf")
    checks["mel_matrix"] = fbdiff < 1e-6
    norm_eps = float(seq[0].eps) if norm_signal else float(spec.eps)
    bad = [k for k, ok in checks.items() if not ok]
    if bad:
        raise SystemExit(
            f"redimnet2 TFMelBanks front end differs from the numpy port: failed={bad} found={found} "
            f"length={length} hop={hop} nfft={nfft} kernel_max_diff={kdiff:.3g} mel_max_diff={fbdiff:.3g} "
            f"fb_shape={tuple(theirs_fb.shape)} ours={tuple(fb.shape)}"
        )
    return {
        "sample_rate": int(sf.samplerate),
        "n_fft": nfft,
        "win_length": length,
        "hop_length": hop,
        "conv_padding": hop // 2,
        "n_mels": int(sf.num_bins),
        "f_min": float(sf.low_freq),
        "f_max": float(sf.high_freq),
        "norm_signal": norm_signal,
        "norm_eps": norm_eps,
        "do_preemph": preemph,
        "preemph_coef": float(seq[1].coef) if preemph else 0.0,
        "eps": float(spec.eps),
    }, "redimnet_tf"


BUILDERS = {"ecapa": build_ecapa, "redimnet2": build_redimnet2}


def export_engine(torch: Any, entry: dict[str, Any], work: Path, dest: Path) -> dict[str, Any]:
    engine = entry["engine"]
    sums = fetch_sources(entry, work)
    module, reference, params, frontend_name = BUILDERS[engine](torch, work)
    signals = test_signals()
    feats0 = frontend(frontend_name, signals[0], params)[None]
    onnx_name, meta_name = model_files(engine)
    with tempfile.TemporaryDirectory(dir=dest) as tmp:
        onnx_tmp = Path(tmp) / onnx_name
        export_onnx(torch, module, torch.from_numpy(feats0), onnx_tmp)
        cos_min, feat_diff, export_cos_min = 1.0, 0.0, 1.0
        for wav in signals:
            ref_feats, ref_emb = reference(wav)
            ours = frontend(frontend_name, wav, params)
            if ours.shape != ref_feats.shape:
                raise SystemExit(f"{engine}: feature shape {ours.shape} differs from PyTorch {ref_feats.shape}")
            feat_diff = max(feat_diff, float(np.max(np.abs(ours - ref_feats))))
            onnx_emb = run_onnx(onnx_tmp, ours[None])
            onnx_on_ref = run_onnx(onnx_tmp, ref_feats[None].astype(np.float32))
            cos_min = min(cos_min, cosine(onnx_emb, ref_emb))
            export_cos_min = min(export_cos_min, cosine(onnx_on_ref, ref_emb))
        print(f"{engine}: parity cos_min={cos_min:.6f} export_cos_min={export_cos_min:.6f} feat_max_abs_diff={feat_diff:.6f}")
        if cos_min < PARITY_COS_MIN or export_cos_min < PARITY_COS_MIN:
            raise SystemExit(f"{engine}: PARITY GATE FAILED (need cosine >= {PARITY_COS_MIN})")
        import onnx

        meta = {
            "engine": engine,
            "frontend": frontend_name,
            "params": params,
            "input_shape": [int(d) for d in feats0.shape],
            "window_samples": WINDOW_SAMPLES,
            "embed_dim": int(np.asarray(run_onnx(onnx_tmp, feats0)).reshape(-1).shape[0]),
            "parity": {"cos_min": round(cos_min, 6), "export_cos_min": round(export_cos_min, 6), "feat_max_abs_diff": round(feat_diff, 6)},
            "sources": sums,
            "versions": {"torch": torch.__version__, "onnx": onnx.__version__, "opset": OPSET},
            "model": entry["model"],
            "licence": entry["licence"],
        }
        target = dest / onnx_name
        onnx_tmp.replace(target)
    meta["onnx_sha256"] = sha256_of(target)
    (dest / meta_name).write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    print(f"ok {onnx_name} {meta['onnx_sha256']}")
    return meta


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dest", required=True)
    parser.add_argument("--work", default=None, help="where the sources are fetched (default: a temporary folder)")
    parser.add_argument("--engines", default="ecapa,redimnet2")
    args = parser.parse_args(argv)
    import torch

    torch.manual_seed(0)
    torch.set_num_threads(2)
    wanted = [e.strip() for e in args.engines.split(",") if e.strip()]
    entries = {e["engine"]: e for e in load_lock()["exports"]}
    unknown = [e for e in wanted if e not in entries]
    if unknown:
        print(f"unknown engines: {unknown}", file=sys.stderr)
        return 1
    dest = Path(args.dest)
    dest.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(args.work) if args.work else Path(tmp)
        for engine in wanted:
            export_engine(torch, entries[engine], work / engine, dest)
    return 0


if __name__ == "__main__":
    sys.exit(main())
