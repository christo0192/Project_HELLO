"""Measured clock offsets (design 1.7, MUST 9): audio-energy cross-correlation.

Two recordings of the same call are lined up by their loudness over time. Each side becomes an
envelope of 20 ms bins of energy in dB (clipped to a floor so silence is flat, missing bins masked),
z-scored over its valid bins; the normalised cross-correlation over every allowed lag is computed
with FFTs (masks included, so gaps in either side never count). The best lag is refined to a few ms
with a parabola through the peak.

Confidence (closed words, thresholds documented here and in the README):
- ``good``: peak correlation >= 0.6, at least 60 s of overlap, and the best peak beats every other
  peak more than 1 s away by at least 0.15 (one clear answer);
- ``low``: peak correlation >= 0.3 with at least 20 s of overlap;
- ``none``: anything less (the nominal offset is used, and said to be nominal).

Pure numpy; no I/O. Energy rows are ``(abs_or_rel_ms, samples, mean_square)``.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass

import numpy as np

BIN_MS = 20
FLOOR_DB = -70.0
GOOD_R = 0.6
GOOD_MARGIN = 0.15
GOOD_OVERLAP_MS = 60_000
LOW_R = 0.3
LOW_OVERLAP_MS = 20_000
SIDE_PEAK_EXCLUDE_MS = 1_000
MAX_BINS = 6 * 3600 * 1000 // BIN_MS  # six hours: anything longer is refused


@dataclass(frozen=True)
class Envelope:
    start_ms: int
    db: np.ndarray  # float64 per bin, NaN where nothing was heard
    bin_ms: int = BIN_MS

    @property
    def end_ms(self) -> int:
        return self.start_ms + len(self.db) * self.bin_ms


@dataclass(frozen=True)
class Offset:
    #: add this to the side's nominal start to get its start on the reference clock
    offset_ms: int
    confidence: str  # good | low | none
    r: float
    overlap_ms: int


NONE = Offset(0, "none", 0.0, 0)


def envelope(
    rows: Iterable[tuple[int, int, float]], *, rate: int = 16_000, bin_ms: int = BIN_MS, start_ms: int | None = None
) -> Envelope | None:
    """Energy rows (chunk start ms, samples, mean square) -> an envelope. Chunks may be any length;
    each spreads its energy over the bins it covers (power-weighted)."""
    rows = sorted((int(t), int(n), float(ms)) for t, n, ms in rows if n > 0)
    if not rows:
        return None
    t0 = rows[0][0] if start_ms is None else start_ms
    t_end = max(t + n * 1000 // rate for t, n, _ in rows)
    bins = (t_end - t0) // bin_ms + 1
    if bins <= 0 or bins > MAX_BINS:
        return None
    power = np.zeros(bins, dtype=np.float64)
    weight = np.zeros(bins, dtype=np.float64)
    for t, n, ms in rows:
        a = (t - t0) / bin_ms
        b = (t - t0 + n * 1000 / rate) / bin_ms
        i0, i1 = int(np.floor(a)), int(np.ceil(b))
        for i in range(max(0, i0), min(bins, i1)):
            w = min(b, i + 1) - max(a, i)
            if w > 0:
                power[i] += ms * w
                weight[i] += w
    db = np.full(bins, np.nan)
    ok = weight > 0.25
    db[ok] = np.clip(10.0 * np.log10(power[ok] / weight[ok] + 1e-12), FLOOR_DB, 0.0)
    return Envelope(t0, db, bin_ms)


def mix(envs: Sequence[Envelope | None]) -> Envelope | None:
    """Power sum of several envelopes on one clock (e.g. the candidate's and the bot's streams)."""
    envs = [e for e in envs if e is not None]
    if not envs:
        return None
    bin_ms = envs[0].bin_ms
    t0 = min(e.start_ms for e in envs)
    t1 = max(e.end_ms for e in envs)
    bins = (t1 - t0) // bin_ms + 1
    if bins > MAX_BINS:
        return None
    power = np.zeros(bins)
    seen = np.zeros(bins, dtype=bool)
    for e in envs:
        i0 = (e.start_ms - t0) // bin_ms
        valid = ~np.isnan(e.db)
        idx = np.nonzero(valid)[0] + i0
        power[idx] += 10.0 ** (e.db[valid] / 10.0)
        seen[idx] = True
    db = np.full(bins, np.nan)
    db[seen] = np.clip(10.0 * np.log10(power[seen] + 1e-12), FLOOR_DB, 0.0)
    return Envelope(t0, db, bin_ms)


def _prep(db: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    mask = ~np.isnan(db)
    x = np.zeros_like(db)
    if mask.sum() < 2:
        return x, mask.astype(np.float64)
    vals = db[mask]
    sd = float(vals.std())
    if sd < 1e-6:
        return x, mask.astype(np.float64)
    x[mask] = (vals - vals.mean()) / sd
    return x, mask.astype(np.float64)


def _xcorr(a: np.ndarray, b: np.ndarray, n: int) -> np.ndarray:
    """c[k] = sum_i a[i + k] * b[i] for k in (-(len(b)-1) .. len(a)-1), via FFT; index k + len(b) - 1."""
    fa = np.fft.rfft(a, n)
    fb = np.fft.rfft(b[::-1], n)
    return np.fft.irfft(fa * fb, n)[: len(a) + len(b) - 1]


def measure(reference: Envelope | None, other: Envelope | None, *, nominal_ms: int, max_lag_ms: int) -> Offset:
    """Where ``other`` (whose nominal start on the reference clock is ``nominal_ms``) really starts.

    Returns ``offset_ms`` to ADD to ``nominal_ms``; searched within +-``max_lag_ms``.
    """
    if reference is None or other is None or reference.bin_ms != other.bin_ms:
        return NONE
    bin_ms = reference.bin_ms
    a, ma = _prep(reference.db)
    b, mb = _prep(other.db)
    if ma.sum() * bin_ms < LOW_OVERLAP_MS or mb.sum() * bin_ms < LOW_OVERLAP_MS:
        return NONE
    n = 1
    while n < len(a) + len(b):
        n *= 2
    num = _xcorr(a * ma, b * mb, n)
    den_a = _xcorr(a * a * ma, mb, n)
    den_b = _xcorr(ma, b * b * mb, n)
    overlap = _xcorr(ma, mb, n)
    # lag index k: other's bin i sits at reference bin i + k; nominal k0 places other at nominal_ms
    k0 = (nominal_ms - reference.start_ms) / bin_ms
    ks = np.arange(-(len(b) - 1), len(a))
    shift = (ks - k0) * bin_ms
    allowed = np.abs(shift) <= max_lag_ms
    with np.errstate(divide="ignore", invalid="ignore"):
        r = num / np.sqrt(np.maximum(den_a, 1e-9) * np.maximum(den_b, 1e-9))
    min_bins = LOW_OVERLAP_MS / bin_ms
    valid = allowed & (overlap >= min_bins - 0.5) & np.isfinite(r)
    if not valid.any():
        return NONE
    r_valid = np.where(valid, r, -np.inf)
    best = int(np.argmax(r_valid))
    peak = float(r_valid[best])
    # refine with a parabola through the peak and its neighbours
    frac = 0.0
    if 0 < best < len(r) - 1 and np.isfinite(r_valid[best - 1]) and np.isfinite(r_valid[best + 1]):
        y0, y1, y2 = r_valid[best - 1], r_valid[best], r_valid[best + 1]
        denom = y0 - 2 * y1 + y2
        if abs(denom) > 1e-12:
            frac = float(np.clip(0.5 * (y0 - y2) / denom, -0.5, 0.5))
    offset = int(round((ks[best] + frac - k0) * bin_ms))
    ov_ms = int(overlap[best] * bin_ms)
    far = np.abs(ks - ks[best]) * bin_ms > SIDE_PEAK_EXCLUDE_MS
    side = float(np.max(np.where(valid & far, r, -np.inf))) if (valid & far).any() else -1.0
    if peak >= GOOD_R and ov_ms >= GOOD_OVERLAP_MS and peak - side >= GOOD_MARGIN:
        word = "good"
    elif peak >= LOW_R and ov_ms >= LOW_OVERLAP_MS:
        word = "low"
    else:
        return Offset(0, "none", round(peak, 3), ov_ms)
    return Offset(offset, word, round(peak, 3), ov_ms)


def pcm_rows(t_ms: int, samples: np.ndarray, *, rate: int = 16_000, chunk: int = 320) -> list[tuple[int, int, float]]:
    """Energy rows from float samples (-1..1) starting at ``t_ms`` (one row per ``chunk`` samples)."""
    out: list[tuple[int, int, float]] = []
    x = np.asarray(samples, dtype=np.float32)
    for i in range(0, len(x), chunk):
        part = x[i : i + chunk]
        if len(part):
            out.append((t_ms + i * 1000 // rate, len(part), float(np.mean(part * part))))
    return out
