"""Settings from the environment only (contracts section 2).

A missing or unusable required value makes the process refuse to start: ``load_settings`` raises
``ConfigError`` whose ``word`` is a closed word (never the value). Secrets are held in the frozen
settings object, whose ``repr`` is redacted, and are never logged.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from .signature import decode_secret

MIN_BEARER_CHARS = 32
_BUILD_RE = re.compile(r"^[0-9A-Za-z._-]{1,64}\Z")
_MACHINE_RE = re.compile(r"^[0-9a-z]{1,32}\Z")
_HOST_RE = re.compile(r"^(?=.{1,253}\Z)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*\Z")
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
#: PR 4 presence samples: default spacing, bounds, and the old full-sample rate a bad value falls to
PRESENCE_SAMPLE_MS_DEFAULT = 200
PRESENCE_SAMPLE_MS_MIN = 100
PRESENCE_SAMPLE_MS_MAX = 500
PRESENCE_SAMPLE_MS_FALLBACK = 500
#: the vision bundle (scene notes): defaults and bounds of the watcher's own settings
SCENE_MODEL_DEFAULT = "deepseek-flash"
SCENE_BASE_URL_DEFAULT = "https://api.deepseek.com/v1"


@dataclass(frozen=True)
class SceneSettings:
    """The scene-note worker's settings (vision bundle, watcher half). Never refuses start-up: a bad
    value is its default, named in ``invalid`` (closed words, logged once at start-up when the switch
    is on). The key is used in the model call's Authorization header only; ``repr`` never shows it."""

    on: bool = False
    api_key: str = field(default="", repr=False)
    model: str = SCENE_MODEL_DEFAULT
    base_url: str = SCENE_BASE_URL_DEFAULT
    period_s: float = 20.0
    max_notes: int = 240
    max_per_min: int = 60
    timeout_s: float = 4.0
    invalid: tuple[str, ...] = ()

    @property
    def active(self) -> bool:
        """The switch is on AND a usable key is set: only then is a worker ever made."""
        return self.on and bool(self.api_key)


def _scene_number(env: Mapping[str, str], name: str, default: float, lo: float, hi: float, whole: bool) -> float | None:
    """The value, the default when unset, or None when it is not a number in bounds."""
    raw = env.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw) if whole and raw.isdigit() else float(raw)
    except (ValueError, OverflowError):
        return None
    # nan, inf, -inf and 1e400 (= inf) are never a setting: no int() of them, no comparison trick
    if not math.isfinite(value) or not lo <= value <= hi:
        return None
    if whole and value != int(value):
        return None
    return value


def scene_settings(env: Mapping[str, str]) -> SceneSettings:
    """``R1_WATCH_SCENE_*`` and ``R1_WATCH_DEEPSEEK_API_KEY``. Every bad value is its default."""
    invalid: list[str] = []
    on = env.get("R1_WATCH_SCENE_NOTES", "").strip().lower() == "on"
    key = env.get("R1_WATCH_DEEPSEEK_API_KEY", "").strip()
    if key and (len(key) < 8 or len(key) > 512 or any(c.isspace() or not c.isprintable() for c in key)):
        key = ""
        invalid.append("deepseek_key")
    model = env.get("R1_WATCH_SCENE_MODEL", "").strip() or SCENE_MODEL_DEFAULT
    if not _BUILD_RE.match(model):
        model = SCENE_MODEL_DEFAULT
        invalid.append("model")
    base = env.get("R1_WATCH_SCENE_BASE_URL", "").strip().rstrip("/") or SCENE_BASE_URL_DEFAULT
    if not _url_ok(base, allow_loopback_http=True):
        base = SCENE_BASE_URL_DEFAULT
        invalid.append("base_url")
    values: dict[str, float] = {}
    for word, name, default, lo, hi, whole in (
        ("period_s", "R1_WATCH_SCENE_PERIOD_S", 20, 10, 120, True),
        ("max_notes", "R1_WATCH_SCENE_MAX_NOTES", 240, 1, 1000, True),
        ("max_per_min", "R1_WATCH_SCENE_MAX_PER_MIN", 60, 1, 600, True),
        ("timeout_s", "R1_WATCH_SCENE_TIMEOUT_S", 4.0, 1.0, 8.0, False),
    ):
        value = _scene_number(env, name, default, lo, hi, whole)
        if value is None:
            invalid.append(word)
            value = default
        values[word] = value
    return SceneSettings(
        on=on,
        api_key=key,
        model=model,
        base_url=base,
        period_s=float(values["period_s"]),
        max_notes=int(values["max_notes"]),
        max_per_min=int(values["max_per_min"]),
        timeout_s=float(values["timeout_s"]),
        invalid=tuple(invalid),
    )


