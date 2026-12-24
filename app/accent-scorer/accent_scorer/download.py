"""Download one signed recording link into a private file, with the byte cap enforced while streaming.

No redirect is ever followed (any 3xx is a failure), no proxy from the environment is used, TLS is
verified. Errors are reported as one fixed code; the URL and the exception text never leave this module.
"""

from __future__ import annotations

import asyncio
import os

import aiohttp
from yarl import URL


class DownloadError(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


CHUNK = 64 * 1024
TIMEOUT = aiohttp.ClientTimeout(total=None, connect=15, sock_connect=15, sock_read=30)


async def fetch_to_file(session: aiohttp.ClientSession, url: str, dest: str, max_bytes: int, is_stopped) -> int:
    """Stream `url` into `dest` (created 0600). Returns the byte count. Raises DownloadError(code)."""
    try:
        async with session.get(URL(url, encoded=True), allow_redirects=False, timeout=TIMEOUT) as resp:
            if resp.status != 200:
                raise DownloadError("download_failed")
            declared = resp.content_length
            if declared is not None and declared > max_bytes:
                raise DownloadError("too_large")
            total = 0
            fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
            with os.fdopen(fd, "wb") as fh:
                async for chunk in resp.content.iter_chunked(CHUNK):
                    total += len(chunk)
                    if total > max_bytes:
                        raise DownloadError("too_large")
                    fh.write(chunk)
                    if is_stopped():
                        raise DownloadError("stopped")
            if total == 0:
                raise DownloadError("download_failed")
            return total
    except DownloadError:
        raise
    except asyncio.CancelledError:
        raise
    except (TimeoutError, aiohttp.ClientError, OSError, ValueError):
        raise DownloadError("download_failed") from None
