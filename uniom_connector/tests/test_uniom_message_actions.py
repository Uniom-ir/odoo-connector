# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Message context-menu actions: forward, local delete and mark unread."""

import json
from unittest.mock import patch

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

    def test_pin_missing_remote_message_raises_friendly_user_error(self):
        message = self._message(
            self.source, state="sent", uniom_message_id="3131107253311694", is_pinned=False
        )
        with patched_transport(
            [
                FakeResponse(
                    error_response(400, "Bad Request: message 3131107253311694 not found in this chat"),
                    status_code=400,
                )
            ]
        ):
            with self.assertRaises(UserError):
                message.action_toggle_pin()
        self.assertFalse(message.is_pinned)

    def test_multi_pin_preserves_sibling_pins(self):
        first = self._message(
            self.source, state="sent", uniom_message_id="501", is_pinned=True
        )
        second = self._message(
            self.source, state="sent", uniom_message_id="502", is_pinned=False
        )
        with patched_transport([FakeResponse(ok_response(True))]):
            self.assertTrue(second.action_toggle_pin())
        self.assertTrue(first.is_pinned)
        self.assertTrue(second.is_pinned)

    def test_dashboard_edit_never_sends_duplicate_and_supports_caption(self):
        msg = self._message(self.source, state="sent", body="orig", uniom_message_id="601")
        with patched_transport(
            [FakeResponse(error_response(400, "Bad Request: message can't be edited"), status_code=400)]
        ) as transport:
            with self.assertRaises(UserError):
                msg.action_edit_body("edited")
        # Only editMessageText was attempted — NO duplicate sendMessage!
        self.assertEqual(len(transport.calls), 1)
        self.assertEqual(msg.body, "orig")

        att = self.env["ir.attachment"].create(
            {"name": "p.jpg", "raw": b"\xff\xd8\xff", "mimetype": "image/jpeg"}
        )
        photo = self._message(
            self.source,
            state="sent",
            body="old caption",
            message_kind="photo",
            uniom_message_id="602",
            attachment_id=att.id,
        )
        with patched_transport([FakeResponse(ok_response(True))]) as transport:
            photo.action_edit_body("new caption")
        self.assertIn("editMessageCaption", transport.calls[0]["url"])
        self.assertEqual(transport.calls[0]["json"]["caption"], "new caption")
        self.assertEqual(photo.body, "new caption")

    def test_delete_outgoing_keeps_row_when_gateway_fails(self):
        msg = self._message(self.source, state="sent", body="keep me", uniom_message_id="701")
        with patched_transport(
            [FakeResponse(error_response(500, "Internal Server Error"), status_code=500)]
        ):
            with self.assertRaises(UserError):
                msg.action_delete_message()
        self.assertTrue(msg.exists())

    def test_delete_incoming_unlinks_attachments(self):
        msg = self._message(
            self.source, direction="in", state="sent", body="inbound doc", message_kind="document"
        )
        att = self.env["ir.attachment"].create(
            {
                "name": "doc.pdf",
                "raw": b"%PDF-1.4",
                "mimetype": "application/pdf",
                "res_model": "uniom.message",
                "res_id": msg.id,
            }
        )
        msg._backend_write({"attachment_id": att.id})
        msg.action_delete_message()
        self.assertTrue(msg.deleted_on_messenger)
        self.assertFalse(att.exists())

    def test_history_lazy_getme_sets_self_direction_and_skips_unknown(self):
        # Connection starts with empty account_details (like Live Dev Rubika)
        self.connection.write({"account_details": False, "account_display": False})
        chat = self.env["uniom.chat"].create(
            {
                "connection_id": self.connection.id,
                "chat_id": "134254194",
                "chat_type": "private",
            }
        )
        script = [
            FakeResponse(
                ok_response(
                    [
                        {
                            "message_id": 8003,
                            "date": 1794180003,
                            "chat": {"id": 134254194, "type": "private"},
                            "from": {"id": 667667612, "first_name": "Me"},
                        },  # unknown envelope -> must be skipped
                        {
                            "message_id": 8002,
                            "date": 1794180002,
                            "text": "my own message",
                            "chat": {"id": 134254194, "type": "private"},
                            "from": {"id": 667667612, "first_name": "Me"},
                        },
                        {
                            "message_id": 8001,
                            "date": 1794180001,
                            "text": "peer message",
                            "chat": {"id": 134254194, "type": "private"},
                            "from": {"id": 134254194, "first_name": "Peer"},
                        },
                    ]
                )
            ),
            FakeResponse(ok_response({"id": 667667612, "first_name": "Mahdi"})),  # lazy getMe
        ]
        with patched_transport(script):
            res = chat.action_load_history(limit=20)
        self.assertEqual(res["loaded"], 2)
        by_id = {m.uniom_message_id: m for m in chat.message_ids}
        self.assertEqual(by_id["8002"].direction, "out")
        self.assertEqual(by_id["8001"].direction, "in")
        self.assertNotIn("8003", by_id)
        self.assertEqual(self.connection._own_user_id(), "667667612")
        # Changing api_key must invalidate stale cached account_details
        self.connection.write({"api_key": "uniom_live_other_key_9999999999"})
        self.assertFalse(self.connection.account_details)

    def test_sync_chat_states_accepts_int_or_list_and_profile_items(self):
        msg = self._message(
            self.source, state="sent", uniom_message_id="901", body="https://example.com/a"
        )
        with patched_transport(
            [
                FakeResponse(
                    ok_response(
                        {"items": [{"request_index": 0, "status": "ok", "seen_state": "read"}]}
                    )
                )
            ]
        ):
            res = self.env["uniom.message"].action_sync_chat_states([self.source.id])
        self.assertTrue(res["changed"])
        self.assertEqual(msg.seen_state, "read")

        links = self.source.get_profile_items(tab="links")
        self.assertIn(msg.id, [row["id"] for row in links["items"]])

        created = self.env["uniom.chat"].action_open_or_create_contact_chat(
            self.connection.id, "777888", name="New Contact", username="newuser"
        )
        self.assertTrue(created["chat_id"])
        self.assertTrue(created["created"])
        again = self.env["uniom.chat"].action_open_or_create_contact_chat(
            self.connection.id, "777888"
        )
        self.assertEqual(again["chat_id"], created["chat_id"])
        self.assertFalse(again["created"])

    def test_warm_previews_and_auto_download_rules(self):
        cold = self.env["uniom.chat"].create(
            {
                "connection_id": self.connection.id,
                "chat_id": "99887766",
                "chat_type": "private",
                "messenger_title": "Cold Dialog",
            }
        )
        self.assertFalse(cold.last_message_preview)
        script = [
            FakeResponse(
                ok_response(
                    [
                        {
                            "message_id": 4401,
                            "date": 1794180500,
                            "text": "Latest preview text",
                            "chat": {"id": 99887766, "type": "private"},
                            "from": {"id": 99887766, "first_name": "Cold"},
                        }
                    ]
                )
            )
        ]
        with patched_transport(script):
            res = self.env["uniom.chat"].action_warm_previews(chat_ids=[cold.id], limit=5)
        self.assertEqual(res["warmed"], 1)
        cold.invalidate_recordset()
        self.assertEqual(cold.last_message_preview, "Latest preview text")
        self.assertTrue(cold.preview_synced_at)

        chan = self.env["uniom.chat"].create(
            {
                "connection_id": self.connection.id,
                "chat_id": "-1000555444",
                "chat_type": "channel",
                "messenger_title": "News",
            }
        )
        rules = {
            "photos": {"contacts": True, "private": True, "groups": True, "channels": True},
            "videos": {"contacts": True, "private": False, "groups": False, "channels": False},
            "files": {"contacts": False, "private": False, "groups": False, "channels": False},
            "max_size_mb": 2,
        }
        self.assertTrue(chan._should_auto_download_media("photo", 500_000, rules))
        self.assertFalse(chan._should_auto_download_media("photo", 3_000_000, rules))
        self.assertFalse(chan._should_auto_download_media("video", 500_000, rules))
        self.assertFalse(cold._should_auto_download_media("document", 100_000, rules))

    def test_backfill_suppresses_bus_notification_storm(self):
        notified = []
        orig_notify = type(self.env["uniom.message"])._notify_bus

        def spy_notify(rec):
            notified.append(rec.id)
            return orig_notify(rec)

        with patch.object(type(self.env["uniom.message"]), "_notify_bus", spy_notify):
            self.env["uniom.message"].with_context(uniom_backfill=True).create(
                {
                    "connection_id": self.connection.id,
                    "chat_id": self.source.chat_id,
                    "chat_session_id": self.source.id,
                    "direction": "in",
                    "state": "sent",
                    "body": "historical backfill message",
                }
            )
            self.assertEqual(notified, [])
            live = self.env["uniom.message"].create(
                {
                    "connection_id": self.connection.id,
                    "chat_id": self.source.chat_id,
                    "chat_session_id": self.source.id,
                    "direction": "in",
                    "state": "sent",
                    "body": "live incoming message",
                }
            )
            self.assertEqual(notified, [live.id])

    def test_resolve_username_hydrates_existing_and_creates_new_via_getchat(self):
        existing = self.env["uniom.chat"].create(
            {
                "connection_id": self.connection.id,
                "chat_id": "-1000875393912",
                "chat_type": "channel",
                "messenger_title": "Masaf Channel",
            }
        )
        script = [
            FakeResponse(
                ok_response(
                    {
                        "id": -1000875393912,
                        "type": "channel",
                        "title": "Masaf Channel",
                        "username": "Masaf",
                        "description": "Official channel",
                    }
                )
            ),
            FakeResponse(
                ok_response(
                    {
                        "id": -1000999888777,
                        "type": "channel",
                        "title": "New Public Channel",
                        "username": "new_public",
                    }
                )
            ),
        ]
        with patched_transport(script):
            res1 = self.env["uniom.chat"].action_resolve_username(
                connection_id=self.connection.id, username="@Masaf"
            )
            res2 = self.env["uniom.chat"].action_resolve_username(
                connection_id=self.connection.id, username="@new_public"
            )
        self.assertEqual(res1, {"chat_id": existing.id, "created": False})
        existing.invalidate_recordset()
        self.assertEqual(existing.messenger_username, "Masaf")
        self.assertEqual(existing.messenger_bio, "Official channel")

        self.assertTrue(res2["created"])
        created = self.env["uniom.chat"].browse(res2["chat_id"])
        self.assertEqual(created.chat_id, "-1000999888777")
        self.assertEqual(created.chat_type, "channel")
        self.assertEqual(created.messenger_username, "new_public")
        self.assertFalse(created.can_post)

    def test_group_detection_from_inbound_update_and_sync_pinned(self):
        # 1. Inbound update for a group creates uniom.chat with chat_type='group',
        # real group title, and never binds an individual sender's partner_id.
        self.connection.write({"inbound_create_partner": True})
        update = {
            "update_id": 991001,
            "message": {
                "message_id": 88001,
                "date": 1797017564,
                "from": {"id": 179605971, "first_name": "Hasan"},
                "chat": {
                    "id": 277611266,
                    "type": "group",
                    "title": "Sales Ops Group",
                },
                "text": "Hello group!",
            },
        }
        self.assertTrue(self.connection._process_inbound_update(update))
        grp = self.env["uniom.chat"].search(
            [("connection_id", "=", self.connection.id), ("chat_id", "=", "277611266")],
            limit=1,
        )
        self.assertTrue(grp)
        self.assertEqual(grp.chat_type, "group")
        self.assertEqual(grp.messenger_title, "Sales Ops Group")
        self.assertEqual(grp.display_name, "Sales Ops Group")
        self.assertFalse(grp.partner_id)

        # 2. Legacy chat stuck at chat_type='unknown' with wrong sender partner
        # is automatically repaired by action_sync_pinned (getChat).
        sender_partner = self.env["res.partner"].create(
            {"name": "Individual Sender", "uniom_chat_id": "179605971"}
        )
        legacy = self.env["uniom.chat"].create(
            {
                "connection_id": self.connection.id,
                "chat_id": "277611267",
                "chat_type": "unknown",
                "partner_id": sender_partner.id,
            }
        )
        script = [
            FakeResponse(
                ok_response(
                    {
                        "id": 277611267,
                        "type": "group",
                        "title": "Recovered Group",
                        "description": "Group bio",
                        "invite_link": "https://ble.ir/join/test",
                        "member_count": 7,
                    }
                )
            )
        ]
        with patched_transport(script):
            res = legacy.action_sync_pinned()
        legacy.invalidate_recordset()
        self.assertEqual(legacy.chat_type, "group")
        self.assertEqual(legacy.messenger_title, "Recovered Group")
        self.assertEqual(legacy.display_name, "Recovered Group")
        self.assertFalse(legacy.partner_id)
        self.assertTrue(res["meta_changed"])
        self.assertEqual(res["chat_type"], "group")

    def test_repair_own_message_directions_on_thread_load(self):
        self.connection.write(
            {
                "account_details": '{"id": 667667612, "first_name": "Mahdi", "last_name": "Hasoomi", "username": "Hasoomi"}'
            }
        )
        peer_chat = self.env["uniom.chat"].create(
            {
                "connection_id": self.connection.id,
                "chat_id": "88205877",
                "chat_type": "private",
                "messenger_title": "Support Peer",
            }
        )
        own_msg = self.env["uniom.message"].with_context(uniom_backfill=True).create(
            {
                "connection_id": self.connection.id,
                "chat_id": peer_chat.chat_id,
                "chat_session_id": peer_chat.id,
                "direction": "in",
                "state": "sent",
                "sender_name": "Mahdi Hasoomi",
                "sender_username": "Hasoomi",
                "body": "My own earlier message",
            }
        )
        peer_msg = self.env["uniom.message"].with_context(uniom_backfill=True).create(
            {
                "connection_id": self.connection.id,
                "chat_id": peer_chat.chat_id,
                "chat_session_id": peer_chat.id,
                "direction": "in",
                "state": "sent",
                "sender_name": "Support Peer",
                "sender_username": "peer_user",
                "body": "Peer reply",
            }
        )
        page = peer_chat.get_thread_page(limit=20)
        by_id = {row["id"]: row for row in page["messages"]}
        self.assertEqual(by_id[own_msg.id]["direction"], "out")
        self.assertEqual(by_id[peer_msg.id]["direction"], "in")

    def test_media_descriptor_extracts_dimensions_duration_and_distinct_thumb(self):
        # Video where thumbnail reuses main file_id (Rubika style) must NOT set thumbnail_file_id
        same_fid_desc = self.connection._get_media_descriptor(
            {
                "message_id": 101,
                "video": {
                    "file_id": "vid_main_1",
                    "width": 720,
                    "height": 1280,
                    "duration": 42,
                    "file_size": 102400,
                    "mime_type": "video/mp4",
                    "thumbnail": {"file_id": "vid_main_1", "width": 30, "height": 53},
                },
            },
            "video",
        )
        self.assertEqual(same_fid_desc["width"], 720)
        self.assertEqual(same_fid_desc["height"], 1280)
        self.assertEqual(same_fid_desc["duration"], 42)
        self.assertIsNone(same_fid_desc["thumbnail_file_id"])

        # Video with a distinct thumbnail file_id (Telegram style) keeps thumbnail_file_id
        distinct_desc = self.connection._get_media_descriptor(
            {
                "message_id": 102,
                "video": {
                    "file_id": "vid_main_2",
                    "width": 1280,
                    "height": 720,
                    "duration": 15,
                    "thumbnail": {"file_id": "vid_thumb_2", "width": 90, "height": 50},
                },
            },
            "video",
        )
        self.assertEqual(distinct_desc["thumbnail_file_id"], "vid_thumb_2")

    def test_same_second_exclude_ids_and_profile_items_pagination(self):
        same_ts = "2026-12-10 12:00:00"
        chat = self.env["uniom.chat"].create(
            {
                "connection_id": self.connection.id,
                "chat_id": "99887766",
                "chat_type": "private",
                "messenger_title": "Burst Peer",
            }
        )
        m1 = self.env["uniom.message"].with_context(uniom_backfill=True).create(
            {
                "connection_id": self.connection.id,
                "chat_id": chat.chat_id,
                "chat_session_id": chat.id,
                "direction": "in",
                "state": "sent",
                "message_kind": "photo",
                "uniom_message_id": "5001",
                "date_sent": same_ts,
                "body": "First in burst",
                "media_width": 800,
                "media_height": 600,
                "media_thumbnail": "data:image/jpeg;base64,/9j/4AAQ",
            }
        )
        # Newly backfilled row gets a higher local id than m1 with the exact same date_sent
        m2 = self.env["uniom.message"].with_context(uniom_backfill=True).create(
            {
                "connection_id": self.connection.id,
                "chat_id": chat.chat_id,
                "chat_session_id": chat.id,
                "direction": "in",
                "state": "sent",
                "message_kind": "video",
                "uniom_message_id": "5000",
                "date_sent": same_ts,
                "body": "Older backfilled in same second",
                "media_width": 480,
                "media_height": 480,
                "media_duration": 85,
                "media_thumbnail": "data:image/jpeg;base64,/9j/4AAQ",
            }
        )
        # Using exclude_ids finds m2 even though m2.id > m1.id and date_sent is identical
        older_page = chat.get_thread_page(
            limit=20, before_id=m1.id, before_date=same_ts, exclude_ids=[m1.id]
        )
        self.assertEqual([r["id"] for r in older_page["messages"]], [m2.id])
        self.assertEqual(older_page["messages"][0]["media_duration"], 85)

        # Profile media pagination returns oldest_gateway_id and paginates with offset
        prof1 = chat.get_profile_items(tab="media", limit=1, offset=0)
        self.assertEqual(len(prof1["items"]), 1)
        self.assertTrue(prof1["has_more"])
        self.assertEqual(prof1["oldest_gateway_id"], "5001")
        prof2 = chat.get_profile_items(tab="media", limit=1, offset=1)
        self.assertEqual(len(prof2["items"]), 1)
        self.assertFalse(prof2["has_more"])

        # Recompute last message carries last_message_thumbnail for sidebar preview
        chat._recompute_last_message()
        self.assertEqual(chat.last_message_thumbnail, "data:image/jpeg;base64,/9j/4AAQ")

    def test_render_html_from_entities_all_types_and_utf16(self):
        """Entity HTML renderer handles UTF-16 emojis, nested links, quotes and code blocks."""
        Message = self.env["uniom.message"]
        text = "🏠 سلام HomeDesignsAI\nنقل قول\nprint(1)"
        # 🏠 is 2 UTF-16 code units; "🏠 " = 3; "سلام" = 4; " " = 1; "HomeDesignsAI" = 13
        entities = [
            {"type": "bold", "offset": 3, "length": 4},
            {
                "type": "text_link",
                "offset": 8,
                "length": 13,
                "url": "https://homedesigns.ai/ai-interior-design-free",
            },
            {"type": "expandable_blockquote", "offset": 22, "length": 7},
            {"type": "pre", "offset": 30, "length": 8, "language": "python"},
        ]
        rendered = Message._render_html_from_entities(text, json.dumps(entities))
        self.assertIn("🏠 <b>سلام</b> ", rendered)
        self.assertIn(
            '<a href="https://homedesigns.ai/ai-interior-design-free">HomeDesignsAI</a>',
            rendered,
        )
        self.assertIn("<blockquote expandable>نقل قول</blockquote>", rendered)
        self.assertIn('<pre><code class="language-python">print(1)</code></pre>', rendered)

        chat = self.env["uniom.chat"].create(
            {
                "connection_id": self.connection.id,
                "chat_id": "html-mode-chat",
                "messenger_title": "HTML Mode Chat",
                "chat_type": "private",
            }
        )
        msg = Message.create(
            {
                "connection_id": self.connection.id,
                "chat_id": chat.chat_id,
                "chat_session_id": chat.id,
                "direction": "out",
                "state": "sent",
                "message_kind": "text",
                "parse_mode": "HTML",
                "body": "<b>Hello</b>",
            }
        )
        page = chat.get_thread_page(limit=10)
        row = next(r for r in page["messages"] if r["id"] == msg.id)
        self.assertEqual(row["parse_mode"], "HTML")

    def test_wave3a_reactions_polls_copy_batch_delete_and_caps(self):
        """Wave 3A endpoints (reactions, polls, copyMessage, deleteMessages, invite links, caps) work & degrade safely."""
        from ..controllers.media import _parse_single_range

        self.assertEqual(_parse_single_range("bytes=0-99", 500), (0, 99))
        self.assertEqual(_parse_single_range("bytes=450-", 500), (450, 499))
        self.assertEqual(_parse_single_range("bytes=-50", 500), (450, 499))
        self.assertEqual(_parse_single_range("bytes=600-700", 500), "invalid")

        # Default capabilities in test mode stay conservative (safe for older public Uniom)
        caps = self.connection._get_gateway_capabilities()
        self.assertFalse(caps["reactions"])
        self.assertFalse(caps["range_streaming"])

        chat = self.env["uniom.chat"].create(
            {
                "connection_id": self.connection.id,
                "chat_id": "wave3a-chat-1",
                "messenger_title": "Wave3A Group",
                "chat_type": "group",
            }
        )
        msg1 = self.env["uniom.message"].create(
            {
                "connection_id": self.connection.id,
                "chat_id": chat.chat_id,
                "chat_session_id": chat.id,
                "direction": "out",
                "state": "sent",
                "message_kind": "poll",
                "uniom_message_id": "9101",
                "poll_id": "poll-9101",
                "poll_question": "Best messenger?",
                "poll_options_json": json.dumps(["Bale", "Rubika"]),
            }
        )
        msg2 = self.env["uniom.message"].create(
            {
                "connection_id": self.connection.id,
                "chat_id": chat.chat_id,
                "chat_session_id": chat.id,
                "direction": "out",
                "state": "sent",
                "message_kind": "text",
                "uniom_message_id": "9102",
                "body": "Second message",
            }
        )

        calls = []

        def fake_call(method, payload=None, files=None, timeout=None, idempotency_key=None):
            calls.append((method, payload or {}, idempotency_key))
            if method == "setMessageReaction":
                return True
            if method == "votePoll":
                return {
                    "options": [
                        {"text": "Bale", "voter_count": 1},
                        {"text": "Rubika", "voter_count": 0},
                    ],
                    "total_voter_count": 1,
                }
            if method == "stopPoll":
                return {"is_closed": True}
            if method == "copyMessage":
                return {"message_id": 9201}
            if method == "deleteMessages":
                return True
            if method == "deleteChatPhoto":
                return True
            if method == "revokeChatInviteLink":
                return {"invite_link": "https://t.me/+revoked"}
            return {}

        with patch.object(type(self.connection), "_call", side_effect=fake_call):
            rx = msg1.action_set_reaction("❤️")
            self.assertEqual(rx["reactions"], [{"emoji": "❤️", "count": 1, "chosen": True}])
            # Toggle off clears reaction
            rx2 = msg1.action_set_reaction("❤️")
            self.assertEqual(rx2["reactions"], [])

            voted = msg1.action_vote_poll(0)
            self.assertEqual(voted["total_voters"], 1)
            self.assertTrue(voted["options"][0]["chosen"])

            stopped = msg1.action_stop_poll()
            self.assertTrue(stopped["is_closed"])
            self.assertTrue(msg1.poll_is_closed)

            # Copy without sender attribution uses copyMessage
            msg2.action_forward([chat.id], hide_sender=True)
            self.assertTrue(any(m == "copyMessage" for m, _, _ in calls))

            # Batch delete (>=2 messages) uses deleteMessages in 1 gateway call
            (msg1 | msg2).action_delete_from_messenger()
            self.assertTrue(any(m == "deleteMessages" for m, _, _ in calls))
            self.assertTrue(msg1.deleted_on_messenger and msg2.deleted_on_messenger)

            # deleteChatPhoto & revokeChatInviteLink
            chat.action_delete_chat_photo()
            chat.sudo().write({"invite_link": "https://t.me/+old"})
            rev = chat.action_manage_invite_link("revoke")
            self.assertTrue(rev["ok"])
            self.assertFalse(chat.invite_link)

        # Inbound message_reaction & poll updates
        self.connection._process_inbound_update(
            {
                "update_id": 99001,
                "message_reaction": {
                    "chat": {"id": chat.chat_id},
                    "message_id": 9102,
                    "old_reaction": [],
                    "new_reaction": [{"type": "emoji", "emoji": "🔥"}],
                },
            }
        )
        self.assertIn("🔥", msg2.reactions_json or "")
        self.connection._process_inbound_update(
            {
                "update_id": 99002,
                "poll": {
                    "id": "poll-9101",
                    "question": "Best messenger?",
                    "total_voter_count": 3,
                    "is_closed": True,
                    "options": [
                        {"text": "Bale", "voter_count": 2},
                        {"text": "Rubika", "voter_count": 1},
                    ],
                },
            }
        )
        self.assertEqual(msg1.poll_total_voters, 3)

    def test_media_controller_unicode_filename_and_mime_resolution(self):
        """Media proxy encodes Persian filenames via RFC 5987 (latin-1 safe) and resolves octet-stream MIME."""
        from ..controllers.media import _content_disposition, _resolve_mime_type

        # Persian filename must produce a strict latin-1 header with RFC 5987 UTF-8 filename*
        cd_inline = _content_disposition("inline", "مرز توحید و شرک.mp4", fallback="media-4558")
        cd_inline.encode("latin-1")  # Must never raise UnicodeEncodeError
        self.assertIn('filename="media-4558.mp4"', cd_inline)
        self.assertIn("filename*=UTF-8''", cd_inline)
        self.assertIn(".mp4", cd_inline)

        cd_dl = _content_disposition("attachment", "جزوه فارسی.pdf", fallback="file")
        cd_dl.encode("latin-1")
        self.assertTrue(cd_dl.startswith('attachment; filename="file.pdf"; filename*=UTF-8\'\''))

        cd_ascii = _content_disposition("inline", "clip_01.mp4")
        self.assertEqual(cd_ascii, 'inline; filename="clip_01.mp4"')

        # Generic octet-stream upstream MIME must resolve to a playable media MIME type
        self.assertEqual(
            _resolve_mime_type("application/octet-stream", "", "clip.mp4", "video"),
            "video/mp4",
        )
        self.assertEqual(
            _resolve_mime_type("application/octet-stream", "", "note", "voice"),
            "audio/ogg",
        )
        self.assertEqual(
            _resolve_mime_type("", "video/webm; charset=binary", "clip", "video"),
            "video/webm",
        )











