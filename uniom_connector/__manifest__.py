# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
{
    "name": "Messenger Gateway",
    "summary": "Send order, invoice, payment and delivery notifications to "
    "customers and channels on Bale, Rubika, Eitaa, Soroush+ and Telegram "
    "through the Uniom gateway.",
    "description": """
Uniom Messaging Connector for Odoo
==================================

Connect Odoo to the messengers your customers actually use -- Bale, Rubika,
Eitaa, Soroush+ and Telegram -- through the Uniom gateway (https://uniom.ir),
straight from sale orders, invoices, payments, deliveries and product price
changes. Chat with customers in a built-in messenger workspace with unread
badges, presence, media cards, history pagination and live updates.

Highlights
----------

* Quick setup: Link Messenger Account or Connect Uniom Account with one API key,
  webhook or polling inbound, conversations seeded automatically

* Conversations: built-in messenger UI with unread counters, presence, media
  bubbles, day dividers, history loading, in-app PDF & voice players, and a
  rich composer for text, photos and documents

* Inbound that works everywhere: webhook for public servers, getUpdates
  polling behind NAT -- photos, files, voice, locations and polls
  all arrive with contact matching

* Event automation: quotation sent, sale confirmed, invoice posted (with
  PDF), payment received, delivery done, product published, price change
  with message *editing* in your channel

* Flexible template editor: header, body, footer, variables and buttons,
  with per-language templates (RTL friendly)

* Every message is queued, retried with backoff and fully logged per record

* Multi-company connections, user/manager groups, works out of the box
    """,
    "author": "Uniom",
    "support": "support@uniom.ir",
    "website": "https://uniom.ir",
    "category": "Discuss",
    "version": "20.0.1.2.34",
    "license": "LGPL-3",
    "development_status": "Production/Stable",
    "depends": [
        "base_setup",
        "mail",
        "sale_management",
        "account",
        "stock",
    ],
    "external_dependencies": {
        "python": ["requests"],
    },
    "assets": {
        "web.assets_backend": [
            "uniom_connector/static/src/uniom_attachment_patch.js",
            "uniom_connector/static/src/uniom_chat_dashboard.xml",
            "uniom_connector/static/src/uniom_chat_dashboard.js",
            "uniom_connector/static/src/uniom_chat_dashboard.scss",
            "uniom_connector/static/src/uniom_splus.scss",
            "uniom_connector/static/src/uniom_template_preview.scss",
            "uniom_connector/static/src/components/uniom_variables_text_field/uniom_variables_text_field.xml",
            "uniom_connector/static/src/components/uniom_variables_text_field/uniom_variables_text_field.js",
            "uniom_connector/static/src/uniom_platform_picker.xml",
            "uniom_connector/static/src/uniom_platform_picker.js",
            "uniom_connector/static/src/uniom_platform_picker.scss",
        ],
    },
    "data": [
        "security/uniom_security.xml",
        "security/ir.access.csv",
        "data/ir_cron_data.xml",
        "data/uniom_template_data.xml",
        "data/uniom_rule_data.xml",
        "wizards/uniom_send_wizard_views.xml",
        "wizards/uniom_template_preview_views.xml",
        "wizards/uniom_setup_wizard_views.xml",
        "wizards/uniom_link_wizard_views.xml",
        "views/uniom_connection_views.xml",
        "views/uniom_message_views.xml",
        "views/uniom_chat_views.xml",
        "views/uniom_rule_views.xml",
        "views/uniom_template_views.xml",
        "views/res_partner_views.xml",
        "views/res_config_settings_views.xml",
        "views/sale_order_views.xml",
        "views/account_move_views.xml",
        "views/stock_picking_views.xml",
        "views/uniom_menus.xml",
    ],
    "images": [
        "static/description/banner.png",
        "static/description/uniom_chat_dashboard_screenshot.png",
        "static/description/uniom_chat_thread_screenshot.png",
        "static/description/uniom_chat_menu_screenshot.png",
        "static/description/uniom_link_wizard_screenshot.png",
        "static/description/uniom_connect_wizard_screenshot.png",
        "static/description/uniom_discuss_screenshot.png",
        "static/description/uniom_messages_screenshot.png",
        "static/description/uniom_messages_rtl_screenshot.png",
        "static/description/uniom_message_form_screenshot.png",
        "static/description/uniom_rules_screenshot.png",
        "static/description/uniom_connections_screenshot.png",
        "static/description/uniom_templates_screenshot.png",
    ],
    "installable": True,
    "application": True,
    "auto_install": False,
    "post_init_hook": "post_init_hook",
}
