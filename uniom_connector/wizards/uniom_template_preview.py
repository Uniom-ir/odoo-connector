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
            header = template.header_text if template.header_type == "text" else ""
            body = template.body or ""
            footer = template.footer_text or ""
            try:
                model = self.env.get(template.model)
                rows = model.search([], limit=1) if model is not None else False
                if rows:
                    header = template._render_section_for(header, "header", rows, use_demo=True).get(rows.id, header)
                    body = template._render_section_for(body, "body", rows, use_demo=True).get(rows.id, body)
                    footer = template._render_section_for(footer, "footer", rows, use_demo=True).get(rows.id, footer)
                else:
                    header = template._render_demo_section(header, "header")
                    body = template._render_demo_section(body, "body")
                    footer = template._render_demo_section(footer, "footer")
            except Exception:  # noqa: BLE001 - preview must never crash
                header = template._render_demo_section(header, "header")
                body = template._render_demo_section(body, "body")
                footer = template._render_demo_section(footer, "footer")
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
                    "header_text": header or "",
                    "footer_text": footer or "",
                },
            )
