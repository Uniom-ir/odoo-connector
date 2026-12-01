# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Two-way Discuss bridge: replies typed in a mirrored channel go to Uniom.

Every ``uniom.chat`` mirrors into one ``discuss.channel`` (see
``uniom.chat._ensure_discuss_channel``). This override forwards messages an
internal user posts there back through the conversation's queue, so the
Discuss composer is a working reply box instead of a silent dead end.

Loop guards:
- only ``message_type == 'comment'`` from internal users is forwarded;
  notifications, bot posts and portal shares are ignored;
- the mirror itself (``uniom.chat._mirror_to_discuss``) and history
  backfills set ``uniom_mirror_origin`` in context and are skipped;
- channels without a linked ``uniom.chat`` behave exactly as before.
"""
import logging
import re

from odoo import fields, models

_logger = logging.getLogger(__name__)

_WS_RE = re.compile(r"\s+")


def _html_to_text(body):
    """Best-effort HTML → messenger plaintext (Discuss stores HTML)."""
    import html as _html

    if not body:
        return ""
    # Discuss escapes the posted markup once (body arrives as Markup with
    # &lt;p&gt; entities); unescape first so tags strip in one pass
    text = _html.unescape(str(body))
    text = re.sub(r"<\s*br\s*/?>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"</\s*p\s*>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"<[^>]+>", "", text)
    # keep intentional line breaks (Telegram/Messenger render them); only
    # collapse whitespace within a line and drop blank runs
    lines = [_WS_RE.sub(" ", line).strip() for line in text.splitlines()]
    return "\n".join(line for line in lines if line).strip()


class DiscussChannel(models.Model):
    _inherit = "discuss.channel"

    is_uniom_mirror = fields.Boolean(
        readonly=True,
        copy=False,
        help="Set on channels the Uniom connector created to mirror a "
        "messenger conversation. Only these forward posts back to Uniom.",
    )

    def message_post(self, **kwargs):
        messages = super().message_post(**kwargs)
        if self.env.context.get("uniom_mirror_origin"):
            return messages
        # a plain Discuss channel must never touch uniom.chat: users who
        # cannot read Uniom records would otherwise get an AccessError that
        # rolls back their unrelated post
        mirrors = self.filtered(lambda c: c.is_uniom_mirror)
        for channel in mirrors:
            try:
                chat = (
                    self.env["uniom.chat"]
                    .sudo()
                    .search([("discuss_channel_id", "=", channel.id)], limit=1)
                )
                if not chat:
                    continue
                for message in messages.filtered(
                    lambda m: m.model == "discuss.channel"
                    and m.res_id == channel.id
                    and m.message_type == "comment"
                ):
                    # forwarding is best effort: a gateway/queue failure must
                    # not roll back the user's Discuss message
                    with self.env.cr.savepoint():
                        chat._forward_from_discuss(message)
            except Exception:  # noqa: BLE001 - never break Discuss posting
                _logger.warning(
                    "Uniom: could not forward Discuss message on channel %s",
                    channel.id,
                    exc_info=True,
                )
        return messages
