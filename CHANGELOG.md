# Changelog

## 20.0.1.2.34 (2026-12-14)

* Restore editable WhatsApp-style drafts in Persian, Arabic and English for the seven starter rules and manual contact follow-ups. Upgrading preserves custom templates and rule choices. On quotations and orders the composer suggests the matching message for the document's current state.
* Manual rules no longer queue notifications or edit channel posts. Automatic delivery requires Uniom notifications, an active rule and **Send Automatically**. Rule previews now use the customer's language.
* GitHub releases include an installable `uniom_connector` ZIP.

## 20.0.1.2.33 (2026-12-12)

* Media Streaming & Lightbox Video/Audio Player Fixes: fixed HTTP 500 `UnicodeEncodeError` on Persian/Unicode filenames in `/uniom/media/<id>` by encoding `Content-Disposition` with RFC 5987 (`filename*=UTF-8''...`); added in-memory TTL caching, per-message singleflight locking, and pre-stream DB commits to prevent PostgreSQL row-lock contention during concurrent Range seeks; added smart MIME fallback (avoiding `application/octet-stream` for playable video/audio) and accurate `Accept-Ranges` detection for older gateways.
* Video Player, Pending Voice/Audio & Profile Media UX: keyed Lightbox `<video>` mounts (`t-key`) for clean gallery stepping across videos/photos, added live buffering spinner and Retry/Download error overlays, fixed autoplay state synchronization and Firefox fallback, sized the video player shell (`min-inline-size` + true `:fullscreen` styling + Escape fullscreen exit) so small and portrait videos never clip controls, upgraded Lightbox captions to render rich entities/mentions properly in RTL (`display: block`), added direct `download` attribute on Lightbox download links, upgraded pending voice cards to scrubbable waveforms and pending music cards with scrubbing/speed/live time, added a progress strip & live timer to the sticky audio mini-player, and enabled streaming playback for pending voice/music items inside Profile Drawer tabs.

## 20.0.1.2.32 (2026-12-12)

* Version-Adaptive Media Streaming, Real Video Thumbnails & New Gateway Capabilities: added an authenticated HTTP `Range` / `HEAD` / `206 Partial Content` streaming proxy (`/uniom/media/<id>`) and viewport-prioritized real video/photo frame thumbnail endpoint (`/uniom/media/<id>/thumb`) with automatic fallback for older gateways; upgraded pending video, photo, and voice/audio cards with crisp real thumbnails, instant Play (`▶`) streaming inside the Lightbox/audio player, and direct Save-to-Device (`↓`) buttons; added automatic gateway capability detection (`_get_gateway_capabilities`) so `Idempotency-Key` retries, `resolveUsername`, `getChatAvatars`, `setMessageReaction` + inbound `message_reaction` updates, interactive `votePoll`/`stopPoll` + inbound `poll` updates, `copyMessage` (Hide sender name), batch `deleteMessages`, `deleteChatPhoto`, and `create/edit/revokeChatInviteLink` unlock automatically on compatible Uniom gateways while degrading cleanly on older public gateway versions.

## 20.0.1.2.31 (2026-12-12)

* RTL/LTR Template Editor Fix & Persian Placeholder Translations: replaced the `position-absolute end-0` button layout in `UniomVariablesTextField` with a full-width flexbox toolbar (`.o_uniom_variables_bar`) and `top`-positioned tooltip so the `+ variable` / `+ متغیر` button stays cleanly inside the form sheet without clipping off the right edge in RTL (`fa_IR`) or overlapping body text in LTR (`en_US`); scoped `.o_uniom_bidi_body` `unicode-bidi: plaintext` strictly to text inputs/paragraphs; translated remaining English template placeholders in `fa_IR.po`.

## 20.0.1.2.30 (2026-12-12)

* Platform-Agnostic Rich Text, Entities & Inline Markdown Rendering: upgraded the chat message renderer to display all Telegram-style entities (`bold`, `italic`, `underline`, `strikethrough`, `text_link`, `url`, `email`, `phone_number`, `mention`, `text_mention`, `hashtag`, `cashtag`, `bot_command`, `code`, `pre`, `spoiler`, `blockquote`, `expandable_blockquote`) uniformly across every connected messenger platform; added a platform-agnostic inline Markdown parser (`*bold*`, `**bold**`, `_italic_`, `__underline__`, `~strike~`, `~~strike~~`, `||spoiler||`, `` `code` ``, fenced code blocks, `[Label](url)` links, `> quotes`) for messages without `entities_json`, plus an XSS-safe HTML parser for `parse_mode="HTML"` template messages, case-insensitive bare domain & phone auto-linking, unified block-level `blockquote` & expandable quote boxes, code blocks with language header and one-click copy, RTL-isolated `<bdi>` links, and clean Markdown/HTML stripping in sidebar, pinned, and reply previews.

