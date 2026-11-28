"""One harness clock for deadlines, wall dates and import-bound defaults."""
from contextlib import contextmanager, ExitStack
from datetime import datetime, timezone
import inspect
from unittest.mock import patch


@contextmanager
def production_clock(clock):
    import agent
    import phone
    import provider_resilience
    import gate_judge
    from tests.gate_replay import _TimeModuleProxy

    proxy = _TimeModuleProxy(clock)

    class ClockDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return cls.fromtimestamp(clock.wall(), tz=tz)

        @classmethod
        def utcnow(cls):
            return cls.fromtimestamp(clock.wall(), tz=timezone.utc).replace(tzinfo=None)

    with ExitStack() as stack:
        for module, name in ((agent, "time"), (phone, "time_module"),
                             (provider_resilience, "time"), (gate_judge, "time")):
            if hasattr(module, name):
                stack.enter_context(patch.object(module, name, proxy))
        for module in (agent, phone):
            stack.enter_context(patch.object(module, "datetime", ClockDateTime))
        # Function defaults retain original monotonic function objects after a
        # module patch. Replace those defaults too, restoring them on exit.
        for module in (agent, phone, gate_judge, provider_resilience):
            for obj in list(vars(module).values()):
                functions = [obj] if inspect.isfunction(obj) else (
                    [v for v in vars(obj).values() if inspect.isfunction(v)]
                    if inspect.isclass(obj) and obj.__module__ == module.__name__ else [])
                for function in functions:
                    defaults = function.__defaults__
                    if defaults and any(getattr(v, "__name__", "") in {"monotonic", "time"} for v in defaults):
                        replaced = tuple(proxy.monotonic if getattr(v, "__name__", "") == "monotonic"
                                         else proxy.time if getattr(v, "__name__", "") == "time" else v for v in defaults)
                        stack.enter_context(patch.object(function, "__defaults__", replaced))
                    kw = function.__kwdefaults__
                    if kw and any(getattr(v, "__name__", "") == "monotonic" for v in kw.values()):
                        stack.enter_context(patch.object(function, "__kwdefaults__", {
                            k: proxy.monotonic if getattr(v, "__name__", "") == "monotonic" else v for k, v in kw.items()}))
        yield
