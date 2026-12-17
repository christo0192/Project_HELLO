"""``talk``: speech to text and text to speech, each pluggable.

- ``windows`` (both directions): the recogniser and synthesiser built into Windows
  (``System.Speech``), driven through a persistent helper PowerShell process
  (``win_speech.ps1``, one per direction so a long synthesis never delays a transcript). No key,
  nothing leaves the laptop, lower accuracy than a cloud recogniser.
- ``sarvam`` (speech to text): production's provider. Production streams to Sarvam over the
  LiveKit plugin's socket with ``saaras:v4`` and ``en-IN`` (``voice-livekit/r1_sarvam.py``
  R1_STT_DEFAULT, ``r1_session.py`` ``sarvam.STT(model=..., language=SARVAM_LANGUAGE or en-IN)``);
  the lab sends each finished utterance to Sarvam's REST endpoint with the same model and language
  (``POST https://api.sarvam.ai/speech-to-text``, multipart ``file``, ``model``, ``language_code``,
  ``mode=transcribe``; header ``api-subscription-key``; answer field ``transcript``).
- ``inworld`` (text to speech): production's R1 voice (``voice-livekit/r1_tts.py``): model
  ``inworld-tts-2``, the interviewer voice ``Sarah``, delivery mode ``STABLE``, speaking rate 1.0,
  the interviewer's steering tag in front of the text, sanitised as ``r1_inworld.sanitize`` does.
  Sent to the streaming REST endpoint (``POST https://api.inworld.ai/tts/v1/voice:stream``, header
  ``Authorization: Basic <key>``, newline-delimited JSON, ``result.audioContent`` base64 raw PCM
  at 24 kHz).

Keys go only into the request header; any error text is scrubbed before it is shown.
"""

from __future__ import annotations

import asyncio
import base64
import os
import queue
import struct
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from .common import redact
from .talk_audio import Utterance

HELPER = Path(__file__).with_name("win_speech.ps1")

SARVAM_URL = "https://api.sarvam.ai/speech-to-text"
SARVAM_MODEL = "saaras:v4"
SARVAM_LANGUAGE = "en-IN"

INWORLD_URL = "https://api.inworld.ai/tts/v1/voice:stream"
INWORLD_MODEL = "inworld-tts-2"
INWORLD_VOICE = "Sarah"
INWORLD_DELIVERY = "STABLE"
INWORLD_RATE = 24_000
INWORLD_STYLE = "speak in a warm friendly professional tone at a natural conversational pace"


@dataclass
class SttResult:
    ok: bool
    text: str = ""
    ms: int = 0
    error: str = ""
    error_detail: str = ""
    confidence: float | None = None


@dataclass
class TtsResult:
    ok: bool
    pcm: np.ndarray | None = None  # int16 mono
    rate: int = 16_000
    first_audio_ms: int | None = None
    ms: int = 0
    error: str = ""
    error_detail: str = ""

    def samples(self) -> np.ndarray:
        return (self.pcm.astype(np.float32) / 32768.0) if self.pcm is not None else np.zeros(0, dtype=np.float32)


def _ms(start: float) -> int:
    return int((time.perf_counter() - start) * 1000)


def _word(status: int) -> str:
    return "rate_limited" if status == 429 else ("server_error" if status >= 500 else "refused")


# ── Windows (System.Speech through a helper process) ────────────────────────


class WindowsHelper:
    """One persistent ``win_speech.ps1`` process; requests are answered in order, one at a time."""

    def __init__(self, script: Path = HELPER) -> None:
        self._script = script
        self._proc: subprocess.Popen[bytes] | None = None
        self._lines: queue.Queue[str | None] = queue.Queue()
        self._lock = threading.Lock()
        self._n = 0

    def start(self, timeout_s: float = 20.0) -> tuple[list[str], list[str]]:
        """Start the helper; (enabled voices, recogniser cultures)."""
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self._proc = subprocess.Popen(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(self._script)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=flags,
        )
        threading.Thread(target=self._read, daemon=True).start()
        status, _ms_, _extra, payload = self.request("PING", timeout_s)
        if status != "ok":
            raise RuntimeError("windows_speech_helper_failed")
        voices, _, recs = base64.b64decode(payload).decode("utf-8", "replace").partition("|")
        return [v for v in voices.split(",") if v], [r for r in recs.split(",") if r]

    def _read(self) -> None:
        assert self._proc is not None and self._proc.stdout is not None
        for raw in self._proc.stdout:
            self._lines.put(raw.decode("ascii", "replace").strip())
        self._lines.put(None)

    def request(self, op_and_args: str, timeout_s: float = 30.0) -> tuple[str, int, str, str]:
        """(status ok|err, helper ms, extra field, payload). Blocking; call it in a thread."""
        with self._lock:
            if self._proc is None or self._proc.stdin is None or self._proc.poll() is not None:
                return "err", 0, "helper_gone", "-"
            self._n += 1
            rid = str(self._n)
            op, _, rest = op_and_args.partition(" ")
            line = f"{op} {rid}" + (f" {rest}" if rest else "")
            try:
                self._proc.stdin.write((line + "\n").encode("ascii"))
                self._proc.stdin.flush()
            except OSError:
                return "err", 0, "helper_gone", "-"
            deadline = time.monotonic() + timeout_s
            while True:
                try:
                    got = self._lines.get(timeout=max(0.01, deadline - time.monotonic()))
                except queue.Empty:
                    return "err", 0, "timeout", "-"
                if got is None:
                    return "err", 0, "helper_gone", "-"
                parts = got.split(" ")
                if len(parts) >= 6 and parts[0] == "R" and parts[1] == rid:
                    return parts[2], int(parts[3]), parts[4], parts[5]

    def close(self) -> None:
        proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            if proc.stdin is not None:
                proc.stdin.write(b"QUIT\n")
                proc.stdin.flush()
            proc.wait(timeout=3)
        except (OSError, subprocess.TimeoutExpired):
            proc.kill()


