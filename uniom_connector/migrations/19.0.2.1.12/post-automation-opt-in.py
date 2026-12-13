# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
from odoo import SUPERUSER_ID, api


def migrate(cr, version):
    env = api.Environment(cr, SUPERUSER_ID, {})
    # Older Settings forms could save the old default-on switch. Keep it
    # where an operator has enabled an automatic rule since 19.0.2.1.10.
    if not env["uniom.rule"].search_count(
        [("active", "=", True), ("send_immediately", "=", True)], limit=1
    ):
        env["ir.config_parameter"].set_param("uniom_connector.enabled", False)

    # Do not replay old manual-mode notifications if a rule is enabled later.
    # Keep them available for an explicit Send / Retry from the message log.
    cr.execute("""
        UPDATE uniom_message AS m
           SET next_attempt = NULL
          FROM uniom_rule AS r
         WHERE m.rule_id = r.id AND r.send_immediately IS NOT TRUE
           AND m.direction = 'out' AND m.state = 'outgoing'
           AND m.next_attempt IS NOT NULL
    """)
