# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Buttons shown in the template editor.

Only the definition is stored: the current Uniom gateway API sends text
messages, so buttons are kept for parity with the WhatsApp template model.
"""

from odoo import _, api, fields, models
from odoo.exceptions import ValidationError


class UniomTemplateButton(models.Model):
    _name = "uniom.template.button"
    _description = "Uniom Template Button"
    _order = "sequence, id"
    _sql_constraints = [
        (
            "name_template_uniq",
            "unique(name, template_id)",
            "Button names must be unique in a given template.",
        ),
    ]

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
        if self.website_url and "://" not in self.website_url:
            self.website_url = "https://%s" % self.website_url