## 20.0.1.2.29 (2026-12-12)

* Visual Polish across Sidebar & Message Cards: fixed active chat-row sender prefix contrast on `.o_active` selection (white text & media icon on blue highlight), tightened folder tab pill spacing so all four folder tabs fit inside the sidebar with zero edge clipping, removed stray purple left border on Contact / Location / Poll bubble cards, and rounded the multi-connection selector into a clean pill chip.

## 20.0.1.2.28 (2026-12-12)

* Rich Attachment Preview Modal & Dual Drag-and-Drop Overlay: replaced small composer file chips with a dedicated Attachment Preview Modal supporting full-bleed single photo/video previews, 2-column album grids, folded-corner file cards, in-modal drag-to-add, dynamic Persian/English counts (`ارسال عکس` / `ارسال ۲ عکس` / `ارسال ۲ فایل`), inline Compress Media and Group Items checkboxes, caption input with emoji bar, and a dual drag-and-drop overlay over the thread (Send compressed media vs Send without compression).
* Optimistic Media Bubbles with Live XHR Progress & Cancellation: upgraded `uploadAttachment()` to `XMLHttpRequest` with live byte-level progress events (`0% → 100%`) and `xhr.abort()` cancellation; sending media closes the preview modal immediately and inserts local blob-preview photo/video/file bubbles featuring a circular SVG progress ring, percentage / uploaded-bytes indicator, and click-to-cancel (`×`) control; allowed sending uncompressed photos/videos as `document` in `action_send_dashboard_attachment`.

## 20.0.1.2.27 (2026-12-12)

* Instant Zero-Reload Chat & Section Switching: hoisted chat, thread, attachment, profile, contact, and search caches into a module-level singleton store (`UNIOM_STORE`) backed by an IndexedDB snapshot (`uniom_chat_cache_v1`) with non-blocking startup hydration so returning to previously opened chats or navigating back from other Odoo menus renders instantaneously with zero skeletons.
* Pixel-Exact Pre-Paint Scroll & DOM Stability: saved per-chat distance-from-bottom (`bottomOffset`) and restored both thread and sidebar scroll positions synchronously inside `onPatched()` before browser paint; added structural diffing and object-identity preservation in `syncThread()`, stable date-only `messageDayGroups` keys, staleness-gated background refreshes, 4-minute per-chat metadata sync cooldowns, and restricted bubble entrance animations strictly to newly arriving messages.
* Section State & Media Cache Persistence: kept the main chat list mounted behind Settings, Contacts, and Global Search so sidebar DOM and scroll position persist across section switches; switched folder tabs to instant 0-RPC client-side filtering with per-folder scroll memory; added per-chat composer/search UI state isolation (`replyTo`, `editing`, `pendingFiles`, `messageSearch*`); added Contacts TTL SWR caching and Global Search local/tab caching; appended immutable `?unique=<checksum>` tokens to attachment and avatar URLs, cached decoded image dimensions, and rendered lightweight poster thumbnails on idle video cards.

## 20.0.1.2.26 (2026-12-12)

* Media Thumbnails & True Aspect Ratios: added `media_width`, `media_height`, `media_duration`, and `media_thumbnail` on `uniom.message` plus `last_message_thumbnail` and `last_message_attachment_mime` on `uniom.chat`; fixed broken sidebar video thumbnails (never passing MP4 URLs to `<img>`), switched photo previews to resized `/web/image/...` endpoints, extracted real JPEG video posters lazily via `ffmpeg` when available, preserved natural portrait/square/landscape aspect ratios for thread photos and videos, and displayed video frame thumbnails + duration badges + pending media downloads in the Profile Media grid.
* Custom Media Viewer Video Player: replaced native browser `<video controls>` inside the lightbox with a custom dark-glass video player featuring click play/pause with center pulse feedback, double-click ±10s seek, buffered + played interactive scrubber with hover timestamp preview, volume slider + mute, playback speed selector (`0.5x`–`2x`), Picture-in-Picture, fullscreen, and keyboard shortcuts (`Space`/`K`, `J`/`L`, `←`/`→`, `M`, `F`).
* Seamless Auto-Fetch Scrolling & Multi-Layer Caching: added `IntersectionObserver`-driven and scroll/wheel auto-fetching of older thread history with same-second `exclude_ids` pagination and anchor scroll preservation; added infinite-scroll pagination (local DB + background gateway history pull) to the Profile Info pane (`Media`, `Files`, `Links`, `Music`, `Voice`, `Members`); upgraded client caching with an LRU thread buffer (`25` chats), hover/idle thread prefetching, per-chat Profile cache, `sessionStorage` chat-list snapshot, progressive lazy chat-list rendering, `content-visibility: auto`, and viewport-aware offscreen video pausing.

