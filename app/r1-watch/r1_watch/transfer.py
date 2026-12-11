"""Downloads and uploads for the post-call and compose jobs (design 1.6 "Downloads and uploads").

- Allowed hosts only (``R1_WATCH_ALLOWED_HOSTS``), https only (plain http only to a loopback host,
  for the tests), never a user name or password in the URL. Uploads and downloads from our own object
  store use that exact list only. Downloads of RECALL media (the separate per-participant parts in
  4.4 ``candidate_only_inputs.parts`` and 4.5 ``fallback_parts``) also accept the closed host classes
  the API itself accepts for them (``recall_media_class``, a port of the API's
  ``r1MeetVideoHostClass``): Recall's signed links name hosts and buckets that are not documented.
- No redirects: any 3xx fails the transfer (``redirect_refused``).
- At most 2 GiB per file and 3 GiB per job (``JobBudget``); 20 minutes per transfer.
- Streamed to a file on the job's own disk folder in 1 MiB chunks, never held whole in memory, with
  a floor of free disk kept. Task B4 (LOW): file writes and reads run in a worker thread, never on
  the event loop; uploads stream each part from the file (a part is never read whole); downloads ask
  for ``Accept-Encoding: identity`` and refuse an encoded answer (its length could not be checked).
- Presigned URLs are Secret-class: they are never logged, stored or put in an error. Failures are
  ``TransferError`` with a closed word.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import re
import shutil
from collections.abc import Callable
from dataclasses import dataclass, field

import aiohttp
from yarl import URL

from .config import upload_url_allowed

MAX_FILE_BYTES = 2 * 1024**3
MAX_JOB_BYTES = 3 * 1024**3
TRANSFER_TIMEOUT_S = 20 * 60
CHUNK_BYTES = 1024 * 1024
MIN_FREE_BYTES = 512 * 1024 * 1024
MIN_PART_BYTES = 5 * 1024 * 1024  # S3/R2 multipart: every part but the last is at least 5 MiB
MAX_PART_BYTES = 256 * 1024 * 1024
MAX_PARTS = 1000


class TransferError(Exception):
    def __init__(self, word: str) -> None:
        super().__init__(word)
        self.word = word


@dataclass
class JobBudget:
    """Bytes one job may move in total (downloads and uploads)."""

    limit: int = MAX_JOB_BYTES
    used: int = 0

    def take(self, n: int) -> None:
        if self.used + n > self.limit:
            raise TransferError("job_too_large")
        self.used += n


@dataclass
class TransferLimits:
    max_file_bytes: int = MAX_FILE_BYTES
    timeout_s: float = TRANSFER_TIMEOUT_S
    min_free_bytes: int = MIN_FREE_BYTES
    free_bytes: Callable[[str], int] = field(default=lambda p: shutil.disk_usage(p).free)


def url_allowed(url: object, hosts: frozenset[str]) -> bool:
    return isinstance(url, str) and len(url) <= 8192 and upload_url_allowed(url, hosts)


_S3_SERVICE_LABEL = re.compile(r"^s3(?:-[a-z0-9-]+)?\Z")
_HOST_LABEL = re.compile(r"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\Z")
#: the classes the API hands over (meet-video-facts.ts ``r1MeetVideoHostAllowed``)
RECALL_MEDIA_CLASSES = frozenset({"recall", "recall_s3", "s3_other"})


def recall_media_class(url: object) -> str:
    """The closed class of a Recall media link's host, exactly as the API's ``r1MeetVideoHostClass``
    (the API's ``src/lib/r1/recording/meet-video-facts.ts``). Never raises. https only, no user name or
    password, no port but the default; an IP literal is ``other``.

    ``recall`` recall.ai or a subdomain; ``recall_s3`` an Amazon S3 host (virtual-hosted or path
    style, any region) whose bucket names Recall; ``s3_other`` any other S3 host and bucket;
    ``aws_other`` any other amazonaws.com host; ``other`` everything else. The URL is parsed by the
    same parser the download then uses (yarl, under aiohttp), and a URL with a backslash, a space or
    a control character is ``other`` (parsers disagree on those).
    """
    if not isinstance(url, str) or len(url) > 8192 or any(c == "\\" or ord(c) <= 0x20 or ord(c) == 0x7F for c in url):
        return "other"
    try:
        parsed = URL(url)
        scheme, host, port = parsed.scheme, (parsed.raw_host or ""), parsed.explicit_port
        user, password, path = parsed.raw_user, parsed.raw_password, parsed.raw_path
    except (ValueError, TypeError):
        return "other"
    if scheme != "https" or user or password or port not in (None, 443) or not host:
        return "other"
    host = host.lower()
    labels = host.split(".")
    if any(not _HOST_LABEL.match(label) for label in labels):
        return "other"
    if host == "recall.ai" or host.endswith(".recall.ai"):
        return "recall"
    if len(labels) < 3 or labels[-1] != "com" or labels[-2] != "amazonaws":
        return "other"
    # the S3 service label is the right-most ``s3`` or ``s3-...`` label before amazonaws.com; what
    # precedes it is the bucket (virtual-hosted style), and nothing precedes it in path style
    service = next((i for i in range(len(labels) - 3, -1, -1) if _S3_SERVICE_LABEL.match(labels[i])), -1)
    if service < 0:
        return "aws_other"
    segments = path.split("/")
    bucket = ".".join(labels[:service]) if service > 0 else (segments[1] if len(segments) > 1 else "").lower()
    if bucket == "":
        return "aws_other"
    return "recall_s3" if "recall" in bucket else "s3_other"


def recall_media_url_allowed(url: object, hosts: frozenset[str]) -> bool:
    """A Recall media link: an exact allowed host, or one of the API's allowed Recall classes."""
    return url_allowed(url, hosts) or recall_media_class(url) in RECALL_MEDIA_CLASSES


async def download(
    session: aiohttp.ClientSession,
    url: str,
    dest: str,
    hosts: frozenset[str],
    budget: JobBudget,
    limits: TransferLimits | None = None,
    *,
    recall_media: bool = False,
) -> int:
    """Stream ``url`` into ``dest``. Returns the byte count; raises ``TransferError``.

    ``recall_media``: the link is one of Recall's media parts, so the API's Recall host classes are
    accepted beside the exact list (redirects are refused all the same)."""
    lim = limits or TransferLimits()
    if not (recall_media_url_allowed(url, hosts) if recall_media else url_allowed(url, hosts)):
        raise TransferError("host_not_allowed")
    folder = os.path.dirname(dest) or "."
    timeout = aiohttp.ClientTimeout(total=lim.timeout_s, connect=15.0, sock_read=60.0)
    written = 0
    try:
        async with session.get(url, allow_redirects=False, timeout=timeout, headers={"Accept-Encoding": "identity"}) as resp:
            if 300 <= resp.status < 400:
                raise TransferError("redirect_refused")
            if resp.status in (401, 403, 404, 410):
                raise TransferError("download_refused")
            if resp.status != 200:
                raise TransferError("download_failed")
            if resp.headers.get("Content-Encoding", "identity").strip().lower() not in ("", "identity"):
                raise TransferError("download_failed")  # asked for identity: an encoded body is refused
            length = resp.content_length
            if length is not None and length > lim.max_file_bytes:
                raise TransferError("file_too_large")
            if lim.free_bytes(folder) - (length or 0) < lim.min_free_bytes:
                raise TransferError("disk_full")
            fh = await asyncio.to_thread(open, dest, "wb")
            try:
                async for chunk in resp.content.iter_chunked(CHUNK_BYTES):
                    written += len(chunk)
                    if written > lim.max_file_bytes:
                        raise TransferError("file_too_large")
                    budget.take(len(chunk))
                    await asyncio.to_thread(fh.write, chunk)
                    if written % (64 * CHUNK_BYTES) < len(chunk) and lim.free_bytes(folder) < lim.min_free_bytes:
                        raise TransferError("disk_full")
            finally:
                await asyncio.to_thread(fh.close)
            if length is not None and written != length:
                raise TransferError("download_truncated")
    except TransferError:
        _remove(dest)
        raise
    except TimeoutError:
        _remove(dest)
        raise TransferError("download_timeout") from None
    except (aiohttp.ClientError, OSError):
        _remove(dest)
        raise TransferError("download_failed") from None
    if written == 0:
        _remove(dest)
        raise TransferError("download_empty")
    return written


async def part_chunks(path: str, offset: int, size: int, chunk: int = CHUNK_BYTES):  # type: ignore[no-untyped-def]
    """The bytes ``[offset, offset + size)`` of ``path`` in pieces of at most ``chunk``, each read in
    a worker thread: an upload part (up to 256 MiB) is never held whole nor read on the loop."""
    fh = await asyncio.to_thread(open, path, "rb")
    try:
        await asyncio.to_thread(fh.seek, offset)
        left = size
        while left > 0:
            data = await asyncio.to_thread(fh.read, min(chunk, left))
            if not data:
                raise TransferError("output_invalid")  # the file shrank under us
            left -= len(data)
            yield data
    finally:
        await asyncio.to_thread(fh.close)


def plan_parts(total: int, part_bytes: int, urls: int) -> list[tuple[int, int, int]]:
    """(n, offset, size) for equal parts of ``part_bytes`` (the last one shorter)."""
    if part_bytes < MIN_PART_BYTES or part_bytes > MAX_PART_BYTES:
        raise TransferError("part_size_invalid")
    if total <= 0:
        raise TransferError("output_empty")
    count = (total + part_bytes - 1) // part_bytes
    if count > urls or count > MAX_PARTS:
        raise TransferError("not_enough_part_urls")
    return [(i + 1, i * part_bytes, min(part_bytes, total - i * part_bytes)) for i in range(count)]


async def upload_parts(
    session: aiohttp.ClientSession,
    path: str,
    part_urls: list[str],
    part_bytes: int,
    hosts: frozenset[str],
    budget: JobBudget,
    *,
    timeout_s: float = TRANSFER_TIMEOUT_S,
    attempts: int = 3,
    sleep: Callable[[float], object] = asyncio.sleep,
) -> list[dict[str, object]]:
    """PUT ``path`` in equal parts to the presigned part URLs. Returns ``[{"n", "etag"}]``."""
    total = os.path.getsize(path)
    plan = plan_parts(total, part_bytes, len(part_urls))
    for n, _off, _size in plan:
        if not url_allowed(part_urls[n - 1], hosts):
            raise TransferError("host_not_allowed")
    budget.take(total)
    out: list[dict[str, object]] = []
    timeout = aiohttp.ClientTimeout(total=timeout_s, connect=15.0)
    # one streamed body per attempt (a retry reads the part again)
    for n, off, size in plan:
        etag = None
        for attempt in range(attempts):
            try:
                async with session.put(
                    part_urls[n - 1],
                    data=part_chunks(path, off, size),
                    headers={"Content-Length": str(size)},
                    allow_redirects=False,
                    timeout=timeout,
                ) as resp:
                    await resp.content.read(4096)
                    if 300 <= resp.status < 400:
                        raise TransferError("redirect_refused")
                    if 200 <= resp.status < 300:
                        etag = resp.headers.get("ETag")
                        if not etag or len(etag) > 200:
                            raise TransferError("upload_no_etag")
                        break
                    if resp.status in (400, 401, 403, 404):
                        raise TransferError("upload_refused")
            except TransferError:
                raise
            except (TimeoutError, aiohttp.ClientError, OSError):
                pass
            if attempt < attempts - 1:
                await sleep(1.0 + 2.0 * attempt)  # type: ignore[misc]
        if etag is None:
            raise TransferError("upload_failed")
        out.append({"n": n, "etag": etag})
    return out


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(CHUNK_BYTES)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _remove(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass
