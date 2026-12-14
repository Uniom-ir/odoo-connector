# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Message templates, modelled on the Odoo Enterprise WhatsApp template.

Templates are rendered with Odoo's inline-template engine for the standard
``{{ object.field }}`` syntax, plus a WhatsApp-style layer for the numbered
(``{{1}}``) and named (``{{customer_name}}``) placeholders mapped in the
Variables tab.
"""

import json
import re

from odoo import _, api, fields, models
from odoo.exceptions import UserError, ValidationError
from odoo.tools.urls import urljoin as url_join

from .uniom_tools import REPORT_BY_MODEL

TEMPLATE_VARIABLE_RE = re.compile(r"\{\{([^{}]+)\}\}")
NAMED_VARIABLE_VALUE_RE = re.compile(r"^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$")
POSITIONAL_VARIABLE_VALUE_RE = re.compile(r"^[1-9][0-9]*$")

HEADER_MEDIA_TYPES = ("image", "video", "document")


def _placeholder_name(value):
    """Return the text inside ``{{ ... }}`` (or the bare value)."""
    return (value or "").strip().strip("{}").strip()


def _field_path_parts(field_path):
    path = (field_path or "").strip()
    if path.startswith("object."):
        path = path[len("object."):]
    return [part.strip() for part in path.split(".") if part.strip()]


def _validate_field_path(env, model_name, field_path):
    """Validate a dotted field path without evaluating or traversing Python
    attributes.  Only real, public fields of the template model (and of its
    relational comodels) may be used.
    """
    path = (field_path or "").strip()
    if not path:
        return False
    if path == "object":
        return path
    parts = _field_path_parts(path)
    if not parts:
        raise ValidationError(env._("Field path '%s' is not valid.", field_path))
    try:
        current = env[model_name]
    except KeyError:
        raise ValidationError(
            env._("Unknown model '%s' for field path '%s'.", model_name, field_path)
        ) from None
    for index, part in enumerate(parts):
        if part.startswith("_") or not part.isidentifier():
            raise ValidationError(
                env._(
                    "Field path '%(path)s' contains an invalid segment '%(part)s'.",
                    path=field_path,
                    part=part,
                )
            )
        if part not in current._fields:
            raise ValidationError(
                env._(
                    "Field path '%(path)s' is not a field of %(model)s.",
                    path=field_path,
                    model=current._description or current._name,
                )
            )
        field = current._fields[part]
        comodel = getattr(field, "comodel_name", None)
        if comodel:
            try:
                current = env[comodel]
            except KeyError:
                raise ValidationError(
                    env._(
                        "Field path '%(path)s' leads to unknown model '%(model)s'.",
                        path=field_path,
                        model=comodel,
                    )
                ) from None
        elif index < len(parts) - 1:
            raise ValidationError(
                env._(
                    "Field path '%(path)s' cannot traverse the non-relational "
                    "field '%(part)s'.",
                    path=field_path,
                    part=part,
                )
            )
    return path


def _read_field_path(record, field_path):
    """Read a validated dotted path on ``record`` through the ORM.

    Returns the display name for relational values and a string for scalar
    values.  Never uses ``getattr`` on the record, so private attributes such
    as ``__class__`` cannot be reached.
    """
    path = (field_path or "").strip()
    if path == "object":
        return record.display_name or ""
    parts = _field_path_parts(path)
    if not parts:
        return ""
    value = record
    for part in parts:
        if not hasattr(value, "_fields") or part.startswith("_") or part not in value._fields:
            raise UserError(
                record.env._(
                    "Variable path '%(path)s' is not a readable field of %(model)s.",
                    path=field_path,
                    model=record._name,
                )
            )
        value = value[part]
        if hasattr(value, "_name"):
            value = value[:1]
            if not value:
                return ""
            value.check_access("read")
    if hasattr(value, "_name"):
        return value.display_name or ""
    if value is None or value is False:
        return ""
    if isinstance(value, bool):
        return record.env._("yes")
    return str(value)


class UniomTemplate(models.Model):
    _name = "uniom.template"
    _inherit = "mail.render.mixin"
    _description = "Uniom Message Template"
    _order = "sequence asc, write_date desc, id"

    name = fields.Char(required=True, translate=True)
    # Stable across renames; copies are user templates, not additional defaults.
    preset_key = fields.Char(readonly=True, copy=False)
    template_name = fields.Char(
        help="Optional API-facing name, kept for parity with the WhatsApp "
        "template editor. Uniom sends template bodies directly.",
    )
    sequence = fields.Integer(default=0, required=True)
    active = fields.Boolean(default=True)

    connection_id = fields.Many2one(
        "uniom.connection",
        string="Account",
        domain="[('company_id', 'in', [False, company_id])]",
        ondelete="set null",
        help="Optional: restrict this template to one Uniom account. "
        "Leave empty to allow every account of the company.",
    )
    model_id = fields.Many2one(
        "ir.model",
        string="Applies to",
        required=True,
        default=lambda self: self.env["ir.model"]._get("account.move").id
        if self.env["ir.model"]._get("account.move")
        else False,
        domain=[("transient", "=", False)],
        ondelete="cascade",
        help="Document the template renders against. Variables can map to "
        "its fields; set it before mapping any field below.",
    )
    model = fields.Char(
        related="model_id.model",
        string="Related Document Model",
        store=True,
        precompute=True,
        readonly=True,
    )
    lang_id = fields.Many2one(
        "res.lang",
        string="Template Language",
        help="Optional: this template is picked when the customer speaks this "
        "language. Leave empty for the fallback template.",
    )
    company_id = fields.Many2one("res.company", string="Company")
    use_default_recipient = fields.Boolean(
        string="Default Recipient",
        default=True,
        help="Send to the default recipient linked to the record (e.g. the "
        "partner). Disable it to enter the phone field path manually.",
    )
    phone_field = fields.Char(
        string="Phone Field",
        compute="_compute_phone_field",
        readonly=False,
        store=True,
        precompute=True,
        help="Field path used to find the destination phone number.",
    )
    template_type = fields.Selection(
        [
            ("authentication", "Authentication"),
            ("marketing", "Marketing"),
            ("utility", "Utility"),
        ],
        string="Category",
        default="marketing",
        required=True,
        help="Authentication - one-time passwords and login codes.\n"
        "Marketing - promotions and general information.\n"
        "Utility - messages about a specific transaction, account, order or "
        "customer request.",
    )
    status = fields.Selection(
        [
            ("draft", "Draft"),
            ("pending", "Pending"),
            ("approved", "Approved"),
            ("paused", "Paused"),
            ("disabled", "Disabled"),
            ("rejected", "Rejected"),
        ],
        string="Status",
        default="draft",
        required=True,
        copy=False,
        help="Local workflow status. Uniom does not submit templates to Meta; "
        "use this field to track your team's review.",
    )
    quality = fields.Selection(
        [("none", "None"), ("red", "Red"), ("yellow", "Yellow"), ("green", "Green")],
        string="Quality",
        default="none",
        copy=False,
        help="Local quality marker. Uniom does not sync Meta quality ratings.",
    )
    allowed_user_ids = fields.Many2many(
        "res.users",
        string="Users",
        domain=[("share", "=", False)],
        help="Users allowed to pick this template. Leave empty to allow every "
        "Uniom user.",
    )

    header_type = fields.Selection(
        [
            ("none", "None"),
            ("text", "Text"),
            ("image", "Image"),
            ("video", "Video"),
            ("document", "Document"),
            ("location", "Location"),
        ],
        string="Header Type",
        default="none",
        required=True,
    )
    header_text = fields.Char(
        string="Template Header Text",
        translate=False,
        help="Bold heading shown above the body. Text headers accept at most "
        "one placeholder.",
    )
    header_attachment_id = fields.Binary(
        string="Template Static Header",
        attachment=True,
        help="Static image, video or document attached automatically when sending with this template.",
    )
    report_id = fields.Many2one(
        "ir.actions.report",
        string="Report",
        compute="_compute_report_id",
        readonly=False,
        store=True,
        domain="[('model', '=', model)]",
        help="PDF report rendered for document headers when no static file is "
        "uploaded.",
    )
    body = fields.Text(
        required=True,
        translate=False,
        help="Message text with placeholders, e.g.:\n"
        "Hello {{1}}, your order {{2}} is confirmed.\n"
        "Numbered ({{1}}), named ({{customer_name}}) and Odoo expressions "
        "({{ object.name }}) are supported.",
    )
    footer_text = fields.Char(
        string="Footer Message",
        translate=False,
        help="Optional small print below the body.",
    )
    variable_type = fields.Selection(
        [
            ("positional", "Number"),
            ("named", "Name"),
        ],
        string="Variable Type",
        default="positional",
        required=True,
        help="Numbered placeholders: {{1}}, {{2}}, ...\n"
        "Named placeholders: {{customer_name}}, {{order_id}}, ...",
    )
    variable_ids = fields.One2many(
        "uniom.template.variable",
        "template_id",
        string="Template Variables",
        copy=True,
        help="Placeholders found in the header, body and footer. Map each one "
        "to a model field or a sample value.",
    )
    button_ids = fields.One2many(
        "uniom.template.button",
        "template_id",
        string="Buttons",
        copy=True,
    )
    warning_message = fields.Text(compute="_compute_warning_message")
    messages_count = fields.Integer(
        string="Messages",
        compute="_compute_messages_count",
    )

    def action_open_messages(self):
        self.ensure_one()
        return {
            "type": "ir.actions.act_window",
            "name": self.env._("Uniom Messages"),
            "res_model": "uniom.message",
            "view_mode": "list,form",
            "domain": [("template_id", "=", self.id)],
            "context": {"default_template_id": self.id},
        }

    def _compute_messages_count(self):
        if not self.ids:
            for template in self:
                template.messages_count = 0
            return
        messages = self.env["uniom.message"].sudo()._read_group(
            [("template_id", "in", self.ids)],
            ["template_id"],
            ["__count"],
        )
        counts = {template.id: count for template, count in messages}
        for template in self:
            template.messages_count = counts.get(template.id, 0)

    # ------------------------------------------------------------------
    # Defaults / computed fields
    # ------------------------------------------------------------------
    @api.depends("model", "use_default_recipient")
    def _compute_phone_field(self):
        to_reset = self.filtered(lambda t: not t.model or t.use_default_recipient)
        for template in to_reset:
            template.phone_field = False
        for template in self - to_reset:
            if template.phone_field:
                try:
                    _validate_field_path(self.env, template.model, template.phone_field)
                    continue
                except ValidationError:
                    pass
            model = self.env[template.model]
            template.phone_field = "phone" if "phone" in model._fields else False

    @api.depends("header_type", "model")
    def _compute_report_id(self):
        to_reset = self.filtered(
            lambda t: t.report_id
            and (t.report_id.model != t.model or t.header_type != "document")
        )
        for template in to_reset:
            template.report_id = False

    @api.depends("button_ids.button_type", "button_ids.website_url", "button_ids.call_number")
    def _compute_warning_message(self):
        for template in self:
            warnings = []
            if any(
                button.website_url and button.website_url.startswith("/")
                for button in template.button_ids
            ):
                warnings.append(
                    _("- Button URL will be modified to include the domain "
                      "(e.g. '/my_path' becomes 'https://mydomain/my_path').")
                )
            if any(
                button.button_type == "phone_number" and not button.call_number
                for button in template.button_ids
            ):
                warnings.append(_("- A Call Number button has no number set."))
            template.warning_message = "\n".join(warnings)

    @api.model
    def _link_default_templates(self):
        """Seed only untouched, manual starter rules on install or upgrade."""
        presets = self.search([("preset_key", "!=", False)])
        for trigger, templates in presets.grouped("preset_key").items():
            if trigger == "conversation_reviver":
                continue  # Contact follow-ups are manual only.
            rule = self.env.ref("uniom_connector.rule_" + trigger, raise_if_not_found=False)
            if not rule or rule.trigger != trigger or rule.active or rule.send_immediately:
                continue
            if rule.template_id or rule.with_context(active_test=False).template_ids:
                continue
            fallback = templates.filtered(lambda t: t.lang_id.code == "en_US")
            if fallback:
                rule.write({
                    "template_id": fallback.id,
                    "template_ids": [(6, 0, (templates - fallback).ids)],
                })

        # The preview also works before the first order, payment or delivery.
        samples = {
            "sale.order": "S00042",
            "account.move": "INV/00042",
            "stock.picking": "WH/OUT/00042",
            "product.template": "Notebook",
            "res.partner": "Sara",
        }
        for line in presets.variable_ids:
            if line.demo_value != "Sample Value":
                continue
            if line.field_path == "name":
                line.demo_value = samples[line.model]
            elif line.field_path == "partner_id.name":
                line.demo_value = "Sara"
            elif line.field_path == "currency_id.name":
                line.demo_value = "USD"
            elif line.field_path in ("list_price", "amount", "amount_total"):
                line.demo_value = "125.00"

    # ------------------------------------------------------------------
    # Placeholder helpers
    # ------------------------------------------------------------------
    @api.model
    def _find_variables(self, text):
        """Return custom placeholders in order, excluding Odoo's standard
        ``{{ object.field }}`` expressions (which the mail engine renders).
        """
        names = []
        for match in TEMPLATE_VARIABLE_RE.finditer(text or ""):
            name = match.group(1).strip()
            if not name or name in names:
                continue
            if name == "object" or name.startswith("object."):
                continue
            names.append(name)
        return names

    def _is_valid_variable(self, variable, with_braces=True):
        self.ensure_one()
        value = variable if with_braces else _placeholder_name(variable)
        if self.variable_type == "named":
            value_re = NAMED_VARIABLE_VALUE_RE
            braced_re = re.compile(r"\{\{[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*\}\}")
        else:
            value_re = POSITIONAL_VARIABLE_VALUE_RE
            braced_re = re.compile(r"\{\{[1-9][0-9]*\}\}")
        return bool((braced_re if with_braces else value_re).fullmatch(value))

    def _get_variable_format_example(self):
        self.ensure_one()
        if self.variable_type == "named":
            return "{{customer_name}}, {{order_id}}, ..."
        return "{{1}}, {{2}}, ..."

    def _candidate_is_path(self, name):
        if not name or name.isdigit():
            return False
        parts = name.split(".")
        return bool(parts) and all(part.isidentifier() for part in parts)

    def _matching_field_path(self, name):
        """Return the placeholder as a field path when it happens to be a
        valid field on the template model, so auto-created rows are mapped.
        Dotted names ({{ partner_id.name }}) map as-is; simple identifiers
        map only when they are real fields."""
        self.ensure_one()
        if not self.model or not self._candidate_is_path(name):
            return False
        try:
            return _validate_field_path(self.env, self.model, name)
        except ValidationError:
            return False

    def _wanted_variables(self):
        """Placeholders that should have a Variables row."""
        self.ensure_one()
        wanted = []
        sections = [
            ("header", self.header_text if self.header_type == "text" else False),
            ("body", self.body),
            ("footer", self.footer_text),
        ]
        for line_type, text in sections:
            for name in self._find_variables(text):
                placeholder = "{{%s}}" % name
                if not self._is_valid_variable(placeholder):
                    continue
                key = (line_type, name)
                if key not in wanted:
                    wanted.append(key)
        return wanted

    def _full_body(self):
        parts = []
        if self.header_type == "text" and self.header_text:
            parts.append(self.header_text)
        if self.body:
            parts.append(self.body)
        if self.footer_text:
            parts.append(self.footer_text)
        return "\n\n".join(parts)

    # ------------------------------------------------------------------
    # Variable synchronisation (header/body/footer placeholders)
    # ------------------------------------------------------------------
    @api.model_create_multi
    def create(self, vals_list):
        templates = super().create(vals_list)
        templates._sync_variables()
        return templates

    def write(self, vals):
        result = super().write(vals)
        if {"header_type", "header_text", "body", "footer_text", "variable_type", "model_id"} & set(vals):
            self._sync_variables()
        return result

    def copy_data(self, default=None):
        """Copy editable variable mappings and buttons explicitly.

        The template's ``variable_ids`` also contains the dynamic-button
        rows, whose ``button_id`` cannot be mapped reliably while the copied
        button is still being created.  Copy the plain rows here and let the
        button's compute recreate its own row on the new template.
        """
        default = {} if default is None else default
        values_list = super().copy_data(default=default)
        for values, template in zip(values_list, self):
            values["variable_ids"] = [
                (
                    0,
                    0,
                    {
                        "button_id": False,
                        "demo_value": variable.demo_value,
                        "field_path": variable.field_path,
                        "field_type": variable.field_type,
                        "line_type": variable.line_type,
                        "placeholder": variable.placeholder,
                        "sequence": variable.sequence,
                    },
                )
                for variable in template.variable_ids
                if not variable.button_id
            ]
            values["button_ids"] = [
                (
                    0,
                    0,
                    {
                        "name": button.name,
                        "button_type": button.button_type,
                        "call_number": button.call_number,
                        "sequence": button.sequence,
                        "url_type": button.url_type,
                        "website_url": button.website_url,
                    },
                )
                for button in template.button_ids
            ]
        return values_list

    def _sync_variables(self):
        Variable = self.env["uniom.template.variable"]
        for template in self:
            wanted = template._wanted_variables()
            lines = template.variable_ids.filtered(lambda line: not line.button_id)
            kept = {}
            for line in lines:
                key = (line.line_type, _placeholder_name(line.placeholder))
                if key in wanted and key not in kept:
                    kept[key] = line
                else:
                    line.unlink()
            sequence = max(
                [line.sequence for line in template.variable_ids if not line.button_id] or [0]
            )
            for line_type, name in wanted:
                if (line_type, name) in kept:
                    continue
                field_path = template._matching_field_path(name)
                sequence += 10
                Variable.create(
                    {
                        "template_id": template.id,
                        "line_type": line_type,
                        "placeholder": "{{%s}}" % name,
                        "field_type": "field" if field_path else "free_text",
                        "field_path": field_path or False,
                        "demo_value": "Sample Value",
                        "sequence": sequence,
                    }
                )
        return True

    @api.onchange("header_type", "header_text", "body", "footer_text", "variable_type", "model_id")
    def _onchange_variables(self):
        """Show the Variables rows immediately while the form is edited."""
        wanted = self._wanted_variables()
        commands = []
        kept = set()
        sequence = 0
        for line in self.variable_ids.filtered(lambda line: not line.button_id):
            sequence = max(sequence, line.sequence or 0)
            key = (line.line_type, _placeholder_name(line.placeholder))
            if key in wanted and key not in kept:
                kept.add(key)
            else:
                commands.append((3, line.id))
        for line_type, name in wanted:
            if (line_type, name) in kept:
                continue
            field_path = self._matching_field_path(name)
            sequence += 10
            commands.append(
                (
                    0,
                    0,
                    {
                        "line_type": line_type,
                        "placeholder": "{{%s}}" % name,
                        "field_type": "field" if field_path else "free_text",
                        "field_path": field_path or False,
                        "demo_value": "Sample Value",
                        "sequence": sequence,
                    },
                )
            )
        if commands:
            self.variable_ids = commands

    @api.onchange("header_type")
    def _onchange_header_type(self):
        if self.header_type != "text":
            self.header_text = False
        if self.header_type not in HEADER_MEDIA_TYPES:
            self.header_attachment_id = False
        if self.header_type != "document":
            self.report_id = False

    # ------------------------------------------------------------------
    # Constraints
    # ------------------------------------------------------------------
    @api.constrains("body", "footer_text", "variable_type")
    def _check_body_text(self):
        for template in self:
            for label, text in (("body", template.body), ("footer", template.footer_text)):
                variables = template._find_variables(text)
                invalid = [
                    name
                    for name in variables
                    if not template._is_valid_variable(name, with_braces=False)
                ]
                if invalid:
                    raise ValidationError(
                        _(
                            'Invalid variables in %(section)s: %(variables)s\n'
                            'Variable type "%(type)s" expects format like %(expected)s.',
                            section=label,
                            variables=", ".join("{{%s}}" % name for name in invalid),
                            type=dict(template._fields["variable_type"].selection).get(
                                template.variable_type
                            ),
                            expected=template._get_variable_format_example(),
                        )
                    )
            if template.variable_type == "positional":
                indices = sorted({int(name) for name in template._find_variables(template.body)})
                if indices and (indices[0] != 1 or indices[-1] != len(indices)):
                    missing = next(
                        (
                            index
                            for index in range(1, len(indices))
                            if indices[index - 1] + 1 != indices[index]
                        ),
                        0,
                    ) + 1
                    raise ValidationError(
                        _(
                            "Body variables should start at 1 and not skip any number, missing %d",
                            missing,
                        )
                    )

    @api.constrains("header_text", "header_type", "variable_type")
    def _check_header_text(self):
        for template in self.filtered(lambda record: record.header_type == "text"):
            if not template.header_text:
                raise ValidationError(_("Header Text is required for text headers."))
            if len(template.header_text) > 60:
                raise ValidationError(_("Header Text cannot exceed 60 characters."))
            variables = template._find_variables(template.header_text)
            if len(variables) > 1:
                raise ValidationError(
                    _("The Header Text must contain at most one variable.")
                )
            if not variables:
                continue
            if template.variable_type == "positional" and variables[0] != "1":
                raise ValidationError(
                    _('Variable type "Number" only supports {{1}} as a placeholder in the header text.')
                )
            if template.variable_type == "named" and not template._is_valid_variable(
                variables[0], with_braces=False
            ):
                raise ValidationError(
                    _('Variable type "Name" expects placeholders like '
                      '{{customer_name}} in the header text.')
                )

    @api.constrains("header_type", "header_attachment_id", "report_id")
    def _check_header_attachment_id(self):
        for template in self:
            if template.header_type in HEADER_MEDIA_TYPES:
                if not template.header_attachment_id and not (
                    template.header_type == "document" and template.report_id
                ):
                    raise ValidationError(
                        _("A static header file or report is required for %(type)s headers.",
                          type=template.header_type)
                    )
            elif template.header_attachment_id:
                raise ValidationError(
                    _("Only templates using media header types may have header documents.")
                )

    @api.constrains("phone_field", "model_id", "use_default_recipient")
    def _check_phone_field(self):
        for template in self:
            if not template.use_default_recipient and not template.phone_field:
                raise ValidationError(
                    _("Set a Phone Field when not using the default recipient.")
                )
            if template.phone_field and template.model:
                _validate_field_path(self.env, template.model, template.phone_field)

    @api.constrains("button_ids")
    def _check_buttons(self):
        for template in self:
            if len(template.button_ids) > 10:
                raise ValidationError(_("Maximum 10 buttons allowed."))
            if len(template.button_ids.filtered(lambda b: b.button_type == "url")) > 2:
                raise ValidationError(_("Maximum 2 URL buttons allowed."))
            if len(
                template.button_ids.filtered(lambda b: b.button_type == "phone_number")
            ) > 1:
                raise ValidationError(_("Maximum 1 Call Number button allowed."))

    # ------------------------------------------------------------------
    # Rendering
    # ------------------------------------------------------------------
    def _render_for(self, records, use_demo=False):
        """Render the template for *records* and return ``{record_id: text}``."""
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
        if not records:
            return {}
        header_raw = self.header_text if self.header_type == "text" else ""
        headers = self._render_section_for(header_raw, "header", records, use_demo=use_demo)
        bodies = self._render_section_for(self.body or "", "body", records, use_demo=use_demo)
        footers = self._render_section_for(self.footer_text or "", "footer", records, use_demo=use_demo)
        rendered = {}
        for record in records:
            parts = [headers.get(record.id, ""), bodies.get(record.id, ""), footers.get(record.id, "")]
            rendered[record.id] = "\n\n".join(part for part in parts if part)
        return rendered

    def _render_section_for(self, text, line_type, records, use_demo=False):
        """Render one section safely without SSTI.

        Custom placeholders (``{{1}}``, ``{{partner_id.name}}``) are shielded
        with unique sentinel tokens before Odoo's ``inline_template`` engine
        runs on any ``{{ object... }}`` expressions. Untrusted record values
        substituted into those placeholders are therefore never re-evaluated
        by the template engine.
        """
        if not text:
            return {record.id: "" for record in records}
        variables = self.variable_ids.filtered(
            lambda line: not line.button_id and line.line_type == line_type
        ).sorted("sequence")
        var_by_name = {}
        for variable in variables:
            name = _placeholder_name(variable.placeholder)
            if name and name not in var_by_name:
                var_by_name[name] = variable
        names = list(dict.fromkeys(list(var_by_name.keys()) + list(self._find_variables(text))))
        if not names:
            return self._render_template(
                text, self.model, records.ids, engine="inline_template"
            )
        # Shield custom placeholders before inline_template evaluation
        token_prefix = "__UNIOM_VAR_%s_" % id(self)
        shielded = text
        tokens = []
        for idx, name in enumerate(names):
            token = "%s%s__" % (token_prefix, idx)
            pattern = r"{{\s*%s\s*}}" % re.escape(name)
            if re.search(pattern, shielded):
                shielded = re.sub(pattern, token, shielded)
                tokens.append((token, var_by_name.get(name)))
        base_rendered = self._render_template(
            shielded, self.model, records.ids, engine="inline_template"
        )
        result = {}
        for record in records:
            value_text = base_rendered.get(record.id, "")
            for token, variable in tokens:
                replacement = (
                    variable._get_value(record, use_demo=use_demo)
                    if variable
                    else ""
                )
                value_text = value_text.replace(token, replacement)
            result[record.id] = value_text
        return result

    def _expand_section(self, text, line_type, record, use_demo=False):
        """Replace this section's mapped placeholders with the record values."""
        if not text:
            return ""
        variables = self.variable_ids.filtered(
            lambda line: not line.button_id and line.line_type == line_type
        ).sorted("sequence")
        for variable in variables:
            name = _placeholder_name(variable.placeholder)
            if not name:
                continue
            value = variable._get_value(record, use_demo=use_demo)
            text = re.sub(
                r"{{\s*%s\s*}}" % re.escape(name),
                lambda _match, rendered=value: rendered,
                text,
            )
        for name in self._find_variables(text):
            text = re.sub(r"{{\s*%s\s*}}" % re.escape(name), "", text)
        return text

    def _render_demo_section(self, text, line_type):
        """Render one section using variable sample values when no DB record exists."""
        self.ensure_one()
        if not text:
            return ""
        rendered = text
        variables = self.variable_ids.filtered(
            lambda line: not line.button_id and line.line_type == line_type
        ).sorted("sequence")
        for variable in variables:
            name = _placeholder_name(variable.placeholder)
            if not name:
                continue
            demo = variable.demo_value or name
            rendered = re.sub(
                r"{{\s*%s\s*}}" % re.escape(name),
                lambda _m, val=demo: val,
                rendered,
            )
        # Replace remaining {{ object.field }} expressions with clean sample markers
        rendered = re.sub(
            r"{{\s*object\.([a-zA-Z0-9_.]+)\s*}}",
            lambda m: "[%s]" % m.group(1),
            rendered,
        )
        return rendered

    def _build_reply_markup(self, record=None):
        """Convert template buttons into a Telegram-style inline_keyboard JSON."""
        self.ensure_one()
        if not self.button_ids:
            return False
        rows = []
        for button in self.button_ids.sorted("sequence"):
            label = (button.name or "").strip()
            if not label:
                continue
            if button.button_type == "url" and button.website_url:
                url = button.website_url.strip()
                if button.url_type == "dynamic" and record:
                    var = button.variable_ids[:1]
                    if var:
                        suffix = var._get_value(record, use_demo=False)
                        if suffix:
                            url = "%s%s" % (url.rstrip("/"), "/" + suffix.lstrip("/"))
                rows.append([{"text": label, "url": url}])
            elif button.button_type == "phone_number" and button.call_number:
                rows.append(
                    [{"text": "%s (%s)" % (label, button.call_number), "callback_data": button.call_number[:64]}]
                )
            else:
                rows.append([{"text": label, "callback_data": label[:64]}])
        if not rows:
            return False
        return json.dumps({"inline_keyboard": rows}, ensure_ascii=False)

    def _get_report_ref(self):
        """Return the allowlisted QWeb report reference for a document-header template."""
        self.ensure_one()
        if self.header_type == "document" and self.report_id and self.model:
            return REPORT_BY_MODEL.get(self.model) or False
        return False

    def _create_header_attachment(self, message):
        """Copy static header media onto a message record as a bound ir.attachment."""
        self.ensure_one()
        if self.header_type not in HEADER_MEDIA_TYPES or not self.header_attachment_id:
            return False
        source = self.env["ir.attachment"].sudo().search(
            [
                ("res_model", "=", self._name),
                ("res_id", "=", self.id),
                ("res_field", "=", "header_attachment_id"),
            ],
            limit=1,
        )
        if source and source.raw:
            return self.env["ir.attachment"].create(
                {
                    "name": source.name or ("header_%s" % self.header_type),
                    "raw": source.raw,
                    "mimetype": source.mimetype
                    or (
                        "image/png"
                        if self.header_type == "image"
                        else ("video/mp4" if self.header_type == "video" else "application/pdf")
                    ),
                    "res_model": message._name,
                    "res_id": message.id,
                }
            )
        return False

    def action_preview(self):
        self.ensure_one()
        return {
            "type": "ir.actions.act_window",
            "name": _("Template Preview"),
            "res_model": "uniom.template.preview",
            "view_mode": "form",
            "views": [[False, "form"]],
            "target": "new",
            "context": {"default_template_id": self.id},
        }

    def action_approve(self):
        self.write({"status": "approved"})

    def action_reset_to_draft(self):
        self.write({"status": "draft"})