## 20.0.1.2.25 (2026-12-11)

* Self-Message Direction Auto-Repair: added `uniom.connection._repair_own_message_directions()` triggered automatically when `getMe` hydrates `account_details` (`_ensure_own_user_id` / `action_test_connection`) and on-the-fly in `uniom.chat.get_thread_page()`, automatically flipping any legacy historical self-sent messages that were previously imported as `direction='in'` to `direction='out'` and recomputing sidebar preview directions.

## 20.0.1.2.24 (2026-12-11)

* Public Documentation & Persian Localization Polish: rewrote Persian and English READMEs, App Store description (`index.html`), manifest description, and changelog for end users; replaced unnatural Persian terms across `fa_IR.po` and docs (`دروازه` → `درگاه`, `جادوگر` → `دستیار`, `نظرسنجی` for polling → `دریافت دوره‌ای`) with natural Persian copy.

## 20.0.1.2.23 (2026-12-11)

* Live QA User-Journey Polish & Bug Fixes: fixed `loadOlder()` scroll-position preservation using DOM element-anchor offset + `_stickToBottom` guard, fixed Mobile (`<= 925px`) thread header action wrapping so all actions stay inside the single-row floating pill, fixed Group Profile `Members` / `Links` / `Files` / `Music` / `Voice` vertical list layout (separating `.o_is_grid` vs `.o_is_list`), fixed `.o_uniom_forward_header` inline collision, moved multi-select checkboxes cleanly into the row gutter with zero bubble overlap, fixed Forward modal `Escape` closing, auto-dismissed formatting toolbar when opening Emoji picker, upgraded Emoji search to match individual emojis by Persian & English keywords instead of dumping full categories, kept Contacts search inside the Contacts tab, eliminated sidebar platform-badge bleed over the floating bottom nav bar, improved active-row preview author & dark media checkmark contrast, prevented Lightbox portrait caption clipping, fixed deleted-message edited badge, fixed Bidi punctuation on Contact phones / Polls / Hashtags, localized Persian digits across counters and voice durations, added connection dropdown affordance, added Settings bottom clearance, replaced raw Python network exception reprs with friendly localized messages, and updated PO/POT catalogs.

## 20.0.1.2.22 (2026-12-11)

