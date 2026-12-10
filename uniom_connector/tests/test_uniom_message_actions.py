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
            {"name": "clip.mp4", "raw": b"\x00\x01"}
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
        self.assertEqual(copy.attachment_id, attachment)

