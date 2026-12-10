# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Automation ships off by default (20.0.1.2.15+).

The shipped rules live in noupdate="1" data, so changing their defaults in
XML never reaches existing databases: on those DBs the sale-order,
invoice and delivery rules stayed active (and in send-now mode) after
upgrade. Archive the shipped rules and switch every rule to manual
sending unless the operator already made an explicit choice is impossible
to know -- so archive the three shipped customer rules only, and put
send_immediately off everywhere. Operators re-enable from the list toggle
when they actually want automatic sends.
"""

import logging

from odoo import SUPERUSER_ID, api

_logger = logging.getLogger(__name__)

SHIPPED_RULE_XMLIDS = (
    "uniom_connector.rule_quotation_sent",
    "uniom_connector.rule_sale_order_confirmed",
    "uniom_connector.rule_invoice_posted",
    "uniom_connector.rule_payment_received",
    "uniom_connector.rule_picking_done",
    "uniom_connector.rule_product_created",
    "uniom_connector.rule_product_price_changed",
)


def migrate(cr, version):
    if not version:
        return
    env = api.Environment(cr, SUPERUSER_ID, {})
    rules = env["uniom.rule"]
    for xmlid in SHIPPED_RULE_XMLIDS:
        try:
            rule = env.ref(xmlid)
        except Exception:  # noqa: BLE001 - rule may not exist on old DBs
            continue
        if rule:
            rules |= rule
    if rules:
        rules.write({"active": False})
        _logger.info("Uniom: archived %s shipped automation rule(s)", len(rules))
    cr.execute("UPDATE uniom_rule SET send_immediately = FALSE WHERE send_immediately")