class ConfigError(Exception):
    def __init__(self, word: str) -> None:
        super().__init__(word)
        self.word = word


@dataclass(frozen=True)
class Settings:
    recall_key: bytes = field(repr=False)
    service_secret: str = field(repr=False)  # watcher -> API (R1_INTEGRITY_SERVICE_SECRET)
    inbound_secret: str = field(repr=False)  # API -> watcher (R1_WATCH_INBOUND_SECRET)
    api_url: str = field(repr=False)
    allowed_hosts: frozenset[str] = field(repr=False)
    port: int = 8080
    machine_id: str = "local"
    build: str = "dev"
    model_dir: str = "/app/models"
    max_sockets: int = 12
    max_message_bytes: int = 4 * 1024 * 1024
    idle_exit_s: float = 600.0
    live_poll_s: float = 60.0
    health_every_s: float = 60.0
    rebind_every_s: float = 30.0
    face_workers: int = 2
    #: exit anyway when /live has been unreadable this long with nothing running
    live_unreadable_exit_s: float = 3600.0
    #: identity engines (task B2): on = built in (ready waits for them), off = not built
    identity: bool = True
    #: which speaker model pb_identity_voice uses until the evaluation picks one
    voice_engine: str = "ecapa"
    #: temporary capture of the candidate's own H.264 (design 1.3)
    capture_dir: str = "/tmp/r1-watch-capture"
    capture_call_mb: int = 768
    capture_total_mb: int = 4096
    capture_min_free_mb: int = 1024
    capture_hold_s: float = 10800.0
    #: M9: how long after a call the API has to ask about its capture before it stops holding
    capture_ask_window_s: float = 1800.0
    #: post-call and compose jobs: downloads and the composite live here while a job runs
    job_dir: str = "/tmp/r1-watch-jobs"
    #: evaluation capture (staff-trial bookings with ``capture: true`` only; design 12.1)
    eval_dir: str = "/tmp/r1-watch-eval"
    eval_call_mb: int = 1536
    eval_total_mb: int = 8192
    eval_days: int = 30
    #: vision-AI engine (evaluation; off unless the optional key is set)
    gemini_key: str = field(default="", repr=False)
    vlm_model: str = "gemini-3.1-flash-lite"
    vlm_base_url: str = "https://generativelanguage.googleapis.com/v1beta/openai/"
    vlm_max_calls: int = 400
    #: task B4 step 4: put loop_lag_max_ms and task_failures in health rows (a contract addition the
    #: API must accept first, proposal B4-W1); off = the v1.5 health body exactly
    #: contracts v1.7 R30/R34/R35: on by default; ``R1_WATCH_HEALTH_EXTRAS=0`` turns them off
    health_extras: bool = True
    #: PR 4 (Lexy face every time): extra detector-only presence samples for bookings whose bind
    #: carries ``face_every_time``. ``R1_WATCH_PRESENCE_SAMPLES`` = off (default) | on; anything
    #: else is off. Off = step 1's behaviour and posts exactly.
    presence_samples: bool = False
    #: their spacing, ``R1_WATCH_PRESENCE_SAMPLE_MS`` (100-500, default 200 = 5 a second). A value
    #: that is not a whole number in range falls back to 500, the old full-sample rate (2 a second).
    presence_sample_ms: int = PRESENCE_SAMPLE_MS_DEFAULT
    #: the vision bundle's scene-note worker (``R1_WATCH_SCENE_NOTES``, off by default)
    scene: SceneSettings = field(default_factory=SceneSettings)
    #: Lexy identity speaks (A1). ``R1_WATCH_IDENTITY_LIVE`` = off (today) | log (the new live rules
    #: run in a shadow hub: numbers only) | on (the live hub replaces today's and ``identity`` is
    #: published). Needs the bind's ``identity`` block. Anything else reads ``off`` (review S2: a typo
    #: must never stop every interview) and is named in ``identity_switch_bad``.
    identity_live: str = "off"
    #: ``R1_WATCH_VOICE_ENROL_GUARDED`` = off (today's 45 s enrolment) | log (guard verdicts beside it)
    #: | on (guarded enrolment and re-adaptation). It acts on the live hub only, so it is inert while
    #: ``R1_WATCH_IDENTITY_LIVE`` is off. Anything else reads ``off``, like the switch above.
    voice_enrol_guarded: str = "off"
    #: the closed words of the A1 switches whose value was invalid (logged loudly once at start)
    identity_switch_bad: tuple[str, ...] = ()


IDENTITY_SWITCH_WORDS = ("off", "log", "on")


