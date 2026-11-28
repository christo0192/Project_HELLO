"""Bounded phone-only Saaras adapter and text-free stream diagnostics.

The pinned plugin resolves model support from module globals on every connection.
Private function globals and subclasses keep that resolution local, including
reconnects; the installed module and its v3/native-v4 configs are never mutated.
"""
from __future__ import annotations

import copy
import dataclasses
import inspect
import types
from typing import Any

PHONE_PARAMS = {
    "mode": "transcribe",
    "negative_speech_threshold": 0.55,
    "negative_frames_count": 22,
    "negative_frames_window": 28,
}
_EXPECTED = {
    "supports_prompt": True, "supports_mode": True, "supports_language": True,
    "supports_vad_params": True, "default_language": "en-IN",
    "default_mode": "transcribe", "use_translate_endpoint": False,
    "use_translate_method": False,
}


def _valid_config(config: Any) -> bool:
    try:
        return (
            dataclasses.is_dataclass(config)
            and set(f.name for f in dataclasses.fields(config)) == set(_EXPECTED) | {"allowed_languages"}
            and all(type(getattr(config, k)) is type(v) and getattr(config, k) == v
                    for k, v in _EXPECTED.items())
            and isinstance(config.allowed_languages, set)
            and all(isinstance(v, str) for v in config.allowed_languages)
            and "en-IN" in config.allowed_languages
        )
    except (AttributeError, TypeError):
        return False


def _clone(fn: Any, namespace: dict[str, Any]) -> Any:
    if not isinstance(fn, types.FunctionType) or fn.__closure__:
        raise TypeError("unsupported provider function")
    result = types.FunctionType(fn.__code__, namespace, fn.__name__, fn.__defaults__, fn.__closure__)
    result.__kwdefaults__ = fn.__kwdefaults__
    return result


def _local_provider(sdk: Any, config: Any) -> type:
    """Rebind only the connection URL path, never the plugin module globals."""
    namespace = dict(vars(sdk))
    namespace["MODEL_CONFIGS"] = dict(sdk.MODEL_CONFIGS)
    namespace["MODEL_CONFIGS"]["saaras:v4"] = copy.deepcopy(config)
    for name in ("_get_model_config", "_model_supports_mode", "_model_supports_vad_params",
                 "_build_websocket_url"):
        namespace[name] = _clone(getattr(sdk, name), namespace)
    connection = _clone(sdk.SpeechStream._run_connection, namespace)
    stream_type = type("PhoneSaarasStream", (sdk.SpeechStream,), {"_run_connection": connection})
    namespace["SpeechStream"] = stream_type
    stream = _clone(sdk.STT.stream, namespace)
    return type("PhoneSaarasSTT", (sdk.STT,), {
        "stream": stream,
        "phone_websocket_url": lambda self: namespace["_build_websocket_url"](
            self._opts.streaming_url, self._opts),
    })


def _valid_sdk_shape(provider: Any, sdk: Any) -> bool:
    """Check the private seam before binding the pinned implementation locally."""
    try:
        if provider.STT is not sdk.STT:
            return False
        signatures = (
            (sdk._get_model_config, ("model",)),
            (sdk._model_supports_mode, ("model",)),
            (sdk._model_supports_vad_params, ("model",)),
            (sdk._build_websocket_url, ("base_url", "opts")),
            (sdk.SpeechStream._run_connection, ("self",)),
        )
        if not all(isinstance(fn, types.FunctionType) and not fn.__closure__
                   and tuple(inspect.signature(fn).parameters) == params
                   for fn, params in signatures):
            return False
        if not inspect.iscoroutinefunction(sdk.SpeechStream._run_connection):
            return False
        if not isinstance(sdk.STT.stream, types.FunctionType) or sdk.STT.stream.__closure__:
            return False
        # These global lookups are the bounded path that is rebound below.
        dependencies = (
            (sdk._get_model_config, {"MODEL_CONFIGS"}),
            (sdk._model_supports_mode, {"_get_model_config"}),
            (sdk._model_supports_vad_params, {"_get_model_config"}),
            (sdk._build_websocket_url, {"_model_supports_mode", "_model_supports_vad_params"}),
            (sdk.SpeechStream._run_connection, {"_build_websocket_url"}),
            (sdk.STT.stream, {"SpeechStream"}),
        )
        return all(names <= set(fn.__code__.co_names) for fn, names in dependencies)
    except (AttributeError, TypeError, ValueError):
        return False


