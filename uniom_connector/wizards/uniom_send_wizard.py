# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""One-click "Send via Uniom" composer, reachable from partners, sale
orders, invoices and deliveries."""

from odoo import _, api, fields, models
from odoo.exceptions import UserError

from ..models.uniom_tools import REPORT_BY_MODEL, canonicalize_chat_id


class UniomSendWizard(models.TransientModel):
    _name = "uniom.send.wizard"
    _description = "Send via Uniom"

    active_model = fields.Char(default=lambda self: self.env.context.get("default_active_model"))
    active_id = fields.Integer(default=lambda self: self.env.context.get("default_active_id"))
    connection_id = fields.Many2one(
        "uniom.connection",
        required=True,
        default=lambda self: self.env["uniom.connection"]._get_default_connection(),
        domain="[('active', '=', True)]",
    )
    template_id = fields.Many2one(
        "uniom.template",
        string="Template",
        domain="[('model', '=', active_model), ('active', '=', True), '|', "
        "('allowed_user_ids', '=', False), ('allowed_user_ids', 'in', [uid])]",
        help="Pick a template to fill the message; you can still edit it.",
    )
    attachment_ids = fields.Many2many(
        "ir.attachment",
        "uniom_send_wizard_attachment_rel",
        "wizard_id",
        "attachment_id",
        string="Attachments",
        help="Files sent with the message (images go out as photos, other "
        "files as documents).",
    )
    body = fields.Text(required=True)
    attach_document = fields.Boolean(
        string="Attach PDF",
        help="Send the document's standard PDF report with the message.",
        compute="_compute_attach_document",
        store=True,
        readonly=False,
    )
    recipient_ids = fields.One2many("uniom.send.recipient", "wizard_id", string="Recipients")

    # ------------------------------------------------------------------
    # Defaults
    # ------------------------------------------------------------------
    @api.depends("active_model")
    def _compute_attach_document(self):
        for wizard in self:
            wizard.attach_document = wizard.active_model in REPORT_BY_MODEL

    def _message_lang(self, record):
        """Customer language first, then the operator's, never a silent English.

        The reported bug: a Persian database with a contact whose lang was
        unset rendered the English template. Falls back through partner →
        user → company → any active language before en_US.
        """
        self.ensure_one()
        partner = (
            record.partner_id
            if "partner_id" in record._fields
            else (record if record._name == "res.partner" else False)
        )
        candidates = [
            partner.lang if partner else False,
            self.env.user.lang,
            self.env.company.partner_id.lang,
        ]
        for code in candidates:
            if code:
                return code
        active = self.env["res.lang"].search([("active", "=", True)], limit=1)
        return active.code or "en_US"

    @api.onchange("template_id")
    def _onchange_template(self):
        if not self.template_id:
            return
        record = (
            self.env[self.active_model].browse(self.active_id).exists()
            if (self.active_model and self.active_id)
            else self.env["res.partner"]
        )
        if record:
            rendered = self.template_id._render_for(record)
            body = (rendered or {}).get(record.id)
            if body:
                self.body = body
        if self.template_id.model in REPORT_BY_MODEL:
            self.attach_document = True

    def _default_template(self, record):
        """Keep existing user choices ahead of the event-specific defaults."""
        lang = self._message_lang(record)
        templates = self.env["uniom.template"]
        domain = [
            ("model", "=", record._name),
            ("active", "=", True),
            "|",
            ("allowed_user_ids", "=", False),
            ("allowed_user_ids", "in", self.env.user.ids),
        ]
        custom = domain + [("preset_key", "=", False)]
        template = templates.search(custom + [("lang_id.code", "=", lang)], limit=1)
        if not template:
            template = templates.search(custom, limit=1)
        if template:
            return template

        # A quotation and a confirmed order share the same Odoo model.
        # Never suggest a confirmation for a draft or an unposted invoice.
        key = False
        if record._name == "sale.order":
            if record.state in ("draft", "sent"):
                key = "quotation_sent"
            elif record.state == "sale":
                key = "sale_order_confirmed"
        elif record._name == "account.move":
            if record.state == "posted" and record.move_type in ("out_invoice", "out_refund"):
                key = "invoice_posted"
        elif record._name == "stock.picking" and record.state == "done":
            key = "picking_done"
        elif record._name == "res.partner":
            key = "conversation_reviver"
        if not key:
            return templates
        variants = templates.search(domain + [("preset_key", "=", key)])
        language = lang.split("_")[0]
        return (
            variants.filtered(lambda t: t.lang_id and t.lang_id.code.split("_")[0] == language)[:1]
            or variants.filtered(lambda t: t.lang_id.code == "en_US")[:1]
        )

    @api.onchange("active_model", "active_id")
    def _onchange_record(self):
        if not (self.active_model and self.active_id):
            return
        record = self.env[self.active_model].browse(self.active_id).exists()
        if not record:
            return
        if not self.body:
            template = self._default_template(record)
            self.template_id = template
            self.body = (
                template._render_for(record).get(record.id)
                if template
                else _("Hello, here is an update about %s.", record.display_name)
            )
        if "partner_id" in record._fields and record.partner_id:
            partners = record.partner_id
        elif record._name == "res.partner":
            partners = record
        else:
            partners = self.env["res.partner"]
        if partners and not self.recipient_ids:
            self.recipient_ids = [
                (0, 0, {"partner_id": partner.id, "chat_id": partner._uniom_default_chat_id() or ""})
                for partner in partners
            ]

    # ------------------------------------------------------------------
    # Send
    # ------------------------------------------------------------------
    def action_send(self):
        self.ensure_one()
        messages = self.env["uniom.message"]
        if self.active_model and self.active_id:
            model = self.env.get(self.active_model)
            record = model.browse(self.active_id).exists() if model is not None else self.env["res.partner"]
        else:
            record = self.env["res.partner"]
        if not self.recipient_ids:
            raise UserError(_("Add at least one recipient before sending."))
        # validate every destination BEFORE creating rows: a typo must not
        # leave half the recipients queued (a retry would duplicate them)
        resolved = []
        for recipient in self.recipient_ids:
            chat_id = canonicalize_chat_id(recipient.chat_id)
            if not chat_id:
                raise UserError(
                    _("Invalid destination '%s'. Use +989123456789, @channel or a numeric id.", recipient.chat_id)
                )
            resolved.append((recipient, chat_id))
        # the sender must be able to read what they attach and the document
        if record:
            record.check_access("read")
        for attachment in self.attachment_ids:
            attachment.check_access("read")
        if self.attach_document and record and REPORT_BY_MODEL.get(self.active_model):
            record.check_access("read")
        files = self.attachment_ids
        record_company = (
            record.company_id
            if record and "company_id" in record._fields and record.company_id
            else self.env.company
        )
        reply_markup_json = (
            self.template_id._build_reply_markup(record if record else None)
            if self.template_id
            else False
        )
        effective_report_ref = (
            (self.attach_document and REPORT_BY_MODEL.get(self.active_model))
            or (self.template_id._get_report_ref() if self.template_id else False)
            or False
        )
        for recipient, chat_id in resolved:
            message = self.env["uniom.message"].create(
                {
                    "connection_id": self.connection_id.id,
                    "direction": "out",
                    "state": "outgoing",
                    "chat_id": chat_id,
                    "partner_id": recipient.partner_id.id,
                    "template_id": self.template_id.id or False,
                    "body": self.body,
                    "report_ref": effective_report_ref,
                    "reply_markup_json": reply_markup_json or False,
                    "record_res_model": self.active_model or False,
                    "record_res_id": self.active_id or False,
                    "record_name": record.display_name if record else False,
                    "company_id": record_company.id,
                }
            )
            messages |= message
            if files:
                # re-bind copies to this message: the dispatch gate only
                # reads attachments owned by (and bound to) the message
                primary = files[0].copy(
                    {"res_model": message._name, "res_id": message.id}
                )
                message._backend_write({"attachment_id": primary.id})
                message._approve(self.env.user)
                for extra in files[1:]:
                    follow_up = message.copy(
                        {
                            "body": "",
                            "report_ref": False,
                            "attachment_id": False,
                            "uniom_message_id": False,
                            "uniom_update_id": False,
                        }
                    )
                    bound = extra.copy(
                        {"res_model": follow_up._name, "res_id": follow_up.id}
                    )
                    follow_up._backend_write({"attachment_id": bound.id})
                    follow_up._approve(self.env.user)
                    messages |= follow_up
            elif self.template_id and self.template_id.header_attachment_id:
                header_att = self.template_id._create_header_attachment(message)
                if header_att:
                    message._backend_write({"attachment_id": header_att.id})
                    message._approve(self.env.user)
        messages._send_message()
        sent = len(messages.filtered(lambda m: m.state == "sent"))
        failed = len(messages) - sent
        notification = _("%s message(s) sent.") % sent
        if failed:
            notification += _(" %s failed and were queued or marked failed (see the log).") % failed
        return {
            "type": "ir.actions.client",
            "tag": "display_notification",
            "params": {"title": _("Uniom"), "message": notification, "type": "info"},
        }


class UniomSendRecipient(models.TransientModel):
    _name = "uniom.send.recipient"
    _description = "Uniom Send Wizard Recipient"

    wizard_id = fields.Many2one("uniom.send.wizard", required=True, ondelete="cascade")
    partner_id = fields.Many2one("res.partner")
    chat_id = fields.Char(
        required=True,
        help="Phone number (+989123456789), @channel or numeric chat id.",
    )

    @api.onchange("partner_id")
    def _onchange_partner(self):
        if self.partner_id:
            self.chat_id = self.partner_id._uniom_default_chat_id() or ""