class WindowsTts:
    name = "windows"
    provider_line = "Windows speech synthesiser (on this laptop)"

    def __init__(self, helper: WindowsHelper, voice: str = "Zira") -> None:
        self.helper = helper
        self.voice = voice

    async def synth(self, text: str) -> TtsResult:
        start = time.perf_counter()
        b64 = base64.b64encode(text.encode("utf-8")).decode("ascii")
        status, _hms, extra, payload = await asyncio.to_thread(self.helper.request, f"SAY {self.voice or '-'} {b64}", 30.0)
        ms = _ms(start)
        if status != "ok":
            return TtsResult(False, ms=ms, error=extra)
        pcm = np.frombuffer(base64.b64decode(payload), dtype=np.int16)
        return TtsResult(True, pcm, int(extra), ms, ms)


class WindowsStt:
    name = "windows"
    provider_line = "Windows speech recogniser (on this laptop)"

    def __init__(self, helper: WindowsHelper) -> None:
        self.helper = helper

    async def warm(self) -> int:
        """Load the recogniser and its dictation grammar now, not on his first turn. The clip is a
        word the Windows voice speaks (pure silence makes the recogniser wait for speech)."""
        clip = await WindowsTts(self.helper).synth("Hello.")
        if not clip.ok or clip.pcm is None:
            return -1
        return (await self.transcribe(Utterance(clip.pcm, 0, 0, 0, 0))).ms

    async def transcribe(self, utt: Any) -> SttResult:
        start = time.perf_counter()
        b64 = base64.b64encode(utt.wav()).decode("ascii")
        status, _hms, extra, payload = await asyncio.to_thread(self.helper.request, f"HEAR {b64}", 30.0)
        ms = _ms(start)
        if status != "ok":
            return SttResult(False, ms=ms, error=extra)
        text = base64.b64decode(payload).decode("utf-8", "replace").strip()
        try:
            conf = float(extra)
        except ValueError:
            conf = None
        return SttResult(True, text, ms, confidence=conf)


# ── Sarvam (speech to text) ─────────────────────────────────────────────────


class SarvamStt:
    name = "sarvam"
    provider_line = f"Sarvam (api.sarvam.ai), {SARVAM_MODEL}, {SARVAM_LANGUAGE}"

    def __init__(self, key: str, session: Any, url: str = SARVAM_URL, model: str = SARVAM_MODEL, language: str = SARVAM_LANGUAGE) -> None:
        self._key = key
        self._session = session
        self.url = url
        self.model = model
        self.language = language

    def __repr__(self) -> str:
        return f"SarvamStt(model={self.model!r})"

    async def transcribe(self, utt: Any, timeout_s: float = 10.0) -> SttResult:
        import aiohttp

        form = aiohttp.FormData()
        form.add_field("file", utt.wav(), filename="utterance.wav", content_type="audio/wav")
        form.add_field("model", self.model)
        form.add_field("language_code", self.language)
        form.add_field("mode", "transcribe")
        start = time.perf_counter()
        try:
            async with self._session.post(
                self.url,
                data=form,
                headers={"api-subscription-key": self._key},
                timeout=aiohttp.ClientTimeout(total=timeout_s),
                allow_redirects=False,
            ) as resp:
                raw = await resp.read()
                status = resp.status
        except TimeoutError:
            return SttResult(False, ms=_ms(start), error="timeout")
        except aiohttp.ClientError as exc:
            return SttResult(False, ms=_ms(start), error="network_error", error_detail=type(exc).__name__)
        ms = _ms(start)
        if status != 200:
            return SttResult(
                False,
                ms=ms,
                error=_word(status),
                error_detail=f"http {status}: " + redact(raw.decode("utf-8", "replace"), [self._key])[:200],
            )
        try:
            import json

            data = json.loads(raw)
            text = str(data.get("transcript") or "")
        except (ValueError, AttributeError):
            return SttResult(False, ms=ms, error="bad_response")
        return SttResult(True, text.strip(), ms)


