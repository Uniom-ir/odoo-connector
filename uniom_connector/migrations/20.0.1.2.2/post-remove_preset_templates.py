# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Remove the template presets shipped by 20.0.1.2.0 and earlier.

Odoo unlinks module data records that are no longer declared by the module.
The rules still point at those templates, and the fallback template is a
required field in older versions, so clear the links first; otherwise the
template unlink hits a foreign-key error.
"""

import logging

from odoo import SUPERUSER_ID, api

_logger = logging.getLogger(__name__)


def migrate(cr, version):
    if not version:
        return
    env = api.Environment(cr, SUPERUSER_ID, {})
    # Older rows predate header_type/field_type; keep their existing header
    # text visible and their mapped variables functional after the upgrade.
    cr.execute(
        "UPDATE uniom_template SET header_type = 'text' "
        "WHERE COALESCE(header_text, '') <> '' "
        "AND (header_type IS NULL OR header_type = 'none')"
    )
    cr.execute(
        "UPDATE uniom_template_variable SET field_type = 'field' "
        "WHERE field_type IS NULL"
    )
    preset_data = env["ir.model.data"].search(
        [
            ("module", "=", "uniom_connector"),
            ("model", "=", "uniom.template"),
            ("name", "=like", "template\\_%"),
        ]
    )
    template_ids = preset_data.mapped("res_id")
    if not template_ids:
        return
    rules = (
        env["uniom.rule"]
        .with_context(active_test=False)
        .search([("template_id", "in", template_ids)])
    )
    if rules:
        rules.write({"template_id": False})
    translated_rules = (
        env["uniom.rule"]
        .with_context(active_test=False)
        .search([("template_ids", "in", template_ids)])
    )
    if translated_rules:
        translated_rules.write(
            {"template_ids": [(3, template_id) for template_id in template_ids]}
        )
    messages = (
        env["uniom.message"]
        .with_context(active_test=False)
        .search([("template_id", "in", template_ids)])
    )
    if messages:
        messages.write({"template_id": False})
    _logger.info(
        "Cleared preset template links from %s rules and %s messages",
        len(rules | translated_rules),
        len(messages),
    )
