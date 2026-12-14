# Uniom Messaging Connector for Odoo

**[فارسی](README.md) | English**

Connect Odoo to the messengers your customers actually use — **Bale, Rubika, Eitaa, Soroush+, and Telegram** — through the [Uniom](https://uniom.ir) messaging gateway. When a sale order is confirmed, an invoice is posted, a payment arrives, or a delivery ships, customers receive updates right on their phone; your channel stays in sync with product launches and price updates — including **editing existing price posts in place**.

```mermaid
flowchart LR
  A["Sale confirmed"] --> Q
  B["Invoice posted"] --> Q
  C["Payment in"] --> Q
  D["Delivery done"] --> Q
  E["Price changed"] --> Q
  Q["uniom.message queue<br/>send · edit · delete<br/>retry + backoff"] --> G["api.uniom.ir<br/>Bot API"]
  G --> P["Customer phone<br/>conversation or @channel"]
```

![Uniom chat dashboard](uniom_connector/static/description/uniom_chat_dashboard_screenshot.png)

![Chat profile panel and thread](uniom_connector/static/description/uniom_chat_thread_screenshot.png)

![Dark mode and in-chat settings](uniom_connector/static/description/uniom_chat_dark_mode_screenshot.png)

![Channel posts view](uniom_connector/static/description/uniom_channel_view_screenshot.png)

![Global search across chats and messages](uniom_connector/static/description/uniom_global_search_screenshot.png)

![In-app PDF document previewer](uniom_connector/static/description/uniom_document_preview_screenshot.png)

![Link messenger account](uniom_connector/static/description/uniom_link_wizard_screenshot.png)

![Connect Uniom account](uniom_connector/static/description/uniom_connect_wizard_screenshot.png)

![Discuss sync](uniom_connector/static/description/uniom_discuss_screenshot.png)

![Uniom messages in Odoo](uniom_connector/static/description/uniom_messages_screenshot.png)

![Uniom messages — Persian RTL](uniom_connector/static/description/uniom_messages_rtl_screenshot.png)

## Quick Start

Out of the box you get a built-in **Conversations** workspace, seven ready-made automation rules (all **off by default** so nothing is sent automatically until you explicitly enable a rule and the master switch), a template designer with field mapping & live preview, and a complete message log. Just connect your account:

1. Install the module, then link a messenger account directly inside Odoo via **Uniom → Link Messenger Account** (sign in with your Uniom phone & OTP, then link your messenger account via OTP, two-step password, or bot token — the API key and connection are created automatically).
   Already have an API key? Use **Uniom → Connect Uniom Account** and paste your `uniom_...` key from your Uniom dashboard.
2. Choose the messenger platform and inbound delivery mode (**Webhook** for public HTTPS servers or **Polling** behind NAT), then click **Connect** — the gateway verifies your account and loads your conversations.

Under **Uniom → Templates**, edit the English, Persian and Arabic drafts for quotations, orders, invoices, payments, deliveries, product announcements, price changes and contact follow-ups. These are local templates, not Meta approvals. Follow-ups are manual. For automatic messages, enable Uniom notifications, the relevant rule and **Send Automatically**. Otherwise the rule neither sends nor queues messages. Customer phone numbers are normalized automatically (e.g. `09123456789` → `+989123456789`).

## Features

| Area | What you get |
| --- | --- |
| **Conversations** | Modern built-in messenger UI inside Odoo: pin/mute/archive conversations, per-chat drafts, unread badges & online/last-seen status, per-platform icons (Bale, Rubika, Eitaa, Soroush+, Telegram), rich media cards (photos, videos, in-app PDF previewer, interactive waveform voice/audio player, locations, polls), date dividers, history pagination, **per-message actions (reply, edit, copy, forward, pin, multi-select, delete)**, profile drawer (info, bio, shared media/files/links, group members), in-chat settings (Light/Dark/Auto themes, 12 wallpapers, font size, auto-download controls, notifications), global & in-chat search, and live real-time updates |
| **Easy Setup** | Guided **Link Messenger Account** flow inside Odoo or 1-click **Connect Uniom Account** with an API key; automatic account verification and dialog sync |
| **Automated Events** | Quotation sent · sale confirmed · invoice posted (with PDF attached) · payment received · delivery done · product published · **product price change (edits the earlier channel post in place)** |
| **Recipients** | Customer mobile or explicit chat ID, per-contact opt-out, plus manual destinations (`@channel`, phone numbers, numeric IDs) |
| **Templates** | Positional (`{{1}}`) and named (`{{ partner_id.name }}`) placeholders plus Odoo `{{ object.field }}` expressions, live preview, and automatic language selection per customer |
| **Reliable Queue** | Immediate delivery with scheduled retries (every 5 min), exponential backoff, `retry_after` support, 5xx retries, **no duplicate retry on 504 "outcome unknown"**, full per-message error logging, and failure alerts on business records |
| **Inbound Traffic** | **Webhook** (`/uniom/webhook/<connection>` with secret-token verification) **or** `getUpdates` **polling** (1-minute cron, durable offset, conflict backoff) — downloads attachments, matches contacts, and logs chatter notes with deep links into the conversation |
| **Discuss Integration** | Every conversation syncs with a native Odoo Discuss channel; replies typed in Discuss are delivered through the Uniom queue with loop protection |
| **Manual Send** | **Send via Uniom** action on contacts, sale orders, invoices, and deliveries with recipient selection and optional PDF attachment |
| **Access Control** | *Uniom User* and *Uniom Manager* security groups, multi-company connections, and record rules |
| **Localization** | Full English, Persian (`fa_IR` with Jalali dates), and Arabic (`ar_001`) translations with native RTL support |

## Configuration Notes

* **Gateway URL**: inside Iran `https://api.uniom.ir`, outside Iran `https://api.uniomi.ir`. Only public HTTPS hosts are accepted.
* **Webhook (inbound)**: your Odoo instance must be reachable over public HTTPS. Click *Register Webhook* on the connection form — the module registers `setWebhook` with a generated `secret_token` and validates the `X-Telegram-Bot-Api-Secret-Token` header on every inbound request.

## Installation

```bash
git clone https://github.com/Uniom-ir/odoo-connector
cd odoo-connector
# symlink or copy uniom_connector/ into your Odoo addons path, then:
odoo-bin -d mydb -i uniom_connector
```

No external Python packages beyond `requests` (bundled with Odoo) are required.

## Development & Testing

```bash
# Run unit tests in Odoo 20.0
odoo-bin -d test --test-enable --stop-after-init \
    -i uniom_connector --test-tags /uniom_connector --without-demo=all \
    --load-language en_US,fa_IR,ar_001

# Regenerate translation files
python3 scripts/gen_i18n.py
```

CI (`.github/workflows/ci.yml`) tests each branch against its matching Odoo series (`20.0`, `19.0`, `18.0`) with `fa_IR` and `ar_001` loaded.

## Tashilgostar releases (maintainers)

In GitHub **Settings → Environments**, restrict `tashilgostar` to the `20.0` branch. Add `TASHILGOSTAR_EMAIL` and `TASHILGOSTAR_PASSWORD` as **environment secrets** for a dedicated publisher account. Do not put credentials in workflow inputs. Enable a required reviewer when available.

Under **Actions → Tashilgostar → Run workflow**, select the `20.0` branch for both series. Enter one or both published release tags in the matching fields. Run `check` first: it verifies tag CI, compares the ZIPs with module 2401 and does not submit. Run again with `publish` to replace only newer versions in one submission. **Quality review can temporarily hide the listing.** Matching releases are skipped; pending review, downgrades and changed builds at the same version block replacements. If login requires interactive verification or the save result is uncertain, check the dashboard before retrying. Publishing does not upgrade customers' Odoo databases.

## Supported Versions & Security

Branches `18.0`, `19.0`, and `20.0` share the same feature set. Recommended dependency minimums:

* `requests >= 2.32.4` (sessions are created with `trust_env = False`)
* `urllib3 >= 2.8.0`

Gateway communication is HTTPS-only; account credentials are stored encrypted on the Uniom side, and request logs are retained for at least one month for dashboard visibility and traceability.

## License

LGPL-3 (see `LICENSE`). © Uniom — https://uniom.ir