def identity_switch(env: Mapping[str, str], name: str, word: str) -> str:
    """``off`` | ``log`` | ``on`` (unset or blank = off, any case). Anything else reads ``off``
    (review S2: never a reason to refuse to start); ``identity_switch_valid`` names it for the log.
    ``word`` is the setting's closed word."""
    del word  # the closed word names the setting at the call site only
    raw = env.get(name, "").strip().lower() or "off"
    return raw if raw in IDENTITY_SWITCH_WORDS else "off"


def identity_switch_valid(env: Mapping[str, str], name: str) -> bool:
    return (env.get(name, "").strip().lower() or "off") in IDENTITY_SWITCH_WORDS


def presence_sample_settings(env: Mapping[str, str]) -> tuple[bool, int]:
    """(on, spacing ms). Never refuses to start: a bad switch is off, a bad spacing is the old rate."""
    on = env.get("R1_WATCH_PRESENCE_SAMPLES", "").strip().lower() == "on"
    raw = env.get("R1_WATCH_PRESENCE_SAMPLE_MS", "").strip()
    if not raw:
        return on, PRESENCE_SAMPLE_MS_DEFAULT
    if raw.isdigit() and PRESENCE_SAMPLE_MS_MIN <= int(raw) <= PRESENCE_SAMPLE_MS_MAX:
        return on, int(raw)
    return on, PRESENCE_SAMPLE_MS_FALLBACK


def _url_ok(url: str, *, allow_loopback_http: bool) -> bool:
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    if parts.username or parts.password or parts.query or parts.fragment:
        return False
    host = (parts.hostname or "").lower()
    if not host:
        return False
    if parts.scheme == "https":
        return True
    return allow_loopback_http and parts.scheme == "http" and host in LOOPBACK_HOSTS


def parse_allowed_hosts(raw: str) -> frozenset[str]:
    hosts: set[str] = set()
    for item in raw.split(","):
        host = item.strip().lower()
        if not host:
            continue
        if host not in LOOPBACK_HOSTS and not _HOST_RE.match(host):
            raise ConfigError("invalid_allowed_hosts")
        hosts.add(host)
    if not hosts:
        raise ConfigError("missing_allowed_hosts")
    return frozenset(hosts)


def _bearer(env: Mapping[str, str], name: str, word: str) -> str:
    value = env.get(name, "")
    if not value:
        raise ConfigError(f"missing_{word}")
    if len(value) < MIN_BEARER_CHARS or len(value) > 512 or any(c.isspace() for c in value):
        raise ConfigError(f"weak_{word}")
    return value


