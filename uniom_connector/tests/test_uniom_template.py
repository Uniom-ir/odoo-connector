# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
from .common import UniomTestCase


class TestTemplate(UniomTestCase):
    def test_render_placeholders(self):
        template = self.env["uniom.template"].create(
            {
                "name": "Partner greeting",
                "model_id": self.env.ref("base.model_res_partner").id,
                "body": "Hello {{ object.name }}, phone {{ object.phone or 'n/a' }}",
            }
        )
        partner = self.env["res.partner"].create(
            {"name": "Sara Test", "phone": "+989120000009"}
        )
        rendered = template._render_for(partner)
        self.assertEqual(rendered[partner.id], "Hello Sara Test, phone +989120000009")

    def test_numbered_and_named_placeholders(self):
        template = self.env["uniom.template"].create(
            {
                "name": "Numbered + named",
                "model_id": self.env.ref("base.model_res_partner").id,
                "body": "Hi {{name}}, phone {{1}}",
            }
        )
        self.assertEqual(
            sorted(template.variable_ids.mapped("placeholder")),
            ["{{1}}", "{{name}}"],
        )
        name_var = template.variable_ids.filtered(lambda v: v.placeholder == "{{name}}")
        number_var = template.variable_ids.filtered(lambda v: v.placeholder == "{{1}}")
        self.assertEqual(name_var.field_path, "name")
        number_var.field_path = "phone"
        partner = self.env["res.partner"].create(
            {"name": "Ali", "phone": "+989120000010"}
        )
        self.assertEqual(
            template._render_for(partner)[partner.id], "Hi Ali, phone +989120000010"
        )

    def test_demo_value_is_preview_only(self):
        template = self.env["uniom.template"].create(
            {
                "name": "Demo fallback",
                "model_id": self.env.ref("base.model_res_partner").id,
                "body": "Phone: {{1}}",
            }
        )
        variable = template.variable_ids.filtered(lambda v: v.placeholder == "{{1}}")
        variable.field_path = "phone"
        variable.demo_value = "+989000000000"
        partner = self.env["res.partner"].create({"name": "No Phone"})
        self.assertEqual(template._render_for(partner)[partner.id], "Phone: ")
        preview = template._render_for(partner, use_demo=True)[partner.id]
        self.assertEqual(preview, "Phone: +989000000000")

    def test_unmapped_numbered_placeholder_renders_empty(self):
        template = self.env["uniom.template"].create(
            {
                "name": "Unmapped",
                "model_id": self.env.ref("base.model_res_partner").id,
                "body": "Hi {{2}}!",
            }
        )
        partner = self.env["res.partner"].create({"name": "Ali"})
        self.assertEqual(template._render_for(partner)[partner.id], "Hi !")

    def test_header_and_footer_render(self):
        partner = self.env["res.partner"].create({"name": "Ali"})
        template = self.env["uniom.template"].create(
            {
                "name": "Structured",
                "model_id": self.env["ir.model"]._get_id("res.partner"),
                "header_text": "Hello {{ object.name }}",
                "body": "Body line",
                "footer_text": "Thanks",
            }
        )
        self.assertEqual(
            template._render_for(partner)[partner.id],
            "Hello Ali\n\nBody line\n\nThanks",
        )

    def test_render_invalid_model_raises(self):
        template = self.env["uniom.template"].create(
            {
                "name": "Partner only",
                "model_id": self.env.ref("base.model_res_partner").id,
                "body": "${object.name}",
            }
        )
        product = self.env["product.template"].create({"name": "Widget"})
        from odoo.exceptions import UserError

        with self.assertRaises(UserError):
            template._render_for(product)

    def test_rule_picks_language_template(self):
        rule = self.env.ref("uniom_connector.rule_sale_order_confirmed", raise_if_not_found=False)
        if not rule:
            self.skipTest("default rule data not loaded")
        # languages loaded with --load-language appear after post_init_hook
        self.env["uniom.template"]._link_language_templates()
        fa = self.env["res.lang"].search([("code", "=", "fa_IR")], limit=1)
        if not fa:
            self.skipTest("Persian language not activated in this database")
        partner = self.env["res.partner"].create({"name": "Test", "lang": "fa_IR"})
        order = self.env["sale.order"].new({"partner_id": partner.id})
        template = rule._get_template_for(order)
        self.assertEqual(template.lang_id, fa)

    def test_rule_falls_back_to_default_template(self):
        rule = self.env.ref("uniom_connector.rule_sale_order_confirmed", raise_if_not_found=False)
        if not rule:
            self.skipTest("default rule data not loaded")
        partner = self.env["res.partner"].create({"name": "Test", "lang": "en_US"})
        order = self.env["sale.order"].new({"partner_id": partner.id})
        template = rule._get_template_for(order)
        self.assertFalse(template.lang_id)
        self.assertEqual(template, rule.template_id)
