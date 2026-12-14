# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Backfill template fields for databases predating the WhatsApp editor.

The original preset XML IDs ship again. Keep existing rule and message
links on direct upgrades from those versions.
"""


def migrate(cr, version):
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
