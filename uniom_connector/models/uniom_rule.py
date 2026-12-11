# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Event-driven automation: rules listen to business events (order confirmed,
invoice posted, ...) and send the linked template to the customer phone
and/or manual destinations (channels, groups).

Business hooks stay one-liners (see sale.order / account.move / ...): they
only call :meth:`_apply_trigger`, and this engine guarantees that no
messaging problem can ever break the business flow.
"""

import logging

from odoo import _, api, fields, models
from odoo.exceptions import UserError
from odoo.tools.safe_eval import safe_eval

from .uniom_tools import canonicalize_chat_id, parse_manual_chat_ids

_logger = logging.getLogger(__name__)

# trigger -> (model, partner field, default report to attach, editable)
TRIGGER_MODELS = {
    "quotation_sent": ("sale.order", "partner_id", False, False),
    "sale_order_confirmed": ("sale.order", "partner_id", "sale.action_report_saleorder", True),
    "invoice_posted": ("account.move", "partner_id", "account.account_invoices", True),
    "payment_received": ("account.payment", "partner_id", "account.action_report_payment_receipt", False),
    "picking_done": ("stock.picking", "partner_id", False, True),
    "product_created": ("product.template", False, False, False),
    "product_price_changed": ("product.template", False, False, False),
}


def _trigger_selection(self):
    return [
        ("quotation_sent", _("Quotation Sent")),
        ("sale_order_confirmed", _("Sale Order Confirmed")),
        ("invoice_posted", _("Invoice Posted")),
        ("payment_received", _("Payment Received")),
        ("picking_done", _("Delivery Done")),
        ("product_created", _("Product Published")),
        ("product_price_changed", _("Product Price Changed")),
    ]


class UniomRule(models.Model):
    _name = "uniom.rule"
    _description = "Uniom Automation Rule"
    _order = "sequence, id"

    name = fields.Char(required=True, translate=True)
    active = fields.Boolean(default=False, help="Rules are inactive until you enable them. Nothing sends automatically on a fresh install.")
    sequence = fields.Integer(default=10)
    company_id = fields.Many2one(
        "res.company",
        string="Company",
        index=True,
        help="Leave empty to apply in every company.",
    )
    connection_id = fields.Many2one(
        "uniom.connection",
        string="Connection",
        help="Optional: use a specific Uniom connection (messenger). "
        "Empty = first active connection of the company.",
    )
    trigger = fields.Selection(
        selection=_trigger_selection, required=True, index=True
    )
    trigger_model = fields.Char(compute="_compute_trigger_model", store=True)
    domain = fields.Char(
        string="Apply on",
        default="[]",
        help="Optional Odoo domain restricting which records trigger this rule, "
        "e.g. [('amount_total', '>', 1000000)]",
    )
    partner_field = fields.Char(
        compute="_compute_partner_field",
        store=True,
        readonly=False,
        help="Relational field holding the customer to notify "
        "(partner_id for orders and invoices).",
    )
    template_id = fields.Many2one(
        "uniom.template",
        string="Fallback Template",
        domain="[('model_id.model', '=', trigger_model)]",
        help="Required before the rule can send: pick a template when you are "
        "ready. Rules ship without a template.",
    )
    template_ids = fields.Many2many(
        "uniom.template",
        "uniom_rule_template_rel",
        "rule_id",
        "template_id",
        string="Translated Templates",
        domain="[('model_id.model', '=', trigger_model)]",
        help="Optional per-language templates: picked when they match the "
        "customer's language, otherwise the fallback template is used.",
    )
    manual_chat_ids = fields.Text(
        string="Also Send To",
        help="Extra destinations, one per line: @channel, +989123456789, "
        "09123456789 or numeric chat id. Useful to keep your own channel "
        "informed about new orders.",
    )
    include_document = fields.Boolean(
        string="Attach PDF Report",
        help="Send the record's standard PDF report as a document with the message.",
    )
    report_ref = fields.Char(
        help="Technical reference of the QWeb report to attach "
        "(auto-filled from the event, editable).",
    )
    edit_previous = fields.Boolean(
        string="Edit Previous Message",
        help="Instead of sending a new message, edit the one this rule sent "
        "earlier for the same record (ideal for price updates in a channel).",
    )
    send_immediately = fields.Boolean(
        string="Send Immediately",
        default=False,
        help="Deliver right away when the event fires instead of waiting for "
        "the outgoing queue cron. For invoice and payment posting events, "
        "automatic sends only fire when this option is enabled.",
    )
    master_automation_enabled = fields.Boolean(
        compute="_compute_rule_warnings",
        string="Master Automation Enabled",
    )
    is_uniom_manager = fields.Boolean(
        compute="_compute_rule_warnings",
        string="Is Uniom Manager",
    )

    def _compute_rule_warnings(self):
        master_on = (
            self.env["ir.config_parameter"]
            .sudo()
            .get_bool("uniom_connector.enabled", False)
        )
        is_mgr = self.env.user.has_group("uniom_connector.group_uniom_manager")
        for rule in self:
            rule.master_automation_enabled = master_on
            rule.is_uniom_manager = is_mgr

    def action_enable_master_switch(self):
        """One-click manager shortcut to enable automated sending globally."""
        if not self.env.user.has_group("uniom_connector.group_uniom_manager"):
            raise UserError(_("Only Uniom managers can enable automated sending."))
        self.env["ir.config_parameter"].sudo().set_bool("uniom_connector.enabled", True)
        return {
            "type": "ir.actions.client",
            "tag": "display_notification",
            "params": {
                "title": _("Uniom"),
                "message": _("Automated sending is now enabled."),
                "type": "success",
                "sticky": False,
                "next": {"type": "ir.actions.client", "tag": "soft_reload"},
            },
        }

    # ------------------------------------------------------------------
    # Computed plumbing
    # ------------------------------------------------------------------
    @api.depends("trigger")
    def _compute_trigger_model(self):
        for rule in self:
            rule.trigger_model = TRIGGER_MODELS.get(rule.trigger, ("",))[0]

    @api.depends("trigger")
    def _compute_partner_field(self):
        for rule in self:
            rule.partner_field = TRIGGER_MODELS.get(rule.trigger, ("", False))[1] or False

    @api.onchange("trigger")
    def _onchange_trigger(self):
        if self.trigger:
            _model, _partner, report, _editable = TRIGGER_MODELS[self.trigger]
            self.report_ref = report
            self.include_document = False
            self.edit_previous = self.trigger == "product_price_changed"

    # ------------------------------------------------------------------
    # Entry point used by business hooks
    # ------------------------------------------------------------------
    @api.model
    def _apply_trigger(self, trigger, records, just_posted=False):
        """Fire all active rules for *trigger* on *records*.

        Never raises into the caller: a messaging failure must not block an
        order confirmation or an invoice posting.
        """
        enabled = (
            self.env["ir.config_parameter"].sudo().get_bool("uniom_connector.enabled", False)
        )
        if not enabled or not records:
            return False
        try:
            rules = self.sudo().search([("trigger", "=", trigger), ("active", "=", True)])
            for rule in rules:
                rule._process(records, just_posted=just_posted)
        except Exception:  # noqa: BLE001 - deliberate business-flow guard
            _logger.exception("Uniom: applying trigger %s failed", trigger)
        return True

    def _process(self, records, just_posted=False):
        self.ensure_one()
        model_name = TRIGGER_MODELS[self.trigger][0]
        records = records.filtered(lambda r: r._name == model_name)
        if not records:
            return False
        records = self._filter_domain(records)
        records = self._filter_company(records)
        if not records:
            return False
        # a batch can span companies: resolve (and validate) the connection
        # per record so one company's key never sends another's message
        processed = False
        for company, company_records in self._group_records_by_company(records):
            connection = self.connection_id or self.env[
                "uniom.connection"
            ]._get_default_connection(company)
            if not connection:
                _logger.warning(
                    "Uniom rule %s skipped %s record(s): no active connection "
                    "for company %s",
                    self.name, len(company_records), company.name or "-",
                )
                continue
            if connection.company_id and company and connection.company_id != company:
                _logger.warning(
                    "Uniom rule %s: connection %s belongs to %s, not %s — skipped",
                    self.name, connection.name, connection.company_id.name, company.name,
                )
                continue
            for record in company_records:
                self._process_record(record, connection, just_posted=just_posted)
                processed = True
        return processed

    def _group_records_by_company(self, records):
        """Split a mixed-company batch into (company, records) pairs."""
        self.ensure_one()
        groups = {}
        for record in records:
            company = record.company_id if "company_id" in record._fields else False
            company = company or self.env.company
            groups.setdefault(company, records.browse())
            groups[company] |= record
        return sorted(groups.items(), key=lambda item: item[0].id)

    def _filter_domain(self, records):
        self.ensure_one()
        if self.domain and self.domain != "[]":
            try:
                domain = safe_eval(self.domain)
            except Exception:
                _logger.exception("Uniom rule %s has an invalid domain: %s", self.name, self.domain)
                return records.browse()
            try:
                return records.filtered_domain(domain)
            except Exception:
                _logger.exception("Uniom rule %s domain failed", self.name)
                return records.browse()
        return records

    def _filter_company(self, records):
        self.ensure_one()
        if not self.company_id:
            return records
        return records.filtered(
            lambda r: not getattr(r, "company_id", None) or r.company_id == self.company_id
        )

    # ------------------------------------------------------------------
    # One record
    # ------------------------------------------------------------------
    def _process_record(self, record, connection, just_posted=False):
        self.ensure_one()
        lang = self._get_lang(record)
        template = self._get_template_for(record, lang)
        if not template:
            _logger.info(
                "Uniom rule %s has no template, skipped", self.name
            )
            return False
        # Invoice/payment rules fire on posting; other edit paths (the
        # send_immediately flag off, a manual re-send) must not auto-fire.
        if self.trigger in ("invoice_posted", "payment_received"):
            if not self.send_immediately:
                return False
            if not just_posted:
                return False
        # One automatic send per rule+record+template+destination. A manual
        # wizard send does not count (it carries no rule_id), and an
        # edit_previous rule is exempt: editing is its whole purpose.
        if not self.edit_previous and self.trigger in (
            "invoice_posted",
            "payment_received",
        ):
            already = self.env["uniom.message"].search_count(
                [
                    ("rule_id", "=", self.id),
                    ("template_id", "=", template.id),
                    ("record_res_model", "=", record._name),
                    ("record_res_id", "=", record.id),
                    ("direction", "=", "out"),
                    ("state", "in", ("sent", "outgoing")),
                ]
            )
            if already:
                _logger.info(
                    "Uniom rule %s skipped %s/%s: already sent for this template",
                    self.name, record._name, record.id,
                )
                return False
        render_record = record.with_context(lang=lang) if lang else record
        rendered = template._render_for(render_record)
        body = rendered.get(record.id)
        if not body:
            _logger.info("Uniom rule %s: empty body for %s, skipped", self.name, record)
            return False

        # one prior message per destination: a rule that fans out to several
        # channels must refresh every channel, not just the newest row
        previous_by_chat = {}
        if self.edit_previous:
            rows = self.env["uniom.message"].search(
                [
                    ("rule_id", "=", self.id),
                    ("record_res_model", "=", record._name),
                    ("record_res_id", "=", record.id),
                    ("state", "=", "sent"),
                    ("direction", "=", "out"),
                ],
                order="id desc",
            )
            for row in rows:
                previous_by_chat.setdefault(row.chat_id, row)

        effective_report_ref = (
            (self.include_document and self.report_ref)
            or template._get_report_ref()
            or False
        )
        reply_markup_json = template._build_reply_markup(record)
        values_base = {
            "connection_id": connection.id,
            "direction": "out",
            "state": "outgoing",
            "rule_id": self.id,
            "template_id": template.id,
            "record_res_model": record._name,
            "record_res_id": record.id,
            "record_name": record.display_name,
            "body": body,
            "report_ref": effective_report_ref,
            "reply_markup_json": reply_markup_json or False,
            "company_id": (getattr(record, "company_id", False) or self.env.company).id,
        }
        messages = self.env["uniom.message"]
        edited = False
        for chat_id, partner in self._resolve_recipients(record):
            previous = previous_by_chat.get(chat_id)
            if previous:
                previous._edit_message(body)
                edited = True
                continue
            msg = self.env["uniom.message"].create(
                dict(values_base, chat_id=chat_id, partner_id=partner.id if partner else False)
            )
            if template.header_attachment_id and not msg.attachment_id:
                header_att = template._create_header_attachment(msg)
                if header_att:
                    msg._backend_write({"attachment_id": header_att.id})
                    msg._approve()
            messages |= msg
        if messages and self.send_immediately:
            messages._send_message()
        return edited or bool(messages)

    def _get_lang(self, record):
        partner = self._get_partner(record)
        return (
            (partner.lang if partner else False)
            or self.env.context.get("lang")
            or self.env.user.lang
        )

    def _get_template_for(self, record, lang=False):
        self.ensure_one()
        lang = lang or self._get_lang(record)
        if lang:
            code = lang.split("_")[0]
            for template in self.template_ids:
                if template.lang_id and template.lang_id.code.startswith(code):
                    return template
        return self.template_id

    def _get_partner(self, record):
        self.ensure_one()
        if self.partner_field:
            partner = getattr(record, self.partner_field, None)
            return partner if partner and partner._name == "res.partner" else None
        return None

    def _resolve_recipients(self, record):
        """Return a list of ``(chat_id, partner)`` tuples for one record."""
        self.ensure_one()
        recipients = []
        seen = set()
        partner = self._get_partner(record)
        if partner and not partner.uniom_opt_out:
            chat_id = partner.uniom_chat_id or canonicalize_chat_id(
                partner.phone
            )
            if chat_id:
                recipients.append((chat_id, partner))
                seen.add(chat_id)
        for chat_id in parse_manual_chat_ids(self.manual_chat_ids):
            if chat_id not in seen:
                recipients.append((chat_id, None))
                seen.add(chat_id)
        if partner and partner.uniom_opt_out:
            # The customer opted out: only manual/channel destinations remain.
            return [r for r in recipients if r[1] is None]
        return recipients

    # ------------------------------------------------------------------
    # UI helpers
    # ------------------------------------------------------------------
    def action_test_rule(self):
        """Preview what this rule would send — never message a customer.

        Testing a live rule used to queue a real send to the newest record,
        which could reach a real customer by accident. The preview renders
        the body for that record and reports the destination instead.
        """
        self.ensure_one()
        model_name = TRIGGER_MODELS[self.trigger][0]
        record = self.env[model_name].search([], limit=1)
        if not record:
            raise UserError(
                _("No record of type %(model)s exists yet to test this rule.", model=model_name)
            )
        template = self.template_id or self._get_template_for(record, self._get_lang(record))
        if not template:
            raise UserError(_("Set a template on this rule first."))
        rendered = template._render_for(record)
        body = (rendered or {}).get(record.id) or ""
        recipients = self._resolve_recipients(record)
        connection = self.connection_id or self.env[
            "uniom.connection"
        ]._get_default_connection(
            record.company_id if "company_id" in record._fields else self.env.company
        )
        lines = [
            _("Rule: %s", self.name),
            _("Record: %s", record.display_name),
            _("Connection: %s", connection.name if connection else _("none available")),
            _("Recipients: %s", ", ".join(chat for chat, _p in recipients) or _("none")),
            _("PDF attached: %s", _("yes") if self.include_document else _("no")),
            "",
            body,
        ]
        return {
            "type": "ir.actions.client",
            "tag": "display_notification",
            "params": {
                "title": _("Preview (nothing was sent)"),
                "message": "\n".join(str(line) for line in lines),
                "type": "info",
                "sticky": True,
            },
        }
