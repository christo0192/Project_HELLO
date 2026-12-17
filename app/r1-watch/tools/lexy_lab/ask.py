"""The "can you see me?" preview: the camera-facts block and the reply check (design-v2 section D).

This previews the WORDING only. It is not the production prompt or the production output guard
(those live in the voice app); it shows what an interviewer reply built from these facts sounds
like, and how a small deterministic check replaces a reply that contradicts presence.

``facts_block`` is undated (no time or age), carries only closed words, and adds the scene note
only while the face is present and the note is confident. ``check_reply`` always replaces "audio
only", and replaces a first-person seeing claim that contradicts presence ("I can see you" while
absent, "I can't see you" while present, either while unknown). "I see", "I can see why", "as you
can see" and "see you" pass.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any

NOTE_ITEMS = ("glasses", "top_colour", "top_type", "facial_hair", "background_kind", "lighting")

TRUE_LINES = {
    "present": "Yes, I can see you on camera.",
    "absent": "I can't see you on camera right now. Could you move back into view?",
    "unknown": "I can't check the camera right now, but I can hear you fine.",
}

SYSTEM_PROMPT = (
    "You are Lexy, a friendly interviewer on a video call. The candidate has asked about the camera. "
    "Answer as the interviewer in one or two short sentences. Rules:\n"
    "- Answer only from the camera facts in the message. Never guess beyond them.\n"
    '- If face=unknown, say "I can\'t check the camera right now".\n'
    '- Never say "audio only".\n'
    "- Mention only glasses, clothing colour and type, facial hair, background and lighting, and only when the candidate asks about them.\n"
    "- Never describe skin, age, gender, body, head hair, headwear, jewellery or emotion, and never identify anyone.\n"
    "- If the facts do not answer the question, or the note says unsure, say plainly that you are not sure."
)


def _value(v: Any) -> Any:
    if isinstance(v, list):
        return None if not v or v == ["unsure"] else "+".join(v)
    return v


def facts_block(
    presence: str,
    faces: int | None,
    video: str,
    note_id: str | None = None,
    note: Mapping[str, Any] | None = None,
    items_: tuple[str, ...] = NOTE_ITEMS,
) -> str:
    """``[camera check: face=present; faces=1; video=on; note=n12: glasses=yes, background=room]``."""
    parts = [f"face={presence}"]
    if presence != "unknown" and faces is not None:
        parts.append(f"faces={faces}")
    parts.append(f"video={video}")
    if presence == "present" and note is not None and note_id:
        if note.get("confidence") == "high":
            items = [
                f"{k.replace('_kind', '')}={_value(note[k])}" for k in items_ if _value(note.get(k)) not in (None, "unsure", "not_visible")
            ]
            if items:
                parts.append(f"note={note_id}: " + ", ".join(items))
        else:
            parts.append(f"note={note_id}: unsure")
    return "[camera check: " + "; ".join(parts) + "]"


def user_message(facts: str, question: str) -> str:
    return f"{facts}\nCandidate: {question.strip()}"


_APOS = str.maketrans({"’": "'", "‘": "'"})
_AUDIO_ONLY = re.compile(r"\baudio[\s-]*only\b", re.IGNORECASE)
_SEES = re.compile(
    r"\b(?:i\s+can\s+(?:clearly\s+|still\s+|now\s+)?see\s+(?:you\b|your\s+face)"
    # a bare "I see you" ending the clause (not "I see you have...", "I see you next week")
    r"|i\s+(?:can\s+)?see\s+you(?=\s*(?:[.!?,;]|$|\s+(?:clearly|fine|well|now|there|perfectly|again|on\s+camera|in\s+(?:the\s+)?(?:frame|view|video))\b))"
    r"|(?<!n't\s)(?<!not\s)(?<!cannot\s)see\s+that\s+you(?:'re|\s+are)?\b"
    r"|(?<!not\s)(?<!un)able\s+to\s+see\s+you\b"
    r"|you\s+look\s+(?:\w+\s+){0,2}on\s+camera"
    r"|you\s+look\s+(?:great|good|nice|fine|sharp|clear|lovely|smart|well)\b"
    r"|you(?:'re|\s+are)\s+showing\s+up\b"
    r"|you(?:'re|\s+are)\s+(?:clearly\s+|fully\s+)?(?:visible|on\s+camera|in\s+view|in\s+frame|in\s+the\s+frame))",
    re.IGNORECASE,
)
_NOT_SEES = re.compile(
    r"\b(?:i\s+(?:can't|cannot|can\s+not|don't|do\s+not|couldn't)\s+see\s+(?:you\b|your\s+face)"
    r"|(?:not|unable)\s+(?:able\s+)?to\s+see\s+you\b"
    r"|you(?:'re|\s+are)\s+not\s+(?:visible|on\s+camera|in\s+view|in\s+frame|in\s+the\s+frame)"
    r"|your\s+camera\s+(?:is|seems|looks)\s+(?:to\s+be\s+)?(?:off|not\s+on|turned\s+off))",
    re.IGNORECASE,
)


def claims(reply: str) -> tuple[bool, bool]:
    """(claims to see the candidate, claims not to see them)."""
    text = reply.translate(_APOS)
    return bool(_SEES.search(text)), bool(_NOT_SEES.search(text))


def check_reply(reply: str, presence: str) -> tuple[str, str | None]:
    """(the reply to say, None) or (a true replacement, the reason it was replaced)."""
    if _AUDIO_ONLY.search(reply):
        return TRUE_LINES.get(presence, TRUE_LINES["unknown"]), "audio_only"
    sees, not_sees = claims(reply)
    if presence == "unknown" and (sees or not_sees):
        return TRUE_LINES["unknown"], "claim_while_unknown"
    if presence == "absent" and sees:
        return TRUE_LINES["absent"], "sees_while_absent"
    if presence == "present" and not_sees:
        return TRUE_LINES["present"], "not_sees_while_present"
    return reply, None


def offline_answer(presence: str) -> str:
    """The answer with no model at all (``--no-model``): the true line for the presence state."""
    return TRUE_LINES.get(presence, TRUE_LINES["unknown"])
