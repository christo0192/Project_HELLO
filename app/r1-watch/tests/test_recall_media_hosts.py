"""Downloads of Recall media accept the API's closed host classes (M044 B5, piece 2).

The API hands the watcher Recall's per-participant part links (4.4 ``candidate_only_inputs.parts``,
4.5 ``fallback_parts``) only when ``r1MeetVideoHostClass`` puts them in ``recall``, ``recall_s3`` or
``s3_other`` (app/api/src/lib/r1/recording/meet-video-facts.ts). The watcher's port of that rule must
class every link the same way, so those downloads accept the same classes beside the exact list.
Uploads and downloads from our own object store stay exact-list only, and redirects stay refused.
No network: the download tests use a stand-in session.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from r1_watch.config import upload_url_allowed
from r1_watch.transfer import (
    RECALL_MEDIA_CLASSES,
    JobBudget,
    TransferError,
    TransferLimits,
    download,
    recall_media_class,
    recall_media_url_allowed,
)

# The API's own table (app/api/src/__tests__/r1-meet-video-facts.test.ts), row for row.
API_TABLE = [
    ("https://us-west-2.recall.ai/media/abc.mp4?sig=1", "recall", True),
    ("https://recall-production-bot-data.s3.amazonaws.com/x.mp4?X-Amz-Signature=1", "recall_s3", True),
    ("https://us-west-2-recallai-production-bot-data.s3.us-west-2.amazonaws.com/x.mp4", "recall_s3", True),
    ("https://recall.ai/x.mp4", "recall", True),
    ("https://someone-else.s3.amazonaws.com/x.mp4", "s3_other", True),
    ("https://bot-media-prod.s3.eu-central-1.amazonaws.com/x.mp4?X-Amz-Signature=1", "s3_other", True),
    ("https://bot-media-prod.s3-us-west-2.amazonaws.com/x.mp4", "s3_other", True),
    ("https://bot.media.prod.s3.dualstack.us-east-1.amazonaws.com/x.mp4", "s3_other", True),
    ("https://bot-media-prod.s3-accelerate.amazonaws.com/x.mp4", "s3_other", True),
    ("https://s3.us-west-2.amazonaws.com/recallai-bot-data/x.mp4", "recall_s3", True),
    ("https://s3.amazonaws.com/other-bucket/x.mp4", "s3_other", True),
    ("https://s3-bucket.s3.amazonaws.com/x.mp4", "s3_other", True),
    ("https://s3.amazonaws.com/", "aws_other", False),
    ("https://ec2.us-east-1.amazonaws.com/x.mp4", "aws_other", False),
    ("https://d111111abcdef8.cloudfront.net/x.mp4", "other", False),
    ("https://bucket.s3.amazonaws.com.evil.example/x.mp4", "other", False),
    ("https://recall.ai.evil.example/x.mp4", "other", False),
    ("https://evilrecall.ai/x.mp4", "other", False),
    ("https://recall.example.com/x.mp4", "other", False),
    ("http://us-west-2.recall.ai/x.mp4", "other", False),
    ("http://bucket.s3.amazonaws.com/x.mp4", "other", False),
    ("https://user:pw@us-west-2.recall.ai/x.mp4", "other", False),
    ("https://user@bucket.s3.amazonaws.com/x.mp4", "other", False),
    ("https://bucket.s3.amazonaws.com:8443/x.mp4", "other", False),
    ("https://us-west-2.recall.ai:444/x.mp4", "other", False),
    ("https://52.216.0.1/x.mp4", "other", False),
    ("https://[2600:1f18::1]/x.mp4", "other", False),
    ("not a url", "other", False),
]

# Beyond the API's table: what WHATWG URL (the API's parser) does with these, and the watcher's
# own refusals of what parsers disagree on.
EXTRA = [
    ("https://us-west-2.recall.ai:443/x.mp4", "recall", True),  # the default port is no port
    ("https://S3.US-WEST-2.AMAZONAWS.COM/RecallAI-Bot/x.mp4", "recall_s3", True),  # hosts and path-style buckets lowercased
    ("https://s3.us-west-2.amazonaws.com", "aws_other", False),  # path style with no bucket
    ("https://recall.ai./x.mp4", "other", False),  # a trailing dot is an empty label
    ("https://-bad.recall.ai/x.mp4", "other", False),
    ("https://evil.example\\@us-west-2.recall.ai/x.mp4", "other", False),  # a backslash
    ("https://us-west-2.recall.ai/x.mp4\n", "other", False),  # a control character
    ("https://us-west-2.recall.ai/a b.mp4", "other", False),  # a space
    ("ftp://us-west-2.recall.ai/x.mp4", "other", False),
    ("https:///x.mp4", "other", False),
    (None, "other", False),
    (12, "other", False),
    ("https://us-west-2.recall.ai/" + "x" * 9000, "other", False),  # over the 8 KiB link cap
]


@pytest.mark.parametrize(("url", "cls", "allowed"), API_TABLE + EXTRA)
def test_the_watcher_classes_recall_links_exactly_as_the_api(url: Any, cls: str, allowed: bool) -> None:
    assert recall_media_class(url) == cls
    assert (cls in RECALL_MEDIA_CLASSES) is allowed
    assert recall_media_url_allowed(url, frozenset()) is allowed


def test_the_exact_list_still_counts_for_recall_media_and_nothing_else_widens() -> None:
    hosts = frozenset({"acct.r2.cloudflarestorage.com", "127.0.0.1"})
    assert recall_media_url_allowed("https://acct.r2.cloudflarestorage.com/b/k?X-Amz-Signature=1", hosts)
    assert recall_media_url_allowed("http://127.0.0.1:9/part.mp4", hosts)  # the tests' loopback
    assert not recall_media_url_allowed("http://127.0.0.1:9/part.mp4", frozenset())
    # uploads (presigned PUTs, still uploads) stay exact-list only
    for url in ("https://us-west-2.recall.ai/x", "https://bucket.s3.amazonaws.com/x", "https://s3.amazonaws.com/b/x"):
        assert not upload_url_allowed(url, hosts)


class _Resp:
    def __init__(self, status: int, body: bytes = b"") -> None:
        self.status = status
        self.headers: dict[str, str] = {}
        self.content_length = len(body)
        self._body = body
        self.content = self

    async def iter_chunked(self, _n: int) -> Any:
        if self._body:
            yield self._body

    async def __aenter__(self) -> _Resp:
        return self

    async def __aexit__(self, *_a: Any) -> None:
        return None


class _Session:
    """A stand-in for aiohttp's session: records each GET and answers it without any network."""

    def __init__(self, status: int, body: bytes = b"") -> None:
        self.status, self.body = status, body
        self.gets: list[tuple[str, bool]] = []

    def get(self, url: str, *, allow_redirects: bool, **_kw: Any) -> _Resp:
        self.gets.append((url, allow_redirects))
        return _Resp(self.status, self.body)


