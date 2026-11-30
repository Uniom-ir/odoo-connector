# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Regression tests for the developer-review gaps:

* mirrored Discuss membership must follow group/company changes,
* raw inbound diagnostics are manager-only and expire,
* secrets never reach the logs.
"""

import logging

from odoo.exceptions import AccessError
from .common import BASE_URL, FAKE_KEY, UniomTestCase


def _user_group_field(env):
    return "group_ids" if "group_ids" in env["res.users"]._fields else "groups_id"


class TestMirrorMembership(UniomTestCase):
    def setUp(self):
        super().setUp()
        self.connection = self.env["uniom.connection"].create(
            {"name": "Mirror", "base_url": BASE_URL, "api_key": FAKE_KEY}
        )
        self.partner = self.env["res.partner"].create(
            {"name": "Mirror Contact", "phone": "+989120000020"}
        )
        self.chat = self.env["uniom.chat"].create(
            {
                "connection_id": self.connection.id,
                "chat_id": "+989120000020",
                "partner_id": self.partner.id,
            }
        )

    def _operator(self):
        return self.env["res.users"].create(
            {
                "name": "Mirror Operator",
                "login": "mirror_operator",
                _user_group_field(self.env): [
                    (4, self.env.ref("base.group_user").id),
                    (4, self.env.ref("uniom_connector.group_uniom_user").id),
                ],
            }
        )

    def test_membership_follows_group_removal(self):
        user = self._operator()
        channel = self.chat._ensure_discuss_channel()
        self.assertIn(user.partner_id, channel.channel_member_ids.partner_id)
        user.write(
            {_user_group_field(self.env): [(3, self.env.ref("uniom_connector.group_uniom_user").id)]}
        )
        channel.invalidate_recordset()
        self.assertNotIn(user.partner_id, channel.channel_member_ids.partner_id)

    def test_cron_sweep_reconciles_existing_mirrors(self):
        user = self._operator()
        channel = self.chat._ensure_discuss_channel()
        # bypass the users hook to prove the hourly sweep alone works
        self.env.cr.execute(
            "DELETE FROM discuss_channel_member WHERE channel_id = %s AND partner_id = %s",
            (channel.id, user.partner_id.id),
        )
        channel.invalidate_recordset()
        self.assertNotIn(user.partner_id, channel.channel_member_ids.partner_id)
        self.env["uniom.chat"]._cron_reconcile_discuss_members()
        channel.invalidate_recordset()
        self.assertIn(user.partner_id, channel.channel_member_ids.partner_id)


class TestDiagnostics(UniomTestCase):
    def setUp(self):
        super().setUp()
        self.connection = self.env["uniom.connection"].create(
            {"name": "Diag", "base_url": BASE_URL, "api_key": FAKE_KEY}
        )
        self.operator = self.env["res.users"].create(
            {
                "name": "Diag Operator",
                "login": "diag_operator",
                _user_group_field(self.env): [
                    (4, self.env.ref("base.group_user").id),
                    (4, self.env.ref("uniom_connector.group_uniom_user").id),
                ],
            }
        )

    def test_dead_payload_is_manager_only(self):
        self.connection.sudo().poll_dead_update = '{"message": {"text": "secret"}}'
        record = self.connection.with_user(self.operator)
        record.invalidate_recordset()
        with self.assertRaises(AccessError):
            record.read(["poll_dead_update"])

    def test_expired_payload_is_cleared(self):
        connection = self.connection.sudo()
        connection.poll_dead_update = '{"message": {"text": "old"}}'
        self.env.flush_all()
        self.env.cr.execute(
            "UPDATE uniom_connection SET write_date = now() - interval '8 days' WHERE id = %s",
            (connection.id,),
        )
        connection.invalidate_recordset()
        self.env["uniom.connection"]._cron_cleanup_diagnostics()
        connection.invalidate_recordset()
        self.assertFalse(connection.poll_dead_update)


class TestLogRedaction(UniomTestCase):
    def test_keys_are_scrubbed_from_log_records(self):
        from odoo.addons.uniom_connector.models.uniom_tools import SecretRedactor

        key = "uniom_" + "ab" * 24
        record = logging.LogRecord(
            "odoo.addons.uniom_connector",
            logging.ERROR,
            __file__,
            1,
            "request failed for %s (%s)",
            (key, "bot" + key + "/sendMessage"),
            None,
        )
        SecretRedactor().filter(record)
        rendered = record.getMessage()
        self.assertNotIn(key, rendered)
        self.assertIn("uniom_***", rendered)
        self.assertIn("bot***", rendered)
