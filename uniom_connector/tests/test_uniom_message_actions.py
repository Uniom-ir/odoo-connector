# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Message context-menu actions: forward, local delete and mark unread."""

from odoo.exceptions import UserError

from .common import (
    BASE_URL,
    FAKE_KEY,
    FakeResponse,
    UniomTestCase,
    error_response,
    ok_response,
    patched_transport,
)


class TestMessageActions(UniomTestCase):
    def setUp(self):
        super().setUp()
        self.connection = self.env["uniom.connection"].create(
            {"name": "Actions", "base_url": BASE_URL, "api_key": FAKE_KEY}
        )
        self.source = self.env["uniom.chat"].create(
            {"connection_id": self.connection.id, "chat_id": "+989120000101"}
        )
        self.target = self.env["uniom.chat"].create(
            {"connection_id": self.connection.id, "chat_id": "+989120000102"}
        )

    def _message(self, chat, direction="out", **kwargs):
        values = {
            "chat_session_id": chat.id,
            "connection_id": self.connection.id,
            "chat_id": chat.chat_id,
            "direction": direction,
            "body": "hello",
        }
        values.update(kwargs)
        return self.env["uniom.message"].create(values)

    def test_unpin_missing_remote_message_clears_local_flag(self):
        message = self._message(
            self.source, state="sent", uniom_message_id="3226487279735665", is_pinned=True
        )
        with patched_transport(
            [
                FakeResponse(
                    error_response(400, "message 3226487279735665 not found in this chat"),
                    status_code=400,
                )
            ]
        ):
            result = message.action_toggle_pin()
        self.assertFalse(result)
        self.assertFalse(message.is_pinned)
        self.assertFalse(message.pinned_at)

    def test_unpin_transient_error_is_not_swallowed(self):
        message = self._message(
            self.source, state="sent", uniom_message_id="77", is_pinned=True
        )
        with patched_transport(
            [FakeResponse(error_response(500, "Internal Server Error"), status_code=500)]
        ):
            with self.assertRaises(Exception):
                message.action_toggle_pin()
        self.assertTrue(message.is_pinned)

    def test_forward_clones_body_and_resends(self):
        source = self._message(self.source, state="sent")
        with patched_transport(
            [FakeResponse(ok_response({"message_id": 77}))]
        ) as transport:
            result = source.action_forward([self.target.id])
        self.assertEqual(result["forwarded"], 1)
        copy = self.env["uniom.message"].search(
            [("chat_session_id", "=", self.target.id)]
        )
        self.assertEqual(len(copy), 1)
        self.assertEqual(copy.body, "hello")
        self.assertEqual(copy.direction, "out")
        self.assertEqual(copy.state, "sent")
        self.assertEqual(copy.chat_id, self.target.chat_id)
        self.assertEqual(transport.calls[0]["json"]["text"], "hello")
        self.assertEqual(copy.connection_id, self.connection)

    def test_forward_requires_a_target(self):
        source = self._message(self.source, state="sent")
        with self.assertRaises(UserError):
            source.action_forward([])

    def test_forward_refuses_deleted_message(self):
        source = self._message(self.source, state="sent")
        source._backend_write({"deleted_on_messenger": True})
        with self.assertRaises(UserError):
            source.action_forward([self.target.id])

    def test_delete_incoming_hides_locally_without_gateway_call(self):
        attachment = self.env["ir.attachment"].create(
            {"name": "note.txt", "raw": b"payload"}
        )
        message = self._message(
            self.source,
            direction="in",
            message_kind="document",
            attachment_id=attachment.id,
        )
        with patched_transport([]) as transport:
            message.action_delete_message()
        self.assertEqual(transport.calls, [])
        self.assertTrue(message.deleted_on_messenger)
        self.assertFalse(message.body)
        self.assertFalse(message.attachment_id)
        self.assertEqual(message.message_kind, "text")

    def test_delete_outgoing_still_calls_gateway(self):
        message = self._message(self.source, state="sent", uniom_message_id="501")
        with patched_transport([FakeResponse(ok_response(True))]) as transport:
            message.action_delete_message()
        # the gateway delete happens first, then the local row is gone
        self.assertFalse(message.exists())
        self.assertEqual(transport.calls[0]["json"]["message_id"], "501")

    def test_mark_unread_flags_only_the_newest_incoming(self):
        older = self._message(self.source, direction="in", is_read=True)
        newest = self._message(self.source, direction="in", is_read=True)
        self.assertEqual(self.source.unread_count, 0)
        self.source.action_mark_unread()
        self.assertTrue(older.is_read)
        self.assertFalse(newest.is_read)
        self.assertEqual(self.source.unread_count, 1)

    def test_mark_unread_without_incoming_raises(self):
        self._message(self.source, direction="out", state="sent")
        with self.assertRaises(UserError):
            self.source.action_mark_unread()

    def test_forward_attachment_keeps_media_kind(self):
        attachment = self.env["ir.attachment"].create(
            {"name": "clip.mp4", "raw": b"\x00\x01", "mimetype": "video/mp4"}
        )
        source = self._message(
            self.source,
            state="sent",
            message_kind="video",
            attachment_id=attachment.id,
        )
        with patched_transport([FakeResponse(ok_response({"message_id": 78}))]):
            source.action_forward([self.target.id])
        copy = self.env["uniom.message"].search(
            [("chat_session_id", "=", self.target.id)]
        )
        self.assertEqual(copy.message_kind, "video")
        self.assertTrue(copy.attachment_id)
        self.assertNotEqual(copy.attachment_id, attachment)
        self.assertEqual(bytes(copy.attachment_id.raw), bytes(attachment.raw))
        self.assertEqual(copy.attachment_id.name, attachment.name)
        self.assertEqual(copy.attachment_id.mimetype, attachment.mimetype)
        self.assertEqual(copy.attachment_id.res_model, "uniom.message")
        self.assertEqual(copy.attachment_id.res_id, copy.id)

    def test_delete_recomputes_last_message_preview(self):
        first = self._message(self.source, state="sent", body="older msg", uniom_message_id="101")
        second = self._message(self.source, state="sent", body="newest msg", uniom_message_id="102")
        self.assertEqual(self.source.last_message_preview, "newest msg")
        with patched_transport([FakeResponse(ok_response(True))]):
            second.action_delete_message()
        self.source.invalidate_recordset()
        self.assertEqual(self.source.last_message_preview, "older msg")
        self.assertTrue(first.exists())

    def test_edit_older_message_does_not_overwrite_latest_preview(self):
        first = self._message(self.source, state="sent", body="first msg", uniom_message_id="201")
        second = self._message(self.source, state="sent", body="latest msg", uniom_message_id="202")
        self.assertEqual(self.source.last_message_preview, "latest msg")
        with patched_transport([FakeResponse(ok_response(True))]):
            first.action_edit_body("first edited")
        self.source.invalidate_recordset()
        self.assertEqual(self.source.last_message_preview, "latest msg")
        with patched_transport([FakeResponse(ok_response(True))]):
            second.action_edit_body("latest edited")
        self.source.invalidate_recordset()
        self.assertEqual(self.source.last_message_preview, "latest edited")

    def test_channel_identity_not_overwritten_by_partner(self):
        partner = self.env["res.partner"].create({"name": "My Company"})
        chan = self.env["uniom.chat"].create(
            {
                "connection_id": self.connection.id,
                "chat_id": "-1000999888",
                "chat_type": "channel",
                "messenger_title": "testbot",
                "partner_id": partner.id,
            }
        )
        self.assertEqual(chan.display_name, "testbot")
        self.assertEqual(chan.avatar_url, "")

    def test_sidebar_snapshot_thread_page_and_global_search(self):
        m1 = self._message(self.source, state="sent", body="alpha pinned", is_pinned=True)
        m2 = self._message(self.source, state="sent", body="beta searchable https://uniom.ir")
        snap = self.env["uniom.chat"].get_sidebar_snapshot()
        self.assertIn("chats", snap)
        self.assertIn("counts", snap)
        self.assertIn("unread_counts", snap)
        self.assertGreaterEqual(snap["counts"]["all"], 2)
        page = self.source.get_thread_page(limit=60, around_message_id=m1.id)
        self.assertEqual([p["id"] for p in page["pinned_messages"]], [m1.id])
        self.assertIn(m2.id, [m["id"] for m in page["messages"]])
        res_msg = self.env["uniom.chat"].search_global(query="searchable", tab="messages")
        self.assertIn(m2.id, [item["id"] for item in res_msg["items"]])
        res_links = self.env["uniom.chat"].search_global(query="uniom.ir", tab="links")
        self.assertIn(m2.id, [item["id"] for item in res_links["items"]])