def _emit(callback: Any, *args: Any) -> None:
    # Observability must not change construction, final delivery or teardown.
    # Do not log the exception: arbitrary emitters may include private payloads.
    if callback is not None:
        try:
            callback(*args)
        except Exception:
            pass


def build_phone_stt(provider: Any, *, enabled: bool, model: str, language: str,
                    options: dict[str, Any], diagnostic: Any = None,
                    sdk: Any = None, version: str | None = None, **kwargs: Any) -> Any:
    """OFF is the exact legacy constructor. ON is atomic v4 + fixed phone params.

    Unsupported compatibility selects a known v3 profile and emits release_blocked.
    Missing/malformed v3 cannot prove that profile and fails closed before audio.
    """
    if not enabled:
        return provider.STT(model=model, language=language, **options, **kwargs)
    if sdk is None:
        from livekit.plugins.sarvam import stt as sdk
    if version is None:
        from livekit.plugins.sarvam.version import __version__ as version
    configs = getattr(sdk, "MODEL_CONFIGS", None)
    v3 = configs.get("saaras:v3") if isinstance(configs, dict) else None
    native = configs.get("saaras:v4") if isinstance(configs, dict) else None
    if not _valid_config(v3):
        _emit(diagnostic, "release_blocked")
        raise RuntimeError("phone STT release blocked: known v3 profile unavailable")
    if language not in v3.allowed_languages:
        _emit(diagnostic, "release_blocked")
        raise ValueError("phone STT language unsupported")
    factory = provider.STT
    selected, status = "saaras:v3", "release_blocked"
    if version == "1.6.4" and _valid_sdk_shape(provider, sdk):
        if "saaras:v4" in configs:
            if _valid_config(native) and language in native.allowed_languages:
                selected, status = "saaras:v4", "native_v4"
        else:
            try:
                factory = _local_provider(sdk, v3)
                selected, status = "saaras:v4", "local_v4"
            except (AttributeError, TypeError, ValueError):
                pass
    _emit(diagnostic, status)
    # Preserve inherited non-numeric options, but never allow stale experiments
    # or SARVAM_STT_MODEL to split the model/phone-parameter atomic profile.
    tuned = {**options, **PHONE_PARAMS}
    result = factory(model=selected, language=language, **tuned, **kwargs)
    result.phone_stt_profile = status
    result.phone_stt_release_blocked = status == "release_blocked"
    return result


class FinalDiagnostics:
    """Counts session-delivered finals per observed speech segment, without text.

    Fragmentation is a proxy: additional nonempty finals within the same observed
    segment. No-final means no nonempty final before the next segment or teardown.
    These are observation counters, never consent/turn-control inputs.
    """
    def __init__(self, emit: Any) -> None:
        self.emit = emit
        self.counts = {key: 0 for key in ("final", "empty_final", "fragment", "no_final")}
        self.active = False
        self.finals = 0
        self.speaking = False
        self.closed = False

    def _count(self, kind: str) -> None:
        self.counts[kind] += 1
        _emit(self.emit, kind, self.counts[kind])

    def state(self, new: str) -> None:
        if self.closed:
            return
        if new == "speaking" and not self.speaking:
            self._finish()
            if self.closed:
                return
            self.active, self.finals = True, 0
        self.speaking = new == "speaking"

    def final(self, *, nonempty: bool) -> None:
        if self.closed:
            return
        fragmented = bool(nonempty and self.active and self.finals)
        if nonempty and self.active:
            self.finals += 1
        self._count("final")
        if not nonempty:
            self._count("empty_final")
            return
        if fragmented:
            self._count("fragment")

    def _finish(self) -> None:
        no_final = self.active and not self.finals
        self.active = False
        if no_final:
            self._count("no_final")

    def close(self) -> None:
        if not self.closed:
            self.closed = True
            self.speaking = False
            self._finish()
