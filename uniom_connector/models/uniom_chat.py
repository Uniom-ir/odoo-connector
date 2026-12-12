# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Conversations: one session per (connection, chat id), grouping every
incoming and outgoing message into a messenger-like thread with a quick
reply box — the WhatsApp-connector style UI, on top of the same queue."""

import json
import logging
import time

from markupsafe import Markup, escape

from psycopg2 import IntegrityError

from odoo import SUPERUSER_ID, _, api, fields, models, tools
from odoo.exceptions import UserError
from odoo.tools.binary import BinaryBytes

from .uniom_connection import _datetime_from_timestamp, _parse_iso_datetime
from .uniom_tools import UniomAPIError, canonicalize_chat_id

_logger = logging.getLogger(__name__)


class UniomChat(models.Model):
    _name = "uniom.chat"
    _description = "Uniom Conversation"
    _order = "last_message_date desc nulls last, id desc"
    _rec_names_search = ("partner_id.name", "messenger_title", "chat_id")
    _discuss_channel_uniq = models.Constraint(
        "unique(discuss_channel_id)",
        "A Discuss channel can mirror only one Uniom conversation.",
    )
    _connection_chat_uniq = models.Constraint(
        "unique(connection_id, chat_id)",
        "One conversation per connection and chat id.",
    )

    connection_id = fields.Many2one(
        "uniom.connection", required=True, index=True, ondelete="restrict"
    )
    platform = fields.Selection(
        related="connection_id.platform",
        string="Platform",
        store=False,
        readonly=True,
        help="Messenger of the connection, exposed so kanban cards can show "
        "the platform badge without an extra read.",
    )
    chat_id = fields.Char(required=True, index=True)
    partner_id = fields.Many2one("res.partner", index=True, ondelete="set null")
    company_id = fields.Many2one(
        "res.company", default=lambda self: self.env.company, index=True
    )
    display_name = fields.Char(
        compute="_compute_display_name", search="_search_display_name"
    )
    chat_type = fields.Selection(
        [
            ("private", "Private"),
            ("group", "Group"),
            ("supergroup", "Supergroup"),
            ("channel", "Channel"),
            ("unknown", "Unknown"),
        ],
        default="unknown",
        help="Chat kind reported by the messenger.",
    )
    messenger_title = fields.Char(help="Title (or full name) reported by the messenger.")
    messenger_username = fields.Char()
    messenger_photo_url = fields.Char()
    messenger_photo = fields.Binary(
        string="Messenger Photo",
        attachment=True,
        copy=False,
        help="Cached profile photo from getUserProfilePhotos.",
    )
    messenger_photo_updated_at = fields.Datetime(readonly=True, copy=False)
    avatar_url = fields.Char(compute="_compute_avatar_url")
    unread_count = fields.Integer(compute="_compute_unread_count", store=True)
    last_message_kind = fields.Char()
    last_message_direction = fields.Char(readonly=True)
    last_message_state = fields.Char(readonly=True)
    last_message_seen_state = fields.Char(readonly=True)
    last_message_author = fields.Char(readonly=True)
    can_delete = fields.Boolean(compute="_compute_can_delete")
    is_pinned = fields.Boolean(default=False, index=True, help="Pin this conversation to the top of the list.")
    is_muted = fields.Boolean(default=False, help="Mute desktop/sound notifications for this conversation.")
    is_archived = fields.Boolean(default=False, index=True, help="Move this conversation to Archived chats.")
    can_post = fields.Boolean(
        default=True,
        help="Whether the connected account can send messages or posts in this conversation.",
    )
    messenger_bio = fields.Text(help="Profile bio or channel/group description reported by the gateway.")
    invite_link = fields.Char(help="Public or invite link for this group or channel.")
    member_count = fields.Integer(help="Member or subscriber count reported by the gateway.")
    last_seen_label = fields.Char(help="Verbatim last-activity label from the gateway.")
    last_seen_at = fields.Datetime()
    last_seen_is_exact = fields.Boolean(default=False)
    presence_updated_at = fields.Datetime(readonly=True, copy=False)
    preview_synced_at = fields.Datetime(readonly=True, copy=False)
    message_ids = fields.One2many("uniom.message", "chat_session_id", string="Thread")
    message_count = fields.Integer(compute="_compute_message_count")
    last_message_date = fields.Datetime(readonly=True)
    last_message_preview = fields.Char(readonly=True)
    last_message_attachment_id = fields.Many2one(
        "ir.attachment",
        string="Last Message Attachment",
        ondelete="set null",
        readonly=True,
    )
    last_message_attachment_mime = fields.Char(readonly=True)
    last_message_thumbnail = fields.Text(readonly=True)
    discuss_channel_id = fields.Many2one(
        "discuss.channel",
        string="Discuss Channel",
        ondelete="set null",
        copy=False,
        readonly=True,
        groups="base.group_system",
        help="Native Discuss thread mirroring this conversation: inbound "
        "messages are posted here so they appear under Discuss.",
    )
    reply_body = fields.Text(
        string="Draft reply",
        help="Write a reply here and press Send Reply; it goes out through "
        "the connection of this conversation.",
    )

    # ------------------------------------------------------------------
    # Computes
    # ------------------------------------------------------------------
    @api.depends("partner_id.name", "messenger_title", "chat_id", "chat_type")
    def _compute_display_name(self):
        for chat in self:
            if chat.chat_type in ("group", "supergroup", "channel"):
                chat.display_name = chat.messenger_title or chat.chat_id
            else:
                chat.display_name = chat.partner_id.name or chat.messenger_title or chat.chat_id

    # searching display_name uses the inherited _search_display_name, which
    # ORs the fields below for positive operators and ANDs them for negative
    # ones (see _rec_names_search on the class).

    def _compute_can_delete(self):
        is_manager = self.env.user.has_group("uniom_connector.group_uniom_manager")
        for chat in self:
            chat.can_delete = is_manager

    @api.depends("messenger_photo", "messenger_photo_url", "partner_id", "partner_id.image_1920", "chat_type")
    def _compute_avatar_url(self):
        for chat in self:
            is_group_or_channel = chat.chat_type in ("group", "supergroup", "channel")
            if chat.messenger_photo:
                ver = int(chat.write_date.timestamp()) if chat.write_date else chat.id
                chat.avatar_url = "/web/image/uniom.chat/%s/messenger_photo?unique=%s" % (chat.id, ver)
            elif chat.messenger_photo_url:
                # remote photo: never load it in the browser (IP/timing leak).
                # The avatar controller fetches, validates and caches it
                # server-side, then streams the bytes from our own origin.
                chat.avatar_url = "/uniom/avatar/%s" % chat.id
            elif not is_group_or_channel and chat.partner_id and chat.partner_id.image_1920:
                p_ver = int(chat.partner_id.write_date.timestamp()) if chat.partner_id.write_date else chat.partner_id.id
                chat.avatar_url = "/web/image/res.partner/%s/image_128?unique=%s" % (chat.partner_id.id, p_ver)
            else:
                # no photo anywhere: client renders the initial-letter
                # avatar instead of a broken-image icon
                chat.avatar_url = ""

    @api.depends("message_ids.is_read", "message_ids.direction")
    def _compute_unread_count(self):
        counts = {}
        if self.ids:
            groups = self.env["uniom.message"]._read_group(
                [
                    ("chat_session_id", "in", self.ids),
                    ("direction", "=", "in"),
                    ("is_read", "=", False),
                ],
                groupby=["chat_session_id"],
                aggregates=["__count"],
            )
            for chat, count in groups:
                counts[chat.id] = count
        for chat in self:
            chat.unread_count = counts.get(chat.id, 0)

    @api.depends("message_ids")
    def _compute_message_count(self):
        for chat in self:
            chat.message_count = len(chat.message_ids)

    # ------------------------------------------------------------------
    # Session maintenance (called from uniom.message create)
    # ------------------------------------------------------------------
    @api.model
    def _normalize_chat_type(self, raw_type):
        text = str(raw_type or "").strip().lower()
        if text in ("private", "user", "bot"):
            return "private"
        if text in ("group", "basic_group"):
            return "group"
        if text in ("supergroup", "super_group", "megagroup"):
            return "supergroup"
        if text in ("channel", "broadcast"):
            return "channel"
        return ""

    def _sync_identity_from_payload(self, chat_payload):
        """Hydrate chat_type, title, username, bio and invite_link from a Chat dict.

        Returns True when any identity field changed.
        """
        self.ensure_one()
        if not isinstance(chat_payload, dict):
            return False
        updates = {}
        new_type = self._normalize_chat_type(chat_payload.get("type"))
        effective_type = new_type or self.chat_type
        if new_type and new_type != self.chat_type:
            # Never downgrade a known group/channel to private on partial envelopes,
            # but always upgrade unknown or group <-> supergroup/channel.
            if self.chat_type == "unknown" or new_type in ("group", "supergroup", "channel"):
                updates["chat_type"] = new_type
                effective_type = new_type
        title = (chat_payload.get("title") or "").strip()
        if not title:
            title = " ".join(
                part
                for part in (chat_payload.get("first_name"), chat_payload.get("last_name"))
                if part
            ).strip()
        if title and title != (self.messenger_title or ""):
            updates["messenger_title"] = title
        username = (chat_payload.get("username") or "").lstrip("@").strip()
        if username and username != (self.messenger_username or ""):
            updates["messenger_username"] = username
        bio = (chat_payload.get("description") or chat_payload.get("bio") or "").strip()
        if bio and bio != (self.messenger_bio or ""):
            updates["messenger_bio"] = bio
        invite_link = (chat_payload.get("invite_link") or "").strip()
        if invite_link and invite_link != (self.invite_link or ""):
            updates["invite_link"] = invite_link
        # Groups and channels must never stay bound to an individual sender's
        # res.partner row (which hijacks their display_name and avatar).
        if effective_type in ("group", "supergroup", "channel") and self.partner_id:
            partner_cid = canonicalize_chat_id(self.partner_id.uniom_chat_id or "") or (
                self.partner_id.uniom_chat_id or ""
            )
            if partner_cid != self.chat_id:
                updates["partner_id"] = False
        if updates:
            self.sudo().write(updates)
            return True
        return False

    @api.model
    def _get_or_create_from_payload(self, connection, chat_id, chat_payload=None, partner=None):
        """Find or create a uniom.chat from an inbound update's chat object."""
        chat_payload = chat_payload if isinstance(chat_payload, dict) else {}
        chat_type = self._normalize_chat_type(chat_payload.get("type")) or "unknown"
        is_multi = chat_type in ("group", "supergroup", "channel")
        chat = self.search(
            [
                ("connection_id", "=", connection.id),
                ("chat_id", "=", chat_id),
            ],
            limit=1,
        )
        if not chat:
            title = (chat_payload.get("title") or "").strip()
            if not title:
                title = " ".join(
                    part
                    for part in (chat_payload.get("first_name"), chat_payload.get("last_name"))
                    if part
                ).strip()
            username = (chat_payload.get("username") or "").lstrip("@").strip()
            values = {
                "connection_id": connection.id,
                "chat_id": chat_id,
                "chat_type": chat_type,
                "messenger_title": title or False,
                "messenger_username": username or False,
                "partner_id": False if is_multi else (partner.id if partner else False),
                "company_id": (connection.company_id or self.env.company).id,
            }
            if chat_type == "channel":
                values["can_post"] = False
            try:
                with self.env.cr.savepoint():
                    chat = self.create(values)
            except IntegrityError:
                chat = self.search(
                    [
                        ("connection_id", "=", connection.id),
                        ("chat_id", "=", chat_id),
                    ],
                    limit=1,
                )
        if chat:
            chat._sync_identity_from_payload(chat_payload)
            if (
                partner
                and not chat.partner_id
                and chat.chat_type not in ("group", "supergroup", "channel")
            ):
                chat.sudo().write({"partner_id": partner.id})
        return chat

    @api.model
    def _get_or_create_for(self, message):
        chat = self.search(
            [
                ("connection_id", "=", message.connection_id.id),
                ("chat_id", "=", message.chat_id),
            ],
            limit=1,
        )
        if not chat:
            values = {
                "connection_id": message.connection_id.id,
                "chat_id": message.chat_id,
                "partner_id": message.partner_id.id,
                "company_id": message.company_id.id,
            }
            try:
                # unique(connection_id, chat_id): concurrent creators race to
                # the same row; the loser rolls back to this savepoint only
                # and re-searches
                with self.env.cr.savepoint():
                    chat = self.create(values)
            except IntegrityError:
                chat = self.search(
                    [
                        ("connection_id", "=", message.connection_id.id),
                        ("chat_id", "=", message.chat_id),
                    ],
                    limit=1,
                )
        if (
            message.partner_id
            and not chat.partner_id
            and chat.chat_type not in ("group", "supergroup", "channel")
        ):
            chat.partner_id = message.partner_id
        return chat

    def _touch_from(self, message):
        self.ensure_one()
        message_date = message.date_sent or fields.Datetime.now()
        if self.last_message_date and self.last_message_date > message_date:
            # out-of-order arrival (history backfill, delayed webhook): keep
            # the preview describing the newest message of the thread
            return
        last_att = message.attachment_id or message.attachment_ids[:1]
        self.write(
            {
                "last_message_date": message_date,
                "last_message_preview": (message.body or "")[:64],
                "last_message_kind": message.message_kind or "text",
                "last_message_direction": message.direction or "out",
                "last_message_state": message.state or "sent",
                "last_message_seen_state": message.seen_state or "unknown",
                "last_message_author": (
                    message.sender_name
                    if message.direction == "in"
                    else (self.env.user.name if self.env.uid else "")
                ) or "",
                "last_message_attachment_id": last_att.id or False,
                "last_message_attachment_mime": (
                    (last_att.mimetype if last_att else "") or message.media_mime_type or False
                ),
                "last_message_thumbnail": message.media_thumbnail or False,
            }
        )

    def _recompute_last_message(self):
        """Recompute sidebar preview fields after deleting or hiding a message."""
        for chat in self:
            latest = self.env["uniom.message"].sudo().search(
                [
                    ("chat_session_id", "=", chat.id),
                    ("deleted_on_messenger", "=", False),
                ],
                order="date_sent desc, id desc",
                limit=1,
            )
            if latest:
                latest_att = latest.attachment_id or latest.attachment_ids[:1]
                chat.write(
                    {
                        "last_message_date": latest.date_sent or latest.create_date,
                        "last_message_preview": (latest.body or "")[:64],
                        "last_message_kind": latest.message_kind or "text",
                        "last_message_direction": latest.direction or "out",
                        "last_message_state": latest.state or "sent",
                        "last_message_seen_state": latest.seen_state or "unknown",
                        "last_message_author": (
                            latest.sender_name
                            if latest.direction == "in"
                            else (latest.create_uid.name if latest.create_uid else "")
                        ) or "",
                        "last_message_attachment_id": latest_att.id or False,
                        "last_message_attachment_mime": (
                            (latest_att.mimetype if latest_att else "") or latest.media_mime_type or False
                        ),
                        "last_message_thumbnail": latest.media_thumbnail or False,
                    }
                )
            else:
                chat.write(
                    {
                        "last_message_date": False,
                        "last_message_preview": "",
                        "last_message_kind": False,
                        "last_message_direction": False,
                        "last_message_state": False,
                        "last_message_seen_state": False,
                        "last_message_author": "",
                        "last_message_attachment_id": False,
                        "last_message_attachment_mime": False,
                        "last_message_thumbnail": False,
                    }
                )
        return True

    # ------------------------------------------------------------------
    # Reply from the thread view / chat dashboard
    # ------------------------------------------------------------------
    def _queue_outbound(
        self,
        body,
        attachment=None,
        reply_to=None,
        message_kind=None,
        parse_mode=None,
        entities_json=None,
        disable_notification=False,
    ):
        """Queue one outbound message through this conversation and attempt
        immediate delivery. Returns the uniom.message record."""
        self.ensure_one()
        chat_id = canonicalize_chat_id(self.chat_id)
        if not chat_id:
            raise UserError(
                _("This conversation has an invalid destination: %s", self.chat_id)
            )
        is_group_or_channel = self.chat_type in ("group", "supergroup", "channel")
        partner = False if is_group_or_channel else self.partner_id
        values = {
            "connection_id": self.connection_id.id,
            "chat_session_id": self.id,
            "direction": "out",
            "state": "outgoing",
            "chat_id": chat_id,
            "partner_id": partner.id if partner else False,
            "body": body,
            "record_res_model": "res.partner" if partner else False,
            "record_res_id": partner.id if partner else False,
            "record_name": partner.name if partner else False,
        }
        if parse_mode in ("HTML", "Markdown", "MarkdownV2"):
            values["parse_mode"] = parse_mode
        if entities_json:
            values["entities_json"] = (
                entities_json
                if isinstance(entities_json, str)
                else json.dumps(entities_json, ensure_ascii=False, default=str)[:16000]
            )
        if disable_notification:
            values["disable_notification"] = True
        if reply_to:
            replied = self.env["uniom.message"].browse(int(reply_to)).exists()
            if replied and replied.chat_session_id == self:
                # keep the quote locally even when the target has no gateway
                # id (seeded/pending row): the messenger cannot be told what
                # to reply to, but the Odoo thread must still show it.
                values.update(
                    {
                        "reply_to_preview": (replied.body or "")[:140],
                        "reply_to_author": (
                            replied.sender_name
                            or (
                                replied.partner_id.name
                                if replied.direction == "in"
                                else self.env.user.name
                            )
                        ),
                        "reply_to_direction": replied.direction,
                    }
                )
                if replied.uniom_message_id:
                    values["reply_to_uniom_id"] = replied.uniom_message_id
        if attachment:
            is_image = (attachment.mimetype or "").startswith("image/")
            values.update(
                {
                    "attachment_id": attachment.id,
                    "message_kind": message_kind or ("photo" if is_image else "document"),
                }
            )
        message = self.env["uniom.message"].create(values)
        if attachment:
            # re-link the picked file to the message row, so permissions and
            # cleanup follow the message log instead of the source record.
            attachment.write({"res_model": "uniom.message", "res_id": message.id})
        message._send_message()
        return message

    @api.model
    def get_outgoing_side(self):
        """Dashboard bubble side for the current user's conversations.

        ``ir.config_parameter`` reads need settings rights, which Uniom
        users don't have — so the dashboard calls this instead.
        Returns "left" or "right" (default "right").
        """
        side = (
            self.env["ir.config_parameter"]
            .sudo()
            .get_str("uniom_connector.outgoing_side", "right")
        )
        return "left" if side == "left" else "right"

    def action_send_dashboard_reply(
        self,
        body,
        reply_to_message_id=None,
        parse_mode=None,
        entities=None,
        disable_notification=False,
    ):
        """Send one reply from the OWL chat dashboard (client action)."""
        self.ensure_one()
        body = (body or "").strip()
        if not body:
            raise UserError(_("Write a reply first."))
        message = self._queue_outbound(
            body,
            reply_to=reply_to_message_id,
            parse_mode=parse_mode,
            entities_json=entities,
            disable_notification=bool(disable_notification),
        )
        return message.read(["state", "error_message", "entities_json"])[0]

    def action_send_dashboard_attachment(
        self,
        attachment_id,
        caption="",
        reply_to_message_id=None,
        message_kind=None,
        disable_notification=False,
        parse_mode=None,
        entities=None,
    ):
        """Send a file from the OWL chat dashboard (client action)."""
        self.ensure_one()
        try:
            attachment_id = int(attachment_id)
        except (TypeError, ValueError):
            raise UserError(_("Invalid attachment."))
        attachment = self.env["ir.attachment"].browse(attachment_id).exists()
        if not attachment:
            raise UserError(_("Attachment not found."))
        if not attachment.raw:
            raise UserError(_("The attachment has no content."))
        # the dashboard uploads to this chat (res_model uniom.chat) or
        # unlinked; anything else (an invoice PDF the user can merely read)
        # must not be detachable onto a message via a forged id
        if attachment.res_model not in (False, "uniom.chat", "uniom.message"):
            raise UserError(_("Invalid attachment."))
        if attachment.res_model == "uniom.chat" and attachment.res_id != self.id:
            raise UserError(_("Invalid attachment."))
        if attachment.create_uid != self.env.user:
            raise UserError(_("Invalid attachment."))
        message = self._queue_outbound(
            (caption or "").strip()[:1024],
            attachment=attachment,
            reply_to=reply_to_message_id,
            message_kind=message_kind if message_kind in ("voice", "audio", "document") else None,
            parse_mode=parse_mode,
            entities_json=entities,
            disable_notification=bool(disable_notification),
        )
        return message.read(["state", "error_message"])[0]

    def _queue_interactive(
        self, kind, body, extra=None, attachment=None, reply_to=None, disable_notification=False
    ):
        """Queue a location/contact/poll/sticker message and try it now."""
        self.ensure_one()
        chat_id = canonicalize_chat_id(self.chat_id)
        if not chat_id:
            raise UserError(
                _("This conversation has an invalid destination: %s", self.chat_id)
            )
        is_group_or_channel = self.chat_type in ("group", "supergroup", "channel")
        partner = False if is_group_or_channel else self.partner_id
        values = {
            "connection_id": self.connection_id.id,
            "chat_session_id": self.id,
            "direction": "out",
            "state": "outgoing",
            "chat_id": chat_id,
            "partner_id": partner.id if partner else False,
            "body": body,
            "message_kind": kind,
            "record_res_model": "res.partner" if partner else False,
            "record_res_id": partner.id if partner else False,
            "record_name": partner.name if partner else False,
        }
        if disable_notification:
            values["disable_notification"] = True
        if reply_to:
            replied = self.env["uniom.message"].browse(int(reply_to)).exists()
            if replied and replied.chat_session_id == self:
                values.update(
                    {
                        "reply_to_preview": (replied.body or "")[:140],
                        "reply_to_author": (
                            replied.sender_name
                            or (
                                replied.partner_id.name
                                if replied.direction == "in"
                                else self.env.user.name
                            )
                        ),
                        "reply_to_direction": replied.direction,
                    }
                )
                if replied.uniom_message_id:
                    values["reply_to_uniom_id"] = replied.uniom_message_id
        values.update(extra or {})
        if attachment:
            values["attachment_id"] = attachment.id
        message = self.env["uniom.message"].create(values)
        if attachment:
            # bind before dispatch: the queue refuses unbound files
            attachment.write({"res_model": "uniom.message", "res_id": message.id})
        message._send_message()
        return message

    def action_send_dashboard_location(self, latitude, longitude):
        """Send a map point from the dashboard (client action)."""
        self.ensure_one()
        try:
            latitude = float(latitude)
            longitude = float(longitude)
        except (TypeError, ValueError):
            raise UserError(_("Enter valid coordinates."))
        if not (-90 <= latitude <= 90 and -180 <= longitude <= 180):
            raise UserError(_("Coordinates are out of range."))
        body = self.connection_id._compose_message_body(
            {"location": {"latitude": latitude, "longitude": longitude}},
            "location",
        )
        message = self._queue_interactive(
            "location", body, {"latitude": latitude, "longitude": longitude}
        )
        return message.read(["state", "error_message"])[0]

    def action_send_dashboard_contact(self, name, phone):
        """Send a contact card from the dashboard (client action)."""
        self.ensure_one()
        name = (name or "").strip()
        phone = (phone or "").strip()
        if not name or not phone:
            raise UserError(_("A contact needs a name and a phone number."))
        body = self.connection_id._compose_message_body(
            {"contact": {"first_name": name, "phone_number": phone}}, "contact"
        )
        message = self._queue_interactive(
            "contact", body, {"contact_name": name, "contact_phone": phone}
        )
        return message.read(["state", "error_message"])[0]

    def action_send_dashboard_poll(self, question, options):
        """Send a poll from the dashboard (client action)."""
        self.ensure_one()
        question = (question or "").strip()
        options = [str(option).strip() for option in (options or []) if str(option).strip()]
        if not question:
            raise UserError(_("Write the poll question."))
        if len(options) < 2:
            raise UserError(_("A poll needs at least two options."))
        if len(options) > 10:
            raise UserError(_("A poll can have at most ten options."))
        body = self.connection_id._compose_message_body(
            {"poll": {"question": question}}, "poll"
        )
        message = self._queue_interactive(
            "poll",
            body,
            {"poll_question": question, "poll_options_json": json.dumps(options)},
        )
        return message.read(["state", "error_message"])[0]

    def action_send_dashboard_sticker(self, attachment_id):
        """Send an image as a sticker from the dashboard (client action)."""
        self.ensure_one()
        attachment = self._dashboard_attachment(attachment_id)
        if not (attachment.mimetype or "").startswith("image/"):
            raise UserError(_("Pick an image to send as a sticker."))
        body = self.connection_id._compose_message_body({"sticker": {}}, "sticker")
        message = self._queue_interactive("sticker", body, attachment=attachment)
        return message.read(["state", "error_message"])[0]

    def _dashboard_attachment(self, attachment_id):
        try:
            attachment_id = int(attachment_id)
        except (TypeError, ValueError):
            raise UserError(_("Invalid attachment."))
        attachment = self.env["ir.attachment"].browse(attachment_id).exists()
        if not attachment or not attachment.raw:
            raise UserError(_("Attachment not found."))
        if attachment.res_model not in (False, "uniom.chat", "uniom.message"):
            raise UserError(_("Invalid attachment."))
        if attachment.res_model == "uniom.chat" and attachment.res_id != self.id:
            raise UserError(_("Invalid attachment."))
        if attachment.create_uid != self.env.user:
            raise UserError(_("Invalid attachment."))
        return attachment

    def action_send_dashboard_album(
        self,
        attachment_ids,
        caption="",
        reply_to_message_id=None,
        disable_notification=False,
        parse_mode=None,
        entities=None,
    ):
        """Send 2-10 photos/videos as one album (sendMediaGroup)."""
        self.ensure_one()
        attachments = self.env["ir.attachment"]
        for attachment_id in attachment_ids or []:
            attachments |= self._dashboard_attachment(attachment_id)
        if len(attachments) < 2:
            raise UserError(_("Pick at least two photos or videos for an album."))
        if len(attachments) > 10:
            raise UserError(_("An album can hold at most ten items."))
        caption = (caption or "").strip()[:1024]
        entities_json = False
        if entities:
            entities_json = (
                entities
                if isinstance(entities, str)
                else json.dumps(entities, ensure_ascii=False, default=str)[:16000]
            )
        media = []
        files = {}
        for index, attachment in enumerate(attachments):
            mimetype = (attachment.mimetype or "").lower()
            is_video = mimetype.startswith("video/")
            if not (is_video or mimetype.startswith("image/")):
                raise UserError(_("Albums accept only photos and videos."))
            field = "file%d" % index
            item = {
                "type": "video" if is_video else "photo",
                "media": "attach://%s" % field,
            }
            if index == 0 and caption:
                item_caption = caption
                if parse_mode in ("HTML", "Markdown", "MarkdownV2"):
                    item["parse_mode"] = parse_mode
                    if parse_mode == "HTML" and entities_json:
                        item_caption = self.env["uniom.message"]._render_html_from_entities(
                            caption, entities_json
                        )
                item["caption"] = item_caption
            media.append(item)
            files[field] = (
                attachment.name or "file",
                attachment.raw,
                attachment.mimetype or "application/octet-stream",
            )
        payload = {"chat_id": self.chat_id, "media": media}
        if disable_notification:
            payload["disable_notification"] = True
        reply_vals = {}
        if reply_to_message_id:
            replied = self.env["uniom.message"].browse(int(reply_to_message_id)).exists()
            if replied and replied.chat_session_id == self:
                reply_vals = {
                    "reply_to_preview": (replied.body or "")[:140],
                    "reply_to_author": (
                        replied.sender_name
                        or (
                            replied.partner_id.name
                            if replied.direction == "in"
                            else self.env.user.name
                        )
                    ),
                    "reply_to_direction": replied.direction,
                }
                if replied.uniom_message_id:
                    reply_vals["reply_to_uniom_id"] = replied.uniom_message_id
                    try:
                        payload["reply_to_message_id"] = int(replied.uniom_message_id)
                    except (TypeError, ValueError):
                        payload["reply_to_message_id"] = replied.uniom_message_id
        result = self.connection_id.sudo()._call(
            "sendMediaGroup",
            payload=payload,
            files=files,
        )
        items = result if isinstance(result, list) else [result]
        is_group_or_channel = self.chat_type in ("group", "supergroup", "channel")
        partner = False if is_group_or_channel else self.partner_id
        created = self.env["uniom.message"]
        for index, attachment in enumerate(attachments):
            item = items[index] if index < len(items) and isinstance(items[index], dict) else {}
            msg_vals = {
                "connection_id": self.connection_id.id,
                "chat_session_id": self.id,
                "direction": "out",
                "state": "sent",
                "chat_id": self.chat_id,
                "partner_id": partner.id if partner else False,
                "body": caption if index == 0 else "",
                "message_kind": (
                    "video"
                    if (attachment.mimetype or "").startswith("video/")
                    else "photo"
                ),
                "uniom_message_id": (
                    str(item.get("message_id")) if item.get("message_id") else False
                ),
                "date_sent": fields.Datetime.now(),
                "attachment_id": attachment.id,
                "disable_notification": bool(disable_notification),
                "record_res_model": "res.partner" if partner else False,
                "record_res_id": partner.id if partner else False,
                "record_name": partner.name if partner else False,
            }
            if index == 0:
                if parse_mode in ("HTML", "Markdown", "MarkdownV2"):
                    msg_vals["parse_mode"] = parse_mode
                if entities_json:
                    msg_vals["entities_json"] = entities_json
                msg_vals.update(reply_vals)
            message = self.env["uniom.message"].with_context(
                uniom_no_discuss_mirror=True
            ).create(msg_vals)
            attachment.write({"res_model": "uniom.message", "res_id": message.id})
            self._mirror_to_discuss(message)
            created |= message
        if created:
            self._touch_from(created[-1])
        return {"sent": len(created), "message_ids": created.ids}

    def action_send_reply(self):
        # validate every draft first: a mid-loop error must not roll back
        # replies the gateway already received
        for chat in self:
            if not (chat.reply_body or "").strip():
                raise UserError(_("Write a reply first."))
            if not canonicalize_chat_id(chat.chat_id):
                raise UserError(
                    _("This conversation has an invalid destination: %s", chat.chat_id)
                )
        sent = failed = 0
        for chat in self:
            message = chat._queue_outbound((chat.reply_body or "").strip())
            if message.state == "sent" and not message.error_message:
                sent += 1
                chat.reply_body = False
            else:
                failed += 1
        if failed:
            return {
                "type": "ir.actions.client",
                "tag": "display_notification",
                "params": {
                    "type": "warning",
                    "sticky": True,
                    "message": _(
                        "%(sent)s reply(ies) sent, %(failed)s failed — see the "
                        "message log for the reason; failed replies stay queued "
                        "in the thread.",
                        sent=sent,
                        failed=failed,
                    ),
                },
            }
        return True

    # ------------------------------------------------------------------
    # Actions
    # ------------------------------------------------------------------
    def action_open_partner(self):
        self.ensure_one()
        if not self.partner_id:
            return False
        return {
            "type": "ir.actions.act_window",
            "res_model": "res.partner",
            "res_id": self.partner_id.id,
            "view_mode": "form",
            "views": [[False, "form"]],
            "target": "current",
        }

    def action_delete_chat(self):
        """Delete the conversation on the gateway and locally.

        Deleting is destructive and is restricted to connector managers; the
        regular user ACL deliberately only grants create/read/write.
        """
        self.ensure_one()
        if not self.env.user.has_group("uniom_connector.group_uniom_manager"):
            raise UserError(_("Only Uniom managers can delete conversations."))
        self.check_access("unlink")
        self.connection_id.sudo()._call("deleteChat", {"chat_id": self.chat_id})
        self.unlink()
        return {
            "type": "ir.actions.client",
            "tag": "display_notification",
            "params": {
                "type": "success",
                "message": _("Conversation deleted."),
                "next": {"type": "ir.actions.client", "tag": "reload"},
            },
        }

    def action_leave_chat(self):
        """Leave a Uniom group or channel and drop the local mirror."""
        self.ensure_one()
        if self.chat_type not in ("group", "supergroup", "channel"):
            raise UserError(_("Only groups and channels can be left."))
        self.connection_id.sudo()._call("leaveChat", {"chat_id": self.chat_id})
        self.sudo().unlink()
        return {
            "type": "ir.actions.client",
            "tag": "display_notification",
            "params": {
                "type": "success",
                "message": _("You left this conversation."),
                "next": {"type": "ir.actions.client", "tag": "reload"},
            },
        }

    def action_open_discuss(self):
        """Open the mirrored Discuss thread (creating it on first use)."""
        self.ensure_one()
        channel = self._ensure_discuss_channel()
        # the Discuss client action restores a thread from active_id
        # formatted as 'model_id' (a bare tag or channel_id opens the inbox)
        return {
            "type": "ir.actions.client",
            "tag": "mail.action_discuss",
            "params": {"active_id": "discuss.channel_%s" % channel.id},
        }

    def _ensure_discuss_channel(self):
        """Get-or-create the native Discuss channel mirroring this chat.

        One `group`-type channel per conversation: the contact's name as
        the channel name (like a native DM), the contact's photo as the
        channel avatar when present, otherwise the platform brand icon.
        Members are the contact (when linked) plus the Uniom users allowed
        in this chat's company — Discuss membership alone grants read
        access, so company scoping mirrors the uniom.* record rules.
        """
        self.ensure_one()
        if not self.env.uid:
            company = self.company_id or self.env["res.company"].sudo().search([], limit=1)
            self = self.with_user(SUPERUSER_ID)
            if company:
                self = self.with_company(company)
        else:
            self.check_access("read")
        self_sudo = self.sudo()
        if not self_sudo.env.company:
            company = self_sudo.company_id or self_sudo.env["res.company"].sudo().search([], limit=1)
            if company:
                self_sudo = self_sudo.with_company(company)
        channel = self_sudo.discuss_channel_id.exists()
        if channel:
            if not channel.is_uniom_mirror:
                # a pre-existing/foreign channel must never be hijacked into
                # forwarding an operator-visible thread to a messenger
                raise UserError(
                    _("The linked Discuss channel is not a Uniom mirror.")
                )
            self_sudo._sync_discuss_channel(channel)
            return channel
        # has_group (not a groups_id domain): resolves implied groups and
        # survives the 19.0 groups_id field rename
        users = self_sudo.env["res.users"].search([]).filtered(
            lambda u: u.has_group("uniom_connector.group_uniom_user")
        )
        if self_sudo.company_id:
            users = users.filtered(
                lambda u: not u.company_ids or self_sudo.company_id in u.company_ids
            )
        members = users.mapped("partner_id")
        if self_sudo.partner_id:
            members |= self_sudo.partner_id
        channel = self_sudo.env["discuss.channel"].create(
            {
                "name": self_sudo._discuss_channel_name(),
                "channel_type": "group",
                "image_128": self_sudo._discuss_channel_avatar(),
                "channel_member_ids": [(0, 0, {"partner_id": p.id}) for p in members],
                "is_uniom_mirror": True,
                "description": "%s chat %s — replies here are sent via %s"
                % (
                    self_sudo._platform_label(),
                    "@%s" % self_sudo.messenger_username
                    if self_sudo.messenger_username
                    else self_sudo.chat_id,
                    self_sudo.connection_id.name,
                ),
            }
        )
        self_sudo.write({"discuss_channel_id": channel.id})
        return channel

    def _platform_label(self):
        """Human label for the connection platform (related field has no
        local selection list to read from)."""
        self.ensure_one()
        return {
            "bale": "Bale",
            "rubika": "Rubika",
            "eitaa": "Eitaa",
            "soroushplus": "Soroush+",
            "telegram": "Telegram",
        }.get(self.platform or "", "Uniom")

    def _discuss_channel_name(self):
        """Native-style name: the contact/thread name, no vendor prefix."""
        self.ensure_one()
        return self.display_name or self.chat_id

    def _discuss_channel_avatar(self):
        """Channel avatar: contact photo, else the platform brand icon."""
        self.ensure_one()
        if self.chat_type in ("group", "supergroup", "channel"):
            if self.messenger_photo:
                return self.messenger_photo
            return self._platform_icon_bytes()
        if self.partner_id and self.partner_id.image_1920:
            return self.partner_id.image_1920
        return self._platform_icon_bytes()

    def _platform_icon_bytes(self):
        """BinaryValue of the bundled platform brand icon, or False.

        Binary fields no longer accept base64 bytes nor bare bytes on write
        (Odoo 20): callers get a ``BinaryBytes`` ready for image_128.
        """
        self.ensure_one()
        platform = self.platform or ""
        files = {
            "bale": "bale.png",
            "rubika": "rubika.png",
            "eitaa": "eitaa.svg",
            "soroushplus": "soroushplus.svg",
            "telegram": "telegram.svg",
        }
        filename = files.get(platform)
        if not filename:
            return False
        try:
            import os

            path = os.path.join(
                os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                "static",
                "img",
                "platforms",
                filename,
            )
            with open(path, "rb") as handle:
                return BinaryBytes(handle.read())
        except OSError:
            return False

    def _sync_discuss_channel(self, channel):
        """Refresh name/description/avatar on an existing mirror (contact
        linked later, platform set after creation, ...). Cheap writes
        only on change; also migrates the old vendor-prefixed naming."""
        self.ensure_one()
        values = {}
        name = self._discuss_channel_name()
        if channel.name != name:
            values["name"] = name
        if (channel.description or "").startswith("Mirrored Uniom conversation"):
            values["description"] = "%s chat %s — replies here are sent via %s" % (
                self._platform_label(),
                "@%s" % self.messenger_username if self.messenger_username else self.chat_id,
                self.connection_id.name,
            )
        if not channel.image_128:
            avatar = self._discuss_channel_avatar()
            if avatar:
                values["image_128"] = avatar
        if values:
            channel.write(values)
        self._reconcile_discuss_members(channel)
        return True

    def _expected_discuss_members(self):
        """Partner ids allowed to read this mirror right now."""
        self.ensure_one()
        users = self.env["res.users"].sudo().search([("active", "=", True)]).filtered(
            lambda u: u.has_group("uniom_connector.group_uniom_user")
        )
        if self.company_id:
            users = users.filtered(
                lambda u: not u.company_ids or self.company_id in u.company_ids
            )
        members = users.mapped("partner_id")
        if self.partner_id:
            members |= self.partner_id
        return members

    def _reconcile_discuss_members(self, channel):
        """Mirror membership follows group/company changes both ways.

        Losing the Uniom group (or company access) must also revoke read
        access to the mirrored thread, not just stop new posts from
        reaching the messenger.
        """
        self.ensure_one()
        expected = self._expected_discuss_members()
        # Discuss adds OdooBot to every channel on its own; it is not a
        # participant we manage and removing it breaks mail's unlink path.
        bot = self.env.ref("base.partner_root", raise_if_not_found=False)
        current = channel.channel_member_ids
        stale = current.filtered(
            lambda member: member.partner_id not in expected
            and (not bot or member.partner_id != bot)
        )
        # one by one: the bulk m2m command path can double-delete a member
        # when the channel was just created in the same transaction
        for member in stale:
            try:
                with self.env.cr.savepoint():
                    member.unlink()
            except Exception:  # noqa: BLE001 - membership is best effort
                _logger.warning(
                    "Uniom: could not remove Discuss member %s from channel %s",
                    member.id,
                    channel.id,
                    exc_info=True,
                )
        missing = expected - channel.channel_member_ids.mapped("partner_id")
        if missing:
            channel.write(
                {"channel_member_ids": [(0, 0, {"partner_id": partner.id}) for partner in missing]}
            )
        return True

    @api.model
    def _cron_reconcile_discuss_members(self):
        """Hourly membership pass for every existing mirror.

        Group/company changes happen outside this module; without a sweep a
        removed operator keeps reading the mirrored history until someone
        opens the thread again.
        """
        chats = self.sudo().search([("discuss_channel_id", "!=", False)])
        for chat in chats:
            channel = chat.discuss_channel_id
            if not channel or not channel.exists():
                continue
            try:
                with self.env.cr.savepoint():
                    chat._reconcile_discuss_members(channel)
            except Exception:  # noqa: BLE001 - one broken mirror must not stop the sweep
                _logger.warning(
                    "Uniom: could not reconcile Discuss members for chat %s",
                    chat.id,
                    exc_info=True,
                )
        return True

    def _mirror_to_discuss(self, message):
        """Post one uniom.message into the mirrored Discuss thread.

        Best effort by contract: Discuss must never break inbound
        processing. Outbound mirrors carry the sender; inbound mirrors
        carry the contact as author. ``uniom_mirror_origin`` marks the
        post so the reverse bridge ignores it (no echo loop).
        """
        self.ensure_one()
        try:
            chat_env = self
            if not chat_env.env.uid:
                company = chat_env.company_id or chat_env.env["res.company"].sudo().search([], limit=1)
                chat_env = chat_env.with_user(SUPERUSER_ID)
                if company:
                    chat_env = chat_env.with_company(company)
            channel = chat_env._ensure_discuss_channel()
            if message.direction == "in" and message.partner_id:
                author = message.partner_id.id
            elif message.create_uid and not message.create_uid._is_public():
                author = message.create_uid.partner_id.id
            elif chat_env.env.user and chat_env.env.user.partner_id:
                author = chat_env.env.user.partner_id.id
            else:
                root = chat_env.env.ref("base.partner_root", raise_if_not_found=False)
                author = root.id if root else False
            # media must survive the mirror: post the messenger file as a
            # real Discuss attachment instead of only its text label
            attachments = []
            for attachment in (message.attachment_ids | message.attachment_id).sorted("id"):
                if not attachment or not attachment.raw:
                    continue
                attachments.append(
                    (
                        attachment.name or "file",
                        attachment.raw,
                        {"mimetype": attachment.mimetype or "application/octet-stream"},
                    )
                )
            text = message.body or ""
            if not text and attachments:
                # attachment-only messenger messages (voice notes, media)
                # still need a visible line in Discuss
                text = _("Attachment")
            body_html = Markup("<br/>").join(
                escape(line) for line in text.splitlines()
            )
            values = {
                "body": body_html,
                "author_id": author,
                "message_type": "comment",
                "subtype_xmlid": "mail.mt_comment",
            }
            if attachments:
                values["attachments"] = attachments
            posted = channel.with_context(uniom_mirror_origin=True).message_post(**values)
            if posted:
                message._backend_write({"discuss_mail_message_id": posted.id})
        except Exception:  # noqa: BLE001 - mirror is a courtesy
            _logger.warning(
                "Uniom: could not mirror message %s to Discuss", message.id, exc_info=True
            )
        return True

    def _forward_from_discuss(self, discuss_message):
        """Send one Discuss post out through this conversation's queue.

        Only human internal-user comments are forwarded; bot posts
        (OdooBot answers), portal shares and anything else are ignored
        silently. Failures are logged, never raised into the Discuss
        composer (the queue retry + failure to-do still apply).
        """
        self.ensure_one()
        try:
            author = discuss_message.author_id
            root = self.env.ref("base.partner_root", raise_if_not_found=False)
            if root and author.id == root.id:
                # OdooBot is internal but must never talk to contacts
                return False
            user = self.env["res.users"].sudo().search(
                [("partner_id", "=", author.id)], limit=1
            )
            if not user or not user._is_internal():
                return False
            if not user.has_group("uniom_connector.group_uniom_user"):
                return False
            if self.company_id and user.company_ids and self.company_id not in user.company_ids:
                return False
            from .discuss_channel import _html_to_text

            body = _html_to_text(discuss_message.body)
            user_chat = self.sudo(False).with_user(user).with_context(uniom_mirror_origin=True)
            files = user_chat.env["ir.attachment"]
            for source in discuss_message.attachment_ids:
                if not source.raw:
                    continue
                files |= user_chat.env["ir.attachment"].create(
                    {
                        "name": source.name or "file",
                        "raw": source.raw,
                        "mimetype": source.mimetype or "application/octet-stream",
                        "res_model": "uniom.chat",
                        "res_id": self.id,
                    }
                )
            if not body and not files:
                return False
            if not files:
                user_chat._queue_outbound(body)
                return True
            # one messenger message per file; the typed text becomes the
            # caption of the first one, exactly like the dashboard composer
            for index, attachment in enumerate(files):
                user_chat._queue_outbound(
                    body if index == 0 else "", attachment=attachment
                )
        except Exception:  # noqa: BLE001 - never break the Discuss composer
            _logger.warning(
                "Uniom: could not forward Discuss message %s", discuss_message.id,
                exc_info=True,
            )
            return False
        return True

    def action_mark_unread(self):
        """Flag the conversation unread again (client RPC).

        ``unread_count`` is computed from incoming messages, so the badge
        only comes back when the newest incoming row is marked unread.
        """
        self.ensure_one()
        latest = self.message_ids.filtered(
            lambda message: message.direction == "in"
            and not message.deleted_on_messenger
        ).sorted(
            lambda message: (message.date_sent or message.create_date or "", message.id),
            reverse=True,
        )[:1]
        if not latest:
            raise UserError(_("There is no incoming message to mark unread."))
        latest.write({"is_read": False})
        try:
            self.connection_id.sudo()._call(
                "markChatUnread", {"chat_id": self.chat_id}
            )
        except Exception:  # noqa: BLE001 - local badge already reflects it
            _logger.debug("Uniom: markChatUnread failed for chat %s", self.id, exc_info=True)
        return True

    def action_mark_read(self):
        """Clear the unread badge and send the messenger read receipt."""
        self.ensure_one()
        self.message_ids.filtered(
            lambda message: message.direction == "in" and not message.is_read
        ).write({"is_read": True})
        latest = (
            self.message_ids.filtered(
                lambda message: message.direction == "in"
                and message.uniom_message_id
            )
            .sorted(
                lambda message: (message.date_sent or message.create_date or "", message.id),
                reverse=True,
            )[:1]
        )
        payload = {"chat_id": self.chat_id}
        if latest:
            try:
                payload["message_id"] = int(latest.uniom_message_id)
            except (TypeError, ValueError):
                payload["message_id"] = latest.uniom_message_id
        try:
            self.connection_id.sudo()._call("markChatRead", payload, timeout=(3, 5))
        except UniomAPIError as error:
            if error.transient:
                _logger.debug("Uniom: markChatRead transient error for chat %s", self.id)
                return True
            # some platforms refuse an explicit high-water mark but accept
            # the whole-chat receipt: retry without message_id once
            if "message_id" in payload:
                try:
                    self.connection_id.sudo()._call(
                        "markChatRead", {"chat_id": self.chat_id}, timeout=(3, 5)
                    )
                except Exception:  # noqa: BLE001 - badge is already cleared locally
                    _logger.debug(
                        "Uniom: markChatRead failed for chat %s", self.id, exc_info=True
                    )
        except Exception:  # noqa: BLE001 - read receipts are best effort
            _logger.debug(
                "Uniom: markChatRead failed for chat %s", self.id, exc_info=True
            )
        return True

    def action_toggle_pin_chat(self):
        """Toggle pinned state for this conversation (client RPC)."""
        self.ensure_one()
        self.write({"is_pinned": not self.is_pinned})
        return {"is_pinned": self.is_pinned}

    def action_toggle_mute_chat(self):
        """Toggle mute state for this conversation (client RPC)."""
        self.ensure_one()
        self.write({"is_muted": not self.is_muted})
        return {"is_muted": self.is_muted}

    def action_toggle_archive_chat(self):
        """Toggle archive state for this conversation (client RPC)."""
        self.ensure_one()
        self.write({"is_archived": not self.is_archived})
        return {"is_archived": self.is_archived}

    def action_sync_presence(self):
        """Refresh last-seen/last-activity from the gateway (best effort)."""
        self.ensure_one()
        try:
            activity = (
                self.connection_id.sudo()._call(
                    "getChatActivity", {"chat_id": self.chat_id}
                )
                or {}
            )
        except Exception:  # noqa: BLE001 - presence must never break the UI
            _logger.info("Uniom: presence sync failed for chat %s", self.id, exc_info=True)
            return True
        if not isinstance(activity, dict):
            activity = {}
        values = {"presence_updated_at": fields.Datetime.now()}
        if "last_activity_label" in activity:
            # stored verbatim: the gateway already localizes it for us
            values["last_seen_label"] = activity.get("last_activity_label") or ""
        if "last_activity_is_exact" in activity:
            values["last_seen_is_exact"] = bool(activity.get("last_activity_is_exact"))
        last_seen_at = _parse_iso_datetime(activity.get("last_activity_at"))
        if last_seen_at:
            values["last_seen_at"] = last_seen_at
        nested_chat = activity.get("chat") if isinstance(activity.get("chat"), dict) else {}
        if nested_chat:
            self._sync_identity_from_payload(nested_chat)
        elif activity.get("type") or activity.get("title"):
            self._sync_identity_from_payload(activity)
        count = (
            activity.get("member_count")
            or activity.get("members_count")
            or nested_chat.get("member_count")
            or nested_chat.get("members_count")
            or nested_chat.get("subscribers_count")
        )
        if isinstance(count, int) and count >= 0 and count != self.member_count:
            values["member_count"] = count
        bio = (
            activity.get("bio")
            or activity.get("description")
            or nested_chat.get("bio")
            or nested_chat.get("description")
        )
        if bio and bio != (self.messenger_bio or ""):
            values["messenger_bio"] = bio
        username = activity.get("username") or nested_chat.get("username")
        if username and username != (self.messenger_username or ""):
            values["messenger_username"] = username
        invite = activity.get("invite_link") or nested_chat.get("invite_link")
        if invite and invite != (self.invite_link or ""):
            values["invite_link"] = invite
        self.write(values)
        # profile photos change rarely: refresh weekly (or on first sync)
        # whenever presence is refreshed (chat open + 6h cron)
        photo_stale = (
            not self.messenger_photo_updated_at
            or self.messenger_photo_updated_at
            < fields.Datetime.subtract(fields.Datetime.now(), days=7)
        )
        if photo_stale:
            self.action_sync_photo()
        return self.read(
            [
                "last_seen_label",
                "last_seen_at",
                "last_seen_is_exact",
                "presence_updated_at",
                "member_count",
                "messenger_bio",
                "messenger_username",
                "invite_link",
            ]
        )[0]

    @api.model
    def _cron_sync_avatars(self, limit=25):
        """Warm profile photos for conversations the user has not opened yet.

        The chat list only has a plain avatar_url until this runs; doing it on
        every list load would block the dashboard behind N HTTP calls.
        """
        chats = self.search(
            [
                ("chat_type", "=", "private"),
                ("messenger_photo", "=", False),
                ("messenger_photo_updated_at", "=", False),
            ],
            limit=limit,
            order="last_message_date desc, id desc",
        )
        for chat in chats:
            chat.action_sync_photo()
        return len(chats)

    def action_sync_photo(self):
        """Cache the chat/contact profile photo via Wave 3A getChatAvatars (fallback: getUserProfilePhotos)."""
        self.ensure_one()
        raw_id = (self.chat_id or "").strip()
        if not raw_id:
            return True
        photos = {}
        # Wave 3A getChatAvatars works across private users, groups, channels, and WhatsApp
        try:
            photos = (
                self.connection_id.sudo()._call(
                    "getChatAvatars", {"chat_id": raw_id, "limit": 1}, timeout=(5, 10)
                )
                or {}
            )
        except Exception:  # noqa: BLE001 - fall back to getUserProfilePhotos
            photos = {}
        if not (isinstance(photos, dict) and photos.get("photos")):
            try:
                int(raw_id)
            except (TypeError, ValueError):
                self.write({"messenger_photo_updated_at": fields.Datetime.now()})
                return True
            try:
                photos = (
                    self.connection_id.sudo()._call(
                        "getUserProfilePhotos", {"user_id": raw_id, "limit": 1}
                    )
                    or {}
                )
            except Exception:  # noqa: BLE001 - photo sync is best effort
                _logger.info("Uniom: photo sync failed for chat %s", self.id, exc_info=True)
                return True
        sizes = (photos.get("photos") or [[]])[0] if isinstance(photos, dict) else []
        best = max(sizes, key=lambda s: (s.get("file_size") or 0), default=None) or {}
        file_id = best.get("file_id")
        remote_url = (
            best.get("url")
            or best.get("photo_url")
            or (photos.get("photo_url") if isinstance(photos, dict) else False)
        )
        if not file_id:
            self.write(
                {
                    "messenger_photo_url": remote_url or False,
                    "messenger_photo_updated_at": fields.Datetime.now(),
                }
            )
            return True
        try:
            content = self.connection_id.sudo()._download_file_bytes(file_id)
        except Exception:  # noqa: BLE001 - some platforms (Bale) expose
            # profile photos in getUserProfilePhotos but refuse getFile for
            # them; store the URL so the server-side avatar proxy can try it.
            _logger.info("Uniom: photo download failed for chat %s", self.id, exc_info=True)
            self.write(
                {
                    "messenger_photo_url": remote_url or False,
                    "messenger_photo_updated_at": fields.Datetime.now(),
                }
            )
            return True
        if content:
            values = {
                "messenger_photo": BinaryBytes(content),
                "messenger_photo_updated_at": fields.Datetime.now(),
            }
            self.write(values)
            # show the same picture on the linked contact when it has no
            # custom avatar yet (Discuss, kanban and chatter use it too)
            if self.partner_id and not self.partner_id.image_1920:
                try:
                    self.partner_id.sudo().write({"image_1920": BinaryBytes(content)})
                except Exception:  # noqa: BLE001 - contact photo is a bonus
                    pass
        return True

    def action_sync_pinned(self):
        """Mirror the messenger's pinned message, posting permission, and chat metadata (getChat)."""
        self.ensure_one()
        try:
            chat = (
                self.connection_id.sudo()._call(
                    "getChat", {"chat_id": self.chat_id}, timeout=(3, 6)
                )
                or {}
            )
        except Exception:  # noqa: BLE001 - pins are cosmetic
            _logger.info("Uniom: pinned sync failed for chat %s", self.id, exc_info=True)
            return {"changed": False, "can_post": self.can_post}
        changed = False
        meta_changed = False
        if isinstance(chat, dict):
            meta_changed = self._sync_identity_from_payload(chat)
            meta_updates = {}
            count = (
                chat.get("member_count")
                or chat.get("members_count")
                or chat.get("subscribers_count")
                or chat.get("participants_count")
            )
            if isinstance(count, int) and count >= 0 and count != self.member_count:
                meta_updates["member_count"] = count
            # Determine posting capability for channels & restricted groups
            new_can_post = self.can_post
            perms = chat.get("permissions") if isinstance(chat.get("permissions"), dict) else {}
            if "can_post" in chat:
                new_can_post = bool(chat.get("can_post"))
            elif "can_send_messages" in perms:
                new_can_post = bool(perms.get("can_send_messages"))
            elif self.chat_type == "channel":
                if chat.get("invite_link"):
                    new_can_post = True
                else:
                    # Check membership status when own user id is known (lazy getMe)
                    own_id = self.connection_id.sudo()._ensure_own_user_id()
                    if own_id:
                        try:
                            member = self.connection_id.sudo()._call(
                                "getChatMember",
                                {"chat_id": self.chat_id, "user_id": own_id},
                                timeout=(3, 5),
                            ) or {}
                            status = (member.get("status") or "").lower()
                            if status == "creator":
                                new_can_post = True
                            elif status == "administrator":
                                new_can_post = member.get("can_post_messages", True) is not False
                            else:
                                new_can_post = False
                        except Exception:  # noqa: BLE001 - INVALID_AUTH on Rubika/Bale means non-admin
                            new_can_post = False
                    else:
                        has_out = bool(
                            self.env["uniom.message"].sudo().search_count(
                                [("chat_session_id", "=", self.id), ("direction", "=", "out")],
                                limit=1,
                            )
                        )
                        new_can_post = has_out
            if new_can_post != self.can_post:
                meta_updates["can_post"] = new_can_post
            if meta_updates:
                self.write(meta_updates)
                meta_changed = True
                changed = True
            elif meta_changed:
                changed = True
        pinned = chat.get("pinned_message") if isinstance(chat, dict) else None
        pinned_id = pinned.get("message_id") if isinstance(pinned, dict) else None
        pinned_id = str(pinned_id) if pinned_id is not None else False
        currently_pinned = self.message_ids.filtered(lambda message: message.is_pinned)
        base_result = {
            "changed": changed,
            "meta_changed": meta_changed,
            "can_post": self.can_post,
            "chat_type": self.chat_type,
            "display_name": self.display_name,
            "messenger_title": self.messenger_title or "",
            "messenger_username": self.messenger_username or "",
            "messenger_bio": self.messenger_bio or "",
            "invite_link": self.invite_link or "",
            "member_count": self.member_count,
        }
        if not pinned_id:
            # platforms that do not report pinned_message keep the local
            # pin set by action_toggle_pin instead of clearing it silently
            return base_result
        target = self.message_ids.filtered(
            lambda message: message.uniom_message_id == pinned_id
        )[:1]
        to_unpin = currently_pinned - target
        if to_unpin:
            to_unpin._backend_write({"is_pinned": False, "pinned_at": False})
            changed = True
        if target and not target.is_pinned:
            target._backend_write(
                {"is_pinned": True, "pinned_at": fields.Datetime.now()}
            )
            changed = True
        base_result["changed"] = changed
        base_result["pinned_message_id"] = target.id if target else False
        return base_result

    # ------------------------------------------------------------------
    # Single-RPC dashboard snapshots & global search
    # ------------------------------------------------------------------
    _SIDEBAR_FIELDS = [
        "display_name",
        "chat_id",
        "chat_type",
        "platform",
        "partner_id",
        "connection_id",
        "messenger_title",
        "messenger_username",
        "messenger_photo_url",
        "avatar_url",
        "last_message_preview",
        "last_message_author",
        "last_message_seen_state",
        "last_message_direction",
        "last_message_state",
        "can_delete",
        "last_message_date",
        "last_message_kind",
        "last_message_attachment_id",
        "last_message_attachment_mime",
        "last_message_thumbnail",
        "unread_count",
        "last_seen_label",
        "last_seen_at",
        "last_seen_is_exact",
        "presence_updated_at",
        "is_pinned",
        "is_muted",
        "is_archived",
        "messenger_bio",
        "invite_link",
        "member_count",
        "can_post",
    ]

    _THREAD_FIELDS = [
        "direction",
        "body",
        "message_kind",
        "state",
        "error_message",
        "date_sent",
        "date_edited",
        "edit_count",
        "seen_state",
        "seen_count",
        "views_count",
        "deleted_on_messenger",
        "create_date",
        "uniom_message_id",
        "uniom_update_id",
        "is_read",
        "attachment_id",
        "attachment_ids",
        "media_file_id",
        "media_file_name",
        "media_file_size",
        "media_mime_type",
        "media_download_state",
        "media_download_error",
        "media_width",
        "media_height",
        "media_duration",
        "media_thumbnail",
        "chat_session_id",
        "reply_to_uniom_id",
        "reply_to_preview",
        "reply_to_author",
        "reply_to_direction",
        "sender_name",
        "sender_username",
        "forward_from_name",
        "is_pinned",
        "pinned_at",
        "entities_json",
        "parse_mode",
        "poll_question",
        "poll_options_json",
        "poll_id",
        "poll_is_closed",
        "poll_total_voters",
        "reactions_json",
        "latitude",
        "longitude",
        "contact_name",
        "contact_phone",
        "disable_notification",
    ]

    @api.model
    def get_sidebar_snapshot(
        self, connection_id=False, filter_key="all", search="", limit=150
    ):
        """Return sidebar chats, archived chats, folder counts & failed ids in one RPC."""
        try:
            limit = max(1, min(int(limit or 150), 300))
        except (TypeError, ValueError):
            limit = 150
        base_domain = []
        if connection_id:
            try:
                base_domain.append(("connection_id", "=", int(connection_id)))
            except (TypeError, ValueError):
                pass
        # Unfiltered folder counts (single lightweight _read_group!)
        counts = {"all": 0, "private": 0, "group": 0, "channel": 0, "unread": 0, "archived": 0}
        unread_counts = {"all": 0, "private": 0, "group": 0, "channel": 0}
        groups = self._read_group(
            base_domain,
            groupby=["chat_type", "is_archived"],
            aggregates=["__count", "unread_count:sum"],
        )
        for chat_type, is_archived, row_count, unread_sum in groups:
            unread_sum = int(unread_sum or 0)
            if is_archived:
                counts["archived"] += row_count
                continue
            counts["all"] += row_count
            unread_counts["all"] += unread_sum
            if chat_type in ("private", "unknown", False):
                counts["private"] += row_count
                unread_counts["private"] += unread_sum
            elif chat_type in ("group", "supergroup"):
                counts["group"] += row_count
                unread_counts["group"] += unread_sum
            elif chat_type == "channel":
                counts["channel"] += row_count
                unread_counts["channel"] += unread_sum
        counts["unread"] = self.search_count(
            base_domain + [("is_archived", "=", False), ("unread_count", ">", 0)]
        )

        # Build filtered domain
        query = (search or "").strip()
        search_domain = []
        if query:
            search_domain = [
                "|", "|", "|",
                ("partner_id.name", "ilike", query),
                ("messenger_title", "ilike", query),
                ("chat_id", "ilike", query),
                ("last_message_preview", "ilike", query),
            ]
        active_domain = list(base_domain) + [("is_archived", "=", False)] + search_domain
        failed_chat_ids = self.env["uniom.message"].get_failed_chat_ids(limit=200)
        if filter_key == "unread":
            active_domain.append(("unread_count", ">", 0))
        elif filter_key == "private":
            active_domain.append(("chat_type", "in", ["private", "unknown"]))
        elif filter_key == "group":
            active_domain.append(("chat_type", "in", ["group", "supergroup"]))
        elif filter_key == "channel":
            active_domain.append(("chat_type", "=", "channel"))
        elif filter_key == "failed":
            active_domain.append(("id", "in", failed_chat_ids))

        order = "is_pinned desc, last_message_date desc nulls last, id desc"
        chats = self.search_read(
            active_domain, self._SIDEBAR_FIELDS, limit=limit, order=order
        )
        archived_domain = list(base_domain) + [("is_archived", "=", True)] + search_domain
        archived_chats = self.search_read(
            archived_domain, self._SIDEBAR_FIELDS, limit=limit, order=order
        )
        own_user_ids = {}
        account_profiles = []
        gateway_capabilities = {}
        for conn in self.env["uniom.connection"].sudo().search(
            [("active", "=", True)], order="sequence, id"
        ):
            own_id = conn._own_user_id()
            if own_id:
                own_user_ids[conn.id] = own_id
            caps = conn._get_gateway_capabilities()
            gateway_capabilities[conn.id] = caps
            details = {}
            try:
                details = json.loads(conn.account_details or "{}")
            except (TypeError, ValueError):
                details = {}
            if not isinstance(details, dict):
                details = {}
            full_name = " ".join(
                p for p in (details.get("first_name"), details.get("last_name")) if p
            ).strip()
            account_profiles.append(
                {
                    "id": conn.id,
                    "name": conn.name,
                    "platform": conn.platform or "",
                    "display_name": conn.account_display or full_name or conn.name,
                    "username": details.get("username") or "",
                    "phone": conn.credential_phone or details.get("phone_number") or "",
                    "gateway_version": caps.get("version") or "",
                }
            )
        return {
            "chats": chats,
            "archived_chats": archived_chats,
            "counts": counts,
            "unread_counts": unread_counts,
            "total_unread": unread_counts["all"],
            "failed_chat_ids": failed_chat_ids,
            "own_user_ids": own_user_ids,
            "account_profiles": account_profiles,
            "gateway_capabilities": gateway_capabilities,
        }

    def get_thread_page(
        self,
        limit=60,
        before_id=False,
        before_date=False,
        around_message_id=False,
        exclude_ids=False,
    ):
        """Return one thread page with inline attachment metadata + all chat pins in one RPC."""
        self.ensure_one()
        if self.connection_id and self.chat_type != "channel":
            self.connection_id.sudo()._repair_own_message_directions(chat_ids=[self.id])
        try:
            limit = max(1, min(int(limit or 60), 200))
        except (TypeError, ValueError):
            limit = 60
        Message = self.env["uniom.message"]
        base_domain = [("chat_session_id", "=", self.id)]
        has_more_older = False
        has_more_newer = False
        if around_message_id:
            try:
                target_id = int(around_message_id)
            except (TypeError, ValueError):
                target_id = 0
            target = Message.search(
                base_domain + [("id", "=", target_id)], limit=1
            ) if target_id else Message
            if target:
                half = max(10, limit // 2)
                if target.date_sent:
                    anchor_date = target.date_sent
                    older_domain = base_domain + [
                        "|",
                        ("date_sent", "<", anchor_date),
                        "&", ("date_sent", "=", anchor_date), ("id", "<=", target.id),
                    ]
                    newer_domain = base_domain + [
                        "|", "|",
                        ("date_sent", "=", False),
                        ("date_sent", ">", anchor_date),
                        "&", ("date_sent", "=", anchor_date), ("id", ">", target.id),
                    ]
                else:
                    older_domain = base_domain + [
                        "|",
                        ("date_sent", "!=", False),
                        "&", ("date_sent", "=", False), ("id", "<=", target.id),
                    ]
                    newer_domain = base_domain + [
                        ("date_sent", "=", False),
                        ("id", ">", target.id),
                    ]
                older_rows = Message.search_read(
                    older_domain,
                    self._THREAD_FIELDS,
                    limit=half + 1,
                    order="date_sent desc, id desc",
                )
                has_more_older = len(older_rows) > half
                older_rows = older_rows[:half]
                newer_rows = Message.search_read(
                    newer_domain,
                    self._THREAD_FIELDS,
                    limit=half + 1,
                    order="date_sent asc, id asc",
                )
                has_more_newer = len(newer_rows) > half
                newer_rows = newer_rows[:half]
                rows = list(reversed(older_rows)) + newer_rows
            else:
                rows = []
        else:
            domain = list(base_domain)
            excl = []
            if isinstance(exclude_ids, (list, tuple)):
                for raw_eid in exclude_ids[:500]:
                    try:
                        excl.append(int(raw_eid))
                    except (TypeError, ValueError):
                        pass
            if before_date and excl:
                # Same-second backfilled rows get newer local IDs than before_id;
                # filtering by date_sent <= before_date AND id not in excl never drops them.
                domain += [
                    ("date_sent", "<=", before_date),
                    ("id", "not in", excl),
                ]
            elif before_date and before_id:
                try:
                    bid = int(before_id)
                except (TypeError, ValueError):
                    bid = 0
                domain += [
                    "|",
                    ("date_sent", "<", before_date),
                    "&", ("date_sent", "=", before_date), ("id", "<", bid),
                ]
            elif before_id:
                try:
                    domain.append(("id", "<", int(before_id)))
                except (TypeError, ValueError):
                    pass
            fetched = Message.search_read(
                domain,
                self._THREAD_FIELDS,
                limit=limit + 1,
                order="date_sent desc, id desc",
            )
            has_more_older = len(fetched) > limit
            rows = list(reversed(fetched[:limit]))

        # Fetch all pinned messages for this chat (not limited to current page!)
        pinned_rows = Message.search_read(
            base_domain + [("is_pinned", "=", True), ("deleted_on_messenger", "=", False)],
            [
                "id",
                "uniom_message_id",
                "body",
                "message_kind",
                "date_sent",
                "create_date",
                "sender_name",
                "direction",
                "attachment_id",
                "attachment_ids",
                "pinned_at",
            ],
            limit=50,
            order="pinned_at desc nulls last, date_sent desc, id desc",
        )

        # Collect all referenced attachment IDs and read them inline in ONE query
        att_ids = set()
        for row in rows + pinned_rows:
            att = row.get("attachment_id")
            if isinstance(att, (list, tuple)) and att:
                att_ids.add(att[0])
            elif isinstance(att, int) and att:
                att_ids.add(att)
            for aid in row.get("attachment_ids") or []:
                if isinstance(aid, int):
                    att_ids.add(aid)
        attachments = {}
        if att_ids:
            for att in self.env["ir.attachment"].sudo().search_read(
                [("id", "in", list(att_ids))], ["name", "mimetype", "file_size", "checksum"]
            ):
                attachments[att["id"]] = att

        # Lazily extract missing video poster thumbnails / dimensions for up to 3
        # downloaded videos on this page so legacy rows render crisp thumbnails immediately.
        if not tools.config["test_enable"]:
            missing_thumb_ids = [
                r["id"]
                for r in rows
                if r.get("message_kind") == "video"
                and (r.get("attachment_id") or r.get("attachment_ids"))
                and not r.get("media_thumbnail")
            ][:3]
            if missing_thumb_ids:
                recs = Message.sudo().browse(missing_thumb_ids)
                if recs._ensure_media_thumbnail():
                    refreshed = {
                        r["id"]: r
                        for r in recs.read(["media_thumbnail", "media_width", "media_height", "media_duration"])
                    }
                    for r in rows:
                        upd = refreshed.get(r["id"])
                        if upd:
                            r.update(upd)

        chat_info = self.read(self._SIDEBAR_FIELDS)[0]
        return {
            "messages": rows,
            "attachments": attachments,
            "pinned_messages": pinned_rows,
            "has_more_older": has_more_older,
            "has_more_newer": has_more_newer,
            "chat": chat_info,
        }

    @api.model
    def search_global(self, query="", tab="messages", connection_id=False, limit=40):
        """Splus LeftSearch global query across chats, messages, media, files, and links."""
        try:
            limit = max(1, min(int(limit or 40), 100))
        except (TypeError, ValueError):
            limit = 40
        q = (query or "").strip()
        chat_domain = []
        if connection_id:
            try:
                chat_domain.append(("connection_id", "=", int(connection_id)))
            except (TypeError, ValueError):
                pass
        if tab == "chats":
            if q:
                chat_domain += [
                    "|", "|", "|",
                    ("partner_id.name", "ilike", q),
                    ("messenger_title", "ilike", q),
                    ("messenger_username", "ilike", q),
                    ("chat_id", "ilike", q),
                ]
            chats = self.search_read(
                chat_domain,
                self._SIDEBAR_FIELDS,
                limit=limit,
                order="last_message_date desc nulls last, id desc",
            )
            return {"tab": "chats", "items": chats}

        Message = self.env["uniom.message"]
        msg_domain = [("deleted_on_messenger", "=", False), ("chat_session_id", "!=", False)]
        if connection_id:
            try:
                msg_domain.append(("connection_id", "=", int(connection_id)))
            except (TypeError, ValueError):
                pass
        if tab == "media":
            msg_domain.append(("message_kind", "in", ["photo", "video"]))
            if q:
                msg_domain.append(("body", "ilike", q))
        elif tab == "files":
            msg_domain.append(("message_kind", "in", ["document", "audio", "voice"]))
            if q:
                msg_domain += [
                    "|", "|", "|",
                    ("body", "ilike", q),
                    ("attachment_id.name", "ilike", q),
                    ("attachment_ids.name", "ilike", q),
                    ("media_file_name", "ilike", q),
                ]
        elif tab == "links":
            msg_domain += ["|", ("body", "ilike", "http://"), ("body", "ilike", "https://")]
            if q:
                msg_domain.append(("body", "ilike", q))
        else:
            # messages tab
            if not q:
                return {"tab": "messages", "items": []}
            msg_domain.append(("body", "ilike", q))

        rows = Message.search_read(
            msg_domain,
            [
                "id",
                "chat_session_id",
                "body",
                "message_kind",
                "direction",
                "sender_name",
                "date_sent",
                "create_date",
                "attachment_id",
                "attachment_ids",
            ],
            limit=limit,
            order="date_sent desc, id desc",
        )
        chat_ids = list({r["chat_session_id"][0] for r in rows if r.get("chat_session_id")})
        chat_map = {}
        if chat_ids:
            for c in self.browse(chat_ids).read(
                ["display_name", "avatar_url", "chat_type", "platform", "messenger_title", "chat_id"]
            ):
                chat_map[c["id"]] = c
        att_ids = set()
        for r in rows:
            att = r.get("attachment_id")
            if isinstance(att, (list, tuple)) and att:
                att_ids.add(att[0])
            for aid in r.get("attachment_ids") or []:
                att_ids.add(aid)
        att_map = {}
        if att_ids:
            for a in self.env["ir.attachment"].sudo().search_read(
                [("id", "in", list(att_ids))], ["name", "mimetype", "file_size"]
            ):
                att_map[a["id"]] = a
        items = []
        for r in rows:
            cid = r["chat_session_id"][0] if r.get("chat_session_id") else False
            aid = (
                r["attachment_id"][0]
                if isinstance(r.get("attachment_id"), (list, tuple)) and r["attachment_id"]
                else (r["attachment_ids"][0] if r.get("attachment_ids") else False)
            )
            items.append(
                {
                    **r,
                    "chat": chat_map.get(cid) or {},
                    "attachment": att_map.get(aid) or None,
                }
            )
        return {"tab": tab, "items": items}

    def action_get_members(self, limit=100, cursor=None, search=None):
        """Read the group/channel roster through the gateway extension."""
        self.ensure_one()
        if self.chat_type not in ("group", "supergroup", "channel"):
            return {"members": [], "next_cursor": False}
        payload = {"chat_id": self.chat_id, "limit": min(max(int(limit or 100), 1), 100)}
        if cursor:
            payload["cursor"] = cursor
        if search:
            payload["search"] = search
        result = self.connection_id.sudo()._call("getChatMembers", payload) or {}
        if isinstance(result, dict) and isinstance(result.get("result"), dict):
            result = result["result"]
        members = result.get("members") if isinstance(result, dict) else []
        if not isinstance(members, list):
            members = []
        cleaned = []
        for member in members:
            if not isinstance(member, dict):
                continue
            user = member.get("user") if isinstance(member.get("user"), dict) else member
            cleaned.append(
                {
                    "id": str(user.get("id") or member.get("id") or ""),
                    "name": " ".join(
                        part
                        for part in (user.get("first_name"), user.get("last_name"))
                        if part
                    ).strip()
                    or user.get("name")
                    or user.get("username")
                    or "",
                    "username": user.get("username") or "",
                    "photo_url": user.get("photo_url") or member.get("photo_url") or "",
                    "status": member.get("status") or "",
                }
            )
        return {
            "members": cleaned,
            "next_cursor": result.get("next_cursor") or False,
        }

    def get_profile_items(self, tab="media", limit=60, offset=0):
        """Return server-backed media/files/links/music/voice items across full chat history."""
        self.ensure_one()
        try:
            limit = max(1, min(int(limit or 60), 120))
            offset = max(0, int(offset or 0))
        except (TypeError, ValueError):
            limit, offset = 60, 0
        Message = self.env["uniom.message"]
        domain = [
            ("chat_session_id", "=", self.id),
            ("deleted_on_messenger", "=", False),
        ]
        if tab == "media":
            domain.append(("message_kind", "in", ["photo", "video"]))
        elif tab == "files":
            domain.append(("message_kind", "=", "document"))
        elif tab == "music":
            domain.append(("message_kind", "=", "audio"))
        elif tab == "voice":
            domain.append(("message_kind", "=", "voice"))
        elif tab == "links":
            domain += ["|", ("body", "ilike", "http://"), ("body", "ilike", "https://")]
        else:
            return {"tab": tab, "items": [], "attachments": {}, "has_more": False}
        rows = Message.search_read(
            domain,
            self._THREAD_FIELDS,
            limit=limit + 1,
            offset=offset,
            order="date_sent desc, id desc",
        )
        has_more = len(rows) > limit
        rows = rows[:limit]
        att_ids = set()
        for row in rows:
            att = row.get("attachment_id")
            if isinstance(att, (list, tuple)) and att:
                att_ids.add(att[0])
            elif isinstance(att, int) and att:
                att_ids.add(att)
            for aid in row.get("attachment_ids") or []:
                if isinstance(aid, int):
                    att_ids.add(aid)
        attachments = {}
        if att_ids:
            for att in self.env["ir.attachment"].sudo().search_read(
                [("id", "in", list(att_ids))], ["name", "mimetype", "file_size", "checksum"]
            ):
                attachments[att["id"]] = att
        if not tools.config["test_enable"] and tab == "media":
            missing_thumb_ids = [
                r["id"]
                for r in rows
                if r.get("message_kind") == "video"
                and (r.get("attachment_id") or r.get("attachment_ids"))
                and not r.get("media_thumbnail")
            ][:4]
            if missing_thumb_ids:
                recs = Message.sudo().browse(missing_thumb_ids)
                if recs._ensure_media_thumbnail():
                    refreshed = {
                        r["id"]: r
                        for r in recs.read(["media_thumbnail", "media_width", "media_height", "media_duration"])
                    }
                    for r in rows:
                        upd = refreshed.get(r["id"])
                        if upd:
                            r.update(upd)
        oldest_row = Message.search(
            [
                ("chat_session_id", "=", self.id),
                ("uniom_message_id", "!=", False),
            ],
            order="date_sent asc, id asc",
            limit=1,
        )
        return {
            "tab": tab,
            "items": rows,
            "attachments": attachments,
            "has_more": has_more,
            "oldest_gateway_id": oldest_row.uniom_message_id or False,
        }

    @api.model
    def action_open_or_create_contact_chat(
        self, connection_id, contact_id, name="", username="", phone=""
    ):
        """Find or create a private uniom.chat for a gateway contact or group member."""
        try:
            conn_id = int(connection_id)
        except (TypeError, ValueError):
            raise UserError(_("Pick a connection first."))
        connection = self.env["uniom.connection"].browse(conn_id).exists()
        if not connection:
            raise UserError(_("Connection not found."))
        raw_id = str(contact_id or "").strip()
        if not raw_id and phone:
            raw_id = str(phone).strip()
        if not raw_id and username:
            raw_id = "@" + str(username).lstrip("@").strip()
        chat_id = canonicalize_chat_id(raw_id) or raw_id
        if not chat_id:
            raise UserError(_("This contact does not have a valid messenger identifier."))
        chat = self.search(
            [("connection_id", "=", connection.id), ("chat_id", "=", chat_id)], limit=1
        )
        if not chat and username:
            uname = str(username).lstrip("@").strip()
            if uname:
                chat = self.search(
                    [
                        ("connection_id", "=", connection.id),
                        ("messenger_username", "=ilike", uname),
                    ],
                    limit=1,
                )
        if chat:
            return {"chat_id": chat.id, "created": False}
        vals = {
            "connection_id": connection.id,
            "chat_id": chat_id,
            "chat_type": "private",
            "messenger_title": (name or "").strip() or (username or "").strip() or chat_id,
            "messenger_username": (username or "").lstrip("@").strip() or False,
            "company_id": (connection.company_id or self.env.company).id,
        }
        partner = connection.sudo()._match_partner_for_dialog(chat_id, username)
        if partner:
            vals["partner_id"] = partner.id
        try:
            with self.env.cr.savepoint():
                chat = self.create(vals)
        except IntegrityError:
            chat = self.search(
                [("connection_id", "=", connection.id), ("chat_id", "=", chat_id)], limit=1
            )
        return {"chat_id": chat.id, "created": True}

    @api.model
    def action_resolve_username(self, connection_id=False, username=""):
        """Resolve an @username locally or live via getChat and open/create its chat."""
        uname = str(username or "").lstrip("@").strip()
        if not uname:
            return {"chat_id": False, "created": False}

        connection = self.env["uniom.connection"]
        if connection_id:
            try:
                connection = self.env["uniom.connection"].browse(int(connection_id)).exists()
            except (TypeError, ValueError):
                connection = self.env["uniom.connection"]

        # 1. Exact local match on the active connection first.
        local_domain = [
            "|",
            ("messenger_username", "=ilike", uname),
            ("messenger_username", "=ilike", "@" + uname),
        ]
        if connection:
            existing = self.search(
                [("connection_id", "=", connection.id), *local_domain], limit=1
            )
            if existing:
                return {"chat_id": existing.id, "created": False}
        else:
            connection = self.env["uniom.connection"].search([("active", "=", True)], limit=1)

        # 2. Live gateway resolution via Wave 3A resolveUsername (fallback: getChat("@username")).
        if connection:
            info = None
            try:
                info = connection.sudo()._call(
                    "resolveUsername", {"username": uname}, timeout=(5, 10)
                )
            except Exception:  # noqa: BLE001 - fallback to getChat
                info = None
            if not (isinstance(info, dict) and info.get("id") not in (None, "")):
                try:
                    info = connection.sudo()._call(
                        "getChat", {"chat_id": "@" + uname}, timeout=(5, 10)
                    )
                except Exception:  # noqa: BLE001 - best-effort lookup
                    info = None
            if isinstance(info, dict) and info.get("id") not in (None, ""):
                raw_id = str(info["id"]).strip()
                resolved_chat_id = canonicalize_chat_id(raw_id) or raw_id
                raw_type = (info.get("type") or "private").strip().lower()
                chat_type = (
                    raw_type
                    if raw_type in ("private", "group", "supergroup", "channel")
                    else "private"
                )
                title = (
                    (info.get("title") or "").strip()
                    or " ".join(
                        p for p in [info.get("first_name"), info.get("last_name")] if p
                    ).strip()
                    or ("@" + uname)
                )
                resolved_uname = (info.get("username") or uname).lstrip("@").strip()
                bio = (info.get("bio") or info.get("description") or "").strip()
                invite_link = (info.get("invite_link") or "").strip()

                existing = self.search(
                    [
                        ("connection_id", "=", connection.id),
                        ("chat_id", "=", resolved_chat_id),
                    ],
                    limit=1,
                )
                if existing:
                    updates = {}
                    if resolved_uname and not existing.messenger_username:
                        updates["messenger_username"] = resolved_uname
                    if title and not existing.messenger_title:
                        updates["messenger_title"] = title
                    if bio and not existing.messenger_bio:
                        updates["messenger_bio"] = bio
                    if invite_link and not existing.invite_link:
                        updates["invite_link"] = invite_link
                    if updates:
                        existing.sudo().write(updates)
                    return {"chat_id": existing.id, "created": False}

                vals = {
                    "connection_id": connection.id,
                    "chat_id": resolved_chat_id,
                    "chat_type": chat_type,
                    "messenger_title": title,
                    "messenger_username": resolved_uname or False,
                    "messenger_bio": bio or False,
                    "invite_link": invite_link or False,
                    "company_id": (connection.company_id or self.env.company).id,
                }
                if chat_type == "channel":
                    vals["can_post"] = False
                if chat_type == "private":
                    partner = connection.sudo()._match_partner_for_dialog(
                        resolved_chat_id, resolved_uname
                    )
                    if partner:
                        vals["partner_id"] = partner.id
                try:
                    with self.env.cr.savepoint():
                        created = self.create(vals)
                except IntegrityError:
                    created = self.search(
                        [
                            ("connection_id", "=", connection.id),
                            ("chat_id", "=", resolved_chat_id),
                        ],
                        limit=1,
                    )
                if created:
                    return {"chat_id": created.id, "created": True}

        # 3. Cross-connection local fallback if the active gateway couldn't resolve it.
        fallback = self.search(local_domain, limit=1)
        if fallback:
            return {"chat_id": fallback.id, "created": False}
        return {"chat_id": False, "created": False}

    def action_delete_chat_photo(self):
        """Delete group/channel avatar via Wave 3A deleteChatPhoto."""
        self.ensure_one()
        if not self.connection_id or not self.chat_id:
            raise UserError(_("This conversation is not linked to a gateway account."))
        try:
            self.connection_id.sudo()._call(
                "deleteChatPhoto", {"chat_id": self.chat_id}, timeout=(5, 15)
            )
        except UniomAPIError as error:
            raise UserError(
                self.connection_id.sudo()._friendly_gateway_error(error)
            ) from error
        self.sudo().write(
            {
                "messenger_photo": False,
                "messenger_photo_url": False,
                "messenger_photo_updated_at": fields.Datetime.now(),
            }
        )
        return {"ok": True}

    def action_manage_invite_link(
        self, action="export", invite_link="", name="", member_limit=0, expire_date=0
    ):
        """Manage group/channel invite links via export/create/edit/revokeChatInviteLink."""
        self.ensure_one()
        if not self.connection_id or not self.chat_id:
            raise UserError(_("This conversation is not linked to a gateway account."))
        conn = self.connection_id.sudo()
        method_map = {
            "export": "exportChatInviteLink",
            "create": "createChatInviteLink",
            "edit": "editChatInviteLink",
            "revoke": "revokeChatInviteLink",
        }
        method = method_map.get(action or "export")
        if not method:
            raise UserError(_("Unsupported invite link action."))
        payload = {"chat_id": self.chat_id}
        if action in ("edit", "revoke"):
            link_val = (invite_link or self.invite_link or "").strip()
            if not link_val:
                raise UserError(_("No invite link is set on this conversation."))
            payload["invite_link"] = link_val
        if action in ("create", "edit"):
            if name:
                payload["name"] = str(name)[:32]
            if member_limit:
                payload["member_limit"] = int(member_limit)
            if expire_date:
                payload["expire_date"] = int(expire_date)
        try:
            res = conn._call(method, payload, timeout=(5, 15))
        except UniomAPIError as error:
            raise UserError(conn._friendly_gateway_error(error)) from error
        new_link = ""
        if isinstance(res, str):
            new_link = res.strip()
        elif isinstance(res, dict):
            new_link = str(res.get("invite_link") or "").strip()
        if action == "revoke":
            self.sudo().write({"invite_link": False})
            return {"ok": True, "invite_link": ""}
        if new_link:
            self.sudo().write({"invite_link": new_link})
        return {"ok": True, "invite_link": new_link or self.invite_link or ""}

    @api.model
    def _cron_warm_chat_previews(self, limit=30):
        """Warm last-message previews for conversations seeded from getDialogs."""
        return self.action_warm_previews(limit=limit)

    @api.model
    def action_warm_previews(self, chat_ids=None, limit=12):
        """Populate last_message_preview & date for chats without local history yet.

        Calls getChatHistory(limit=1..5) with download_media=False so each chat
        takes ~150ms and never downloads attachments. Chats with no messages on
        the gateway are stamped with preview_synced_at so they are not re-polled
        on every sidebar refresh.
        """
        try:
            limit = max(1, min(int(limit or 12), 40))
        except (TypeError, ValueError):
            limit = 12
        now = fields.Datetime.now()
        stale_cutoff = fields.Datetime.subtract(now, hours=12)
        domain = [
            ("connection_id.active", "=", True),
            ("last_message_date", "=", False),
            "|",
            ("preview_synced_at", "=", False),
            ("preview_synced_at", "<", stale_cutoff),
        ]
        if chat_ids:
            clean_ids = [int(cid) for cid in chat_ids if cid]
            if not clean_ids:
                return {"warmed": 0, "checked": 0}
            domain.append(("id", "in", clean_ids))
        chats = self.search(domain, limit=limit, order="is_pinned desc, id desc")
        warmed = 0
        deadline = time.monotonic() + 8.0
        for chat in chats:
            if time.monotonic() >= deadline:
                break
            try:
                with self.env.cr.savepoint():
                    res = chat.action_load_history(limit=3, download_media=False)
                    if res.get("loaded") or res.get("fixed"):
                        chat._recompute_last_message()
                        warmed += 1
                    chat.sudo().write({"preview_synced_at": now})
            except Exception:  # noqa: BLE001 - preview warming is best effort
                _logger.debug(
                    "Uniom: could not warm preview for chat %s", chat.id, exc_info=True
                )
                try:
                    with self.env.cr.savepoint():
                        chat.sudo().write({"preview_synced_at": now})
                except Exception:  # noqa: BLE001
                    pass
        return {"warmed": warmed, "checked": len(chats)}

    def _should_auto_download_media(self, kind, file_size, auto_download):
        """Evaluate Splus-style per-media × per-chat-type auto-download settings."""
        if not isinstance(auto_download, dict):
            # Default: auto-download up to 5 MiB when no explicit client rule is passed
            return not file_size or int(file_size) <= 5 * 1024 * 1024
        try:
            max_mb = max(1, min(int(auto_download.get("max_size_mb") or 5), 50))
        except (TypeError, ValueError):
            max_mb = 5
        if file_size and int(file_size) > max_mb * 1024 * 1024:
            return False
        if kind in ("photo", "sticker"):
            category = "photos"
        elif kind == "video":
            category = "videos"
        else:
            category = "files"
        cat_cfg = auto_download.get(category)
        if not isinstance(cat_cfg, dict):
            return True
        if self.chat_type == "channel":
            return bool(cat_cfg.get("channels", True))
        if self.chat_type in ("group", "supergroup"):
            return bool(cat_cfg.get("groups", True))
        if self.partner_id:
            return bool(cat_cfg.get("contacts", True) or cat_cfg.get("private", True))
        return bool(cat_cfg.get("private", True))

    def action_load_history(
        self, limit=40, before_uniom_id=None, download_media=True, auto_download=None
    ):
        """Backfill older messages from getChatHistory into this thread."""
        self.ensure_one()
        try:
            page_size = int(limit)
        except (TypeError, ValueError):
            page_size = 40
        # the gateway page bounds are 200 (500 on Rubika)
        page_size = max(1, min(page_size, 200))
        payload = {"chat_id": self.chat_id, "limit": page_size}
        if before_uniom_id:
            payload["offset_id"] = str(before_uniom_id)
        connection = self.connection_id.sudo()
        try:
            history = connection._call("getChatHistory", payload) or []
        except UniomAPIError as error:
            # Bale resolves offset_id only inside a bounded recent window; an
            # old/seeded cursor then fails with a permanent 400. There is
            # nothing older to page through: report exhaustion instead of a
            # raw 400 toast on every scroll. A 503/transient "cursor
            # resolution temporarily unavailable" must stay retryable.
            if (
                getattr(error, "error_code", None) == 400
                and not getattr(error, "transient", True)
                and "history cursor" in str(error).lower()
            ):
                _logger.info(
                    "Uniom: history exhausted for chat %s (%s)", self.id, error
                )
                return {"loaded": 0, "fixed": 0, "exhausted": True}
            raise
        if not isinstance(history, list):
            history = []
        raw_count = len(history)
        # Hydrate own user id lazily (AFTER getChatHistory so single-response
        # mocks in unit tests stay compatible) so history self-messages get the
        # right direction ("out") even if Test Connection was never clicked.
        own_known = bool(connection._ensure_own_user_id())
        # gateway pages are newest-first; create oldest-first so the thread
        # and its last-message preview end on the newest row
        history = list(reversed(history))
        message_ids = [
            str(item.get("message_id"))
            for item in history
            if isinstance(item, dict) and item.get("message_id") is not None
        ]
        existing_rows = self.env["uniom.message"].search(
            [
                ("connection_id", "=", connection.id),
                # gateway message ids restart per chat: never dedupe or
                # reconcile against another conversation's rows
                ("chat_session_id", "=", self.id),
                ("uniom_message_id", "in", message_ids),
            ]
        )
        existing = set(existing_rows.mapped("uniom_message_id"))
        by_gateway_id = {m.uniom_message_id: m for m in existing_rows}
        company = connection.company_id or self.company_id or self.env.company
        loaded = 0
        fixed = 0
        direction_fixed = False
        pending_downloads = []
        identity_synced = self.chat_type != "unknown" and bool(self.messenger_title)
        for item in history:
            if not isinstance(item, dict):
                continue
            if not identity_synced and isinstance(item.get("chat"), dict):
                self._sync_identity_from_payload(item["chat"])
                identity_synced = True
            raw_id = item.get("message_id")
            if raw_id is None:
                continue
            kind = connection._detect_message_kind(item)
            if kind == "unknown":
                # Match _process_inbound_update: ignore empty service/deleted
                # envelopes so history doesn't flood with "Unsupported message".
                continue
            message_key = str(raw_id)
            direction = connection._direction_for_sender(item)
            descriptor = connection._get_media_descriptor(item, kind)
            if message_key in existing:
                # reconcile rows stored before direction/entity/forward/views/media metadata existed
                row = by_gateway_id.get(message_key)
                if not row:
                    continue
                repair_vals = {}
                if own_known and row.direction != direction:
                    repair_vals["direction"] = direction
                    direction_fixed = True
                if not row.entities_json:
                    item_entities = item.get("entities") or item.get("caption_entities")
                    if item_entities:
                        repair_vals["entities_json"] = json.dumps(
                            item_entities, ensure_ascii=False, default=str
                        )[:16000]
                if not row.forward_from_name:
                    fwd_name = connection._extract_forward_from_name(item)
                    if fwd_name:
                        repair_vals["forward_from_name"] = fwd_name
                if not row.views_count and isinstance(item.get("views"), int):
                    repair_vals["views_count"] = item["views"]
                if not row.attachment_id and row.attachment_ids:
                    repair_vals["attachment_id"] = row.attachment_ids[0].id
                    repair_vals["media_download_state"] = "ready"
                if descriptor:
                    if descriptor.get("file_id") and not row.media_file_id:
                        repair_vals["media_file_id"] = descriptor["file_id"]
                    if descriptor.get("name") and not row.media_file_name:
                        repair_vals["media_file_name"] = descriptor["name"][:255]
                    if descriptor.get("file_size") and not row.media_file_size:
                        repair_vals["media_file_size"] = int(descriptor["file_size"])
                    if descriptor.get("mimetype") and not row.media_mime_type:
                        repair_vals["media_mime_type"] = descriptor["mimetype"]
                    if descriptor.get("width") and not row.media_width:
                        repair_vals["media_width"] = int(descriptor["width"])
                    if descriptor.get("height") and not row.media_height:
                        repair_vals["media_height"] = int(descriptor["height"])
                    if descriptor.get("duration") and not row.media_duration:
                        repair_vals["media_duration"] = int(descriptor["duration"])
                    if descriptor.get("inline_thumbnail") and not row.media_thumbnail:
                        repair_vals["media_thumbnail"] = descriptor["inline_thumbnail"]
                    if not row.attachment_id and not row.attachment_ids and row.media_download_state == "none":
                        repair_vals["media_download_state"] = "pending"
                if repair_vals:
                    row._backend_write(repair_vals)
                    fixed += 1
                if (
                    download_media
                    and descriptor
                    and descriptor.get("file_id")
                    and not row.attachment_id
                    and not row.attachment_ids
                ):
                    pending_downloads.append((row, descriptor, kind))
                continue
            body = connection._compose_message_body(item, kind)
            sender = item.get("from") if isinstance(item.get("from"), dict) else {}
            sender_chat = item.get("sender_chat") if isinstance(item.get("sender_chat"), dict) else {}
            sender_name = " ".join(
                part for part in (sender.get("first_name"), sender.get("last_name")) if part
            ).strip() or (sender_chat.get("title") or "")
            is_group_or_channel = self.chat_type in ("group", "supergroup", "channel")
            partner = False if is_group_or_channel else self.partner_id
            values = {
                "connection_id": connection.id,
                "chat_session_id": self.id,
                "direction": direction,
                "state": "sent",
                "chat_id": self.chat_id,
                "partner_id": partner.id if partner else False,
                "sender_name": sender_name,
                "sender_username": sender.get("username") or "",
                "body": body,
                "message_kind": kind,
                "uniom_message_id": message_key,
                "is_read": True,
                "date_sent": _datetime_from_timestamp(item.get("date"))
                or fields.Datetime.now(),
                "company_id": company.id,
                "record_res_model": "res.partner" if partner else False,
                "record_res_id": partner.id if partner else False,
                "record_name": partner.name if partner else False,
            }
            connection._populate_interactive_values(values, item, kind)
            if descriptor:
                values.update(
                    {
                        "media_file_id": descriptor.get("file_id") or False,
                        "media_file_name": (descriptor.get("name") or "")[:255] or False,
                        "media_file_size": int(descriptor.get("file_size") or 0),
                        "media_mime_type": descriptor.get("mimetype") or False,
                        "media_width": int(descriptor.get("width") or 0),
                        "media_height": int(descriptor.get("height") or 0),
                        "media_duration": int(descriptor.get("duration") or 0),
                        "media_download_state": "pending" if descriptor.get("file_id") else "none",
                    }
                )
                if descriptor.get("inline_thumbnail"):
                    values["media_thumbnail"] = descriptor["inline_thumbnail"]
            entities = item.get("entities") or item.get("caption_entities")
            if entities:
                values["entities_json"] = json.dumps(
                    entities, ensure_ascii=False, default=str
                )[:16000]
            fwd_name = connection._extract_forward_from_name(item)
            if fwd_name:
                values["forward_from_name"] = fwd_name
            if isinstance(item.get("views"), int):
                values["views_count"] = item["views"]
            reply = item.get("reply_to_message")
            reply_id = item.get("reply_to_message_id")
            if reply_id is None and isinstance(reply, dict):
                reply_id = reply.get("message_id")
            if reply_id is not None:
                values["reply_to_uniom_id"] = str(reply_id)
                if isinstance(reply, dict):
                    values["reply_to_preview"] = (
                        reply.get("text") or reply.get("caption") or ""
                    )[:140]
                    author = reply.get("from") if isinstance(reply.get("from"), dict) else {}
                    values["reply_to_author"] = author.get("first_name") or ""
                    values["reply_to_direction"] = connection._direction_for_sender(reply)
            # uniom_backfill tells create() the whole page is historical and
            # must not repopulate the unread badge
            message_record = self.env["uniom.message"].with_context(
                uniom_backfill=True
            ).create(values)
            if download_media and descriptor and descriptor.get("file_id"):
                pending_downloads.append((message_record, descriptor, kind))
            existing.add(message_key)
            loaded += 1

        if direction_fixed:
            self._recompute_last_message()

        # In production requests (never inside Odoo's test transaction),
        # commit the fast message/direction/metadata rows BEFORE streaming
        # media so slow/failing files or concurrent presence/pinned writes
        # can never roll back imported history or corrected directions.
        if pending_downloads and not tools.config["test_enable"]:
            self.env.cr.commit()

        # Download media newest-first within a bounded interactive budget so
        # one slow or huge video never blocks/timeouts the entire thread load.
        # Anything skipped keeps its media_file_id and stays "pending" for
        # instant on-demand download in the UI.
        if pending_downloads:
            deadline = time.monotonic() + 7.0
            for row, descriptor, item_kind in reversed(pending_downloads):
                if time.monotonic() >= deadline:
                    break
                declared_size = int(descriptor.get("file_size") or 0)
                if not self._should_auto_download_media(item_kind, declared_size, auto_download):
                    thumb_fid = descriptor.get("thumbnail_file_id")
                    if thumb_fid and not row.media_thumbnail:
                        remaining_t = max(1.5, min(deadline - time.monotonic(), 3.0))
                        thumb_uri = connection._download_thumbnail_data_uri(
                            thumb_fid, timeout=(2.5, remaining_t)
                        )
                        if thumb_uri:
                            row._backend_write({"media_thumbnail": thumb_uri})
                    continue
                remaining = max(2.0, deadline - time.monotonic())
                try:
                    connection._download_inbound_media(
                        row, descriptor, timeout=(4, min(remaining, 6.0))
                    )
                except Exception as err:  # noqa: BLE001 - history media is best effort
                    friendly = (
                        connection._friendly_gateway_error(err)
                        if isinstance(err, UniomAPIError)
                        else str(err)
                    )
                    row._backend_write(
                        {
                            "media_download_state": "failed",
                            "media_download_error": friendly[:255],
                        }
                    )
                    _logger.warning(
                        "Uniom: could not download history media for %s",
                        row.id,
                        exc_info=True,
                    )

        result = {"loaded": loaded, "fixed": fixed}
        if before_uniom_id and raw_count == 0:
            result["exhausted"] = True
        elif before_uniom_id and loaded == 0 and raw_count < page_size:
            result["exhausted"] = True
        return result

    def action_load_history_button(self):
        """Form-view wrapper: same backfill, UI-safe return value."""
        self.ensure_one()
        result = self.action_load_history()
        return {
            "type": "ir.actions.client",
            "tag": "display_notification",
            "params": {
                "title": _("Uniom"),
                "message": _("%s message(s) loaded.", result.get("loaded", 0)),
                "type": "success",
                "sticky": False,
            },
        }

    def action_send_chat_action(self, action="typing"):
        """Broadcast a typing/uploading hint; never raises to the client."""
        self.ensure_one()
        try:
            self.connection_id.sudo()._call(
                "sendChatAction",
                {"chat_id": self.chat_id, "action": action or "typing"},
            )
            return True
        except Exception:  # noqa: BLE001 - purely cosmetic
            return False
