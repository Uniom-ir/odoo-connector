# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Authenticated HTTP Range streaming proxy & real thumbnail endpoint.

Leverages Uniom's RFC 9110 Range/HEAD/ETag `/file/bot<token>/<file_path>`
support so users can stream and scrub pending videos/audio immediately
without waiting for a full Odoo attachment download, and extracts real
video/photo frame thumbnails on demand without bloating Odoo storage.
"""

import base64
import io
import logging
import os
import re
import shutil
import subprocess
import threading
import time
from datetime import timedelta

from werkzeug.wrappers import Response

from odoo import fields, http
from odoo.exceptions import ValidationError
from odoo.http import request

from ..models.uniom_connection import _request
from ..models.uniom_tools import validate_public_http_url

_logger = logging.getLogger(__name__)

_THUMB_SEM = threading.Semaphore(4)
_FILE_PATH_TTL = timedelta(minutes=20)
_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
_MAX_PHOTO_THUMB_FETCH = 12 * 1024 * 1024
_STREAM_CHUNK_BYTES = 64 * 1024


def _read_attachment_bytes(attachment):
    raw = attachment.raw
    if not raw:
        return b""
    if isinstance(raw, (bytes, bytearray, memoryview)):
        return bytes(raw)
    if hasattr(raw, "read"):
        return raw.read() or b""
    return bytes(raw)


def _parse_single_range(range_header, total_size):
    """Parse RFC 9110 single byte range -> (start, end) inclusive, or None / 'invalid'."""
    if not range_header or total_size <= 0:
        return None
    val = range_header.strip()
    m = _RANGE_RE.match(val)
    if not m:
        return None
    s_raw, e_raw = m.group(1), m.group(2)
    if not s_raw and not e_raw:
        return "invalid"
    if not s_raw:
        suffix = int(e_raw)
        if suffix <= 0:
            return "invalid"
        start = max(0, total_size - suffix)
        end = total_size - 1
    else:
        start = int(s_raw)
        end = int(e_raw) if e_raw else total_size - 1
        if start >= total_size:
            return "invalid"
        end = min(end, total_size - 1)
        if end < start:
            return "invalid"
    return (start, end)


def _safe_filename(name, fallback="media"):
    cleaned = re.sub(r'[\r\n"\\]+', "_", str(name or fallback)).strip()
    return cleaned or fallback


def _resize_jpeg_bytes(raw_bytes, max_side=360, quality=76):
    if not raw_bytes:
        return b""
    try:
        from PIL import Image  # noqa: PLC0415

        with Image.open(io.BytesIO(raw_bytes)) as img:
            if img.mode not in ("RGB", "L"):
                img = img.convert("RGB")
            img.thumbnail((max_side, max_side))
            buf = io.BytesIO()
            img.save(buf, format="JPEG", quality=quality, optimize=True)
            return buf.getvalue()
    except Exception:  # noqa: BLE001 - PIL optional or malformed image
        if raw_bytes[:2] == b"\xff\xd8" and len(raw_bytes) <= 120 * 1024:
            return raw_bytes
        return b""


def _ffmpeg_env_for_url(url):
    """Respect NO_PROXY for ffmpeg (libavformat ignores NO_PROXY on localhost/private hosts)."""
    from urllib.parse import urlparse  # noqa: PLC0415

    host = (urlparse(url).hostname or "").lower()
    no_proxy = (os.environ.get("no_proxy") or os.environ.get("NO_PROXY") or "").lower()
    bypass = host in ("localhost", "127.0.0.1", "::1") or any(
        entry.strip() and (host == entry.strip().lstrip(".") or host.endswith("." + entry.strip().lstrip(".")))
        for entry in no_proxy.split(",")
    )
    if not bypass:
        return None
    return {k: v for k, v in os.environ.items() if "proxy" not in k.lower()}


def _ffmpeg_extract_thumb_from_url(url, timeout=36):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return b""
    env = _ffmpeg_env_for_url(url)
    for ss_args in (["-ss", "0.1"], []):
        t0 = time.monotonic()
        cmd = [
            ffmpeg,
            "-hide_banner",
            "-loglevel",
            "error",
            "-rw_timeout",
            "32000000",
            *ss_args,
            "-i",
            url,
            "-frames:v",
            "1",
            "-vf",
            "scale=360:-2",
            "-q:v",
            "6",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "pipe:1",
        ]
        try:
            proc = subprocess.run(cmd, capture_output=True, timeout=timeout, check=False, env=env)
        except (OSError, subprocess.TimeoutExpired):
            return b""
        if proc.returncode == 0 and proc.stdout and len(proc.stdout) >= 200:
            return proc.stdout
        if (time.monotonic() - t0) > 10.0:
            break
    return b""


def _ffmpeg_extract_thumb_from_bytes(raw_bytes, ext=".mp4", timeout=15):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg or not raw_bytes:
        return b""
    import tempfile  # noqa: PLC0415

    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=ext, delete=False) as tmp:
            tmp.write(raw_bytes)
            tmp_path = tmp.name
        for ss_args in (["-ss", "0.1"], []):
            proc = subprocess.run(
                [
                    ffmpeg,
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    *ss_args,
                    "-i",
                    tmp_path,
                    "-frames:v",
                    "1",
                    "-vf",
                    "scale=360:-2",
                    "-q:v",
                    "6",
                    "-f",
                    "image2pipe",
                    "-vcodec",
                    "mjpeg",
                    "pipe:1",
                ],
                capture_output=True,
                timeout=timeout,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout and len(proc.stdout) >= 200:
                return proc.stdout
    except (OSError, subprocess.TimeoutExpired):
        return b""
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
    return b""


class UniomMediaController(http.Controller):
    def _resolve_gateway_file_url(self, message, force_refresh=False):
        connection = message.connection_id.sudo()
        if not connection or not connection.api_key or not message.media_file_id:
            return None
        file_path = message.media_file_path
        now = fields.Datetime.now()
        stale = (
            not file_path
            or force_refresh
            or not message.media_file_path_at
            or (now - message.media_file_path_at) > _FILE_PATH_TTL
        )
        if stale:
            try:
                info = connection._call(
                    "getFile", {"file_id": message.media_file_id}, timeout=(5, 15)
                ) or {}
                file_path = info.get("file_path") or ""
            except Exception:  # noqa: BLE001 - gateway offline or expired file_id
                _logger.debug(
                    "Uniom media getFile failed for message %s", message.id, exc_info=True
                )
                return None
            if not file_path:
                return None
            try:
                with request.env.cr.savepoint():
                    message.sudo().write(
                        {
                            "media_file_path": file_path,
                            "media_file_path_at": now,
                        }
                    )
            except Exception:  # noqa: BLE001 - concurrent write is harmless
                pass
        base = connection._file_download_base_url()
        url = "%s/file/bot%s/%s" % (base, connection.api_key, str(file_path).lstrip("/"))
        try:
            validate_public_http_url(url)
        except ValidationError:
            return None
        return url

    def _serve_local_attachment(self, message, attachment, as_download=False):
        data = _read_attachment_bytes(attachment)
        total = len(data)
        mime = (attachment.mimetype or message.media_mime_type or "application/octet-stream").split(";")[0].strip()
        filename = _safe_filename(attachment.name or message.media_file_name or f"media-{message.id}")
        etag = f'"{attachment.checksum or message.id}"'
        base_headers = {
            "Content-Type": mime,
            "Accept-Ranges": "bytes",
            "ETag": etag,
            "Cache-Control": "private, max-age=86400",
            "X-Content-Type-Options": "nosniff",
            "Content-Disposition": (
                f'attachment; filename="{filename}"'
                if as_download
                else f'inline; filename="{filename}"'
            ),
        }
        if request.httprequest.headers.get("If-None-Match") == etag:
            return Response(status=304, headers=base_headers)

        is_head = request.httprequest.method == "HEAD"
        range_hdr = request.httprequest.headers.get("Range")
        parsed = _parse_single_range(range_hdr, total)
        if parsed == "invalid":
            base_headers["Content-Range"] = f"bytes */{total}"
            return Response(status=416, headers=base_headers)
        if parsed is not None:
            start, end = parsed
            chunk = b"" if is_head else data[start : end + 1]
            base_headers["Content-Range"] = f"bytes {start}-{end}/{total}"
            base_headers["Content-Length"] = str(end - start + 1)
            return Response(chunk, status=206, headers=base_headers)

        base_headers["Content-Length"] = str(total)
        return Response(b"" if is_head else data, status=200, headers=base_headers)

    @http.route(
        "/uniom/media/<int:message_id>",
        type="http",
        auth="user",
        methods=["GET", "HEAD"],
    )
    def uniom_media_stream(self, message_id, download=None, **kwargs):
        message = request.env["uniom.message"].browse(message_id).exists()
        if not message:
            return Response(status=404)
        message.check_access("read")
        as_download = str(download or "").lower() in ("1", "true", "yes")

        if message.attachment_id:
            return self._serve_local_attachment(message, message.attachment_id, as_download=as_download)

        if not message.media_file_id:
            return Response(status=404)

        is_head = request.httprequest.method == "HEAD"
        fwd_headers = {}
        for h in ("Range", "If-Range", "If-None-Match"):
            v = request.httprequest.headers.get(h)
            if v:
                fwd_headers[h] = v

        upstream = None
        for attempt in range(2):
            url = self._resolve_gateway_file_url(message, force_refresh=(attempt == 1))
            if not url:
                return Response(status=404)
            try:
                resp = _request(
                    "HEAD" if is_head else "GET",
                    url,
                    headers=fwd_headers,
                    stream=not is_head,
                    timeout=(8, 45),
                )
            except Exception:  # noqa: BLE001 - upstream network timeout
                _logger.debug(
                    "Uniom media stream failed for message %s", message.id, exc_info=True
                )
                return Response(status=502)
            # Older Uniom gateways (< 0.41.305) don't implement HEAD on /file/bot*
            if is_head and resp.status_code == 405:
                resp.close()
                fallback_headers = {
                    "Content-Type": (message.media_mime_type or "application/octet-stream").split(";")[0].strip(),
                    "Accept-Ranges": "none",
                    "Cache-Control": "private, max-age=3600",
                    "X-Content-Type-Options": "nosniff",
                }
                if message.media_file_size:
                    fallback_headers["Content-Length"] = str(message.media_file_size)
                return Response(b"", status=200, headers=fallback_headers)
            if resp.status_code in (400, 404) and attempt == 0:
                resp.close()
                continue
            upstream = resp
            break

        if upstream is None:
            return Response(status=404)

        filename = _safe_filename(message.media_file_name or f"media-{message.id}")
        mime = (
            upstream.headers.get("Content-Type")
            or message.media_mime_type
            or "application/octet-stream"
        ).split(";")[0].strip()

        out_headers = {
            "Content-Type": mime,
            "Accept-Ranges": upstream.headers.get("Accept-Ranges", "bytes"),
            "Cache-Control": "private, max-age=3600",
            "X-Content-Type-Options": "nosniff",
            "Content-Disposition": (
                f'attachment; filename="{filename}"'
                if as_download
                else f'inline; filename="{filename}"'
            ),
        }
        for passthrough in ("Content-Length", "Content-Range", "ETag"):
            if upstream.headers.get(passthrough):
                out_headers[passthrough] = upstream.headers[passthrough]

        status_code = upstream.status_code
        if is_head or status_code in (304, 416) or status_code >= 400:
            upstream.close()
            return Response(b"", status=status_code, headers=out_headers)

        def _generate():
            try:
                for chunk in upstream.iter_content(chunk_size=_STREAM_CHUNK_BYTES):
                    if chunk:
                        yield chunk
            finally:
                upstream.close()

        return Response(
            _generate(),
            status=status_code,
            headers=out_headers,
            direct_passthrough=True,
        )

    @http.route(
        "/uniom/media/<int:message_id>/thumb",
        type="http",
        auth="user",
        methods=["GET"],
    )
    def uniom_media_thumb(self, message_id, **kwargs):
        message = request.env["uniom.message"].browse(message_id).exists()
        if not message:
            return Response(status=404)
        message.check_access("read")

        def _jpeg_response(jpg_bytes):
            return Response(
                jpg_bytes,
                status=200,
                headers={
                    "Content-Type": "image/jpeg",
                    "Cache-Control": "private, max-age=604800",
                    "X-Content-Type-Options": "nosniff",
                },
            )

        # 1. Instant hit from cached data-URI thumbnail
        cached = message.media_thumbnail or ""
        if cached.startswith("data:image/") and ";base64," in cached:
            try:
                raw_cached = base64.b64decode(cached.split(";base64,", 1)[1])
                if raw_cached:
                    return _jpeg_response(raw_cached)
            except Exception:  # noqa: BLE001
                pass

        # 2. Extract from local attachment if already downloaded
        jpg_bytes = b""
        if message.attachment_id:
            att = message.attachment_id
            raw = _read_attachment_bytes(att)
            mime = (att.mimetype or message.media_mime_type or "").lower()
            if mime.startswith("image/") or message.message_kind == "photo":
                jpg_bytes = _resize_jpeg_bytes(raw)
            elif mime.startswith("video/") or message.message_kind == "video":
                jpg_bytes = _ffmpeg_extract_thumb_from_bytes(raw)

        # 3. Extract from Uniom Wave 3A Range-enabled endpoint (bounded concurrency)
        elif message.media_file_id:
            acquired = _THUMB_SEM.acquire(timeout=12)
            if not acquired:
                return Response(status=503, headers={"Retry-After": "3"})
            try:
                url = self._resolve_gateway_file_url(message)
                if not url:
                    return Response(status=404)
                mime = (message.media_mime_type or "").lower()
                is_video = message.message_kind == "video" or mime.startswith("video/")
                is_photo = message.message_kind == "photo" or mime.startswith("image/")
                if is_video:
                    jpg_bytes = _ffmpeg_extract_thumb_from_url(url)
                elif is_photo:
                    try:
                        resp = _request("GET", url, stream=True, timeout=(8, 25))
                        with resp:
                            if resp.status_code == 200:
                                chunks = []
                                total = 0
                                for chunk in resp.iter_content(_STREAM_CHUNK_BYTES):
                                    if not chunk:
                                        continue
                                    total += len(chunk)
                                    if total > _MAX_PHOTO_THUMB_FETCH:
                                        chunks = []
                                        break
                                    chunks.append(chunk)
                                if chunks:
                                    jpg_bytes = _resize_jpeg_bytes(b"".join(chunks))
                    except Exception:  # noqa: BLE001
                        _logger.debug(
                            "Uniom photo thumb fetch failed for %s", message.id, exc_info=True
                        )
            finally:
                _THUMB_SEM.release()

        if not jpg_bytes:
            return Response(status=404)

        # Persist thumbnail onto message (+ chat sidebar preview if latest) so future loads are 0ms
        data_uri = "data:image/jpeg;base64," + base64.b64encode(jpg_bytes).decode("ascii")
        try:
            with request.env.cr.savepoint():
                message.sudo().write({"media_thumbnail": data_uri})
                chat = message.chat_session_id
                if chat:
                    latest = request.env["uniom.message"].sudo().search(
                        [("chat_session_id", "=", chat.id)],
                        order="date_sent desc, id desc",
                        limit=1,
                    )
                    if latest.id == message.id and not chat.last_message_thumbnail:
                        chat.sudo().write({"last_message_thumbnail": data_uri})
        except Exception:  # noqa: BLE001 - concurrent lock is fine
            pass

        return _jpeg_response(jpg_bytes)
