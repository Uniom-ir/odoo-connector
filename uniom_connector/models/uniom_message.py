# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Outbound message queue + full in/out message log.

Every message the module sends (or receives) is a ``uniom.message`` row:
it is attempted immediately, and any failure the Uniom API classifies as
transient (429 flood, 5xx) is re-queued with backoff by the cron. HTTP 504
means "dispatched, outcome unknown" and is deliberately *not* retried, per
the Uniom Bot API documentation.
"""

import hashlib
import html as html_lib
import json
import logging
import threading

from odoo import _, api, fields, models
from odoo.exceptions import UserError

from .uniom_tools import (
    MAX_RETRY_DELAY_MINUTES,
    REPORT_BY_MODEL,
    UniomAPIError,
    install_secret_redaction,
)

_logger = logging.getLogger(__name__)
install_secret_redaction(_logger)

# Server-side guard for writes that may touch gateway-owned fields. A
# thread-local (not context) so RPC callers cannot set it.
_INTERNAL_WRITE = threading.local()

MAX_ATTEMPTS = 5

# Fields that decide *what* leaves Odoo and *where* it goes. A change to any
# of them invalidates the queue-time authorisation and forces a re-review.
APPROVAL_FIELDS = (
    "connection_id",
    "chat_id",
    "partner_id",
    "record_res_model",
    "record_res_id",
    "report_ref",
    "attachment_id",
    "body",
)
# Gateway-owned fields: only the module's own actions may write them, never a
# plain form/RPC write (an operator could otherwise rewrite history or reroute
# a delivered message's identity).
PROTECTED_FIELDS = {
    "direction",
    "body",
    "state",
    "uniom_message_id",
    "uniom_update_id",
    "date_sent",
    "error_message",
}
# minutes: 5, 20, 80, 320 ... capped
BACKOFF_MINUTES = [5, 15, 60, 240, 720]


class UniomMessage(models.Model):
    _name = "uniom.message"
    _description = "Uniom Message"
    _order = "id desc"
    _rec_name = "display_label"
    _connection_update_uniq = models.Constraint(
        "unique(connection_id, uniom_update_id)",
        "This gateway update was already stored for this connection.",
    )

    display_label = fields.Char(compute="_compute_display_label")
    connection_id = fields.Many2one(
        "uniom.connection", required=True, index=True, ondelete="restrict"
    )
    direction = fields.Selection(
        [("out", "Outgoing"), ("in", "Incoming")], default="out", required=True, index=True
    )
    state = fields.Selection(
        [
            ("outgoing", "Queued"),
            ("sent", "Sent"),
            ("error", "Failed"),
            ("canceled", "Canceled"),
        ],
        default="outgoing",
        required=True,
        index=True,
        copy=False,
    )
    chat_id = fields.Char(
        required=True, index=True, help="Destination: phone (+98912...), @channel or numeric id."
    )
    partner_id = fields.Many2one("res.partner", index=True, ondelete="set null")
    body = fields.Text()
    record_res_model = fields.Char(index=True)
    record_res_id = fields.Integer(index=True)
    record_name = fields.Char()
    record_ref = fields.Reference(
        compute="_compute_record_ref",
        selection=lambda self: self._selection_record_ref(),
    )
    rule_id = fields.Many2one("uniom.rule", ondelete="set null", index=True)
    template_id = fields.Many2one("uniom.template", ondelete="set null")
    chat_session_id = fields.Many2one(
        "uniom.chat",
        index=True,
        ondelete="set null",
        help="Conversation this message belongs to (kept for history).",
    )
    uniom_message_id = fields.Char(
        copy=False,
        index=True,
        help="Message id assigned by the messenger, needed to edit later. "
        "Stored as text: gateway ids exceed the 32-bit integer range.",
    )
    uniom_update_id = fields.Char(
        copy=False, index=True, help="Gateway update id, used to ignore re-deliveries."
    )
    message_kind = fields.Selection(
        [
            ("text", "Text"),
            ("photo", "Photo"),
            ("document", "Document"),
            ("video", "Video"),
            ("audio", "Audio"),
            ("voice", "Voice message"),
            ("sticker", "Sticker"),
            ("location", "Location"),
            ("contact", "Contact"),
            ("poll", "Poll"),
            ("service", "Service message"),
            ("unknown", "Unsupported"),
        ],
        default="text",
        required=True,
        help="Kind of content carried by this message.",
    )
    is_read = fields.Boolean(
        default=True,
        required=True,
        index=True,
        help="Incoming messages start unread and are marked read when the "
        "conversation is opened or the messenger confirms the read receipt.",
    )
    attachment_ids = fields.One2many(
        "ir.attachment",
        "res_id",
        domain=[("res_model", "=", "uniom.message")],
        string="Attachments",
        copy=False,
    )
    date_sent = fields.Datetime(copy=False)
    date_edited = fields.Datetime(copy=False)
    edit_count = fields.Integer(default=0, copy=False)
    seen_state = fields.Selection(
        [
            ("unknown", "Unknown"),
            ("delivered", "Delivered"),
            ("seen", "Seen"),
            ("read", "Read"),
        ],
        default="unknown",
        copy=False,
        help="Read/delivery state reported by getMessageStates.",
    )
    seen_count = fields.Integer(copy=False, help="Seen count from getMessageStates.")
    views_count = fields.Integer(copy=False, help="View count from getMessageStates.")
    state_updated_at = fields.Datetime(readonly=True, copy=False)
    deleted_on_messenger = fields.Boolean(
        copy=False, help="The message was deleted on the messenger side."
    )
    sender_name = fields.Char(
        copy=False, help="Display name of the group/channel author reported by the messenger."
    )
    sender_username = fields.Char(copy=False)
    forward_from_name = fields.Char(
        copy=False,
        help="Original author or channel name when this message was forwarded.",
    )
    reply_to_uniom_id = fields.Char(
        copy=False, help="Gateway id of the message this one replies to."
    )
    reply_to_preview = fields.Char(copy=False)
    reply_to_author = fields.Char(copy=False)
    reply_to_direction = fields.Char(copy=False)
    discuss_mail_message_id = fields.Many2one(
        "mail.message", readonly=True, copy=False,
        help="Mirrored Discuss post, kept in sync with deletions.",
    )
    is_pinned = fields.Boolean(copy=False, index=True)
    pinned_at = fields.Datetime(copy=False)
    entities_json = fields.Text(
        copy=False, help="Raw Telegram-style entities of the message body."
    )
    parse_mode = fields.Selection(
        [("HTML", "HTML"), ("Markdown", "Markdown"), ("MarkdownV2", "MarkdownV2")],
        copy=False,
        help="Optional Telegram-style parse mode sent to the gateway.",
    )
    disable_notification = fields.Boolean(
        default=False,
        copy=False,
        help="Send silently without notifying recipients.",
    )
    reply_markup_json = fields.Text(
        copy=False,
        help="Optional Telegram-style reply_markup JSON (inline keyboard).",
    )
    display_state = fields.Selection(
        [
            ("outgoing", "Queued"),
            ("sent", "Sent"),
            ("received", "Received"),
            ("error", "Failed"),
            ("canceled", "Canceled"),
        ],
        string="Status",
        compute="_compute_display_state",
        store=False,
    )
    latitude = fields.Float(copy=False)
    longitude = fields.Float(copy=False)
    contact_name = fields.Char(copy=False)
    contact_phone = fields.Char(copy=False)
    poll_question = fields.Char(copy=False)
    poll_options_json = fields.Text(copy=False)
    poll_id = fields.Char(copy=False)
    poll_is_closed = fields.Boolean(default=False, copy=False)
    poll_total_voters = fields.Integer(default=0, copy=False)
    reactions_json = fields.Text(
        copy=False,
        help="JSON list of emoji reactions on this message: [{emoji, count, chosen}].",
    )
    error_message = fields.Text(copy=False)
    retry_count = fields.Integer(default=0, copy=False)
    next_attempt = fields.Datetime(
        default=fields.Datetime.now,
        help="Earliest moment the queue cron may retry this message.",
    )
    report_ref = fields.Char(
        help="Technical reference of the QWeb report to attach as a document, "
        "e.g. account.account_invoices.",
    )
    attachment_id = fields.Many2one("ir.attachment", ondelete="set null")
    media_file_id = fields.Char(
        copy=False,
        help="Gateway file_id kept so missing or large attachments can be downloaded on demand.",
    )
    media_file_path = fields.Char(
        copy=False,
        help="Cached gateway file_path from getFile for fast HTTP Range streaming.",
    )
    media_file_path_at = fields.Datetime(copy=False)
    media_file_name = fields.Char(copy=False)
    media_file_size = fields.Integer(copy=False)
    media_mime_type = fields.Char(copy=False)
    media_download_state = fields.Selection(
        [
            ("none", "None"),
            ("pending", "Pending"),
            ("ready", "Ready"),
            ("failed", "Failed"),
        ],
        default="none",
        copy=False,
    )
    media_download_error = fields.Char(copy=False)
    media_width = fields.Integer(copy=False)
    media_height = fields.Integer(copy=False)
    media_duration = fields.Integer(copy=False)
    media_thumbnail = fields.Text(
        copy=False,
        help="Compact data-URI JPEG thumbnail for video posters, sidebar previews, and pending media cards.",
    )
    approved_uid = fields.Many2one(
        "res.users",
        readonly=True,
        copy=False,
        help="User who authorised the current queued content. Cleared when "
        "the body, destination, document or attachment changes.",
    )
    approval_hash = fields.Char(readonly=True, copy=False)
    company_id = fields.Many2one("res.company", default=lambda self: self.env.company, index=True)

    # ------------------------------------------------------------------
    # Computes
    # ------------------------------------------------------------------
    @api.model
    def _selection_record_ref(self):
        # only the models this module writes about — avoids querying all
        # ir.model records on every fields_get
        return [
            ("res.partner", _("Contact")),
            ("sale.order", _("Sale Order")),
            ("account.move", _("Invoice")),
            ("account.payment", _("Payment")),
            ("stock.picking", _("Transfer")),
            ("product.template", _("Product")),
        ]

    @api.depends("record_res_model", "record_res_id")
    def _compute_record_ref(self):
        for message in self:
            if message.record_res_model and message.record_res_id:
                try:
                    message.record_ref = "%s,%s" % (message.record_res_model, message.record_res_id)
                except ValueError:
                    message.record_ref = False
            else:
                message.record_ref = False

    def _compute_display_label(self):
        for message in self:
            label = (message.body or "").strip().replace("\n", " ")[:80]
            message.display_label = label or _("Uniom message to %s", message.chat_id)

    @api.depends("direction", "state")
    def _compute_display_state(self):
        for message in self:
            if message.direction == "in" and message.state == "sent":
                message.display_state = "received"
            else:
                message.display_state = message.state or "outgoing"

    @staticmethod
    def _render_html_from_entities(text, entities_json):
        """Convert plain text + Telegram UTF-16 offset/length entities into HTML."""
        if not text:
            return ""
        try:
            entities = (
                json.loads(entities_json)
                if isinstance(entities_json, str)
                else list(entities_json or [])
            )
        except (TypeError, ValueError):
            return html_lib.escape(text)
        if not isinstance(entities, list) or not entities:
            return html_lib.escape(text)
        # Map UTF-16 code unit offsets to Python character indices
        utf16_to_py = []
        py_idx = 0
        for ch in text:
            units = 2 if ord(ch) > 0xFFFF else 1
            for _ in range(units):
                utf16_to_py.append(py_idx)
            py_idx += 1
        utf16_to_py.append(len(text))
        total_u16 = len(utf16_to_py) - 1
        valid = []
        for idx, ent in enumerate(entities):
            if not isinstance(ent, dict):
                continue
            off = ent.get("offset")
            length = ent.get("length")
            etype = ent.get("type")
            if not isinstance(off, int) or not isinstance(length, int) or length <= 0:
                continue
            start_u16 = max(0, min(off, total_u16))
            end_u16 = max(start_u16, min(off + length, total_u16))
            if end_u16 <= start_u16:
                continue
            valid.append((utf16_to_py[start_u16], utf16_to_py[end_u16], idx, etype, ent))
        if not valid:
            return html_lib.escape(text)
        boundaries = sorted({0, len(text)} | {s for s, _, _, _, _ in valid} | {e for _, e, _, _, _ in valid})
        tag_map = {
            "bold": ("<b>", "</b>"),
            "italic": ("<i>", "</i>"),
            "underline": ("<u>", "</u>"),
            "strikethrough": ("<s>", "</s>"),
            "code": ("<code>", "</code>"),
            "spoiler": ('<span class="tg-spoiler">', "</span>"),
            "blockquote": ("<blockquote>", "</blockquote>"),
            "expandable_blockquote": ("<blockquote expandable>", "</blockquote>"),
        }
        parts = []
        for i in range(len(boundaries) - 1):
            a, b = boundaries[i], boundaries[i + 1]
            if a >= b:
                continue
            chunk = html_lib.escape(text[a:b])
            covering = [
                (s, e, idx, etype, ent)
                for (s, e, idx, etype, ent) in valid
                if s <= a and e >= b
            ]
            # Innermost wraps first: longer spans outside, shorter spans inside
            covering.sort(key=lambda item: (item[1] - item[0], -item[2]))
            for _s, _e, _idx, etype, ent in covering:
                if etype in tag_map:
                    o_tag, c_tag = tag_map[etype]
                    chunk = f"{o_tag}{chunk}{c_tag}"
                elif etype == "pre":
                    lang = ent.get("language")
                    if lang:
                        safe_lang = html_lib.escape(str(lang), quote=True)
                        chunk = f'<pre><code class="language-{safe_lang}">{chunk}</code></pre>'
                    else:
                        chunk = f"<pre>{chunk}</pre>"
                elif etype == "text_link" and ent.get("url"):
                    safe_url = html_lib.escape(str(ent["url"]), quote=True)
                    chunk = f'<a href="{safe_url}">{chunk}</a>'
            parts.append(chunk)
        return "".join(parts)

    def _extra_send_payload(self, allow_parse_mode=True):
        """Return optional gateway fields only when explicitly configured."""
        self.ensure_one()
        extra = {}
        if self.disable_notification:
            extra["disable_notification"] = True
        if allow_parse_mode and self.parse_mode:
            extra["parse_mode"] = self.parse_mode
        if self.reply_markup_json:
            try:
                parsed = json.loads(self.reply_markup_json)
                if isinstance(parsed, dict) and parsed:
                    extra["reply_markup"] = parsed
            except (TypeError, ValueError):
                pass
        return extra

    # ------------------------------------------------------------------
    # Conversation grouping
    # ------------------------------------------------------------------
    # ------------------------------------------------------------------
    # Authorisation of queued content
    # ------------------------------------------------------------------
    def _approval_token(self):
        """Fingerprint of everything that decides what is delivered, where."""
        self.ensure_one()
        parts = []
        for name in APPROVAL_FIELDS:
            value = self[name]
            if name in ("connection_id", "partner_id", "attachment_id"):
                value = value.id if value else ""
            parts.append(str(value or ""))
        payload = "\x1f".join(parts).encode("utf-8")
        secret = (self.env["ir.config_parameter"].sudo().get_str(
            "database.uuid", ""
        ) or "uniom").encode("utf-8")
        return hashlib.sha256(secret + b"|" + payload).hexdigest()

    def _approve(self, user=None):
        """Record who authorised this exact queue content."""
        user = user or self.env.user
        for message in self:
            message._backend_write(
                {"approved_uid": user.id, "approval_hash": message._approval_token()}
            )
        return True

    def _approval_is_valid(self):
        self.ensure_one()
        if not (self.approved_uid and self.approval_hash):
            return False
        return self.approval_hash == self._approval_token()

    def _backend_write(self, vals):
        """Internal write that may touch gateway-owned fields."""
        depth = getattr(_INTERNAL_WRITE, "depth", 0)
        _INTERNAL_WRITE.depth = depth + 1
        try:
            return self.write(vals)
        finally:
            _INTERNAL_WRITE.depth = depth

    def _assert_dispatch_allowed(self):
        """Refuse to deliver anything that changed (or lost access) since
        it was authorised, and never read attachment bytes we may not see."""
        self.ensure_one()
        if not self._approval_is_valid():
            raise UserError(
                _(
                    "This message was modified after it was authorised. "
                    "Open it, review the content and send it again."
                )
            )
        author = self.approved_uid
        # OdooBot (uid 1) is archived by design and is the cron/test author
        if author.id != 1 and not author.active:
            raise UserError(_("The user who authorised this message is archived."))
        # the authorising user must still be able to read the source document
        if self.record_res_model and self.record_res_id:
            model = self.env.get(self.record_res_model)
            if model is not None:
                model.with_user(author).browse(self.record_res_id).check_access("read")
        # the connection/company boundary must hold at dispatch time
        if self.connection_id.company_id and self.company_id:
            if self.connection_id.company_id != self.company_id:
                raise UserError(
                    _("The connection belongs to another company than the message.")
                )
        attachment = self.attachment_id
        if attachment:
            attachment.with_user(author).check_access("read")
            if not (
                attachment.res_model == self._name and attachment.res_id == self.id
            ):
                raise UserError(
                    _("The attachment is not bound to this message; it was not sent.")
                )
        return True

    @api.model_create_multi
    def create(self, vals_list):
        backfill = bool(self.env.context.get("uniom_backfill"))
        prepared = []
        for vals in vals_list:
            vals = dict(vals)
            if "is_read" not in vals:
                # outgoing messages are ours (already read); incoming webhook
                # messages start unread, except during history backfill where
                # the whole page is historical and must not badge the inbox
                vals["is_read"] = (
                    True if vals.get("direction", "out") != "in" else backfill
                )
            prepared.append(vals)
        messages = super().create(prepared)
        for message in messages.filtered(
            lambda m: m.direction == "out" and m.state == "outgoing"
        ):
            message._approve()
        for message in messages:
            # trust an explicit link (reply box, copies); only derive when
            # absent so a differently-spelled chat id never splits a thread
            chat = message.chat_session_id or self.env["uniom.chat"]._get_or_create_for(message)
            if message.chat_session_id != chat:
                message.chat_session_id = chat.id
            chat._touch_from(message)
        if not backfill:
            for message in messages:
                message._notify_bus()
        ctx = self.env.context
        skip_mirror = (
            backfill
            or ctx.get("uniom_no_discuss_mirror")
            or ctx.get("uniom_mirror_origin")
        )
        if not skip_mirror:
            for message in messages:
                if message.chat_session_id:
                    message.chat_session_id._mirror_to_discuss(message)
        return messages

    def write(self, vals):
        internal = bool(getattr(_INTERNAL_WRITE, "depth", 0))
        if not internal and not self.env.su:
            blocked = sorted(set(vals) & PROTECTED_FIELDS)
            if blocked:
                raise UserError(
                    _(
                        "These fields are managed by Uniom actions and cannot "
                        "be edited directly: %s",
                        ", ".join(blocked),
                    )
                )
        old_states = {message.id: message.state for message in self} if "state" in vals else {}
        result = super().write(vals)
        if not internal and set(vals) & set(APPROVAL_FIELDS):
            # anything that changes what is delivered must be re-authorised
            pending = self.filtered(lambda m: m.approved_uid or m.approval_hash)
            if pending:
                pending._backend_write({"approved_uid": False, "approval_hash": False})
        if "state" in vals:
            for message in self:
                if old_states.get(message.id) == message.state:
                    continue
                if message.direction == "out":
                    message._notify_bus()
                chat = message.chat_session_id
                if not chat:
                    continue
                newest = chat.message_ids.sorted(key=lambda m: (m.date_sent or m.create_date or "", m.id))
                if newest and newest[-1].id == message.id:
                    # keep the sidebar tick describing the newest bubble
                    chat.write({"last_message_state": message.state or "sent"})
        return result

    def _notify_bus(self):
        """Tell open dashboards that a thread changed.

        Only ids and routing metadata travel on the bus: bus channels are
        not company-scoped, so message bodies must never be broadcast there
        (a multi-company leak). Clients re-read the record through the ORM,
        which applies the usual access/record rules.
        """
        self.ensure_one()
        try:
            payload = {
                "chat_id": self.chat_session_id.id,
                "message_id": self.id,
                "direction": self.direction or "",
                "state": self.state or "",
            }
            # company-scoped: only users of this message's company are told,
            # never every Uniom user across the database
            users = (
                self.env["res.users"]
                .sudo()
                .search([("active", "=", True)])
                .filtered(
                    lambda u: u.has_group("uniom_connector.group_uniom_user")
                    and (
                        not self.company_id
                        or not u.company_ids
                        or self.company_id in u.company_ids
                    )
                )
            )
            bus = self.env["bus.bus"].sudo()
            for user in users:
                # Odoo 19+ resolves the channel from the user record; sending
                # on res.partner is deprecated and no longer delivered there
                bus._sendone(user, "uniom.message/new", payload)
        except Exception:  # noqa: BLE001 - a bus hiccup must not lose a message
            _logger.warning("Uniom: could not notify bus for message %s", self.id, exc_info=True)

    # ------------------------------------------------------------------
    # Sending
    # ------------------------------------------------------------------
    def _send_message(self):
        """Attempt delivery now; queue for retry on transient failures."""
        for message in self:
            if message.direction != "out" or message.state not in ("outgoing",):
                continue
            try:
                message._send_one()
            except UniomAPIError as error:
                message._handle_failure(error)
            except Exception as error:  # noqa: BLE001 - one bad message must not block the queue
                _logger.exception("Uniom: unexpected failure sending message %s", message.id)
                message._backend_write(
                    {
                        "state": "error",
                        "error_message": _("Unexpected error: %s", error),
                        "next_attempt": False,
                    }
                )
        return True

    def _send_one(self):
        self.ensure_one()
        # nothing leaves Odoo unless the queue content is still the content
        # a user authorised, and every attached document is readable by them
        self._assert_dispatch_allowed()
        # fresh attempt: clear stale notes, then let _ensure_document set a
        # new "document skipped" note that must survive a successful send
        self._backend_write({"error_message": False})
        connection = self.connection_id.sudo()
        attachment = self._ensure_document()
        reply_payload = {}
        reply_id = (self.reply_to_uniom_id or "").strip()
        if reply_id:
            try:
                reply_payload["reply_to_message_id"] = int(reply_id)
            except (TypeError, ValueError):
                reply_payload["reply_to_message_id"] = reply_id
        extra_no_parse = self._extra_send_payload(allow_parse_mode=False)
        extra_with_parse = self._extra_send_payload(allow_parse_mode=True)
        idem_key = f"odoo-uniom-msg-{self.id}"
        message_kind = self.message_kind or "text"
        if message_kind == "location":
            result = connection._call(
                "sendLocation",
                payload={
                    "chat_id": self.chat_id,
                    "latitude": self.latitude,
                    "longitude": self.longitude,
                    **reply_payload,
                    **extra_no_parse,
                },
                idempotency_key=idem_key,
            )
        elif message_kind == "contact":
            result = connection._call(
                "sendContact",
                payload={
                    "chat_id": self.chat_id,
                    "phone_number": self.contact_phone or "",
                    "first_name": self.contact_name or "",
                    **reply_payload,
                    **extra_no_parse,
                },
                idempotency_key=idem_key,
            )
        elif message_kind == "poll":
            try:
                options = json.loads(self.poll_options_json or "[]")
            except (TypeError, ValueError):
                options = []
            result = connection._call(
                "sendPoll",
                payload={
                    "chat_id": self.chat_id,
                    "question": self.poll_question or self.body or "",
                    "options": options,
                    **reply_payload,
                    **extra_no_parse,
                },
                idempotency_key=idem_key,
            )
        elif message_kind == "voice" and attachment:
            voice_payload = {"chat_id": self.chat_id, **reply_payload, **extra_no_parse}
            if self.body:
                voice_caption = (self.body or "")[:1024]
                if self.parse_mode:
                    voice_payload["parse_mode"] = self.parse_mode
                    if self.parse_mode == "HTML" and self.entities_json:
                        voice_caption = self._render_html_from_entities(
                            voice_caption, self.entities_json
                        )
                voice_payload["caption"] = voice_caption
            result = connection._call(
                "sendVoice",
                payload=voice_payload,
                files={
                    "voice": (
                        attachment.name or "voice.webm",
                        attachment.raw,
                        attachment.mimetype or "audio/webm",
                    )
                },
                idempotency_key=idem_key,
            )
        elif message_kind == "sticker" and attachment:
            result = connection._call(
                "sendSticker",
                payload={"chat_id": self.chat_id, **reply_payload, **extra_no_parse},
                files={
                    "sticker": (
                        attachment.name or "sticker",
                        attachment.raw,
                        attachment.mimetype or "image/webp",
                    )
                },
                idempotency_key=idem_key,
            )
        elif attachment:
            mimetype = (attachment.mimetype or "").lower().split(";")[0].strip()
            method = "sendDocument"
            file_field = "document"
            message_kind = "document"
            if mimetype.startswith("image/") and mimetype != "image/gif":
                method, file_field, message_kind = "sendPhoto", "photo", "photo"
            elif mimetype == "image/gif":
                method, file_field, message_kind = "sendAnimation", "animation", "video"
            elif mimetype.startswith("video/"):
                method, file_field, message_kind = "sendVideo", "video", "video"
            elif mimetype in ("audio/ogg", "audio/opus", "audio/webm"):
                method, file_field, message_kind = "sendVoice", "voice", "voice"
            elif mimetype.startswith("audio/"):
                method, file_field, message_kind = "sendAudio", "audio", "audio"
            media_payload = {
                "chat_id": self.chat_id,
                "caption": (self.body or "")[:1024] or None,
                **reply_payload,
                **extra_no_parse,
            }
            if self.body and self.parse_mode:
                media_payload["parse_mode"] = self.parse_mode
                if self.parse_mode == "HTML" and self.entities_json:
                    media_payload["caption"] = self._render_html_from_entities(
                        (self.body or "")[:1024], self.entities_json
                    )
            result = connection._call(
                method,
                payload=media_payload,
                files={
                    file_field: (
                        attachment.name or "file",
                        attachment.raw,
                        attachment.mimetype or "application/octet-stream",
                    )
                },
                idempotency_key=idem_key,
            )
        else:
            send_text = self.body or ""
            text_payload = {
                "chat_id": self.chat_id,
                "text": send_text,
                **reply_payload,
                **extra_with_parse,
            }
            if self.parse_mode == "HTML" and self.entities_json:
                text_payload["text"] = self._render_html_from_entities(
                    send_text, self.entities_json
                )
            try:
                result = connection._call(
                    "sendMessage", payload=text_payload, idempotency_key=idem_key
                )
            except UniomAPIError as error:
                if (
                    self.parse_mode
                    and getattr(error, "error_code", None) == 400
                    and not getattr(error, "transient", True)
                ):
                    fallback_payload = {
                        "chat_id": self.chat_id,
                        "text": send_text,
                        **reply_payload,
                        **extra_no_parse,
                    }
                    result = connection._call(
                        "sendMessage",
                        payload=fallback_payload,
                        idempotency_key=f"{idem_key}-plain",
                    )
                else:
                    raise
        gateway_message_id = (result or {}).get("message_id")
        self._backend_write(
            {
                "state": "sent",
                "uniom_message_id": str(gateway_message_id) if gateway_message_id else False,
                "message_kind": message_kind,
                "date_sent": fields.Datetime.now(),
                # keep a possible "PDF not attached" note from _ensure_document
                "error_message": self.error_message or False,
                "next_attempt": False,
            }
        )
        self._post_chatter(_("Message sent via Uniom (%s).", self.connection_id.name))
        return True

    def _handle_failure(self, error):
        self.ensure_one()
        error_text = str(error.args[0]) if error.args else str(error)
        if error.error_code == 504:
            # "Dispatched, outcome unknown": the gateway explicitly forbids
            # auto-retry. Record the doubt instead of risking a duplicate.
            self._backend_write(
                {
                    "state": "sent",
                    "date_sent": fields.Datetime.now(),
                    "next_attempt": False,
                    "error_message": _(
                        "Delivery outcome unknown (gateway timeout). Not retried "
                        "to avoid duplicates, please verify on the messenger."
                    ),
                }
            )
            return
        if error.transient:
            attempts = self.retry_count + 1
            if attempts > MAX_ATTEMPTS:
                self._backend_write(
                    {
                        "state": "error",
                        "next_attempt": False,
                        "error_message": error_text,
                    }
                )
                self._post_chatter(_("Uniom message failed permanently: %s", error_text))
                self._create_failure_activity(error_text)
                return
            if error.retry_after:
                delay_minutes = min(max(int(error.retry_after) // 60, 1), MAX_RETRY_DELAY_MINUTES)
            else:
                delay_minutes = BACKOFF_MINUTES[min(attempts - 1, len(BACKOFF_MINUTES) - 1)]
            self._backend_write(
                {
                    "state": "outgoing",
                    "retry_count": attempts,
                    "next_attempt": fields.Datetime.add(
                        fields.Datetime.now(), minutes=delay_minutes
                    ),
                    "error_message": _("Retry %(n)s/%(max)s scheduled in %(mins)s min: %(err)s",
                                       n=attempts, max=MAX_ATTEMPTS, mins=delay_minutes,
                                       err=error_text),
                }
            )
            return
        # 4xx (except 429): malformed request, unknown chat, auth or billing
        # problem — retrying the identical request cannot succeed.
        self._backend_write(
            {"state": "error", "next_attempt": False, "error_message": error_text}
        )
        self._create_failure_activity(error_text)

    def _create_failure_activity(self, error_text):
        """Leave a to-do on the business record so a human sees the failure.

        Best effort: activities need a mail.activity.mixin record and the
        activity type may be removed on stripped-down databases, neither of
        which may turn a failed send into an exception.
        """
        self.ensure_one()
        if not (self.record_res_model and self.record_res_id):
            return False
        try:
            record = self.env[self.record_res_model].browse(self.record_res_id).exists()
            if not record or not hasattr(record, "activity_ids"):
                return False
            activity_type = self.env.ref("mail.mail_activity_data_todo", raise_if_not_found=False)
            if not activity_type:
                return False
            assignee = record.user_id if "user_id" in record._fields else False
            assignee = assignee or self.create_uid or self.env.user
            summary = _(
                "Uniom delivery failed: %(name)s",
                name=self.record_name or record.display_name or self.chat_id,
            )
            self.env["mail.activity"].create(
                {
                    "activity_type_id": activity_type.id,
                    "summary": summary[:255],
                    "note": error_text,
                    "res_model_id": self.env["ir.model"]._get_id(record._name),
                    "res_id": record.id,
                    "user_id": assignee.id,
                }
            )
        except Exception:  # noqa: BLE001 - activity is a courtesy, not the fix
            _logger.warning(
                "Uniom: could not create a failure activity for message %s", self.id, exc_info=True
            )
        return True

    def _ensure_document(self):
        """Lazily render the linked report into an attachment at send time,
        so the queued PDF is always the final version of the document.

        Security: rendering runs under sudo, so the message creator must be
        able to read the target record, and only the record's own standard
        report (allowlisted per model) is ever rendered.
        """
        self.ensure_one()
        if self.attachment_id:
            return self.attachment_id
        if not (self.report_ref and self.record_res_model and self.record_res_id):
            return self.env["ir.attachment"]
        if REPORT_BY_MODEL.get(self.record_res_model) != self.report_ref:
            _logger.warning(
                "Uniom: report %s is not the allowed report for %s, skipped",
                self.report_ref, self.record_res_model,
            )
            self._backend_write(
                {"error_message": _("Report %s is not allowed for this document.", self.report_ref)}
            )
            return self.env["ir.attachment"]
        model = self.env.get(self.record_res_model)
        if model is None:
            return self.env["ir.attachment"]
        try:
            # check_access covers permissions and record restrictions
            # (ir.access since Odoo 20) — the sudo render below is safe
            author = self.approved_uid or self.create_uid
            model.with_user(author).browse(self.record_res_id).check_access("read")
        except Exception as error:  # noqa: BLE001 - AccessError expected
            _logger.warning(
                "Uniom: user %s cannot read %s,%s, document not attached",
                author.id, self.record_res_model, self.record_res_id,
            )
            self._backend_write({"error_message": _("Document not attached: %s", error)})
            return self.env["ir.attachment"]
        try:
            pdf_content, _doc_type = self.env["ir.actions.report"].sudo()._render_qweb_pdf(
                self.report_ref, [self.record_res_id]
            )
        except Exception as error:  # noqa: BLE001 - report problems must not lose the message
            _logger.exception(
                "Uniom: could not render report %s for %s,%s",
                self.report_ref, self.record_res_model, self.record_res_id,
            )
            self._backend_write({"error_message": _("Could not render the PDF report: %s", error)})
            return self.env["ir.attachment"]
        attachment = self.env["ir.attachment"].create(
            {
                "name": "%s.pdf" % (self.record_name or _("document")),
                "res_model": self._name,
                "res_id": self.id,
                "raw": pdf_content,
                "mimetype": "application/pdf",
            }
        )
        self._backend_write({"attachment_id": attachment.id})
        # the render derives from the already-authorised record + report, so
        # it is safe to keep the same authorisation
        self._approve(self.approved_uid or self.create_uid)
        return attachment

    def _post_chatter(self, text):
        self.ensure_one()
        if not (self.record_res_model and self.record_res_id and self.body):
            return False
        model = self.env.get(self.record_res_model)
        if model is None or not hasattr(model, "message_post"):
            return False
        record = model.browse(self.record_res_id).exists()
        if not record.exists():
            return False
        record.message_post(body=text)
        return True

    # ------------------------------------------------------------------
    # Editing sent messages (channel price updates, ...)
    # ------------------------------------------------------------------
    def _edit_message(
        self, new_body, parse_mode=None, entities=None, allow_fresh_copy=True
    ):
        """Edit an already-sent message in place.

        When ``allow_fresh_copy`` is True (automated channel updates), a
        non-transient refusal falls back to sending a fresh copy. Interactive
        dashboard edits set ``allow_fresh_copy=False`` so a rejected edit
        raises a clear error instead of duplicating messages to customers.
        """
        self.ensure_one()
        entities_json = False
        if entities:
            entities_json = (
                entities
                if isinstance(entities, str)
                else json.dumps(entities, ensure_ascii=False, default=str)[:16000]
            )
        if self.state != "sent" or not self.uniom_message_id:
            if allow_fresh_copy:
                return self._send_fresh_copy(new_body)
            raise UserError(_("This message cannot be edited because it was not delivered yet."))
        is_caption = self.message_kind in ("photo", "video", "document", "audio", "voice")
        method = "editMessageCaption" if is_caption else "editMessageText"
        text_field = "caption" if is_caption else "text"
        payload = {
            "chat_id": self.chat_id,
            "message_id": self.uniom_message_id,
            text_field: new_body,
        }
        if parse_mode:
            payload["parse_mode"] = parse_mode
            if parse_mode == "HTML" and entities_json:
                payload[text_field] = self._render_html_from_entities(new_body, entities_json)
        try:
            self.connection_id.sudo()._call(method, payload=payload)
        except UniomAPIError as error:
            if error.transient:
                raise
            if parse_mode and getattr(error, "error_code", None) == 400:
                try:
                    self.connection_id.sudo()._call(
                        method,
                        payload={
                            "chat_id": self.chat_id,
                            "message_id": self.uniom_message_id,
                            text_field: new_body,
                        },
                    )
                except UniomAPIError as fallback_error:
                    if fallback_error.transient:
                        raise
                    if allow_fresh_copy:
                        return self._send_fresh_copy(new_body)
                    raise UserError(
                        self.connection_id.sudo()._friendly_gateway_error(fallback_error)
                    ) from fallback_error
            elif allow_fresh_copy:
                return self._send_fresh_copy(new_body)
            else:
                raise UserError(
                    self.connection_id.sudo()._friendly_gateway_error(error)
                ) from error
        write_vals = {
            "body": new_body,
            "edit_count": self.edit_count + 1,
            "date_edited": fields.Datetime.now(),
        }
        if entities is not None:
            write_vals["entities_json"] = entities_json
        if parse_mode is not None:
            write_vals["parse_mode"] = parse_mode or False
        self._backend_write(write_vals)
        return True

    def _send_fresh_copy(self, new_body):
        duplicate = self.copy(
            {"body": new_body, "state": "outgoing", "retry_count": 0,
             "edit_count": 0, "uniom_message_id": False, "uniom_update_id": False,
             "message_kind": "text", "error_message": False,
             "next_attempt": fields.Datetime.now(), "attachment_id": False}
        )
        duplicate._send_message()
        return True

    def action_edit_body(self, new_body, parse_mode=None, entities=None):
        """Edit one outgoing text or media caption from the dashboard (client RPC)."""
        self.ensure_one()
        new_body = (new_body or "").strip()
        if not new_body:
            raise UserError(_("Write the edited text first."))
        editable_kinds = ("text", "photo", "video", "document", "audio", "voice")
        if self.direction != "out" or self.message_kind not in editable_kinds:
            raise UserError(_("Only outgoing text or captioned media messages can be edited."))
        is_manager = self.env.user.has_group("uniom_connector.group_uniom_manager")
        if not is_manager and self.create_uid != self.env.user:
            raise UserError(_("Only the author can edit this message."))
        self._edit_message(
            new_body,
            parse_mode=parse_mode,
            entities=entities,
            allow_fresh_copy=False,
        )
        if self.chat_session_id:
            self.chat_session_id.sudo()._recompute_last_message()
        return self.read(["state", "body", "edit_count", "entities_json"])[0]

    def _remove_discuss_mirror(self):
        self.ensure_one()
        mirrored = self.discuss_mail_message_id.sudo().exists()
        if mirrored:
            try:
                mirrored.unlink()
            except Exception:  # noqa: BLE001 - Discuss history is a bonus
                _logger.info("Uniom: could not remove Discuss mirror %s", mirrored.id)

    def _delete_locally(self):
        """Remove the local row (and its Discuss mirror) after the gateway
        side is settled. Uses the record-level delete access: managers have
        it, regular users reach this only via action_delete_message's
        explicit ownership check below."""
        self.ensure_one()
        chat = self.chat_session_id
        self._remove_discuss_mirror()
        # the caller already verified authorship (or manager rights);
        # regular users have no unlink ACL on uniom.message
        self.sudo().unlink()
        if chat and chat.exists():
            chat.sudo()._recompute_last_message()

    def action_delete_message(self):
        """Delete one message (client RPC).

        Outgoing messages are removed on the messenger side first and then
        locally, so the bubble disappears for good instead of lingering as a
        tombstone. Incoming messages cannot be recalled from the gateway, so
        they are hidden locally (and their attachments + Discuss mirror are
        cleaned up). Only the author may delete their own outgoing messages;
        managers may delete any.
        """
        self.ensure_one()
        if self.direction == "out":
            is_manager = self.env.user.has_group(
                "uniom_connector.group_uniom_manager"
            )
            if not is_manager and self.create_uid != self.env.user:
                raise UserError(_("Only the author can delete this message."))
            self.action_delete_from_messenger(raise_on_error=True)
            self._delete_locally()
            return True
        chat = self.chat_session_id
        self._remove_discuss_mirror()
        if self.attachment_ids:
            self.attachment_ids.sudo().unlink()
        self._backend_write(
            {
                "deleted_on_messenger": True,
                "body": "",
                "attachment_id": False,
                "media_file_id": False,
                "media_file_name": False,
                "media_file_size": 0,
                "media_mime_type": False,
                "media_download_state": "none",
                "media_download_error": False,
                "media_width": 0,
                "media_height": 0,
                "media_duration": 0,
                "media_thumbnail": False,
                "message_kind": "text",
            }
        )
        if chat and chat.exists():
            chat.sudo()._recompute_last_message()
        return True

    def _ensure_media_thumbnail(self):
        """Lazily extract a lightweight JPEG poster + dimensions for downloaded media."""
        updated = False
        for msg in self:
            if msg.media_thumbnail and msg.media_width and msg.media_height:
                continue
            att = msg.attachment_id or msg.attachment_ids[:1]
            if not att or not att.exists():
                continue
            mime = (att.mimetype or msg.media_mime_type or "").lower()
            is_video = msg.message_kind == "video" or mime.startswith("video/")
            is_image = msg.message_kind in ("photo", "sticker") or mime.startswith("image/")
            if not is_video and not is_image:
                continue
            raw = att.sudo().raw
            if not raw:
                continue
            if hasattr(raw, "read"):
                try:
                    raw = raw.read()
                except Exception:  # noqa: BLE001
                    raw = b""
            elif not isinstance(raw, (bytes, bytearray)):
                try:
                    raw = bytes(raw)
                except Exception:  # noqa: BLE001
                    raw = b""
            if not raw:
                continue
            connection = msg.connection_id.sudo()
            vals = {}
            if is_video:
                thumb, w, h, dur = connection._extract_video_thumbnail_and_meta(raw)
                if thumb and not msg.media_thumbnail:
                    vals["media_thumbnail"] = thumb
                if w and not msg.media_width:
                    vals["media_width"] = w
                if h and not msg.media_height:
                    vals["media_height"] = h
                if dur and not msg.media_duration:
                    vals["media_duration"] = dur
            elif is_image and (not msg.media_width or not msg.media_height):
                w, h = connection._extract_image_dimensions(raw)
                if w and not msg.media_width:
                    vals["media_width"] = w
                if h and not msg.media_height:
                    vals["media_height"] = h
            if vals:
                msg._backend_write(vals)
                updated = True
                chat = msg.chat_session_id
                if (
                    chat
                    and vals.get("media_thumbnail")
                    and (not chat.last_message_date or (msg.date_sent and msg.date_sent >= chat.last_message_date))
                ):
                    chat.sudo()._recompute_last_message()
        return updated

    def action_download_media(self):
        """Download (or retry downloading) this message's attachment on demand."""
        self.ensure_one()
        existing = self.attachment_id or self.attachment_ids[:1]
        if existing:
            if not self.attachment_id:
                self._backend_write(
                    {"attachment_id": existing.id, "media_download_state": "ready", "media_download_error": False}
                )
            if not self.media_thumbnail or not self.media_width:
                self._ensure_media_thumbnail()
            return {
                "ok": True,
                "attachment": existing.sudo().read(["name", "mimetype", "file_size", "checksum"])[0],
                "media_thumbnail": self.media_thumbnail or False,
                "media_width": self.media_width or 0,
                "media_height": self.media_height or 0,
                "media_duration": self.media_duration or 0,
            }
        connection = self.connection_id.sudo()
        descriptor = None
        if self.media_file_id:
            descriptor = {
                "file_id": self.media_file_id,
                "file_size": self.media_file_size or None,
                "name": self.media_file_name or ("file-%s" % self.id),
                "mimetype": self.media_mime_type or "application/octet-stream",
            }
        elif self.uniom_message_id and self.chat_session_id:
            # Legacy rows stored before media_file_id existed: ask getChatHistory
            # for a small recent window to rediscover the descriptor.
            try:
                history = connection._call(
                    "getChatHistory",
                    {"chat_id": self.chat_id, "limit": 50},
                    timeout=(5, 15),
                ) or []
            except Exception as err:  # noqa: BLE001
                friendly = connection._friendly_gateway_error(err) if isinstance(err, UniomAPIError) else str(err)
                self._backend_write({"media_download_state": "failed", "media_download_error": friendly[:255]})
                return {"ok": False, "error": friendly}
            for item in history if isinstance(history, list) else []:
                if isinstance(item, dict) and str(item.get("message_id")) == str(self.uniom_message_id):
                    kind = connection._detect_message_kind(item)
                    descriptor = connection._get_media_descriptor(item, kind)
                    if descriptor:
                        self._backend_write(
                            {
                                "media_file_id": descriptor.get("file_id") or False,
                                "media_file_name": (descriptor.get("name") or "")[:255] or False,
                                "media_file_size": int(descriptor.get("file_size") or 0),
                                "media_mime_type": descriptor.get("mimetype") or False,
                                "media_width": int(descriptor.get("width") or 0),
                                "media_height": int(descriptor.get("height") or 0),
                                "media_duration": int(descriptor.get("duration") or 0),
                            }
                        )
                    break
        if not descriptor or not descriptor.get("file_id"):
            msg = _("Media is no longer available on the messenger.")
            self._backend_write({"media_download_state": "failed", "media_download_error": msg[:255]})
            return {"ok": False, "error": msg}
        try:
            att = connection._download_inbound_media(self, descriptor, timeout=(6, 20))
        except Exception as err:  # noqa: BLE001
            friendly = connection._friendly_gateway_error(err) if isinstance(err, UniomAPIError) else str(err)
            self._backend_write({"media_download_state": "failed", "media_download_error": friendly[:255]})
            return {"ok": False, "error": friendly}
        if not att:
            msg = _("Media file could not be downloaded from the messenger.")
            self._backend_write({"media_download_state": "failed", "media_download_error": msg[:255]})
            return {"ok": False, "error": msg}
        if isinstance(att, bool):
            att = self.attachment_id or self.attachment_ids[:1]
        return {
            "ok": True,
            "attachment": att.sudo().read(["name", "mimetype", "file_size", "checksum"])[0],
            "media_thumbnail": self.media_thumbnail or False,
            "media_width": self.media_width or 0,
            "media_height": self.media_height or 0,
            "media_duration": self.media_duration or 0,
        }

    def action_forward(self, chat_ids, comment=None, hide_sender=False):
        """Forward (or copy without sender attribution) this message into one or more conversations."""
        self.ensure_one()
        if self.deleted_on_messenger:
            raise UserError(_("This message was deleted."))
        targets = self.env["uniom.chat"].browse(chat_ids).exists()
        if not targets:
            raise UserError(_("Pick at least one conversation."))
        created = self.env["uniom.message"]
        gateway_forwarded = 0
        source_attachment = self.attachment_id or self.attachment_ids[:1]
        if not source_attachment and self.media_file_id and self.message_kind in (
            "photo", "video", "document", "audio", "voice", "sticker"
        ):
            dl = self.action_download_media()
            if dl.get("ok"):
                source_attachment = self.attachment_id or self.attachment_ids[:1]
        comment_text = (comment or "").strip()
        forward_origin_label = (
            False
            if hide_sender
            else (
                self.forward_from_name
                or self.sender_name
                or (self.chat_session_id.display_name if self.direction == "in" else self.env.user.name)
                or False
            )
        )
        for chat in targets:
            if not chat.connection_id or not chat.chat_id:
                continue
            message = None
            same_connection = chat.connection_id.id == self.connection_id.id
            if same_connection and self.uniom_message_id:
                try:
                    msg_id_val = int(self.uniom_message_id)
                except (TypeError, ValueError):
                    msg_id_val = self.uniom_message_id
                gw_method = "copyMessage" if hide_sender else "forwardMessage"
                try:
                    result = chat.connection_id.sudo()._call(
                        gw_method,
                        {
                            "chat_id": chat.chat_id,
                            "from_chat_id": self.chat_id,
                            "message_id": msg_id_val,
                        },
                    ) or {}
                except Exception:  # noqa: BLE001 - fall back to a plain copy
                    result = {}
                forwarded_id = result.get("message_id")
                if forwarded_id:
                    message = self.env["uniom.message"].create(
                        {
                            "connection_id": chat.connection_id.id,
                            "chat_session_id": chat.id,
                            "direction": "out",
                            "state": "sent",
                            "chat_id": chat.chat_id,
                            "partner_id": chat.partner_id.id,
                            "body": self.body or "",
                            "entities_json": self.entities_json or False,
                            "forward_from_name": forward_origin_label,
                            "message_kind": self.message_kind or "text",
                            "uniom_message_id": str(forwarded_id),
                            "date_sent": fields.Datetime.now(),
                            "company_id": (chat.company_id or self.company_id).id,
                            "record_res_model": "res.partner" if chat.partner_id else False,
                            "record_res_id": chat.partner_id.id or False,
                            "record_name": chat.partner_id.name or False,
                        }
                    )
                    if source_attachment:
                        copied = source_attachment.sudo().copy(
                            {"res_model": "uniom.message", "res_id": message.id}
                        )
                        message._backend_write({"attachment_id": copied.id})
                    chat._touch_from(message)
                    gateway_forwarded += 1
            if not message:
                if (
                    self.message_kind in ("photo", "video", "document", "audio", "voice", "sticker")
                    and not source_attachment
                ):
                    raise UserError(
                        _("The media attachment is not available to forward right now.")
                    )
                copied_att = (
                    source_attachment.sudo().copy(
                        {"res_model": "uniom.chat", "res_id": chat.id}
                    )
                    if source_attachment
                    else None
                )
                fwd_kind = (
                    self.message_kind
                    if copied_att
                    and self.message_kind in ("video", "audio", "voice", "sticker", "photo", "document")
                    else None
                )
                message = chat._queue_outbound(
                    self.body or "",
                    attachment=copied_att,
                    message_kind=fwd_kind,
                    entities_json=self.entities_json or False,
                )
                if copied_att and (copied_att.res_model != "uniom.message" or copied_att.res_id != message.id):
                    copied_att.sudo().write({"res_model": "uniom.message", "res_id": message.id})
                if forward_origin_label:
                    message._backend_write({"forward_from_name": forward_origin_label})
            created |= message
            if comment_text:
                chat._queue_outbound(comment_text)
        return {
            "forwarded": len(created),
            "gateway_forwarded": gateway_forwarded,
            "chat_ids": targets.ids,
        }

    def action_toggle_pin(self):
        """Pin/unpin this message on the messenger and reflect it locally."""
        self.ensure_one()
        if not self.uniom_message_id:
            raise UserError(_("This message is not on the messenger yet."))
        pin = not self.is_pinned
        payload = {"chat_id": self.chat_id}
        try:
            payload["message_id"] = int(self.uniom_message_id)
        except (TypeError, ValueError):
            payload["message_id"] = self.uniom_message_id
        try:
            self.connection_id.sudo()._call(
                "pinChatMessage" if pin else "unpinChatMessage", payload
            )
        except UniomAPIError as error:
            # A message can disappear on the platform (deleted, imported from
            # history, or pruned) while the local row survives. Unpinning is
            # idempotent locally; pinning raises a clear localized UserError
            # instead of a raw 400 gateway string.
            err_lower = str(error).lower()
            message_missing = (
                "not found" in err_lower
                and ("this chat" in err_lower or "message" in err_lower)
            )
            if message_missing:
                if not pin:
                    _logger.info(
                        "Uniom: message %s is gone on the gateway; clearing local pin",
                        self.uniom_message_id,
                    )
                else:
                    raise UserError(
                        _(
                            "This message is no longer available on the messenger and cannot be pinned."
                        )
                    ) from error
            else:
                raise
        # Preserve multi-pin: only toggle this message's pin flag instead of
        # wiping sibling pinned messages in the same conversation.
        self._backend_write(
            {"is_pinned": pin, "pinned_at": fields.Datetime.now() if pin else False}
        )
        return pin

    @api.model
    def action_sync_chat_states(self, chat_id):
        """Refresh ticks for the visible thread (client polling)."""
        if isinstance(chat_id, (list, tuple)) and len(chat_id) == 1:
            chat_id = chat_id[0]
        try:
            chat_id = int(chat_id)
        except (TypeError, ValueError):
            return {"changed": False}
        messages = self.search(
            [
                ("chat_session_id", "=", chat_id),
                ("direction", "=", "out"),
                ("state", "=", "sent"),
                ("uniom_message_id", "!=", False),
            ],
            limit=50,
            order="date_sent desc",
        )
        changed = messages._sync_states_with_diff()
        return {"changed": changed}

    # ------------------------------------------------------------------
    # Queue cron
    # ------------------------------------------------------------------
    def _cron_process_queue(self):
        batch = self.search(
            [
                ("state", "=", "outgoing"),
                ("direction", "=", "out"),
                ("next_attempt", "<=", fields.Datetime.now()),
            ],
            limit=100,
        )
        _logger.info("Uniom queue cron processing %s messages", len(batch))
        batch._send_message()
        return True

    @api.model
    def _cron_sync_states(self):
        """Refresh read/delivery ticks for recent outbound messages."""
        since = fields.Datetime.subtract(fields.Datetime.now(), days=7)
        batch = self.search(
            [
                ("direction", "=", "out"),
                ("state", "=", "sent"),
                ("uniom_message_id", "!=", False),
                ("date_sent", ">=", since),
            ],
            limit=100,
            order="date_sent desc",
        )
        batch.action_sync_states()
        return True

    # ------------------------------------------------------------------
    # UI actions
    # ------------------------------------------------------------------
    @api.model
    def get_failed_chat_ids(self, limit=200):
        """Distinct conversation ids having failed outbound messages.

        Served from the backend (via _read_group, record rules applied)
        instead of orm.readGroup so the dashboard works unchanged on
        every Odoo version (19.0 renamed the JS grouping API).
        """
        try:
            limit = max(1, min(int(limit), 500))
        except (TypeError, ValueError):
            limit = 200
        rows = self._read_group(
            [
                ("state", "=", "error"),
                ("direction", "=", "out"),
                ("chat_session_id", "!=", False),
            ],
            ["chat_session_id"],
            ["__count"],
        )
        return [chat.id for chat, _count in rows if chat][:limit]

    def action_send_now(self):
        """Re-queue and send now, as the acting user (re-authorising)."""
        targets = self.filtered(lambda m: m.state in ("outgoing", "error"))
        targets._backend_write(
            {"state": "outgoing", "retry_count": 0, "next_attempt": fields.Datetime.now()}
        )
        targets._approve(self.env.user)
        targets._send_message()
        return True

    def action_cancel(self):
        """Cancel queued rows; a failed row is dismissable from the dashboard
        too (the JS calls this for both states, not an ad-hoc write)."""
        self.filtered(lambda m: m.state in ("outgoing", "error"))._backend_write(
            {"state": "canceled"}
        )
        return True

    def action_view_record(self):
        self.ensure_one()
        if not self.record_ref:
            return False
        return {
            "type": "ir.actions.act_window",
            "res_model": self.record_res_model,
            "res_id": self.record_res_id,
            "view_mode": "form",
            "views": [[False, "form"]],
            "target": "current",
        }

    def action_sync_states(self):
        """Refresh seen/edited/deleted state from getMessageStates (≤100)."""
        self._sync_states_with_diff()
        return True

    def _sync_states_with_diff(self):
        """Refresh seen/edited/deleted state and report whether any row changed."""
        targets = self.filtered(
            lambda m: m.direction == "out" and m.uniom_message_id and m.state == "sent"
        )
        if not targets:
            return False
        any_changed = False
        for connection in targets.mapped("connection_id"):
            batch = targets.filtered(lambda m: m.connection_id == connection)[:100]
            try:
                states = connection.sudo()._call(
                    "getMessageStates",
                    {
                        "messages": [
                            "%s/%s" % (m.chat_id, m.uniom_message_id) for m in batch
                        ]
                    },
                ) or []
            except Exception:  # noqa: BLE001 - state sync is best effort
                _logger.info(
                    "Uniom: getMessageStates failed for connection %s",
                    connection.id, exc_info=True,
                )
                continue
            by_index = {}
            # the gateway answers {"items": [...], "total", "success_count",
            # "partial_failure"}; keep the bare-list shape for older bridges
            items = states.get("items") if isinstance(states, dict) else states
            if isinstance(items, list):
                for item in items:
                    if isinstance(item, dict) and "request_index" in item:
                        by_index[item["request_index"]] = item
            now = fields.Datetime.now()
            changed_chats = self.env["uniom.chat"]
            for index, message in enumerate(batch):
                item = by_index.get(index) or {}
                values = {"state_updated_at": now}
                row_changed = False
                seen = (item.get("seen_state") or "").lower()
                if seen in ("read", "seen", "delivered", "unknown"):
                    if message.seen_state != seen:
                        row_changed = True
                    values["seen_state"] = seen
                elif item.get("status") == "ok":
                    if message.seen_state != "delivered":
                        row_changed = True
                    values["seen_state"] = "delivered"
                for key, field in (("seen_count", "seen_count"), ("views", "views_count")):
                    if isinstance(item.get(key), int):
                        if message[field] != item[key]:
                            row_changed = True
                        values[field] = item[key]
                if item.get("edited") and not message.date_edited:
                    values["date_edited"] = now
                    values["edit_count"] = message.edit_count + 1
                    row_changed = True
                if item.get("deleted") or item.get("status") == "deleted":
                    if not message.deleted_on_messenger:
                        row_changed = True
                    values["deleted_on_messenger"] = True
                if row_changed:
                    any_changed = True
                    if message.chat_session_id:
                        changed_chats |= message.chat_session_id
                message._backend_write(values)
            # keep the sidebar preview tick in sync with the refreshed state
            for chat in changed_chats:
                latest = chat.message_ids.sorted(
                    lambda message: (message.date_sent or message.create_date or fields.Datetime.now(), message.id)
                )[-1:]
                if latest:
                    chat._touch_from(latest)
        return any_changed

    def action_delete_from_messenger(self, raise_on_error=False):
        """Delete sent messages via batch deleteMessages (fallback: per-message deleteMessage)."""
        targets = self.filtered(
            lambda m: m.direction == "out" and m.uniom_message_id and m.state == "sent"
        )
        groups = {}
        for message in targets:
            key = (message.connection_id.id, message.chat_id)
            groups.setdefault(key, []).append(message)

        remaining = self.env["uniom.message"]
        for (_conn_id, chat_id), group in groups.items():
            if len(group) >= 2:
                msg_ids = []
                for m in group:
                    try:
                        msg_ids.append(int(m.uniom_message_id))
                    except (TypeError, ValueError):
                        msg_ids.append(m.uniom_message_id)
                try:
                    group[0].connection_id.sudo()._call(
                        "deleteMessages",
                        {"chat_id": chat_id, "message_ids": msg_ids},
                    )
                    for m in group:
                        m._backend_write({"deleted_on_messenger": True})
                    continue
                except Exception:  # noqa: BLE001 - fall back to per-message deleteMessage
                    pass
            for m in group:
                remaining |= m

        for message in remaining:
            try:
                message.connection_id.sudo()._call(
                    "deleteMessage",
                    {"chat_id": message.chat_id, "message_id": message.uniom_message_id},
                )
                message._backend_write({"deleted_on_messenger": True})
            except UniomAPIError as error:
                err_lower = str(error).lower()
                already_gone = (
                    "not found" in err_lower
                    or "already deleted" in err_lower
                    or "message to delete not found" in err_lower
                )
                if already_gone:
                    message._backend_write({"deleted_on_messenger": True})
                    continue
                if raise_on_error:
                    raise UserError(
                        message.connection_id.sudo()._friendly_gateway_error(error)
                    ) from error
                _logger.info(
                    "Uniom: deleteMessage failed for %s", message.id, exc_info=True
                )
            except Exception as error:  # noqa: BLE001 - per-message best effort unless interactive
                if raise_on_error:
                    raise UserError(
                        _("Could not delete this message on the messenger: %s", error)
                    ) from error
                _logger.info(
                    "Uniom: deleteMessage failed for %s", message.id, exc_info=True
                )
        return True

    def action_set_reaction(self, emoji=""):
        """Set or toggle an emoji reaction via Wave 3A setMessageReaction."""
        self.ensure_one()
        if not self.connection_id or not self.chat_id or not self.uniom_message_id:
            raise UserError(_("This message cannot receive reactions yet."))
        try:
            msg_id_val = int(self.uniom_message_id)
        except (TypeError, ValueError):
            msg_id_val = self.uniom_message_id
        existing = []
        try:
            existing = json.loads(self.reactions_json or "[]")
        except (TypeError, ValueError):
            existing = []
        emoji = (emoji or "").strip()
        already_chosen = any(
            isinstance(r, dict) and r.get("emoji") == emoji and r.get("chosen")
            for r in existing
        )
        clear = not emoji or already_chosen
        payload = {
            "chat_id": self.chat_id,
            "message_id": msg_id_val,
            "reaction": [] if clear else [{"type": "emoji", "emoji": emoji}],
        }
        try:
            self.connection_id.sudo()._call("setMessageReaction", payload, timeout=(5, 12))
        except UniomAPIError as error:
            raise UserError(
                self.connection_id.sudo()._friendly_gateway_error(error)
            ) from error

        updated = []
        found = False
        for item in existing:
            if not isinstance(item, dict) or not item.get("emoji"):
                continue
            em = item["emoji"]
            cnt = int(item.get("count") or 1)
            was_chosen = bool(item.get("chosen"))
            if was_chosen and (clear or em != emoji):
                cnt = max(0, cnt - 1)
                was_chosen = False
            if not clear and em == emoji:
                found = True
                if not was_chosen:
                    cnt += 1
                    was_chosen = True
            if cnt > 0:
                updated.append({"emoji": em, "count": cnt, "chosen": was_chosen})
        if not clear and not found:
            updated.append({"emoji": emoji, "count": 1, "chosen": True})
        self._backend_write({"reactions_json": json.dumps(updated, ensure_ascii=False)})
        return {"ok": True, "reactions": updated}

    def action_vote_poll(self, option_index):
        """Cast a vote on a poll message via Wave 3A votePoll."""
        self.ensure_one()
        if not self.connection_id or not self.chat_id or not self.uniom_message_id:
            raise UserError(_("This poll cannot be voted on right now."))
        if self.poll_is_closed:
            raise UserError(_("This poll is already closed."))
        try:
            idx = int(option_index)
        except (TypeError, ValueError) as exc:
            raise UserError(_("Invalid poll option.")) from exc
        try:
            msg_id_val = int(self.uniom_message_id)
        except (TypeError, ValueError):
            msg_id_val = self.uniom_message_id
        payload = {
            "chat_id": self.chat_id,
            "message_id": msg_id_val,
            "option_ids": [idx],
        }
        if self.poll_id:
            payload["poll_id"] = self.poll_id
        try:
            res = self.connection_id.sudo()._call("votePoll", payload, timeout=(5, 15)) or {}
        except UniomAPIError as error:
            raise UserError(
                self.connection_id.sudo()._friendly_gateway_error(error)
            ) from error

        poll_obj = (
            res.get("poll")
            if isinstance(res, dict) and isinstance(res.get("poll"), dict)
            else (res if isinstance(res, dict) and res.get("options") else None)
        )
        if poll_obj and isinstance(poll_obj.get("options"), list):
            new_opts = [
                {
                    "text": str(o.get("text") or ""),
                    "voter_count": int(o.get("voter_count") or 0),
                    "chosen": i == idx,
                }
                for i, o in enumerate(poll_obj["options"])
                if isinstance(o, dict)
            ]
            total_v = int(
                poll_obj.get("total_voter_count")
                or sum(o["voter_count"] for o in new_opts)
            )
            self._backend_write(
                {
                    "poll_options_json": json.dumps(new_opts, ensure_ascii=False),
                    "poll_total_voters": total_v,
                    "poll_is_closed": bool(poll_obj.get("is_closed")),
                }
            )
            return {"ok": True, "options": new_opts, "total_voters": total_v}

        try:
            raw_opts = json.loads(self.poll_options_json or "[]")
        except (TypeError, ValueError):
            raw_opts = []
        new_opts = []
        for i, opt in enumerate(raw_opts):
            if isinstance(opt, dict):
                item = {
                    "text": str(opt.get("text") or ""),
                    "voter_count": int(opt.get("voter_count") or 0),
                    "chosen": bool(opt.get("chosen")),
                }
            else:
                item = {"text": str(opt), "voter_count": 0, "chosen": False}
            if i == idx and not item["chosen"]:
                item["voter_count"] += 1
                item["chosen"] = True
            new_opts.append(item)
        total_v = max(self.poll_total_voters or 0, sum(o["voter_count"] for o in new_opts))
        self._backend_write(
            {
                "poll_options_json": json.dumps(new_opts, ensure_ascii=False),
                "poll_total_voters": total_v,
            }
        )
        return {"ok": True, "options": new_opts, "total_voters": total_v}

    def action_stop_poll(self):
        """Close an active poll via Wave 3A stopPoll."""
        self.ensure_one()
        if not self.connection_id or not self.chat_id or not self.uniom_message_id:
            raise UserError(_("This poll cannot be stopped right now."))
        try:
            msg_id_val = int(self.uniom_message_id)
        except (TypeError, ValueError):
            msg_id_val = self.uniom_message_id
        payload = {"chat_id": self.chat_id, "message_id": msg_id_val}
        if self.poll_id:
            payload["poll_id"] = self.poll_id
        try:
            self.connection_id.sudo()._call("stopPoll", payload, timeout=(5, 15))
        except UniomAPIError as error:
            raise UserError(
                self.connection_id.sudo()._friendly_gateway_error(error)
            ) from error
        self._backend_write({"poll_is_closed": True})
        return {"ok": True, "is_closed": True}