# ── Inworld (text to speech) ────────────────────────────────────────────────

_DELETED = str.maketrans("", "", "[]<>*")


def inworld_text(text: str) -> str:
    """The text as production sends it: sanitised (no markup characters, a slash only between
    digits) with the interviewer's steering tag in front (``r1_inworld.prepare``)."""
    clean = text.translate(_DELETED)
    out = []
    for i, ch in enumerate(clean):
        keep = ch != "/" or (0 < i < len(clean) - 1 and clean[i - 1].isdigit() and clean[i + 1].isdigit())
        out.append(ch if keep else " ")
    clean = "".join(out)
    return f"[{INWORLD_STYLE}] {clean.lstrip()}" if clean.strip() else clean


def inworld_body(text: str, voice: str = INWORLD_VOICE) -> dict[str, Any]:
    return {
        "text": inworld_text(text),
        "voiceId": voice,
        "modelId": INWORLD_MODEL,
        "audioConfig": {"audioEncoding": "PCM", "sampleRateHertz": INWORLD_RATE, "speakingRate": 1.0},
        "deliveryMode": INWORLD_DELIVERY,
    }


def strip_wav_header(data: bytes) -> bytes:
    """Raw PCM from a chunk that may carry its own WAV header (the docs say LINEAR16 chunks do)."""
    if len(data) < 12 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        return data
    pos = 12
    while pos + 8 <= len(data):
        cid, size = data[pos : pos + 4], struct.unpack("<I", data[pos + 4 : pos + 8])[0]
        if cid == b"data":
            return data[pos + 8 : pos + 8 + size]
        pos += 8 + size + (size & 1)
    return b""


class InworldTts:
    name = "inworld"
    provider_line = f"Inworld (api.inworld.ai), {INWORLD_MODEL}, voice {INWORLD_VOICE} (her words as text, no audio from you)"

    def __init__(self, key: str, session: Any, url: str = INWORLD_URL, voice: str = INWORLD_VOICE) -> None:
        self._key = key
        self._session = session
        self.url = url
        self.voice = voice

    def __repr__(self) -> str:
        return f"InworldTts(voice={self.voice!r})"

    async def synth(self, text: str, timeout_s: float = 15.0) -> TtsResult:

        import aiohttp

        start = time.perf_counter()
        first: int | None = None
        chunks: list[bytes] = []
        try:
            async with self._session.post(
                self.url,
                json=inworld_body(text, self.voice),
                headers={"Authorization": f"Basic {self._key}", "Content-Type": "application/json"},
                timeout=aiohttp.ClientTimeout(total=timeout_s),
                allow_redirects=False,
            ) as resp:
                if resp.status != 200:
                    raw = await resp.read()
                    detail = redact(raw.decode("utf-8", "replace"), [self._key])[:200]
                    return TtsResult(False, ms=_ms(start), error=_word(resp.status), error_detail=f"http {resp.status}: {detail}")
                buffer = b""
                async for piece in resp.content.iter_any():
                    buffer += piece
                    while b"\n" in buffer:
                        line, buffer = buffer.split(b"\n", 1)
                        audio, err = _inworld_line(line)
                        if err:
                            return TtsResult(False, ms=_ms(start), error="server_error", error_detail=redact(err, [self._key])[:200])
                        if audio:
                            if first is None:
                                first = _ms(start)
                            chunks.append(audio)
                audio, err = _inworld_line(buffer)
                if audio:
                    first = _ms(start) if first is None else first
                    chunks.append(audio)
        except TimeoutError:
            return TtsResult(False, ms=_ms(start), error="timeout")
        except aiohttp.ClientError as exc:
            return TtsResult(False, ms=_ms(start), error="network_error", error_detail=type(exc).__name__)
        data = b"".join(chunks)
        if len(data) < 2:
            return TtsResult(False, ms=_ms(start), error="bad_response")
        pcm = np.frombuffer(data[: len(data) // 2 * 2], dtype=np.int16)
        return TtsResult(True, pcm, INWORLD_RATE, first, _ms(start))


def _inworld_line(line: bytes) -> tuple[bytes, str]:
    import json

    text = line.decode("utf-8", "replace").strip()
    if not text:
        return b"", ""
    try:
        obj = json.loads(text)
    except ValueError:
        return b"", ""
    if isinstance(obj, dict) and obj.get("error"):
        err = obj["error"]
        return b"", str(err.get("message") if isinstance(err, dict) else err)[:200]
    result = obj.get("result") if isinstance(obj, dict) else None
    content = result.get("audioContent") if isinstance(result, dict) else None
    if not content:
        return b"", ""
    try:
        return strip_wav_header(base64.b64decode(content)), ""
    except (ValueError, TypeError):
        return b"", ""


def windows_available() -> bool:
    return os.name == "nt"
