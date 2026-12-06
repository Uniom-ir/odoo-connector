# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Buttons shown in the template editor.

Only the definition is stored: the current Uniom gateway API sends text
messages, so buttons are kept for parity with the WhatsApp template model
and for a future interactive-message backend.
"""

from urllib.parse import urlsplit

from odoo import _, api, fields, models
from odoo.exceptions import ValidationError
from odoo.tools.urls import urljoin as url_join


class UniomTemplateButton(models.Model):
    _name = "uniom.template.button"
    _description = "Uniom Template Button"
    _order = "sequence, id"
    _name_template_uniq = models.Constraint(
        "UNIQUE(name, template_id)",
        "Button names must be unique in a given template.",
    )

    template_id = fields.Many2one(
        "uniom.template",
        string="Template",
        required=True,
        index=True,
        ondelete="cascade",
    )
    sequence = fields.Integer(default=10)
    name = fields.Char(string="Button Text", required=True, copy=True)
    button_type = fields.Selection(
        [
            ("url", "Visit Website"),
            ("phone_number", "Call Number"),
            ("quick_reply", "Quick Reply"),
        ],
        string="Type",
        default="quick_reply",
        required=True,
    )
    website_url = fields.Char(
        string="Website URL",
        help="If the URL has no scheme, https:// is added.",
    )
    call_number = fields.Char(string="Call Number")
    url_type = fields.Selection(
        [("static", "Static"), ("dynamic", "Dynamic")],
        string="Url Type",
        default="static",
    )
    variable_ids = fields.One2many(
        "uniom.template.variable",
        "button_id",
        string="Variables",
        compute="_compute_variable_ids",
        precompute=True,
        store=True,
        copy=False,
    )

    # ------------------------------------------------------------------
    # Dynamic URL variable
    # ------------------------------------------------------------------
    def _get_button_variable_vals(self):
        self.ensure_one()
        return {
            "demo_value": "%s???" % (self.website_url or ""),
            "field_type": "free_text",
            "line_type": "button",
            "placeholder": self.name,
            "sequence": self.sequence,
            "template_id": self.template_id.id,
        }

    @api.depends("button_type", "url_type", "website_url", "name", "sequence", "template_id")
    def _compute_variable_ids(self):
        for button in self:
            is_dynamic_url = button.button_type == "url" and button.url_type == "dynamic"
            if is_dynamic_url:
                vals = button._get_button_variable_vals()
                if button.variable_ids:
                    button.variable_ids = [
                        (1, button.variable_ids[0].id, vals),
                    ] + [(3, line.id) for line in button.variable_ids[1:]]
                else:
                    button.variable_ids = [(0, 0, vals)]
            elif button.variable_ids:
                button.variable_ids = [(5, 0)]

    # ------------------------------------------------------------------
    # Constraints
    # ------------------------------------------------------------------
    @api.constrains("name")
    def _check_name(self):
        if self.filtered(lambda button: button.name and len(button.name) > 25):
            raise ValidationError(_("Button Text cannot exceed 25 characters."))

    @api.constrains("button_type", "website_url", "call_number")
    def _check_button_values(self):
        for button in self:
            if button.button_type == "url" and not button.website_url:
                raise ValidationError(
                    _("A Website URL is required for a Visit Website button.")
                )
            if button.button_type == "phone_number" and not button.call_number:
                raise ValidationError(
                    _("A Call Number is required for a Call Number button.")
                )

    @api.constrains("button_type", "template_id")
    def _check_button_limits(self):
        for button in self:
            template = button.template_id
            if not template:
                continue
            if len(template.button_ids) > 10:
                raise ValidationError(_("Maximum 10 buttons allowed."))
            if len(template.button_ids.filtered(lambda b: b.button_type == "url")) > 2:
                raise ValidationError(_("Maximum 2 URL buttons allowed."))
            if len(
                template.button_ids.filtered(
                    lambda b: b.button_type == "phone_number"
                )
            ) > 1:
                raise ValidationError(_("Maximum 1 Call Number button allowed."))

    @api.onchange("website_url")
    def _onchange_website_url(self):
        if not self.website_url:
            return
        if self.website_url.startswith("/"):
            base_url = self.get_base_url()
            if base_url and "localhost" not in base_url:
                self.website_url = url_join(base_url, self.website_url)
        elif (parsed_url := urlsplit(self.website_url)) and not parsed_url.scheme:
            self.website_url = "https://%s" % self.website_url
