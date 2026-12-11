# Connect your messengers with Uniom

**[فارسی](README.md) | English**

Connect Odoo to the messengers your customers actually use — **Bale,
Rubika, Eitaa, Soroush+ and Telegram** — through the
[Uniom](https://uniom.ir) gateway. When an order is confirmed, an invoice
is issued, a payment lands or a delivery ships, the customer gets a
message on their phone; your channel stays in sync with product news and
price updates — including **editing the price post in place**.

```mermaid
flowchart LR
  A[Sale confirmed] --> Q
  B[Invoice posted] --> Q
  C[Payment in] --> Q
  D[Delivery done] --> Q
  E[Price changed] --> Q
  Q[uniom.message queue<br>send · edit · delete<br>retry + backoff] --> G[api.uniom.ir<br>Bot API]
  G --> P[Customer phone<br>conversation or @channel]
```

![Uniom chat dashboard](uniom_connector/static/description/uniom_chat_dashboard_screenshot.png)

![Chat profile panel and thread](uniom_connector/static/description/uniom_chat_thread_screenshot.png)

![Dark mode and in-chat settings](uniom_connector/static/description/uniom_chat_dark_mode_screenshot.png)

![Channel posts view](uniom_connector/static/description/uniom_channel_view_screenshot.png)

![Global search across chats and messages](uniom_connector/static/description/uniom_global_search_screenshot.png)

![In-app PDF document previewer](uniom_connector/static/description/uniom_document_preview_screenshot.png)

![Link messenger account](uniom_connector/static/description/uniom_link_wizard_screenshot.png)

![Connect Uniom account](uniom_connector/static/description/uniom_connect_wizard_screenshot.png)

![Discuss mirror](uniom_connector/static/description/uniom_discuss_screenshot.png)

![Uniom messages in Odoo](uniom_connector/static/description/uniom_messages_screenshot.png)

![Uniom messages — Persian RTL](uniom_connector/static/description/uniom_messages_rtl_screenshot.png)

## Zero Setup

After install you get **Conversations** (the Splus-style messenger UI),
seven ready-made automation rules (all **off by default** so nothing is
ever sent automatically until you explicitly enable a rule and the master
switch), the template designer with field mapping & preview, and the
message log. The only remaining step is connecting:

1. Install the module, then link a messenger account from inside Odoo
   with **Uniom ← Link Messenger Account** (Uniom phone+OTP sign-in,
   then messenger phone+code/two-step/bot-token — the Uniom panel flow;
   the API key is minted and the connection created for you).
   Prefer a key? Paste a `uniom_...` key from your Uniom dashboard
   (account ← API keys) with **Uniom ← Connect Uniom Account**.
2. Pick the messenger and the inbound mode (webhook/polling) and press
   **Connect** — the gateway answers with the account name and the
   connection is live.

Rules only fire when a connection exists, so installing the module never
surprises anyone with a send. Nothing else is needed: customer mobile
numbers are canonicalized automatically (`09123456789` ←
`+989123456789`).

## Features

| Area | What you get |
| --- | --- |
| Conversations | Splus-style messenger UI: unread & pinned/muted/archived chats, per-chat drafts, presence/last-seen, per-messenger icons (Bale/Rubika/Eitaa/Soroush+/Telegram), media bubbles (photo/video/file/voice/location/poll), sticky day dividers, history loading, optimistic sends with retry/cancel, **per-message menu (reply, edit, copy, forward, pin, select, delete)**, right info panel (profile, bio, shared media/files/links, members), in-chat settings drawer (Light/Dark/Auto theme, wallpapers, font size, animations, sound/desktop notifications), live bus updates with polling fallback |
| Setup | **Link Messenger Account** wizard — Uniom phone+code sign-in then messenger phone+code/two-step/bot-token linking (the panel flow, inside Odoo); or **Connect Uniom Account** by pasting an API key. Both: messenger + inbound mode (webhook/polling), gateway-verified account, conversations seeded from getDialogs |
| Events | Quotation sent · sale confirmed · invoice posted (with PDF attached) · payment received · delivery done · product published · **product price change (edits the earlier channel post)** |
| Recipients | Customer mobile / explicit chat id, per-contact opt-out, plus manual destinations (`@channel`, mobiles, numeric ids) |
| Templates | WhatsApp-style positional (`{{1}}`) and named (`{{ partner_id.name }}`) variables plus Odoo `{{ object.field }}` expressions, live preview, per-language template picked by the customer's language |
| Queue | Immediate send with retry cron (every 5 min), exponential backoff, honors `retry_after`, 5xx retries, **no retry on 504 "outcome unknown"** (Uniom API policy), full per-message error log, failure reminder on business records |
| Inbound | Webhook (`/uniom/webhook/<connection>` with secret-token verification) **or** getUpdates polling (1-minute cron, durable offset, conflict backoff) — media downloads to attachments, contact matching, chatter posts with deep links into the thread |
| Discuss | Every conversation mirrors into a native Discuss channel (direct messages); replies typed in Discuss go out through the Uniom queue with a loop guard |
| Manual send | **Send via Uniom** button on contacts, sale orders, invoices and deliveries (composer with recipient list + optional PDF) |
| Access | *Uniom user* and *Uniom manager* groups, multi-company connections and record rules |
| Languages | UI translated to Persian (fa_IR) and Arabic (ar_001); RTL follows the Odoo-native direction when the user switches to Persian/Arabic |

## Configuration Notes

* **Gateway address**: inside Iran `https://api.uniom.ir`, outside Iran
  `https://api.uniomi.ir`. Only public HTTPS hosts are accepted
* **Webhook (inbound)**: your Odoo must be reachable on a public HTTPS
  URL. Press *Register Webhook* on the connection form — the module
  calls `setWebhook` with a generated `secret_token`, and Uniom later
  pushes updates with the `X-Telegram-Bot-Api-Secret-Token` header,
  verified on every call.

## Install

```bash
git clone https://github.com/Uniom-ir/odoo-connector   # or your mirror
cd odoo-connector
# symlink or copy uniom_connector/ into your addons path, then:
odoo-bin -d mydb -i uniom_connector
```

No Python package beyond `requests` is needed (shipped with Odoo).

## Development & Tests

```bash
# unit tests inside Odoo 20.0
odoo-bin -d test --test-enable --stop-after-init \
    -i uniom_connector --test-tags /uniom_connector --without-demo=all \
    --load-language en_US,fa_IR,ar_001

# regenerate translation templates
python3 scripts/gen_i18n.py
```

CI (`.github/workflows/ci.yml`) tests each branch on its own Odoo series
(20.0 on Odoo 20, 19.0 on 19, 18.0 on 18) with `fa_IR`/`ar_001` loaded. `screenshots.yml` (via workflow_dispatch)
boots Odoo with demo data and captures the store screenshots with
Playwright.

## Supported versions and dependencies

Branches `18.0`, `19.0` and `20.0` carry the same features. The only Python dependency is `requests`:

* `requests >= 2.32.4` (CVE-2024-47081: older releases can leak `~/.netrc`
  credentials; the module builds its own session with `trust_env = False`)
* `urllib3 >= 2.8.0` (GHSA-gh4c-6fx4-qh6g: CPU loop on chunked-deflate replies)

The gateway is HTTPS-only; account credentials are encrypted at rest on the
Uniom side, and the gateway keeps request logs for at least one month for the
dashboard and legal traceability.

## License

LGPL-3 (see the `LICENSE` file). © Uniom — https://uniom.ir