def _get(session: _Session, url: str, dest: Path, *, recall_media: bool) -> int:
    limits = TransferLimits(min_free_bytes=0)
    return asyncio.run(
        download(session, url, str(dest), frozenset({"acct.r2.cloudflarestorage.com"}), JobBudget(), limits, recall_media=recall_media)
    )  # type: ignore[arg-type]


@pytest.mark.parametrize(
    "url",
    [
        "https://us-west-2.recall.ai/media/part.mp4?sig=1",
        "https://us-west-2-recallai-production-bot-data.s3.us-west-2.amazonaws.com/part.mp4",
        "https://bot-media-prod.s3.eu-central-1.amazonaws.com/part.mp4?X-Amz-Signature=1",
    ],
)
def test_a_recall_part_download_accepts_each_class_and_still_refuses_redirects(tmp_path: Path, url: str) -> None:
    ok = _Session(200, b"\x00\x00\x00\x18ftypmp42")
    assert _get(ok, url, tmp_path / "p.mp4", recall_media=True) == 12
    assert ok.gets == [(url, False)]
    moved = _Session(302)
    with pytest.raises(TransferError) as err:
        _get(moved, url, tmp_path / "q.mp4", recall_media=True)
    assert err.value.word == "redirect_refused" and moved.gets == [(url, False)]
    # the same link where our own store's link belongs: refused before any request
    own = _Session(200, b"x")
    with pytest.raises(TransferError) as err:
        _get(own, url, tmp_path / "r.mp4", recall_media=False)
    assert err.value.word == "host_not_allowed" and own.gets == []


@pytest.mark.parametrize(
    "url",
    [
        "https://ec2.us-east-1.amazonaws.com/part.mp4",  # aws_other
        "https://d111111abcdef8.cloudfront.net/part.mp4",  # other
        "http://us-west-2.recall.ai/part.mp4",  # not https
        "https://user:pw@us-west-2.recall.ai/part.mp4",  # user name and password
        "https://us-west-2.recall.ai:8443/part.mp4",  # a non-default port
        "https://52.216.0.1/part.mp4",  # an IP literal
        "https://evil.example\\@us-west-2.recall.ai/part.mp4",  # a backslash
    ],
)
def test_a_recall_part_download_refuses_every_other_link_before_any_request(tmp_path: Path, url: str) -> None:
    session = _Session(200, b"x")
    with pytest.raises(TransferError) as err:
        _get(session, url, tmp_path / "p.mp4", recall_media=True)
    assert err.value.word == "host_not_allowed" and session.gets == []