* Group & Channel Detection Fix: added `_normalize_chat_type()`, `_sync_identity_from_payload()`, and `_get_or_create_from_payload()` on `uniom.chat` so inbound webhook/polling updates (`_process_inbound_update`), `action_sync_pinned` (`getChat`), `action_sync_presence`, `action_load_history`, and `_upsert_dialog` always detect and sync `group` / `supergroup` / `channel` types and titles immediately (never leaving inbound groups/channels stuck at `unknown` or bound to an individual sender's contact), and push updated metadata live to the open thread header and sidebar folders.

## 20.0.1.2.21 (2026-12-11)

* Live `@username` Mention Resolution: added `uniom.chat.action_resolve_username` backed by local lookup plus live gateway `getChat("@username")` resolution so clicking `@mention` links (such as `@Masaf`) resolves and hydrates existing conversations (opening the Profile card when mentioning the active chat) or opens newly resolved public channels/users directly instead of failing when local `messenger_username` was blank.

## 20.0.1.2.20 (2026-12-11)

* Stability & RPC Pool Hardening: suppressed per-row `uniom.message/new` bus broadcasts during historical backfill (`uniom_backfill=True`) to eliminate the 40+ concurrent `action_mark_read` / `get_sidebar_snapshot` request storm that interrupted `get_thread_page` on heavy chats; debounced and deduplicated `markRead`, skipped redundant `action_mark_read` gateway calls when opening already-read chats, made bus-triggered thread/sidebar refreshes silent, added sequence guards and automatic retry on transient `ConnectionLostError` in `loadThread`, switched on-demand `action_download_media` to non-blocking silent RPC, and bounded `getFile` / download timeouts so slow upstream media never stalls workers for >60s.

## 20.0.1.2.19 (2026-12-11)

* Floating-Island Messenger UI & Media Cards: refined floating rounded sidebar and profile panels (`24px`), pill thread header (`32px`), white pill date dividers, soft-blue folder tabs, floating bottom nav bar, full-bleed edge-to-edge visual media cards for photos/videos and undownloaded media (frosted blurred backdrop, centered 56px circular download/play button, localized Persian file-size and duration pills, clean block-padded captions), hierarchical Settings (`Chat Settings`, `Animations and Performance`, `Notifications and Sounds`, `Data and Storage` with per-media × per-chat-type auto-download checkboxes + max size + auto-load history, `Folders and Display`, `Accounts and Connections`), vibrant solid colored Profile cards with zero raw Chat ID noise, dark-mode wallpaper CSS variable fix (`--sp-canvas-bg`), stacked Voice Mini-Player & Pinned Bar placement with 100% waveform span, and full Persian/Arabic PO + POT synchronization (all 301 JS and 250 Python strings loaded cleanly).
* History, Media & Preview Reliability: fixed one-sided Rubika history messages via lazy `_ensure_own_user_id()` (`getMe`) and direction reconciliation, fixed empty chat history & `loadOlder()` pagination lockouts across all chats, added automatic sidebar last-message preview warming (`action_warm_previews` + cron + background UI warming) for cold dialogs returned without top messages by `getDialogs`, persisted `media_file_id`/metadata with on-demand `action_download_media()` & retryable media cards for upstream storage errors, fixed Odoo 20 `tools.config["test_enable"]` commit guard, and patched Odoo core `Attachment.generateVideoThumbnail` against non-finite video durations in Firefox/Chromium.
* Actions & API Fixes: fixed Bale/Rubika `action_toggle_pin` friendly error + multi-pin preservation, `action_edit_body` duplicate-send bug + `editMessageCaption`, `action_delete_message` gateway error preservation + attachment/Discuss cleanup, `action_sync_chat_states` list argument handling, `action_send_dashboard_album` group/channel scoping & Discuss mirror, `action_sync_dialogs` pagination, multi-connection Contacts chat creation, server-backed Profile tabs, Global Search on focus, and refreshed sanitized demo screenshots.

## 20.0.1.2.18 (2026-12-11)

* Built-in Messenger UI upgrade: two-piece composer + floating Send/Mic button, floating rich-text selection toolbar + right-click formatting menu + inline link URL input (`parse_mode="HTML"` / `entities`), `@mention`/`/command` autocomplete, upgraded 24rem Emoji picker (Persian + English search), in-place Voice recorder with live waveform, interactive scrubbable Voice/Audio player + `1x/1.5x/2x` speed + sticky header mini-player, color-coded Document cards + in-app PDF.js Document previewer, channel post view (edge-to-edge cards, Quick-Forward button, read-only Mute/Unmute bar, admin Silent Broadcast toggle), Global Sidebar Search (`Chats/Messages/Media/Files/Links`) + In-Chat Search (`1/N` cycling & `<mark>` highlights), Forward modal with selected recipient chips & caption, 2-line segmented Pinned bar, push-layout Right Profile panel, full-height In-Chat Settings drawer (Light/Dark/Auto theme, 12 light & 12 dark wallpapers, font size, bubble side, send shortcut, density, animations, sound/desktop notifications), per-chat drafts, Pin/Mute/Archive conversations, and smooth motion curves & LIFO Escape cascade.
* Performance & chat loading buffer: stored `last_message_attachment_id`, single-RPC `get_sidebar_snapshot` & `get_thread_page` (60-message page + inline attachments + off-page `around_message_id` jump + live return on Scroll-to-Bottom), silent background polling (no stuck Odoo `Loading...` spinner), and fixed live delete UI pruning & `action_edit_body` preview preservation.
* Backend, APIs & Security: fixed Odoo 20 webhook `SUPERUSER_ID`/company context for Discuss mirror & chatter, bot-token linking `api_body_field`, SSTI shielding in template rendering, non-admin Discuss mirror ACLs & reverse-bridge permission checks, `action_sync_pinned` dead logic, `action_forward` attachment copy & cross-connection handling, `ReadTimeout` 504 no-retry guard, channel/group identity preservation (no partner name/avatar overwrite), and avatar controller socket cleanup & SVG rejection.
* Templates, Automation & Account Onboarding: template `Approve` action, 0-record preview demo fallback, header media/button dispatch wiring, automation master-switch & empty-template warning banners, visible off-by-default rules list (`active_test=False`), 5-step Link Messenger wizard with `GET /platforms/credentials` 1-click reuse & OTP resend & QR rendering, visual platform picker in Connect wizard, `Received` badge in Messages log, and refreshed sanitized demo screenshots.

## 20.0.1.2.17 (2026-12-10)

* Existing databases: archive the shipped automation rules and switch them to manual sending on upgrade (the noupdate data never picked up the new defaults).

## 20.0.1.2.16 (2026-12-10)

* Align the event tests with opt-in automation (enable the rule + master switch explicitly).

## 20.0.1.2.15 (2026-12-10)

* Automation is off by default: rules ship inactive, send manually by default, and the master switch defaults off. Enable a rule from its toggle only when you want automatic sends. Rules can be deleted from the list/form as usual.

## 20.0.1.2.14 (2026-12-10)

* Fix template Variables on new templates: templates default to the invoice model so the field selector has a model, dotted named placeholders ({{ partner_id.name }}) are accepted and auto-mapped, and the variable model field is stored for the selector.
* Invoice/payment automation rules now send only on posting, and only once per template+record; editing an invoice no longer re-sends it.
* Deleting an outgoing chat message now removes the local row after the gateway delete (author or manager only).

## 20.0.1.2.13 (2026-12-07)

* Restore channel posts as clean media cards (image + in-bubble caption + time) and remove the conflicting transparent/loose-bubble rules.

## 20.0.1.2.12 (2026-12-07)

* Add manager-only conversation deletion with gateway cleanup and explicit access checks, plus chat-menu delete actions.
* Finish channel post caption alignment and translations.

## 20.0.1.2.11 (2026-12-07)

* Render channels as centered media-first post cards with captions on the wallpaper, without the per-post sender header or white frame.

## 20.0.1.2.10 (2026-12-07)

* Fall back to the profile-photo URL when a platform exposes avatar URLs but refuses getFile, so Bale/Rubika avatars can use the server-side proxy.

## 20.0.1.2.9 (2026-12-07)

* Fix leave-chat for non-managers (sudo gateway call and local unlink), refresh chat-list ticks after state sync, and ignore bot commands in mention lookups.
* Fix recorded voice uploads by carrying an explicit voice kind through the send RPC.
* Size forward-picker avatars globally and hide message actions on service events.

## 20.0.1.2.8 (2026-12-07)

* Refine the forward picker preview naming and styles, and use blue double ticks for delivered/read states in bubbles and chat-list previews.
* Colour @mention actions and keep group-preview sender prefixes consistent.

## 20.0.1.2.7 (2026-12-07)

* Rewrite the forward picker layout: message preview,
  real avatars, empty state and a proper selection footer.
* Show single/double/read chat-list ticks and sender prefixes in group
  previews; keep bubble ticks aligned with delivered/read states.
* Render group/channel service events (join, leave, rename, pin) as centered
  system messages and translate the new strings.

## 20.0.1.2.6 (2026-12-07)

* Render @mentions and #hashtags as actions: mentions resolve to a local
  conversation, hashtags open the in-conversation search.
* Add a WhatsApp-style confirmation flow for leaving groups and channels and
  wire it to the gateway leaveChat endpoint.
* Add the missing notifyError helper used by dashboard actions.

## 20.0.1.2.5 (2026-12-07)

* Replace the template notification preview with a modal WhatsApp-style
  message preview showing header, rendered body, footer and buttons.
* Add the missing preview model access rule and fix preview SCSS compilation.

## 20.0.1.2.4 (2026-12-07)

* Add the WhatsApp-style `+ variable`  inserter to template body fields with
  positional numbering and the ten-variable cap.
* Match the Applies to label (مخاطب) and finish template/member/poll label
  translations.

## 20.0.1.2.3 (2026-12-07)

* Keep the last visited thread and scroll position in memory so switching
  conversations is instant instead of re-fetching the whole thread.
* Fix poll modal option initialization and move the Create action into the
  modal header.
* Group/channel Members tab, in-conversation message search, channel view
  counts, historical media repair, and custom voice playback are included.
* Release workflow now publishes tagged versions to GitHub Releases.

## 20.0.1.2.2 (2026-12-07)

UI polish, channel and delivery fixes:

* Full-screen media lightbox and forward/selection/dialog overlays moved to a
  body portal so they are never clipped by the chat pane.
* Inline message editing in the composer with an embedded edit preview.
* Refined context menu (176x32, 14px), copy-message deep link that
  opens and highlights the target bubble, message selection with confirmed
  bulk delete and multi-message forwarding.
* Expanded searchable emoji picker with recent emojis and eight categories.
* Real microphone voice recording (MediaRecorder) with timer, cancel/send and
  correct ``sendVoice`` classification; explicit photo/video and file
  attachment actions; larger pending-file previews.
* Chat-list media thumbnails, poll options and channel view counts.
* Direction detection now trusts only the actual author fields, ignores
  forward/via-bot metadata, and honors native outgoing flags and self-chat.
* Template button labels match the WhatsApp editor; templates retain all
  header/body/footer/button/variable fields.
* Channel history loads through the existing gateway pagination path and
  channel posting works from the dashboard composer.

## 20.0.1.2.0 (2026-12-02)

Messenger parity round:

* Reply: quoting from the bubble menu, a composer preview and quoted blocks
  in the thread; the reply id travels to the gateway (``reply_to_message_id``)
  where the platform supports it.
* Pin/unpin messages with a pinned bar, a pinned list, jump-to-message and
  `getChat` reconciliation (platforms without pins keep the local pin).
* Telegram-style media lightbox for photos/videos (arrows, Esc, download),
  click-to-open from the bubble.
* Paste and drag-and-drop attachments with thumbnail previews before sending;
  uploads announce ``upload_photo``/``upload_video``/``upload_document``.
* Resizable conversation list (drag handle, persisted per browser).
* Message entities are stored and rendered safely (bold, italic, underline,
  strike, code/pre, spoiler, quotes, mentions/hashtags, links).
* Presence: last-activity is refreshed in the background instead of a manual
  button; the placeholder no longer shows "presence unavailable" when the
  gateway has no data. Profile photos are cached on the contact when the
  platform allows their download.
* Removed the manual refresh/presence buttons and the demo data file.
* Read/delivery ticks refresh from ``getMessageStates`` while the thread is
  open; older history keeps loading when scrolled to the top.
* Chat list bottom no longer clips rows under the viewport edge.


## 20.0.1.1.3 (2026-12-01)

* Link wizard: replay the gateway session cookies against the *current*
  gateway host as host-only cookies, and only keep the secure flag on HTTPS.
  A cookie issued by another host (self-hosted gateway, dev backend on
  localhost) — or the same host over the allow_http opt-in — was silently
  dropped by requests, so every authenticated call answered "Missing
  authentication credentials". Found and verified against a live gateway.


## 20.0.1.1.2 (2026-12-01)

Developer-review follow-up (16-point report):

* Mirrored Discuss membership is reconciled when a user's groups/company
  change and by an hourly sweep — revoked operators lose thread access.
* Raw inbound diagnostics are manager-only and expire after seven days.
* Bot keys, PATs and webhook secrets are scrubbed from every log record.
* "Mark unread" picks the newest incoming row deterministically.
* Review items 1-6, 8-13 and 15 were already enforced by the 2.1.0 security
  round and are covered by the suite.
* CI now tests each branch against its own Odoo series (the manifest version
  prefix is rejected by other series); 20.0 is the default branch.


## 20.0.1.1.1 (2026-12-01)

* Fresh installs grant the installing user (and the admin account) the Uniom
  Administrator group, so the app is visible right after installation instead
  of needing manual group assignment.
* Persian wording: the message action is «بازارسال» (Eitaa's term), not
  «بازفرست»; listing text and screenshots caption follow.


## 20.0.1.1.0 (2026-11-27)

Telegram-style message actions and Odoo 20 polish:

* Every bubble gets a context menu: copy, forward, edit, mark as unread and
  delete. Incoming rows are hidden locally (the gateway cannot recall them),
  outgoing ones are deleted on the messenger.
* Forward picker clones the body and attachment into any other conversation
  through the normal queued pipeline.
* "Mark as unread" flags the newest incoming message and survives bus and
  polling refreshes until the conversation is opened again.
* The dashboard follows the user language for direction (fa/ar RTL) instead
  of relying on Odoo's global flag; narrow screens show one pane at a time
  with a back button, like the messenger apps.
* SCSS fixes: undefined variables and `min(px, vw)` broke compilation, so the
  dashboard had been falling back to unstyled markup.
* Bus notifications target res.users on 20 (res.partner channels no longer
  deliver); the list/chrome styling now matches the Odoo 20 backend.

## 20.0.1.0.2 (2026-11-24)

Security, store and customer-feature round:

* Queue authorisation: approved user + content fingerprint; any change to
  body/destination/document/attachment invalidates it and dispatch refuses.
* Gateway-owned fields can only be changed by module actions.
* Attachments must be bound to the message and readable by the approving user.
* Discuss mirrors are flagged, the link is readonly+unique, plain channels are
  never touched, forwarding is savepoint-isolated.
* Inbound contacts and rules are company-scoped; ambiguous phones stay unlinked.
* HTTPS-only gateway, hardened requests session (CVE-2024-47081), sanitized
  exception chains, company-scoped bus pushes, no remote avatar URLs.
* Rule "test" is a preview and never sends to a customer.
* Link wizard wipes cookies/OTP/2FA/tokens on cancel; distinct OTP labels.
* Send via Uniom: template picker, file/PDF attachments, language fallback.
* Templates: WhatsApp-style Variables tab ({{1}} mapped to safe field paths).
* Store: Persian description with privacy/retention section; manifest name
  <= 25 chars, support address; docs list supported versions and CVEs.
* Suite: 133 tests green.

## 20.0.1.0.1 (2026-11-16)

Verification round on the Odoo 20 port (same fixes as 18.0.2.0.3):

* Read/delivery ticks parse the gateway's ``{items: [...]}`` envelope.
* Price rules refresh the newest message per channel.
* Delivery templates guard the optional ``carrier_id`` field.
* Send wizard validates every destination before queueing.
* Cancel covers failed rows; the dashboard uses the server action.
* Partner matching accepts local phone spellings (phone-only on 20).
* Webhook: route-level body cap, 5xx on transient failure, 50 MiB media cap.
* "Open in Discuss" opens the conversation (``mail.action_discuss``).
* ``edited_channel_post`` subscribed by polling and setWebhook.
* CI covers 17/18/19/20 and tests the triggering commit.
* Store screenshots reshot from demo data (a live identity leaked).
* Suite: 112 tests green.

## 20.0.1.0.0 (2026-11-15)

First Odoo 20 port: OWL 3 dashboard (proxy/signal, ``t-out``, signal refs),
Material Symbols icons, unified ``ir.access`` security, typed
``ir.config_parameter`` getters, ``BinaryBytes`` writes, ``models.Constraint``
uniqueness, ``_rec_names_search`` display names, and ``phone``-only contacts.

## 18.0.2.0.2 (2026-11-15)

Merge-review fixes (backend + frontend teams):

* Read/delivery ticks now work: new 5-minute cron refreshes states for
  recent outbound messages via getMessageStates (was wired to nothing).
* Messenger delete is outbound-only: inbound rows carry gateway ids too,
  so both delete paths now guard on direction.
* Skipped poison updates keep a dead-letter payload on the connection
  for support replay; chatter posts are best-effort guarded.
* History backfill no longer flips directions when the own id is unknown.
* Link-wizard key minting is row-locked against double-click/retried RPC.
* Deep links use the Odoo router (locked key + ROUTE_CHANGE) instead of
  the hash, so chatter links open the right conversation on /odoo/ URLs.
* Wizard/settings translations fixed: whole-term model_terms (42 terms),
  word-boundary substring fallback — no more "نظرسنجیing" corruption.
* Removed dead scroll-pin flag and unused labels; declared the
  decoration dependency in the connections list.
* Suite: 105 tests green; Persian/Arabic at 586/586.

## 18.0.2.0.1 (2026-11-15)

* Polling can no longer wedge on a poison update: the offset hold is now
  bounded (5 retries, then the update is skipped with an error log).
* Wizard follow-up steps run inside a savepoint, so a DB error surfaces
  as a best-effort note instead of aborting the wizard transaction.
* Suite: 102 tests green; Persian/Arabic at 584/584.

## 18.0.2.0.0 (2026-11-15)

Messenger rework — the chat surface is now a real client, live-validated
against api.uniom.ir (Bale) and Odoo 18:

* **Inbound that works everywhere**: getUpdates polling mode (1-min cron,
  offset persisted, 409 conflict backoff) alongside webhook; the setup
  wizard picks a mode, falls back to polling when the URL is not public,
  and seeds conversations from getDialogs.
* **Unread that means unread**: per-message read state, per-chat counters,
  total pill, mark-read on open (plus best-effort markChatRead).
* **Media**: photo/document/video/audio/voice/sticker/location/contact/poll
  inbound with captions-or-labels, getFile downloads into attachments;
  composer sends photos/documents via sendPhoto/sendDocument.
* **Presence**: last-seen label/timestamp from getChatActivity, synced on
  open and by a 6-hour cron; typing action broadcast while composing.
* **History**: per-chat backfill from getChatHistory, deduped by gateway
  id (ids now stored as text — Bale ids exceed int32).
* **Live updates**: bus push (ids only, no body leak) with polling
  fallback; day dividers, ticks, retry/cancel bubbles, optimistic sends.
* **Discuss-native**: every conversation mirrors into a Discuss channel
  (visible under Direct Messages); replies typed in Discuss forward back
  through the Uniom queue with loop guards; company-scoped membership.
* **Platform brands**: per-messenger icons (Bale/Rubika/Eitaa/Soroush+/
  Telegram) in sidebar rows, thread header and kanban cards.
* **In-Odoo linking**: Link Messenger Account wizard mirrors the Uniom
  panel — Uniom phone+OTP sign-in (cookie session + CSRF), messenger
  phone+OTP/2FA-password/bot-token linking, API key minting, connection
  creation with dialog seeding.
* **Odoo integration**: failure to-dos on business records, chatter posts
  with deep links, connection health (webhook status, poll errors,
  dialog sync), Persian/Arabic at 579/579.
* Registering a webhook never drops the pending queue anymore.
* **Hardening (2026-11-15)**: company record rules on chats/messages,
  API-key redaction in logs/errors, per-chat gateway-id scoping for
  edits/backfill, wizard inbound activation with polling fallback,
  poll offset held on failed updates for retry, friendly gateway errors
  everywhere, secrets wiped from the link wizard, audio/video players in
  bubbles, profile-photo caching, read/delivery states from
  getMessageStates, seen/view counts, message edit/delete from the
  thread, RTL + English README split.
* Suite: 101 tests green (polling, media, presence, dialogs, history,
  read receipts, failure activities, attachments, link wizard, Discuss,
  review-fix regressions).

## 18.0.1.2.1 (2026-10-30)

* Demo: the prospect conversation now keeps its intended 9-hour-old timestamp
  (the failed demo message had no date, so it sorted first as "now").
* Store screenshots of the messenger dashboard captured live with DOM
  render assertions; superseded kanban/form conversation shots removed.
* Translations regenerated from a fresh Odoo export (281 terms; all
  dashboard strings translated in fa/ar).

## 18.0.1.2.0 (2026-10-30)

* **Messenger dashboard**: the Conversations menu now opens a WhatsApp-Web-style
  two-pane client action (OWL) — conversation list with avatars, previews and
  counters on one side; chat **bubbles** (incoming left, outgoing right) with
  per-message state icons and a bottom composer (Enter to send) on the other.
  Auto-refreshes every 8 s; fully mirrored under RTL.
* The kanban/form views remain available behind the dashboard's Manage button.
* New `action_send_dashboard_reply` on uniom.chat (reply pipeline shared with
  the form reply box); tests extended (53 total).

## 18.0.1.1.1 (2026-10-30)

* Fix: conversations kanban crashed on render (kanban template name and the
  removed `kanban_image` helper) — now a plain `/web/image` avatar.
* Fix: inbound chat ids are canonicalized, so differently-spelled gateway ids
  never split a conversation; explicit thread links are trusted on create.
* Uniqueness constraint on (connection, chat id) with a savepoint-safe
  race recovery; inbound records anchored to the connection's company.
* Reply box reports failures and keeps failed drafts queued instead of
  clearing silently; drafts validated before any send.
* Settings "Connect Account" gated to Uniom managers; misc hardening.

## 18.0.1.1.0 (2026-10-30)

* Conversations: messenger-style UI (WhatsApp-connector parity) — every
  inbound/outbound message auto-opens a thread, kanban of conversations,
  thread form with IN/OUT badges and a **reply box** that sends via Uniom.
* **Connect Uniom Account** wizard: login-style onboarding (API key +
  Connect; gateway-confirmed account name), from the Uniom menu and Settings.
* Partner smart button now opens their conversations.
* Translations extended to 272 terms (fa/ar), new screenshots, go-to-market
  notes removed from the public repo.

## 18.0.1.0.0 (2026-10-29)

Initial release.

* Uniom connections (one API key per messenger account), gateway health check via `getMe`.
* Event automation rules: quotation sent, sale confirmed (PDF), invoice posted (PDF),
  payment received, delivery done, product published, product price changed with
  `editMessageText` in-place editing.
* Message queue with retry/backoff cron, `429 retry_after`, 504 no-retry policy,
  full in/out log and chatter notes.
* Templates with `{{ object.field }}` rendering and per-language variants (en/fa/ar).
* Inbound webhook controller with secret-token verification and contact matching.
* "Send via Uniom" wizard on partners, sale orders, invoices, deliveries.
* Security groups, multi-company record rules, master switch in Settings.
* UI translations: English (source), Persian (fa_IR), Arabic (ar_001).
* Hardening: SSRF-guarded HTTP client (public hosts only, no redirects,
  parser-confusion resistant), allowlisted PDF reports with per-user record
  access checks, API-key-safe error reporting, webhook auth-before-parse
  with size cap.
