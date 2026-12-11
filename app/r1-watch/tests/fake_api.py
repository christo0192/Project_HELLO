"""A fake of the API's internal integrity routes (contracts section 3), strict about the wire.

It rejects unknown fields exactly like the real API will (400 ``invalid_request`` + field), keeps a
per-booking epoch and answers 409 ``stale_epoch`` for an old one, is idempotent on
``detection_id``, hands out presigned-style upload URLs to its own ``/r2/`` route, and can be told
to fail a route a number of times. Every request is recorded for the assertions.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import uuid
from typing import Any

from aiohttp import web

from r1_watch.contracts import RULE_DEFAULTS

BASE = "/api/internal/r1/integrity/v1"

ALLOWED_FIELDS = {
    "/bind": {"booking_id", "new_socket", "epoch"},
    "/candidate-map": {"booking_id", "epoch", "participant_id", "role", "decided_by", "at"},
    "/flags": {
        "booking_id",
        "epoch",
        "origin",
        "detection_id",
        "rule_id",
        "rule_version",
        "engine",
        "participant_role",
        "participant_id",
        "started_at",
        "ended_at",
        "measured",
        "thresholds",
        "vlm_verdict",
        "job_id",
    },
    "/flags/end": {"booking_id", "epoch", "detection_id", "ended_at", "measured"},
    "/flags/after-check": {"booking_id", "epoch", "flag8", "after_check", "liveness_response"},
    # contracts v1.5 R21: a post-call still also carries its job's ``job_id`` (refused on live ones)
    "/flags/still-url": {"booking_id", "epoch", "detection_id", "n", "bytes", "sha256", "job_id"},
    "/flags/still-done": {"booking_id", "epoch", "detection_id", "n", "job_id"},
    "/health": {
        "booking_id",
        "epoch",
        "status",
        "connects",
        "frames_decoded",
        "frames_analysed",
        "frames_skipped",
        "decode_errors",
        "max_gap_s",
        "lag_p95_ms",
        "speech_s",
        "candidate_ambiguous_s",
        "face_enrol",
        "voice_enrol",
        "cam_src_height_p10",
        "cam_src_height_p50",
        "cam_src_height_max",
        "share_src_height_p50",
        "share_src_height_max",
        "cam_share_ge_720_pct",
        "pool_busy_pct_max",
        "prewake",
        "first_live_frame_abs_ms",
        "busy_ms",
        # contracts v1.5 R24 (optional)
        "vlm_calls",
        "vlm_fallbacks",
        "vlm_tokens_in",
    },
}


def default_rules_json() -> dict[str, Any]:
    out: dict[str, Any] = {}
    for rule_id, d in RULE_DEFAULTS.items():
        out[rule_id] = {
            "enabled": d.enabled,
            "engine": d.engine,
            "action": d.action,
            "speak_after_s": 0,
            "max_per_interview": 2,
            "cooldown_s": 180,
            "visible_to_reviewers": True,
            "thresholds": {k: (int(v.default) if v.integer else v.default) for k, v in d.thresholds.items()},
        }
    return out


class FakeApi:
    def __init__(self, secret: str, bot_id: str) -> None:
        self.secret = secret
        self.bot_id = bot_id
        self.known: set[str] = set()
        self.epochs: dict[str, int] = {}
        self.requests: list[tuple[str, dict[str, Any]]] = []
        self.flags: dict[str, dict[str, Any]] = {}
        self.flag_posts = 0
        self.ends: list[dict[str, Any]] = []
        self.maps: list[dict[str, Any]] = []
        self.health: list[dict[str, Any]] = []
        self.stills: dict[tuple[str, int], bytes] = {}
        self.still_done: list[tuple[str, int]] = []
        self.pending_sha: dict[tuple[str, int], str] = {}
        self.fail: dict[str, int] = {}
        self.force: dict[str, tuple[int, dict[str, Any]]] = {}
        self.live: list[dict[str, Any]] = []
        #: contracts section 3: with the API switch off EVERY route answers 404 not_found
        self.switch_off = False
        self.live_polls = 0
        #: PROPOSED bind field (B2): spoken interventions per booking, [] by default
        self.interventions: dict[str, list[dict[str, Any]]] = {}
        self.after_checks: list[dict[str, Any]] = []
        #: answer bind like an API that does not know the proposal yet (no field at all)
        self.bind_without_interventions = False
        self.bind_rule_counts = False
        #: bookings whose bind says ``capture: true`` (staff trials: evaluation capture allowed)
        self.staff_trial: set[str] = set()
        #: a fixed flag8 per rule id (so a test can name a spoken line before the flag exists)
        self.flag8_for_rule: dict[str, str] = {}
        self.unknown_field_errors = 0
        #: contracts v1.4 R15: post-call jobs the API started (job ids); post_call flags of others
        #: get 409 unknown_job
        self.jobs: set[str] = set()
        #: contracts v1.4 R14: these paths answer 409 no_session while the attempt is "not bound"
        self.no_session: set[str] = set()
        #: still-url answers 409 no_recording
        self.no_recording = False
        #: post-call detection id -> the job that stored it (R21: its stills must name that job)
        self.post_call_dets: dict[str, str] = {}
        #: the store's answer to every still upload (None = check and accept); PUTs are counted
        self.put_status: int | None = None
        self.puts = 0
        self.base_url = ""
        self.changed = asyncio.Event()

    def app(self) -> web.Application:
        app = web.Application()
        for path in ALLOWED_FIELDS:
            app.router.add_post(BASE + path, self._handle)
        app.router.add_get(BASE + "/live", self._live)
        app.router.add_put("/r2/{det}/{n}", self._put)
        return app

    def _auth(self, request: web.Request) -> bool:
        return request.headers.get("Authorization") == f"Bearer {self.secret}"

    async def _live(self, request: web.Request) -> web.Response:
        if not self._auth(request):
            return web.Response(status=401)
        self.live_polls += 1
        if self.switch_off:
            return web.json_response({"error": "not_found"}, status=404)
        return web.json_response({"bookings": self.live})

    async def _put(self, request: web.Request) -> web.Response:
        key = (request.match_info["det"], int(request.match_info["n"]))
        data = await request.read()
        self.puts += 1
        if self.put_status is not None:
            return web.Response(status=self.put_status)
        if request.headers.get("Content-Type") != "image/jpeg" or hashlib.sha256(data).hexdigest() != self.pending_sha.get(key):
            return web.Response(status=400)
        self.stills[key] = data
        return web.Response(status=200)

    def _bind_body(self, booking: str) -> dict[str, Any]:
        body = self._bind_core(booking)
        if not self.bind_without_interventions:
            body["interventions"] = list(self.interventions.get(booking, []))
        if self.bind_rule_counts:  # PROPOSED (B4 report, M7): live flags stored per rule
            counts: dict[str, int] = {}
            for flag in self.flags.values():
                if flag["booking_id"] == booking and flag["origin"] == "live":
                    counts[flag["rule_id"]] = counts.get(flag["rule_id"], 0) + 1
            body["rule_counts"] = counts
        return body

    def _bind_core(self, booking: str) -> dict[str, Any]:
        return {
            "booking_id": booking,
            "epoch": self.epochs[booking],
            "recall_bot_id": self.bot_id,
            "bot_participant_id": 900,
            "session_id": str(uuid.UUID(int=1)),
            "round_id": str(uuid.UUID(int=2)),
            "mode": "observe",
            "video": True,
            "capture": booking in self.staff_trial,
            "postcall": True,
            "ruleset_version": "r1-integrity-v1",
            "rules": default_rules_json(),
            "candidate_map": [],
        }

    async def _handle(self, request: web.Request) -> web.Response:
        if not self._auth(request):
            return web.Response(status=401)
        if self.switch_off:
            return web.json_response({"error": "not_found"}, status=404)
        path = request.path[len(BASE) :]
        body = await request.json()
        self.requests.append((path, body))
        self.changed.set()
        for key in body:
            if key not in ALLOWED_FIELDS[path]:
                self.unknown_field_errors += 1
                return web.json_response({"error": "invalid_request", "field": key}, status=400)
        if path in self.force:
            status, answer = self.force[path]
            return web.json_response(answer, status=status)
        if self.fail.get(path, 0) > 0:
            self.fail[path] -= 1
            return web.json_response({"error": "unavailable"}, status=503)
        booking = body.get("booking_id")
        if booking not in self.known:
            return web.json_response({"error": "not_found"}, status=404)
        if path in self.no_session:
            return web.json_response({"error": "no_session"}, status=409)
        post_call = body.get("origin") == "post_call" or (
            path.startswith("/flags/still") and body.get("detection_id") in self.post_call_dets
        )
        if post_call:
            if body.get("epoch") != 0:
                return web.json_response({"error": "invalid_request", "field": "epoch"}, status=400)
            if path == "/flags":
                if body.get("job_id") not in self.jobs:
                    return web.json_response({"error": "unknown_job"}, status=409)
                self.post_call_dets[body["detection_id"]] = body["job_id"]
            elif body.get("job_id") != self.post_call_dets.get(body.get("detection_id")):
                # R21: the API accepts post-call stills only with the job that stored the detection
                return web.json_response({"error": "invalid_request", "field": "job_id"}, status=400)
            return self._answer(path, body)
        if "job_id" in body:
            return web.json_response({"error": "invalid_request", "field": "job_id"}, status=400)
        if path == "/bind":
            # ruling R1: exactly one of new_socket: true or epoch
            if ("new_socket" in body) == ("epoch" in body) or ("new_socket" in body and body["new_socket"] is not True):
                return web.json_response({"error": "invalid_request", "field": "new_socket"}, status=400)
            if body.get("new_socket"):
                self.epochs[booking] = self.epochs.get(booking, 0) + 1
            elif body.get("epoch") != self.epochs.get(booking):
                return web.json_response({"error": "stale_epoch"}, status=409)
            return web.json_response(self._bind_body(booking))
        if body.get("epoch") != self.epochs.get(booking):
            return web.json_response({"error": "stale_epoch"}, status=409)
        return self._answer(path, body)

    def _answer(self, path: str, body: dict[str, Any]) -> web.Response:
        if path == "/candidate-map":
            self.maps.append(body)
            return web.json_response({"ok": True})
        if path == "/flags":
            self.flag_posts += 1
            det = body["detection_id"]
            if det not in self.flags:
                fid = str(uuid.uuid4())
                self.flags[det] = {**body, "flag_id": fid}
            fid = self.flags[det]["flag_id"]
            flag8 = self.flag8_for_rule.get(body["rule_id"], fid.replace("-", "")[:8])
            return web.json_response({"flag_id": fid, "flag8": flag8, "lexy": "log_only"})
        if path == "/flags/end":
            self.ends.append(body)
            return web.json_response({"lexy": "none"})
        if path == "/flags/still-url":
            if self.no_recording:
                return web.json_response({"error": "no_recording"}, status=409)
            key = (body["detection_id"], body["n"])
            self.pending_sha[key] = body["sha256"]
            return web.json_response({"put_url": f"{self.base_url}/r2/{key[0]}/{key[1]}", "headers": {"content-type": "image/jpeg"}})
        if path == "/flags/still-done":
            self.still_done.append((body["detection_id"], body["n"]))
            return web.json_response({"ok": True})
        if path == "/flags/after-check":
            assert set(body) == {"booking_id", "epoch", "flag8", "after_check", "liveness_response"}
            self.after_checks.append(body)
            return web.json_response({"ok": True})
        if path == "/health":
            self.health.append(body)
            return web.json_response({"ok": True})
        return web.json_response({"ok": True})

    def paths(self) -> list[str]:
        return [p for p, _ in self.requests]


async def start(app: web.Application) -> tuple[web.AppRunner, str]:
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]  # type: ignore[union-attr]
    return runner, f"http://127.0.0.1:{port}"


def dumps(obj: Any) -> str:
    return json.dumps(obj)
