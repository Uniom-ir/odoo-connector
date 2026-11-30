# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Reconcile Discuss mirror membership when a user's access changes.

Discuss membership is the only thing that grants read access to a mirrored
thread, so losing the Uniom group, a company or the account itself must
revoke it immediately — not at the next hourly sweep.
"""

import logging

from odoo import models

_logger = logging.getLogger(__name__)

SECURITY_FIELDS = {"group_ids", "groups_id", "company_ids", "company_id", "active", "share"}


class ResUsers(models.Model):
    _inherit = "res.users"

    def write(self, vals):
        res = super().write(vals)
        if SECURITY_FIELDS & set(vals):
            chats = self.env["uniom.chat"].sudo().search(
                [("discuss_channel_id", "!=", False)]
            )
            for chat in chats:
                channel = chat.discuss_channel_id
                if not channel or not channel.exists():
                    continue
                try:
                    with self.env.cr.savepoint():
                        chat._reconcile_discuss_members(channel)
                except Exception:  # noqa: BLE001 - never fail a user write
                    _logger.warning(
                        "Uniom: Discuss membership reconcile failed for chat %s",
                        chat.id,
                        exc_info=True,
                    )
        return res