class UniomTemplateVariable(models.Model):
    _name = "uniom.template.variable"
    _description = "Uniom Template Variable"
    _order = "template_id, sequence, line_type, id"
    _name_template_line_uniq = models.Constraint(
        "UNIQUE(placeholder, line_type, template_id, button_id)",
        "Variable placeholders must be unique for a given template line.",
    )

    template_id = fields.Many2one(
        "uniom.template", required=True, ondelete="cascade", index=True
    )
    button_id = fields.Many2one(
        "uniom.template.button", ondelete="cascade", index=True
    )
    model = fields.Char(related="template_id.model", readonly=True, store=True)
    sequence = fields.Integer(default=10)
    line_type = fields.Selection(
        [
            ("header", "Header"),
            ("body", "Body"),
            ("footer", "Footer"),
            ("button", "Button"),
        ],
        string="Variable Location",
        default="body",
        required=True,
    )
    placeholder = fields.Char(
        required=True,
        default="{{1}}",
        help="Placeholder as written in the template, e.g. {{1}} or {{customer_name}}.",
    )
    field_type = fields.Selection(
        [
            ("user_name", "User Name"),
            ("user_phone", "User Phone"),
            ("free_text", "Free Text"),
            ("portal_url", "Portal Link"),
            ("field", "Field of Model"),
        ],
        string="Type",
        default="field",
    )
    field_path = fields.Char(
        string="Field",
        help="Dotted field path on the template's model, e.g. "
        "partner_id.name or amount_total.",
    )
    demo_value = fields.Char(
        string="Sample Value",
        default="Sample Value",
        required=True,
        help="Sample value used in the preview when the record is empty.",
    )

    @api.depends("line_type", "placeholder", "button_id.name")
    def _compute_display_name(self):
        labels = dict(self._fields["line_type"]._description_selection(self.env))
        for variable in self:
            label = labels.get(variable.line_type or "body", _("Body"))
            if variable.line_type == "button" and variable.button_id:
                variable.display_name = _("%(type)s - %(button)s",
                                          type=label, button=variable.button_id.name)
            else:
                variable.display_name = "%s - %s" % (label, variable.placeholder or "")

    def _placeholder_name(self):
        return _placeholder_name(self.placeholder)

    def _extract_variable_value(self):
        """Extract the name or index located between the ``{{}}`` markers."""
        self.ensure_one()
        value = self._placeholder_name()
        if self.template_id.variable_type == "named":
            return value
        try:
            return int(value)
        except (TypeError, ValueError):
            return None

    def _get_value(self, record, use_demo=False):
        self.ensure_one()
        if self.field_type == "user_name":
            return self.env.user.name or ""
        if self.field_type == "user_phone":
            return self.env.user.phone or ""
        if self.field_type == "portal_url":
            portal_url = record.get_portal_url() if hasattr(record, "get_portal_url") else ""
            return url_join(self.get_base_url(), portal_url or "") if portal_url else ""
        if self.field_type == "field" and self.field_path:
            value = _read_field_path(record, self.field_path)
            if not value and use_demo:
                return self.demo_value or ""
            return value
        return (self.demo_value or "") if use_demo else ""

    def _find_value_from_field_chain(self, record):
        """Read the mapped field path on ``record``, safely."""
        self.ensure_one()
        return _read_field_path(record, self.field_path)

    def _get_variables_value(self, record):
        values = {}
        for variable in self:
            value = variable._get_value(record)
            if variable.button_id:
                values["button-%s" % variable.button_id.name] = value
            else:
                values["%s-%s" % (variable.line_type, variable.placeholder)] = value
        return values

    @api.constrains("field_path", "field_type", "template_id")
    def _check_field_path(self):
        for variable in self.filtered("field_path"):
            if not variable.template_id or not variable.template_id.model:
                raise ValidationError(
                    _("Set the template model before mapping a field path.")
                )
            _validate_field_path(
                self.env, variable.template_id.model, variable.field_path
            )

    @api.constrains("placeholder", "line_type", "template_id", "button_id")
    def _check_placeholder(self):
        for variable in self:
            if variable.line_type == "button":
                if not variable.button_id:
                    raise ValidationError(_("Button variables must be linked to a button."))
                if variable.placeholder != variable.button_id.name:
                    raise ValidationError(
                        _("A dynamic button variable name must match its button text.")
                    )
                continue
            if not variable.template_id:
                raise ValidationError(_("Template variables must be linked to a template."))
            if not variable.placeholder:
                raise ValidationError(_("A placeholder is required."))
            if not variable.template_id._is_valid_variable(variable.placeholder):
                raise ValidationError(
                    _(
                        'Variable %(placeholder)s is incorrectly formatted. '
                        'Variable type "%(type)s" expects format like %(expected)s.',
                        placeholder=variable.placeholder,
                        type=dict(
                            variable.template_id._fields["variable_type"].selection
                        ).get(variable.template_id.variable_type),
                        expected=variable.template_id._get_variable_format_example(),
                    )
                )

    @api.constrains("line_type", "template_id", "button_id")
    def _check_button_link(self):
        for variable in self:
            if variable.line_type == "button" and variable.template_id and variable.button_id:
                if variable.button_id.template_id != variable.template_id:
                    raise ValidationError(
                        _("The button variable and the template must match.")
                    )
