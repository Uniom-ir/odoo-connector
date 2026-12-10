# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Message templates rendered with the standard mail engine (``{{ object... }}``
placeholders, same syntax as Odoo mail/sms templates)."""

import re

from odoo import _, api, fields, models
from odoo.exceptions import UserError, ValidationError

PLACEHOLDER_RE = re.compile(r"{{\s*([^{}]+?)\s*}}")
NAMED_PLACEHOLDER_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.]*$")


class UniomTemplate(models.Model):
    _name = "uniom.template"
    _inherit = "mail.render.mixin"
    _description = "Uniom Message Template"
    _order = "name"

    name = fields.Char(required=True, translate=True)
    template_name = fields.Char(
        help="Optional API-facing name, kept for parity with the WhatsApp "
        "template editor. Uniom sends template bodies directly.",
    )
    active = fields.Boolean(default=True)
    model_id = fields.Many2one(
        "ir.model",
        string="Applies to",
        required=True,
        default=lambda self: self.env["ir.model"]._get("account.move").id
        if self.env["ir.model"]._get("account.move")
        else False,
        domain=[("transient", "=", False)],
        ondelete="cascade",
        help="Document the template renders against. Set it before mapping any field below.",
    )
    model = fields.Char(related="model_id.model", store=True)
    body = fields.Text(
        required=True,
        translate=False,
        help="Message text with placeholders, e.g.:\n"
        "Hello {{ object.partner_id.name }}, your order {{ object.name }} is confirmed.\n"
        "Uses Odoo's standard inline-template syntax ({{ }}), like mail and SMS templates.",
    )
    variable_ids = fields.One2many(
        "uniom.template.variable",
        "template_id",
        string="Variables",
        copy=True,
        help="Map numbered placeholders ({{1}}, {{2}}, ...) to model fields, "
        "like the WhatsApp template Variables tab.",
    )
    button_ids = fields.One2many(
        "uniom.template.button",
        "template_id",
        string="Buttons",
        copy=True,
        help="Optional buttons kept for parity with the WhatsApp template "
        "editor; the Uniom API currently sends the body text only.",
    )
    lang_id = fields.Many2one(
        "res.lang",
        string="Template Language",
        help="Optional: this template is picked when the customer speaks this "
        "language. Leave empty for the fallback template.",
    )
    company_id = fields.Many2one("res.company", string="Company")

    # ------------------------------------------------------------------
    # Language linking
    # ------------------------------------------------------------------
    @api.model
    def _link_language_templates(self):
        """Attach shipped fa/ar templates to their language records.

        Language records only exist once a language has been activated, so
        the XML data uses code-based searches that stay empty otherwise;
        re-running this after languages appear (install hook, upgrades,
        tests) fixes the links. Idempotent.
        """
        lang_pool = self.env["res.lang"].with_context(active_test=False)
        links = {
            "fa_IR": [
                "template_sale_confirmed_fa",
                "template_invoice_posted_fa",
                "template_picking_done_fa",
                "template_payment_received_fa",
                "template_price_changed_fa",
            ],
            "ar_001": [
                "template_sale_confirmed_ar",
                "template_invoice_posted_ar",
                "template_picking_done_ar",
                "template_price_changed_ar",
            ],
        }
        for code, xmlids in links.items():
            lang = lang_pool.search([("code", "=", code)], limit=1)
            if not lang:
                lang = lang_pool.search(
                    [("code", "=like", code.split("_")[0] + "_%")], limit=1
                )
            if not lang:
                continue
            for xmlid in xmlids:
                template = self.env.ref(
                    "uniom_connector." + xmlid, raise_if_not_found=False
                )
                if template and not template.lang_id:
                    template.lang_id = lang
        return True

    # ------------------------------------------------------------------
    # Numbered / named placeholders ({{1}}, {{name}}, ...)
    # ------------------------------------------------------------------
    @api.model
    def _placeholder_name(self, raw):
        return (raw or "").strip()

    def _body_placeholders(self, body):
        """Return custom placeholders in body order, excluding Odoo's standard
        ``{{ object.field }}`` expressions (those render through the mixin)."""
        names = []
        for match in PLACEHOLDER_RE.finditer(body or ""):
            name = self._placeholder_name(match.group(1))
            if not name or name in names:
                continue
            if name.startswith("object.") or name == "object":
                continue
            if not (name.isdigit() or NAMED_PLACEHOLDER_RE.match(name)):
                continue
            names.append(name)
        return names

    def _sync_body_placeholders(self):
        """Create mapping rows for every numbered/named placeholder so the
        Variables tab is populated and Odoo's inline engine never receives a
        raw ``{{1}}``/``{{name}}`` it cannot evaluate."""
        Variable = self.env["uniom.template.variable"]
        for template in self:
            names = template._body_placeholders(template.body)
            if not names:
                continue
            existing = {
                self._placeholder_name(
                    (variable.placeholder or "").strip().strip("{}")
                )
                for variable in template.variable_ids
            }
            sequence = len(template.variable_ids) * 10 + 10
            for name in names:
                if name in existing:
                    continue
                field_path = name
                if template.model_id:
                    model = template.env[template.model_id.model]
                    path = name[len("object."):] if name.startswith("object.") else name
                    parts = [part for part in path.split(".") if part]
                    valid = bool(parts)
                    current = model
                    for part in parts:
                        if current is None or part not in current._fields:
                            valid = False
                            break
                        comodel = getattr(current._fields[part], "comodel_name", None)
                        current = template.env[comodel] if comodel else None
                    if not valid:
                        field_path = False
                Variable.create(
                    {
                        "template_id": template.id,
                        "sequence": sequence,
                        "placeholder": "{{%s}}" % name,
                        "field_path": field_path,
                    }
                )
                existing.add(name)
                sequence += 10
        return True

    @api.onchange("body")
    def _onchange_body_placeholders(self):
        # the form gets the numbered/named rows immediately, before save
        preview = self.new({"body": self.body})
        names = preview._body_placeholders(self.body)
        existing = {
            self._placeholder_name((v.placeholder or "").strip().strip("{}"))
            for v in self.variable_ids
        }
        for name in names:
            if name in existing:
                continue
            self.variable_ids |= self.variable_ids.new(
                {
                    "placeholder": "{{%s}}" % name,
                    "sequence": (len(self.variable_ids) + 1) * 10,
                }
            )
            existing.add(name)

    @api.model_create_multi
    def create(self, vals_list):
        templates = super().create(vals_list)
        templates._sync_body_placeholders()
        return templates

    def write(self, vals):
        result = super().write(vals)
        if "body" in vals:
            self._sync_body_placeholders()
        return result

    # ------------------------------------------------------------------
    # Rendering
    # ------------------------------------------------------------------
    def _render_for(self, records, use_demo=False):
        """Render the template body for *records* and return
        ``{record_id: text}``."""
        self.ensure_one()
        if records._name != self.model:
            raise UserError(
                _(
                    "Template '%(template)s' applies to %(model)s but got a %(other)s record.",
                    template=self.name,
                    model=self.model,
                    other=records._name,
                )
            )
        body = self.body or ""
        if "{{" in body and (self.variable_ids or self._body_placeholders(body)):
            # numbered variables resolve per record; expanding the whole
            # recordset at once would fill every row with the first one's
            rendered = {}
            for record in records:
                expanded = self._expand_variables(record, body, use_demo=use_demo)
                rendered.update(
                    self._render_template(
                        expanded,
                        self.model,
                        [record.id],
                        engine="inline_template",
                    )
                )
            return rendered
        rendered = self._render_template(
            body,
            self.model,
            records.ids,
            engine="inline_template",
        )
        return rendered

    def _expand_variables(self, records, body, use_demo=False):
        """Replace ``{{1}}``..``{{N}}`` with the mapped field values.

        Safe by construction: every path segment must be a real, non-private
        field of this template's model and is read through the ORM as the
        acting user (no eval, no getattr traversal of private attributes).
        """
        self.ensure_one()
        for variable in self.variable_ids.sorted("sequence"):
            raw = (variable.placeholder or "").strip().strip("{}").strip()
            if not raw:
                raw = str(variable.sequence or "")
            resolved = self._variable_value(
                records,
                variable.field_path,
                variable.demo_value,
                use_demo=use_demo,
            )
            # allow {{1}}, {{ 1 }}, {{name}}, {{ name }} and a bare name
            body = re.sub(
                r"{{\s*%s\s*}}" % re.escape(raw),
                lambda _match, value=resolved or "": value,
                body,
            )
        # never hand a raw {{1}}/{{name}} to the inline engine; unmapped
        # placeholders resolve to an empty string instead of a traceback
        for name in self._body_placeholders(body):
            body = re.sub(r"{{\s*%s\s*}}" % re.escape(name), "", body)
        return body

    @api.constrains("model_id", "variable_ids")
    def _check_variable_paths(self):
        """Fail at save time when a mapped path is not on the model."""
        for template in self:
            if not template.model_id:
                continue
            model = template.env[template.model_id.model]
            for variable in template.variable_ids:
                path = (variable.field_path or "").strip()
                if path.startswith("object."):
                    path = path[len("object."):]
                if not path:
                    continue
                current = model
                for part in path.split("."):
                    part = part.strip()
                    if current is None or not part or part.startswith("_") or part not in current._fields:
                        raise ValidationError(
                            _(
                                "Variable path '%(path)s' is not a field of %(model)s.",
                                path=variable.field_path,
                                model=template.model_id.model,
                            )
                        )
                    comodel = getattr(current._fields[part], "comodel_name", None)
                    current = template.env[comodel] if comodel else None
                    if current is None:
                        break
        return True

    def _variable_value(self, records, field_path, demo_value=False, use_demo=False):
        """Resolve one dotted field path on the first record, safely."""
        record = records[:1]
        fallback = (demo_value or "") if use_demo else ""
        if not field_path:
            return fallback
        value = record
        path = (field_path or "").strip()
        # accept the same "object." prefix used in the body syntax
        if path == "object":
            return value.display_name or ""
        if path.startswith("object."):
            path = path[len("object."):]
        for part in path.split("."):
            part = part.strip()
            if not part or part.startswith("_") or part not in value._fields:
                raise UserError(
                    _(
                        "Variable path '%(path)s' is not a readable field of %(model)s.",
                        path=field_path,
                        model=self.model,
                    )
                )
            value = value[part]
            if hasattr(value, "_name"):
                value = value[:1]
                if not value:
                    return fallback
                value.check_access("read")
            elif not value:
                return fallback
        if hasattr(value, "display_name"):
            try:
                return value.display_name or ""
            except Exception:  # noqa: BLE001 - unreadable related record
                return fallback
        if isinstance(value, bool):
            return _("yes") if value else _("no")
        return str(value)

    def action_preview(self):
        self.ensure_one()
        records = self.env[self.model].search([], limit=1)
        if not records:
            raise UserError(_("Create at least one record of %s first.", self.model_id.name))
        return {
            "type": "ir.actions.client",
            "tag": "display_notification",
            "params": {
                "title": _("Uniom template preview"),
                "message": self._render_for(records, use_demo=True)[records.id][:350],
                "sticky": True,
            },
        }


class UniomTemplateVariable(models.Model):
    _name = "uniom.template.variable"
    _description = "Uniom Template Variable"
    _order = "template_id, sequence, id"

    template_id = fields.Many2one("uniom.template", required=True, ondelete="cascade")
    sequence = fields.Integer(default=10)
    placeholder = fields.Char(
        required=True,
        default="{{1}}",
        help="Placeholder as written in the body, e.g. {{1}}.",
    )
    field_path = fields.Char(
        help="Dotted field path on the template's model, e.g. "
        "partner_id.name or amount_total.",
    )
    demo_value = fields.Char(
        help="Sample value used in the preview when the record is empty.",
    )
