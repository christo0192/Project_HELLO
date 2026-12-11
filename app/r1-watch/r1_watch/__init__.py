"""R1 Meet integrity watcher (M044, lane B).

A separate Fly app that receives the candidate's live Google Meet media from Recall.ai over a
signed websocket, measures behaviour with purpose-built engines, and reports episodes to the API
through its internal integrity routes. It never changes a status, score or verdict, and it never
stores frames, embeddings or names: only closed words and bounded numbers leave the process, plus
evidence stills uploaded to presigned URLs the API hands out.

Wire contracts: ``C:\\tmp\\r1-proctoring-research\\contracts.md`` (version 1, 2026-12-10).
"""

__all__ = ["__version__"]

__version__ = "1.0.0"
