# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Server-side avatar proxy.

Messenger chat payloads may carry a remote ``photo_url`` while the binary
``messenger_photo`` is still empty (Bale exposes profile photo URLs but
refuses getFile). Loading that URL in the browser would leak the reader's
IP and timing to the messenger CDN, so the module never puts it in an
``<img src>`` directly. This endpoint fetches the picture server-side,
validates it (HTTPS only, public host, image content type, size cap),
caches it on the chat and streams it back. Failures answer 404 and the
web client falls back to the initials avatar.
"""

import base64
import logging
from urllib.parse import urlparse

from odoo import fields, http
from odoo.exceptions import UserError, ValidationError
try:
    from odoo.tools.binary import BinaryBytes
except ImportError:  # Odoo 18/19: Binary fields accept base64 strings
    BinaryBytes = None

from ..models.uniom_connection import _request
from ..models.uniom_tools import validate_public_http_url
from odoo.http import request

_logger = logging.getLogger(__name__)

MAX_BYTES = 5 * 1024 * 1024
TIMEOUT = 8


def _fetch_photo(url):
    parsed = urlparse(url or "")
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return None, None
    for _redirect in range(3):
        try:
            validate_public_http_url(parsed.geturl())
        except ValidationError:
            return None, None
        try:
            response = _request(
                "GET",
                parsed.geturl(),
                timeout=TIMEOUT,
                stream=True,
                headers={"User-Agent": "UniomOdoo/avatar"},
            )
        except Exception:  # noqa: BLE001 - best-effort avatar fetch
            return None, None
        if response.is_redirect:
            target = response.headers.get("Location", "")
            parsed = urlparse(target)
            if parsed.scheme not in ("http", "https") or not parsed.hostname:
                return None, None
            continue
        if response.status_code != 200:
            return None, None
        content_type = (response.headers.get("Content-Type") or "").split(";")[0].strip()
        # raster only: SVG in a browser <img> can execute script on our origin
        # and Odoo 20 refuses to store SVG binaries for non-system users.
        if content_type not in {"image/jpeg", "image/png", "image/webp", "image/gif"}:
            return None, None
        chunks = []
        total = 0
        try:
            for chunk in response.iter_content(64 * 1024):
                if not chunk:
                    continue
                total += len(chunk)
                if total > MAX_BYTES:
                    return None, None
                chunks.append(chunk)
        finally:
            response.close()
        if total == 0:
            return None, None
        return b"".join(chunks), content_type
    return None, None


class UniomAvatarController(http.Controller):
    def _stream(self, chat, data, content_type):
        headers = {
            "Content-Type": content_type or "image/jpeg",
            "Cache-Control": "private, max-age=86400",
            "X-Content-Type-Options": "nosniff",
        }
        return http.Response(data, status=200, headers=headers)

    @http.route("/uniom/avatar/<int:chat_id>", type="http", auth="user", methods=["GET"])
    def uniom_avatar(self, chat_id, **kwargs):
        chat = request.env["uniom.chat"].browse(chat_id).exists()
        if not chat:
            return request.not_found()
        chat.check_access("read")
        if chat.messenger_photo:
            raw = chat.messenger_photo
            if hasattr(raw, "content"):
                return self._stream(chat, raw.content, raw.mimetype or "image/jpeg")
            data = base64.b64decode(raw) if isinstance(raw, str) else bytes(raw)
            return self._stream(chat, data, "image/jpeg")
        if not chat.messenger_photo_url:
            return request.not_found()
        data, content_type = _fetch_photo(chat.messenger_photo_url)
        if not data:
            return request.not_found()
        try:
            chat.sudo().write(
                {
                    "messenger_photo": (
                    BinaryBytes(data) if BinaryBytes is not None
                    else base64.b64encode(data).decode()
                ),
                    "messenger_photo_updated_at": fields.Datetime.now(),
                }
            )
        except UserError:
            # e.g. an SVG that slipped past the content-type gate: stream it
            # without caching rather than turning the image into a 500
            return self._stream(chat, data, content_type)
        return self._stream(chat, data, content_type)

