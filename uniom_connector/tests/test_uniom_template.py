# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
import base64

from odoo.exceptions import ValidationError

from .common import UniomTestCase


class TestUniomTemplate(UniomTestCase):
    def _partner_template(self, **vals):
        base = {
            "name": "Partner template",
            "model_id": self.env.ref("base.model_res_partner").id,
        }
        base.update(vals)
        return self.env["uniom.template"].create(base)

    # ------------------------------------------------------------------
    # Rendering
    # ------------------------------------------------------------------
    def test_render_object_expressions(self):
        template = self._partner_template(
            body="Hello {{ object.name }}, phone {{ object.phone or 'n/a' }}"
        )
        partner = self.env["res.partner"].create(
            {"name": "Sara Test", "phone": "+989120000009"}
        )
        rendered = template._render_for(partner)
        self.assertEqual(rendered[partner.id], "Hello Sara Test, phone +989120000009")

    def test_header_body_footer_render(self):
        partner = self.env["res.partner"].create({"name": "Ali"})
        template = self._partner_template(
            header_type="text",
            header_text="Hello {{ object.name }}",
            body="Body line",
            footer_text="Thanks",
        )
        self.assertEqual(
            template._render_for(partner)[partner.id],
            "Hello Ali\n\nBody line\n\nThanks",
        )

    def test_header_media_is_stored_but_not_rendered(self):
        partner = self.env["res.partner"].create({"name": "Ali"})
        template = self._partner_template(
            header_type="document",
            header_attachment_id=base64.b64encode(b"%PDF-1.4 test").decode(),
            body="Attached",
        )
        self.assertEqual(template._render_for(partner)[partner.id], "Attached")

    # ------------------------------------------------------------------
    # Numbered / named placeholders and variable rows
    # ------------------------------------------------------------------
    def test_numbered_placeholders_auto_create_rows(self):
        template = self._partner_template(body="Hi {{1}}, phone {{2}}")
        self.assertEqual(
            sorted(template.variable_ids.mapped("placeholder")),
            ["{{1}}", "{{2}}"],
        )
        self.assertTrue(
            all(line.line_type == "body" for line in template.variable_ids)
        )
        first, second = (
            template.variable_ids.filtered(lambda line: line.placeholder == "{{1}}"),
            template.variable_ids.filtered(lambda line: line.placeholder == "{{2}}"),
        )
        first.write({"field_type": "field", "field_path": "name"})
        second.write({"field_type": "field", "field_path": "phone"})
        partner = self.env["res.partner"].create(
            {"name": "Ali", "phone": "+989120000010"}
        )
        self.assertEqual(
            template._render_for(partner)[partner.id],
            "Hi Ali, phone +989120000010",
        )

    def test_named_placeholders_auto_create_and_match_fields(self):
        template = self._partner_template(
            variable_type="named",
            header_type="text",
            header_text="Hello {{name}}",
            body="Phone {{phone}}",
            footer_text="Ref {{reference}}",
        )
        rows = {
            (line.line_type, line.placeholder): line
            for line in template.variable_ids
        }
        self.assertIn(("header", "{{name}}"), rows)
        self.assertIn(("body", "{{phone}}"), rows)
        self.assertIn(("footer", "{{reference}}"), rows)
        self.assertEqual(rows[("header", "{{name}}")].field_type, "field")
        self.assertEqual(rows[("header", "{{name}}")].field_path, "name")
        self.assertEqual(rows[("body", "{{phone}}")].field_path, "phone")
        self.assertEqual(rows[("footer", "{{reference}}")].field_type, "free_text")

    def test_demo_value_is_preview_only(self):
        template = self._partner_template(body="Phone: {{1}}")
        variable = template.variable_ids
        variable.write({"field_type": "field", "field_path": "phone"})
        variable.demo_value = "+989000000000"
        partner = self.env["res.partner"].create({"name": "No Phone"})
        self.assertEqual(template._render_for(partner)[partner.id], "Phone: ")
        preview = template._render_for(partner, use_demo=True)[partner.id]
        self.assertEqual(preview, "Phone: +989000000000")

    def test_unmapped_numbered_placeholder_renders_empty(self):
        template = self._partner_template(body="Hi {{1}} {{2}}!")
        partner = self.env["res.partner"].create({"name": "Ali"})
        self.assertEqual(template._render_for(partner)[partner.id], "Hi  !")

    def test_variable_rows_removed_when_placeholder_disappears(self):
        template = self._partner_template(body="Hi {{1}}")
        self.assertEqual(len(template.variable_ids), 1)
        template.body = "Hi there"
        self.assertFalse(template.variable_ids)

    def test_invalid_positional_sequence_is_rejected(self):
        with self.assertRaises(ValidationError):
            self._partner_template(body="Hi {{2}}")

    def test_named_variable_format_is_rejected(self):
        with self.assertRaises(ValidationError):
            self._partner_template(
                variable_type="named", body="Hi {{Bad-Name}}"
            )

    def test_header_variable_rules(self):
        with self.assertRaises(ValidationError):
            self._partner_template(header_type="text", body="x")
        with self.assertRaises(ValidationError):
            self._partner_template(
                header_type="text",
                header_text="{{1}} and {{2}}",
                body="x",
            )
        with self.assertRaises(ValidationError):
            self._partner_template(
                header_type="text",
                header_text="{{2}}",
                body="x",
            )

    def test_invalid_model_raises(self):
        template = self._partner_template(body="{{ object.name }}")
        product = self.env["product.template"].create({"name": "Widget"})
        from odoo.exceptions import UserError

        with self.assertRaises(UserError):
            template._render_for(product)

    # ------------------------------------------------------------------
    # Field paths
    # ------------------------------------------------------------------
    def test_variable_path_must_be_a_real_field(self):
        template = self._partner_template(body="Hi {{1}}")
        with self.assertRaises(ValidationError):
            template.variable_ids.write(
                {"field_type": "field", "field_path": "__class__"}
            )
        with self.assertRaises(ValidationError):
            template.variable_ids.write(
                {"field_type": "field", "field_path": "phone.__class__"}
            )

    def test_variable_path_traverses_relational_fields(self):
        template = self._partner_template(body="Hi {{1}}")
        template.variable_ids.write(
            {"field_type": "field", "field_path": "company_id.name"}
        )
        partner = self.env["res.partner"].create(
            {"name": "Ali", "company_id": self.env.company.id}
        )
        self.assertIn(self.env.company.name, template._render_for(partner)[partner.id])

    def test_phone_field_defaults_and_validates(self):
        template = self._partner_template(
            use_default_recipient=False, body="Hi"
        )
        self.assertEqual(template.phone_field, "phone")
        with self.assertRaises(ValidationError):
            template.phone_field = "__class__"

    # ------------------------------------------------------------------
    # Headers
    # ------------------------------------------------------------------
    def test_media_header_requires_attachment(self):
        with self.assertRaises(ValidationError):
            self._partner_template(header_type="image", body="x")
        template = self._partner_template(
            header_type="image",
            header_attachment_id=base64.b64encode(b"fake-image").decode(),
            body="x",
        )
        self.assertTrue(template.header_attachment_id)

    def test_document_header_accepts_report(self):
        report = self.env.ref(
            "sale.action_report_saleorder", raise_if_not_found=False
        )
        if not report:
            self.skipTest("sale order report not available")
        template = self.env["uniom.template"].create(
            {
                "name": "Document header",
                "model_id": self.env.ref("sale.model_sale_order").id,
                "header_type": "document",
                "report_id": report.id,
                "body": "Attached",
            }
        )
        self.assertEqual(template.report_id, report)

    # ------------------------------------------------------------------
    # Buttons
    # ------------------------------------------------------------------
    def test_button_crud(self):
        template = self._partner_template(body="x")
        button = self.env["uniom.template.button"].create(
            {
                "template_id": template.id,
                "sequence": 10,
                "name": "Open site",
                "button_type": "url",
                "website_url": "https://example.com",
                "url_type": "static",
            }
        )
        self.assertEqual(template.button_ids, button)
        button.write({"name": "Open portal"})
        self.assertEqual(button.name, "Open portal")
        button.unlink()
        self.assertFalse(template.button_ids)

    def test_dynamic_url_creates_button_variable(self):
        template = self._partner_template(body="x")
        button = self.env["uniom.template.button"].create(
            {
                "template_id": template.id,
                "name": "Track",
                "button_type": "url",
                "website_url": "https://example.com/{{1}}",
                "url_type": "dynamic",
            }
        )
        self.assertEqual(len(button.variable_ids), 1)
        self.assertEqual(button.variable_ids.line_type, "button")
        self.assertEqual(button.variable_ids.placeholder, "Track")
        button.url_type = "static"
        self.assertFalse(button.variable_ids)

    def test_button_limits(self):
        template = self._partner_template(body="x")
        for sequence, label in enumerate(("A", "B"), start=1):
            self.env["uniom.template.button"].create(
                {
                    "template_id": template.id,
                    "sequence": sequence,
                    "name": label,
                    "button_type": "url",
                    "website_url": "https://example.com/%s" % label,
                }
            )
        with self.assertRaises(ValidationError):
            self.env["uniom.template.button"].create(
                {
                    "template_id": template.id,
                    "name": "C",
                    "button_type": "url",
                    "website_url": "https://example.com/c",
                }
            )
        # quick replies are still allowed alongside the two URL buttons
        quick = self.env["uniom.template.button"].create(
            {
                "template_id": template.id,
                "name": "Help",
                "button_type": "quick_reply",
            }
        )
        self.assertEqual(len(template.button_ids), 3)
        self.assertEqual(quick.button_type, "quick_reply")

    def test_button_name_length(self):
        template = self._partner_template(body="x")
        with self.assertRaises(ValidationError):
            self.env["uniom.template.button"].create(
                {
                    "template_id": template.id,
                    "name": "x" * 26,
                    "button_type": "quick_reply",
                }
            )

    # ------------------------------------------------------------------
    # Install / workflow
    # ------------------------------------------------------------------
    def test_presets_render_in_customer_language_without_enabling_rules(self):
        partner = self.env["res.partner"].create({"name": "Sara"})
        order = self.env["sale.order"].create({"partner_id": partner.id})
        rule = self.env.ref("uniom_connector.rule_sale_order_confirmed")
        self.assertFalse(rule.active)
        self.assertFalse(rule.send_immediately)
        for lang, phrase in (
            ("fa_IR", "تأیید شد"), ("ar_001", "تم تأكيد"), ("fr_FR", "confirmed"),
        ):
            with self.subTest(lang=lang):
                template = rule._get_template_for(order, lang)
                text = template._render_for(order)[order.id]
                self.assertIn(phrase, text)
                self.assertIn(order.name, text)
                self.assertIn(partner.name, text)
                self.assertNotIn("{{", text)

    def test_empty_database_preset_preview(self):
        template = self.env.ref("uniom_connector.template_payment_received_fa")
        body = template._render_demo_section(template.body, "body")
        self.assertIn("دریافت شد", body)
        self.assertNotIn("Sample Value", body)
        self.assertNotIn("{{", body)

    def test_form_onchange_tracks_placeholders(self):
        from odoo.tests import Form

        with Form(self.env["uniom.template"]) as form:
            form.name = "Form template"
            form.model_id = self.env.ref("base.model_res_partner")
            form.variable_type = "named"
            form.body = "Hi {{first}}"
            form.body = "Hi {{second}}"
            template = form.save()
        self.assertEqual(template.variable_ids.mapped("placeholder"), ["{{second}}"])

    def test_copy_keeps_buttons_and_variable_mapping(self):
        template = self._partner_template(body="Hi {{1}}")
        template.variable_ids.write({"field_type": "field", "field_path": "name"})
        self.env["uniom.template.button"].create(
            {
                "template_id": template.id,
                "name": "Track",
                "button_type": "url",
                "website_url": "https://example.com/{{1}}",
                "url_type": "dynamic",
            }
        )
        copied = template.copy()
        self.assertEqual(copied.button_ids.mapped("name"), ["Track"])
        self.assertEqual(
            copied.variable_ids.filtered(
                lambda line: line.line_type == "body"
            ).mapped("field_path"),
            ["name"],
        )

    def test_reset_to_draft(self):
        template = self._partner_template(body="x", status="approved")
        template.action_reset_to_draft()
        self.assertEqual(template.status, "draft")
        template.action_approve()
        self.assertEqual(template.status, "approved")

    def test_preview_works_with_zero_records(self):
        # Use a model that has 0 records in fresh DB (uniom.rule or sale.order)
        self.env["sale.order"].search([]).unlink()
        sale_model = self.env["ir.model"]._get("sale.order")
        template = self.env["uniom.template"].create(
            {
                "name": "Zero Record Preview",
                "model_id": sale_model.id,
                "body": "Order {{1}} confirmed",
            }
        )
        template.variable_ids[0].write({"demo_value": "SO001"})
        action = template.action_preview()
        self.assertEqual(action["res_model"], "uniom.template.preview")
        preview = self.env["uniom.template.preview"].create({"template_id": template.id})
        self.assertIn("SO001", str(preview.preview_html or ""))

    def test_language_template_picker(self):
        lang = self.env["res.lang"].search([("code", "=", "fa_IR")], limit=1)
        if not lang:
            self.skipTest("Persian language not activated in this database")
        fallback = self._partner_template(body="Hello {{ object.name }}")
        translated = self._partner_template(
            body="Salam {{ object.name }}", lang_id=lang.id
        )
        rule = self.env["uniom.rule"].create(
            {
                "name": "Template language test",
                "trigger": "sale_order_confirmed",
                "template_id": fallback.id,
                "template_ids": [(6, 0, translated.ids)],
            }
        )
        partner = self.env["res.partner"].create({"name": "Test", "lang": "fa_IR"})
        order = self.env["sale.order"].new({"partner_id": partner.id})
        self.assertEqual(rule._get_template_for(order), translated)
        partner.lang = "en_US"
        self.assertEqual(rule._get_template_for(order), fallback)