def load_settings(env: Mapping[str, str]) -> Settings:
    raw_recall = env.get("RECALL_WEBHOOK_SECRET", "")
    if not raw_recall:
        raise ConfigError("missing_recall_webhook_secret")
    recall_key = decode_secret(raw_recall)
    if recall_key is None:
        raise ConfigError("invalid_recall_webhook_secret")
    service = _bearer(env, "R1_INTEGRITY_SERVICE_SECRET", "service_secret")
    inbound = _bearer(env, "R1_WATCH_INBOUND_SECRET", "inbound_secret")
    if service == inbound:
        raise ConfigError("bearer_secrets_identical")
    api_url = env.get("R1_WATCH_API_URL", "").strip().rstrip("/")
    if not api_url:
        raise ConfigError("missing_api_url")
    # Plain http is accepted only for a loopback API (local rehearsal); production is https.
    if not _url_ok(api_url, allow_loopback_http=True):
        raise ConfigError("invalid_api_url")
    allowed = parse_allowed_hosts(env.get("R1_WATCH_ALLOWED_HOSTS", ""))
    port_raw = env.get("R1_WATCH_PORT", "8080")
    if not port_raw.isdigit() or not 1 <= int(port_raw) <= 65535:
        raise ConfigError("invalid_port")
    machine = env.get("FLY_MACHINE_ID", "local").strip().lower() or "local"
    if not _MACHINE_RE.match(machine):
        machine = "unknown"
    build = env.get("R1_WATCH_BUILD", "dev").strip() or "dev"
    if not _BUILD_RE.match(build):
        build = "unknown"
    model_dir = env.get("R1_WATCH_MODEL_DIR", "/app/models")
    workers_raw = env.get("R1_WATCH_FACE_WORKERS", "2")
    workers = int(workers_raw) if workers_raw.isdigit() and 1 <= int(workers_raw) <= 8 else 2
    identity_raw = env.get("R1_WATCH_IDENTITY", "on").strip().lower()
    if identity_raw not in ("on", "off"):
        raise ConfigError("invalid_identity_switch")
    voice_engine = env.get("R1_WATCH_VOICE_ENGINE", "ecapa").strip().lower()
    if voice_engine not in ("ecapa", "redimnet2"):
        raise ConfigError("invalid_voice_engine")
    capture_dir = env.get("R1_WATCH_CAPTURE_DIR", "/tmp/r1-watch-capture").strip() or "/tmp/r1-watch-capture"
    job_dir = env.get("R1_WATCH_JOB_DIR", "/tmp/r1-watch-jobs").strip() or "/tmp/r1-watch-jobs"
    eval_dir = env.get("R1_WATCH_EVAL_DIR", "/tmp/r1-watch-eval").strip() or "/tmp/r1-watch-eval"
    gemini_key = env.get("R1_WATCH_GEMINI_API_KEY", "").strip()
    if gemini_key and (len(gemini_key) < 20 or len(gemini_key) > 512 or any(c.isspace() for c in gemini_key)):
        raise ConfigError("invalid_gemini_key")
    vlm_model = env.get("R1_WATCH_VLM_MODEL", "gemini-3.1-flash-lite").strip() or "gemini-3.1-flash-lite"
    if not _BUILD_RE.match(vlm_model):
        raise ConfigError("invalid_vlm_model")
    vlm_base = env.get("R1_WATCH_VLM_BASE_URL", "https://generativelanguage.googleapis.com/v1beta/openai/").strip()
    if not _url_ok(vlm_base.rstrip("/"), allow_loopback_http=True):
        raise ConfigError("invalid_vlm_base_url")
    presence_on, presence_ms = presence_sample_settings(env)
    identity_live = identity_switch(env, "R1_WATCH_IDENTITY_LIVE", "identity_live")
    voice_enrol_guarded = identity_switch(env, "R1_WATCH_VOICE_ENROL_GUARDED", "voice_enrol_guarded")
    identity_switch_bad = tuple(
        word
        for name, word in (("R1_WATCH_IDENTITY_LIVE", "identity_live"), ("R1_WATCH_VOICE_ENROL_GUARDED", "voice_enrol_guarded"))
        if not identity_switch_valid(env, name)
    )
    return Settings(
        recall_key=recall_key,
        service_secret=service,
        inbound_secret=inbound,
        api_url=api_url,
        allowed_hosts=allowed,
        port=int(port_raw),
        machine_id=machine,
        build=build,
        model_dir=model_dir,
        face_workers=workers,
        identity=identity_raw == "on",
        voice_engine=voice_engine,
        capture_dir=capture_dir,
        capture_call_mb=_int_setting(env, "R1_WATCH_CAPTURE_CALL_MB", 768, 16, 8192),
        capture_total_mb=_int_setting(env, "R1_WATCH_CAPTURE_TOTAL_MB", 4096, 64, 65536),
        capture_min_free_mb=_int_setting(env, "R1_WATCH_CAPTURE_MIN_FREE_MB", 1024, 0, 65536),
        capture_hold_s=float(_int_setting(env, "R1_WATCH_CAPTURE_HOLD_S", 10800, 0, 86400)),
        capture_ask_window_s=float(_int_setting(env, "R1_WATCH_CAPTURE_ASK_WINDOW_S", 1800, 0, 10800)),
        job_dir=job_dir,
        eval_dir=eval_dir,
        eval_call_mb=_int_setting(env, "R1_WATCH_EVAL_CALL_MB", 1536, 16, 16384),
        eval_total_mb=_int_setting(env, "R1_WATCH_EVAL_TOTAL_MB", 8192, 64, 262144),
        eval_days=_int_setting(env, "R1_WATCH_EVAL_DAYS", 30, 1, 30),
        gemini_key=gemini_key,
        vlm_model=vlm_model,
        vlm_base_url=vlm_base,
        vlm_max_calls=_int_setting(env, "R1_WATCH_VLM_MAX_CALLS", 400, 1, 5000),
        health_extras=_int_setting(env, "R1_WATCH_HEALTH_EXTRAS", 1, 0, 1) == 1,
        presence_samples=presence_on,
        presence_sample_ms=presence_ms,
        scene=scene_settings(env),
        identity_live=identity_live,
        voice_enrol_guarded=voice_enrol_guarded,
        identity_switch_bad=identity_switch_bad,
    )


def _int_setting(env: Mapping[str, str], name: str, default: int, lo: int, hi: int) -> int:
    raw = env.get(name, "").strip()
    if not raw:
        return default
    if not raw.isdigit() or not lo <= int(raw) <= hi:
        raise ConfigError("invalid_" + name.lower().removeprefix("r1_watch_"))
    return int(raw)


def upload_url_allowed(url: str, allowed_hosts: frozenset[str]) -> bool:
    """A presigned upload URL may go only to an allowed host, over https (loopback http for tests)."""
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    host = (parts.hostname or "").lower()
    if host not in allowed_hosts or parts.username or parts.password:
        return False
    if parts.scheme == "https":
        return True
    return parts.scheme == "http" and host in LOOPBACK_HOSTS
