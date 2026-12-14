# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Security/authorisation tests: queue approval, attachment binding,
Discuss isolation, company scoping and the store-driven UI features."""
from unittest.mock import patch

from odoo import fields
from odoo.exceptions import UserError, ValidationError

from odoo.addons.uniom_connector.models import uniom_connection as conn_module
from odoo.addons.uniom_connector.models.uniom_connection import UniomConnection

from .common import (
    BASE_URL,
    FAKE_KEY,
    FakeResponse,
    ok_response,
    patched_transport,
    UniomTestCase,
)


class TestQueueAuthorisation(UniomTestCase):
    def setUp(self):
        super().setUp()
        self.connection = self.env["uniom.connection"].create(
            {"name": "Auth", "base_url": BASE_URL, "api_key": FAKE_KEY}
        )
        self.partner = self.env["res.partner"].create(
            {"name": "Auth Customer", "phone": "+989120000010"}
        )

    def _queued(self, body="hello"):
        return self.env["uniom.message"].create(
            {
                "connection_id": self.connection.id,
                "direction": "out",
                "state": "outgoing",
                "chat_id": "+989120000010",
                "partner_id": self.partner.id,
                "body": body,
            }
        )

    def test_new_queue_row_is_authorised(self):
        message = self._queued()
        self.assertEqual(message.approved_uid, self.env.user)
        self.assertTrue(message._approval_is_valid())

    def test_changing_destination_invalidates_approval(self):
        message = self._queued()
        message.write({"chat_id": "+989120000011"})
        self.assertFalse(message.approved_uid)
        self.assertFalse(message._approval_is_valid())

    def test_changed_message_is_not_delivered(self):
        message = self._queued()
        message.write({"chat_id": "+989120000099"})
        with patched_transport() as transport:
            with self.assertRaises(UserError):
                message._send_one()
        self.assertEqual(transport.calls, [])

    def test_protected_fields_reject_plain_writes(self):
        # the guard applies to operators (not the server superuser)
        user = self.env["res.users"].create(
            {
                "name": "Operator",
                "login": "uniom_operator",
                "group_ids": [(4, self.env.ref("base.group_user").id)],
            }
        )
        message = self._queued()
        for vals in ({"body": "rewritten"}, {"state": "sent"}, {"direction": "in"}):
            with self.assertRaises(UserError):
                message.with_user(user).write(vals)

    def test_attachment_must_be_bound_to_the_message(self):
        message = self._queued()
        foreign = self.env["ir.attachment"].create(
            {"name": "x.txt", "raw": b"x", "res_model": "res.partner", "res_id": 1}
        )
        message._backend_write({"attachment_id": foreign.id})
        message._approve(self.env.user)
        with self.assertRaises(UserError):
            message._send_one()

    def test_bound_attachment_is_sent(self):
        message = self._queued()
        attachment = self.env["ir.attachment"].create(
            {
                "name": "note.txt",
                "raw": b"hello",
                "res_model": "uniom.message",
                "res_id": message.id,
            }
        )
        message._backend_write({"attachment_id": attachment.id})
        message._approve(self.env.user)
        with patched_transport() as transport:
            message._send_one()
        self.assertTrue(transport.calls)
        self.assertEqual(message.state, "sent")


class TestCompanyScoping(UniomTestCase):
    def setUp(self):
        super().setUp()
        self.company = self.env.company
        self.other = self.env["res.company"].create({"name": "Other Co"})
        self.connection = self.env["uniom.connection"].create(
            {
                "name": "Scoped",
                "base_url": BASE_URL,
                "api_key": FAKE_KEY,
                "company_id": self.company.id,
            }
        )

    def _update(self, phone="+989120000020"):
        return {
            "update_id": 901,
            "message": {
                "message_id": 9011,
                "text": "hi",
                "chat": {"id": phone, "type": "private"},
                "from": {"id": 33, "first_name": "Cross"},
            },
        }

    def test_partner_from_another_company_is_not_used(self):
        foreign = self.env["res.partner"].create(
            {"name": "Other Co Person", "phone": "+989120000020", "company_id": self.other.id}
        )
        self.connection._process_inbound_update(self._update())
        message = self.env["uniom.message"].search(
            [("connection_id", "=", self.connection.id)], limit=1
        )
        self.assertNotEqual(message.partner_id, foreign)

    def test_created_partner_inherits_connection_company(self):
        self.connection._process_inbound_update(self._update("+989120000021"))
        partner = self.env["res.partner"].search(
            [("phone", "=", "+989120000021")], limit=1
        )
        self.assertEqual(partner.company_id, self.company)

    def test_ambiguous_phone_is_left_unlinked(self):
        for _i in range(2):
            self.env["res.partner"].create(
                {"name": "Dup", "phone": "+989120000022", "company_id": self.company.id}
            )
        partner = self.connection._scoped_partner([("phone", "=", "+989120000022")])
        self.assertFalse(partner)


class TestDiscussIsolation(UniomTestCase):
    def test_plain_channels_never_touch_uniom(self):
        channel = self.env["discuss.channel"].create({"name": "plain"})
        with patch.object(
            type(self.env["uniom.chat"]), "search", side_effect=AssertionError("touched")
        ):
            channel.message_post(body="hello team", message_type="comment")

    def test_mirror_flag_marks_created_channels(self):
        connection = self.env["uniom.connection"].create(
            {"name": "Mirror", "base_url": BASE_URL, "api_key": FAKE_KEY}
        )
        chat = self.env["uniom.chat"].create(
            {
                "connection_id": connection.id,
                "chat_id": "+989120000030",
                "chat_type": "private",
            }
        )
        channel = chat._ensure_discuss_channel()
        self.assertTrue(channel.is_uniom_mirror)


class TestRuleSafety(UniomTestCase):
    def setUp(self):
        super().setUp()
        self.connection = self.env["uniom.connection"].create(
            {"name": "Rules", "base_url": BASE_URL, "api_key": FAKE_KEY}
        )
        self.template = self.env["uniom.template"].create(
            {
                "name": "Preview",
                "model_id": self.env.ref("product.model_product_template").id,
                "body": "price {{ object.list_price }}",
            }
        )
        self.rule = self.env["uniom.rule"].create(
            {
                "name": "Preview rule",
                "trigger": "product_price_changed",
                "template_id": self.template.id,
                "manual_chat_ids": "@chan",
            }
        )
        self.product = self.env["product.template"].create(
            {"name": "Preview product", "list_price": 12}
        )

    def test_test_rule_never_sends(self):
        with patched_transport() as transport:
            action = self.rule.action_test_rule()
        self.assertEqual(transport.calls, [])
        self.assertEqual(action["tag"], "display_notification")
        self.assertIn("Preview product", action["params"]["message"])

    def test_batch_is_partitioned_by_company(self):
        self.rule.send_immediately = True
        other = self.env["res.company"].create({"name": "Co B"})
        product_b = self.product.copy({"company_id": other.id})
        with patched_transport():
            self.rule._process(self.product | product_b)
        messages = self.env["uniom.message"].search([("rule_id", "=", self.rule.id)])
        self.assertEqual(set(messages.mapped("company_id")), {self.env.company, other})


class TestTransportHardening(UniomTestCase):
    def test_plain_http_is_rejected(self):
        from odoo.addons.uniom_connector.models.uniom_tools import (
            validate_public_http_url,
        )

        with self.assertRaises(ValidationError):
            validate_public_http_url("http://api.uniom.ir/bot123/getMe")

    def test_session_never_reads_netrc(self):
        session = conn_module._session()
        self.assertFalse(session.trust_env)


class TestSendWizardFeatures(UniomTestCase):
    def setUp(self):
        super().setUp()
        self.connection = self.env["uniom.connection"].create(
            {"name": "Wizard", "base_url": BASE_URL, "api_key": FAKE_KEY}
        )
        self.partner = self.env["res.partner"].create(
            {"name": "Wizard Customer", "phone": "+989120000040", "lang": "fa_IR"}
        )
        self.template = self.env["uniom.template"].create(
            {
                "name": "Salam",
                "model_id": self.env.ref("base.model_res_partner").id,
                "body": "سلام {{ object.name }}، سفارش شما آماده است",
            }
        )

    def _wizard(self, **vals):
        base = {
            "active_model": "res.partner",
            "active_id": self.partner.id,
            "connection_id": self.connection.id,
            "body": "x",
        }
        base.update(vals)
        return self.env["uniom.send.wizard"].create(base)

    def test_language_falls_back_to_the_customer(self):
        wizard = self._wizard(body="")
        self.assertEqual(wizard._message_lang(self.partner), "fa_IR")

    def test_template_picker_populates_the_body(self):
        wizard = self._wizard(body="")
        wizard.template_id = self.template
        wizard._onchange_template()
        self.assertIn(self.partner.name, wizard.body)

    def test_wizard_distinguishes_quotation_from_order_and_preserves_custom(self):
        order = self.env["sale.order"].create({"partner_id": self.partner.id})

        def compose():
            wizard = self.env["uniom.send.wizard"].new({
                "active_model": order._name, "active_id": order.id,
            })
            wizard._onchange_record()
            return wizard.body

        self.assertIn("پیش‌فاکتور", compose())
        order.action_confirm()
        self.assertIn("تأیید شد", compose())
        self.env["uniom.template"].create({
            "name": "Our order message",
            "model_id": self.env.ref("sale.model_sale_order").id,
            "body": "Custom {{ object.name }}",
        })
        self.assertEqual(compose(), "Custom %s" % order.name)

    def test_wizard_does_not_suggest_posted_invoice_for_draft(self):
        invoice = self.env["account.move"].create({
            "move_type": "out_invoice", "partner_id": self.partner.id,
        })
        wizard = self.env["uniom.send.wizard"].new({
            "active_model": invoice._name, "active_id": invoice.id,
        })
        wizard._onchange_record()
        self.assertFalse(wizard.template_id)

    def test_attachment_is_bound_and_sent(self):
        attachment = self.env["ir.attachment"].create(
            {"name": "invoice.pdf", "raw": b"%PDF-1.4 x", "mimetype": "application/pdf"}
        )
        wizard = self._wizard(attachment_ids=[(6, 0, attachment.ids)])
        wizard.recipient_ids = [(0, 0, {"partner_id": self.partner.id, "chat_id": "+989120000040"})]
        with patched_transport() as transport:
            wizard.action_send()
        message = self.env["uniom.message"].search(
            [("connection_id", "=", self.connection.id)], limit=1
        )
        self.assertTrue(message.attachment_id)
        self.assertEqual(message.attachment_id.res_id, message.id)
        self.assertTrue(transport.calls)

    def test_variable_expansion(self):
        self.template.variable_ids = [
            (0, 0, {"placeholder": "{{1}}", "field_path": "name"}),
        ]
        self.template.body = "سلام {{1}}"
        rendered = self.template._render_for(self.partner)
        self.assertEqual(rendered[self.partner.id], "سلام %s" % self.partner.name)

    def test_variable_path_must_be_a_real_field(self):
        # invalid paths are rejected at save time, not only at send time
        with self.assertRaises(ValidationError):
            self.template.variable_ids = [
                (0, 0, {"placeholder": "{{1}}", "field_path": "__class__"}),
            ]


class TestWizardSecretHygiene(UniomTestCase):
    def test_cancel_wipes_credentials(self):
        wizard = self.env["uniom.link.wizard"].create(
            {
                "base_url": BASE_URL,
                "api_key_name": "Odoo",
                "inbound_mode": "polling",
                "step": "otp",
                "mgmt_cookies": '[{"name": "access_token", "value": "jwt"}]',
                "mgmt_csrf": "csrf",
                "link_otp": "123456",
                "link_password": "secret",
                "link_bot_token": "123:ABC",
                "link_session_id": "sess",
            }
        )
        wizard.action_cancel()
        for name in ("mgmt_cookies", "mgmt_csrf", "link_otp", "link_password",
                     "link_bot_token", "link_session_id", "link_dynamic_token"):
            self.assertFalse(wizard[name], name)
