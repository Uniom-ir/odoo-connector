# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
from odoo import api, fields, models


class UniomTemplatePreview(models.TransientModel):
    _name = "uniom.template.preview"
    _description = "Preview Uniom template"

    template_id = fields.Many2one(
        "uniom.template", required=True, ondelete="cascade"
    )
    preview_html = fields.Html(compute="_compute_preview_html", sanitize=False)

    @api.depends("template_id")
    def _compute_preview_html(self):
        for record in self:
            template = record.template_id
            if not template:
                record.preview_html = False
                continue
            body = template.body or ""
            try:
                rows = self.env[template.model].search([], limit=1)
                if rows:
                    body = template._render_for(rows, use_demo=True).get(rows.id, body)
            except Exception:  # noqa: BLE001 - preview must never crash
                pass
            buttons = [
                {"name": button.name or "", "type": button.button_type or ""}
                for button in template.button_ids
            ]
            record.preview_html = self.env["ir.qweb"]._render(
                "uniom_connector.template_message_preview",
                {
                    "template": template,
                    "body": body,
                    "buttons": buttons,
                    "header_text": template.header_text or "",
                    "footer_text": template.footer_text or "",
                },
            )
