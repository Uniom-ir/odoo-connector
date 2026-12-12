# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Uniom connections: one API key of a Uniom account plus the gateway base
URL. Each key is bound to exactly one messenger credential (Bale, Rubika,
Eitaa, Soroush+ or Telegram), so "which messenger" is a property of the
connection, not of each message."""

import base64
import io
import json
import logging
import mimetypes
import os
import secrets
import shutil
import subprocess
import tempfile
from datetime import datetime, timedelta, timezone

import requests
from psycopg2 import IntegrityError

from odoo import SUPERUSER_ID, _, api, fields, models
from odoo.exceptions import UserError, ValidationError
from odoo.tools import html_escape

from markupsafe import Markup

from .uniom_tools import DEFAULT_BASE_URL  # noqa: F401 (re-exported for other models)
from .uniom_tools import (
    UniomAPIError,
    canonicalize_chat_id,
    install_secret_redaction,
    validate_public_http_url,
)

_logger = logging.getLogger(__name__)
install_secret_redaction(_logger)

API_KEY_RE_PREFIX = "uniom_"
# connection timeout, read timeout — the gateway streams long sends, so the
# read budget is generous but finite.
REQUEST_TIMEOUT = (10, 50)

# getUpdates: the cron asks for a bounded page and returns immediately.
POLL_LIMIT = 50
# a 409 means a webhook is still registered on the gateway: stop hammering
# it and let the user finish the cutover.
POLL_CONFLICT_BACKOFF_MINUTES = 10
# a failing update holds the poll offset for retry; past this many
# consecutive failures it is skipped loudly so polling never wedges.
MAX_POLL_FAILED_STREAK = 5
# inbound files are streamed into ir.attachment; the gateway accepts files
# up to 50 MiB, so cap there (still bounded, never unbounded streaming).
MAX_MEDIA_BYTES = 50 * 1024 * 1024
# update keys that carry a Message object, in the order they are looked up.
UPDATE_MESSAGE_KEYS = (
    "message",
    "edited_message",
    "channel_post",
    "edited_channel_post",
    "business_message",
    "edited_business_message",
)


def _phone_candidates(chat_id):
    """Stored-contact phone spellings equal to one gateway chat id.

    Contacts are often typed locally (09123456789) while the gateway keys
    chats as +989123456789; matching only the canonical form would create a
    duplicate contact and split the thread.
    """
    if not chat_id or not chat_id.startswith("+"):
        return [chat_id] if chat_id else []
    candidates = [chat_id]
    digits = chat_id[1:]
    if digits.startswith("98") and len(digits) > 4:
        candidates.append("0" + digits[2:])
    return candidates


_HTTP_SESSION = None


def _session():
    """One hardened requests session for every gateway call.

    ``trust_env = False`` keeps ``.netrc``/proxy environment credentials out
    of requests (CVE-2024-47081) and makes egress predictable.
    """
    global _HTTP_SESSION
    if _HTTP_SESSION is None:
        _HTTP_SESSION = requests.Session()
        _HTTP_SESSION.trust_env = False
    return _HTTP_SESSION


def _request(method, url, **kwargs):
    """All outbound HTTP goes through the hardened session."""
    kwargs.setdefault("timeout", REQUEST_TIMEOUT)
    kwargs.setdefault("allow_redirects", False)
    return _session().request(method, url, **kwargs)


def _datetime_from_timestamp(value):
    """Unix seconds (as sent by the Bot API) -> naive UTC datetime."""
    try:
        timestamp = int(value)
    except (TypeError, ValueError):
        return False
    if timestamp <= 0:
        return False
    return datetime.fromtimestamp(timestamp, tz=timezone.utc).replace(tzinfo=None)


def _parse_iso_datetime(value):
    """ISO-8601 string (``...Z`` or offset-aware) -> naive UTC datetime."""
    if not value or not isinstance(value, str):
        return False
    text = value.strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        try:
            return fields.Datetime.to_datetime(value)
        except Exception:  # noqa: BLE001 - an unparsable label stays a label
            return False
    if parsed.tzinfo:
        parsed = parsed.astimezone(timezone.utc).replace(tzinfo=None)
    return parsed


class UniomConnection(models.Model):
    _name = "uniom.connection"
    _description = "Uniom Connection"
    _order = "sequence, id"
    _rec_names_search = "name"

    name = fields.Char(required=True, translate=True)
    sequence = fields.Integer(default=10)
    active = fields.Boolean(default=True)
    company_id = fields.Many2one(
        "res.company",
        string="Company",
        index=True,
        help="Leave empty to make this connection available in every company.",
    )
    base_url = fields.Char(
        string="Gateway URL",
        default=lambda self: self.env["ir.config_parameter"].sudo().get_str(
            "uniom_connector.default_base_url", DEFAULT_BASE_URL
        ),
        required=True,
        help="Base URL of the Uniom Bot API. Use https://api.uniom.ir (Iran) "
        "or https://api.uniomi.ir (international mirror).",
    )
    api_key = fields.Char(
        string="API Key",
        copy=False,
        groups="uniom_connector.group_uniom_manager",
        help="The uniom_... key issued in your Uniom dashboard "
        "(Account → API Keys). Bound to one messenger account per key.",
    )
    account_display = fields.Char(
        string="Connected Account",
        readonly=True,
        copy=False,
        help="Account identity reported by the gateway (getMe).",
    )
    account_details = fields.Text(
        readonly=True,
        copy=False,
        groups="uniom_connector.group_uniom_manager",
        help="Raw getMe payload; may identify the sender account, so it "
        "is limited to Uniom managers.",
    )
    credential_id = fields.Integer(
        readonly=True,
        copy=False,
        help="Messenger credential id on the Uniom management API, when "
        "this connection was created by the Link Messenger Account wizard.",
    )
    credential_phone = fields.Char(
        readonly=True,
        copy=False,
        help="Phone number (or bot identity) of the linked messenger account.",
    )
    credential_status = fields.Char(
        readonly=True,
        copy=False,
        help="State reported for the linked messenger credential.",
    )
    gateway_version = fields.Char(
        readonly=True,
        copy=False,
        help="Detected Uniom gateway version from /openapi.json.",
    )
    gateway_capabilities_json = fields.Text(
        readonly=True,
        copy=False,
        help="Cached JSON capability flags detected from the connected Uniom gateway.",
    )
    gateway_caps_checked_at = fields.Datetime(readonly=True, copy=False)
    webhook_secret = fields.Char(
        copy=False,
        default=lambda self: secrets.token_hex(16),
        groups="uniom_connector.group_uniom_manager",
        help="Secret sent back by Uniom in the "
        "X-Telegram-Bot-Api-Secret-Token header. Regenerate to invalidate.",
    )
    webhook_url = fields.Char(readonly=True, copy=False)
    webhook_registered = fields.Boolean(readonly=True, copy=False, default=False)
    allow_shared_contacts = fields.Boolean(
        string="Use Shared Contacts",
        help="When enabled, an inbound chat may also match contacts that have "
        "no company (shared across companies). Off by default so a message "
        "never lands in another company's thread.",
    )
    inbound_create_partner = fields.Boolean(
        string="Create Contacts from Inbound Messages",
        default=True,
        help="When an incoming message cannot be matched to an existing "
        "contact, create one automatically.",
    )
    platform = fields.Selection(
        [
            ("bale", "Bale"),
            ("rubika", "Rubika"),
            ("eitaa", "Eitaa"),
            ("soroushplus", "Soroush+"),
            ("telegram", "Telegram"),
            ("other", "Other"),
        ],
        help="Which messenger this API key belongs to (pick it when you "
        "connect: the gateway does not report it via getMe).",
    )
    inbound_mode = fields.Selection(
        [("webhook", "Webhook"), ("polling", "Polling")],
        default="webhook",
        required=True,
        help="Webhook requires a publicly reachable Odoo; polling works "
        "behind NAT and is driven by the getUpdates cron.",
    )
    poll_offset = fields.Char(
        copy=False,
        help="Next getUpdates offset: the first update id the gateway may return.",
    )
    poll_allowed_updates = fields.Text(
        default='["message","edited_message","channel_post","edited_channel_post","deleted_messages"]',
        help="JSON list of update types the polling cron subscribes to.",
    )
    last_poll_at = fields.Datetime(readonly=True, copy=False)
    last_poll_error = fields.Text(readonly=True, copy=False)
    poll_backoff_until = fields.Datetime(
        readonly=True,
        copy=False,
        help="Polling is paused until this moment (e.g. while a webhook is "
        "still registered on the gateway).",
    )
    poll_failed_update_id = fields.Char(
        readonly=True,
        copy=False,
        help="First update id that failed processing; the offset is held "
        "here for retry until it succeeds or exceeds the retry bound.",
    )
    poll_failed_streak = fields.Integer(
        readonly=True, copy=False, default=0,
        help="Consecutive polls the same update id failed; past the bound "
        "the poison update is skipped so polling never wedges.",
    )
    poll_dead_update = fields.Text(
        readonly=True,
        copy=False,
        groups="uniom_connector.group_uniom_manager",
        help="Raw payload of the last skipped poison update (JSON), kept "
        "for support replay after the retry bound gave up on it.",
    )
    last_webhook_at = fields.Datetime(readonly=True, copy=False)
    webhook_pending_count = fields.Integer(readonly=True, copy=False)
    webhook_last_error = fields.Char(readonly=True, copy=False)
    last_dialog_sync_at = fields.Datetime(readonly=True, copy=False)
    notes = fields.Text()

    # ------------------------------------------------------------------
    # Constraints & onchanges
    # ------------------------------------------------------------------
    @api.constrains("base_url")
    def _check_base_url(self):
        for connection in self:
            # Structural validation only (scheme/host syntax, no literal
            # private IPs): DNS is deliberately NOT resolved here, so
            # installations behind split-horizon DNS can still configure
            # their gateway. The full DNS-checked validation happens on
            # every request in _call().
            validate_public_http_url(connection.base_url, resolve_dns=False)

    @api.constrains("api_key")
    def _check_api_key(self):
        for connection in self:
            if connection.api_key and not connection.api_key.startswith(API_KEY_RE_PREFIX):
                raise ValidationError(
                    _(
                        "The Uniom API key must start with '%(prefix)s' — copy it "
                        "exactly as shown in your Uniom dashboard.",
                        prefix=API_KEY_RE_PREFIX,
                    )
                )

    @api.onchange("base_url")
    def _onchange_base_url(self):
        if self.base_url:
            try:
                validate_public_http_url(self.base_url, resolve_dns=False)
            except ValidationError as error:
                return {"warning": {"title": _("Invalid gateway URL"), "message": str(error)}}

    def write(self, vals):
        if "api_key" in vals and "account_details" not in vals:
            changed = self.filtered(lambda conn: conn.api_key != vals["api_key"])
            result = super().write(vals)
            if changed:
                super(UniomConnection, changed.sudo()).write(
                    {"account_details": False, "account_display": False}
                )
            return result
        return super().write(vals)

    # ------------------------------------------------------------------
    # Low-level Bot API call
    # ------------------------------------------------------------------
    def _build_endpoint(self, method):
        self.ensure_one()
        base = (self.base_url or DEFAULT_BASE_URL).strip().rstrip("/")
        if base.endswith("/bot"):
            base = base[:-4].rstrip("/")
        return "%s/bot%s/%s" % (base, self.api_key, method)

    def _safe_error(self, error):
        """Transport error text with the API key (embedded in the request
        URL) removed — this string is logged and stored on messages visible
        to regular users."""
        text = str(error)
        if self.api_key:
            text = text.replace(self.api_key, "***")
            text = text.replace("bot" + self.api_key, "bot***")
        return text

    def _call(self, method, payload=None, files=None, timeout=None, idempotency_key=None):
        """POST one Bot API method and return its ``result``.

        The full target URL is validated right before the request (scheme,
        host, resolved IPs — loopback/private/reserved refused) and redirects
        are disabled so the destination cannot change afterwards.

        Raises :class:`UniomAPIError` on any ``ok: false`` answer or network
        problem. ``transient`` errors are retry candidates for the queue.
        """
        self.ensure_one()
        if not self.api_key:
            raise UserError(_("The connection '%s' has no API key.", self.name))
        url = self._build_endpoint(method)
        req_timeout = timeout or REQUEST_TIMEOUT
        req_headers = {"Idempotency-Key": str(idempotency_key)} if idempotency_key else None
        try:
            validate_public_http_url(url)
        except ValidationError as error:
            # the validator echoes the URL, which embeds the API key —
            # redact before it reaches toasts/logs visible to non-managers
            raise ValidationError(self._safe_error(error)) from None
        try:
            extra_kw = {"headers": req_headers} if req_headers else {}
            if files:
                # multipart fields are strings; structured fields (album
                # media arrays, poll options) must be JSON-encoded
                form = {
                    key: (
                        json.dumps(value, ensure_ascii=False)
                        if isinstance(value, (list, dict))
                        else value
                    )
                    for key, value in (payload or {}).items()
                    if value is not None
                }
                response = _request(
                    "POST",
                    url,
                    data=form,
                    files=files,
                    timeout=req_timeout,
                    allow_redirects=False,
                    **extra_kw,
                )
            else:
                response = _request(
                    "POST",
                    url,
                    json=payload or {},
                    timeout=req_timeout,
                    allow_redirects=False,
                    **extra_kw,
                )
        except requests.ReadTimeout as error:
            _logger.warning(
                "Uniom read timeout on %s: %s",
                method, self._safe_error(error),
            )
            # For mutating send* methods, a client-side read timeout means the
            # gateway may already have delivered the message — treat identically
            # to HTTP 504 (outcome unknown, never retry).
            is_send = isinstance(method, str) and method.startswith("send")
            raise UniomAPIError(
                _("Gateway read timed out on %s (outcome unknown): %s", method, self._safe_error(error))
                if is_send
                else _("Network error while contacting Uniom: %s", self._safe_error(error)),
                error_code=504 if is_send else None,
                transient=not is_send,
            ) from error
        except requests.RequestException as error:
            _logger.warning(
                "Uniom network error on %s (%s): %s",
                method, type(error).__name__, self._safe_error(error),
            )
            raise UniomAPIError(
                _("Could not reach the Uniom gateway right now. Please try again."),
                transient=True,
            ) from error
        if 300 <= response.status_code < 400:
            # Redirects are never followed on purpose: the validated host
            # must also be the host that answers.
            raise UniomAPIError(
                _("Uniom answered with a redirect (HTTP %s) which is refused.", response.status_code),
                error_code=response.status_code,
            )
        try:
            data = response.json()
        except ValueError as error:
            raise UniomAPIError(
                _("Uniom answered with invalid JSON (HTTP %s).", response.status_code),
                error_code=response.status_code,
                transient=True,
            ) from error
        if not data.get("ok"):
            description = data.get("description") or response.reason or _("Unknown error")
            error_code = data.get("error_code") or response.status_code
            raise UniomAPIError(
                _("Uniom error %(code)s: %(description)s", code=error_code, description=description),
                error_code=error_code,
                retry_after=(data.get("parameters") or {}).get("retry_after"),
            )
        return data.get("result")

    # ------------------------------------------------------------------
    # Management API (account linking)
    # ------------------------------------------------------------------
    def _mgmt_base_url(self):
        """Management API base derived from this record's gateway URL.

        The gateway's Bot API lives under ``/bot...``; the management routes
        (`/auth/...`, `/platforms/...`, `/api_keys`) live beside it on the
        same host. No host is ever hardcoded here.
        """
        self.ensure_one()
        base = (self.base_url or DEFAULT_BASE_URL).strip().rstrip("/")
        if base.endswith("/bot"):
            base = base[: -len("/bot")]
        return base

    @staticmethod
    def _mgmt_error_text(data):
        """Extract the error text exactly like the Uniom panel's API client.

        Order: ``detail`` (string, or its ``message``/``description``),
        then top-level ``description``, ``message``, ``error``. A ``detail``
        array (FastAPI validation errors) overrides all of the above and is
        joined with commas, using each item's ``msg``/``message``.
        """
        if not isinstance(data, dict):
            return ""
        detail = data.get("detail")
        if isinstance(detail, str):
            message = detail
        elif isinstance(detail, dict):
            message = detail.get("message") or detail.get("description")
        else:
            message = None
        message = (
            message
            or data.get("description")
            or data.get("message")
            or data.get("error")
        )
        if isinstance(detail, list):
            message = ", ".join(
                (
                    item.get("msg") or item.get("message") or str(item)
                    if isinstance(item, dict)
                    else str(item)
                )
                for item in detail
            )
        return str(message) if message else ""

    def _mgmt_request(
        self, method, path, payload=None, session=None, csrf_token=None, extra_headers=None
    ):
        """Call one Uniom management endpoint and return its parsed JSON.

        The call runs through a :class:`requests.Session`, so the gateway's
        HttpOnly ``access_token``/``otp_client_id`` cookies travel with it.
        The CSRF token (from the login body) is sent as ``X-CSRF-Token`` on
        non-GET/HEAD/OPTIONS/TRACE calls only, mirroring the panel. No token
        is ever logged or placed on the connection record.
        """
        self.ensure_one()
        path = path if path.startswith("/") else "/" + path
        url = "%s%s" % (self._mgmt_base_url(), path)
        validate_public_http_url(url)
        method = (method or "POST").upper()
        headers = {"Accept": "application/json"}
        if csrf_token and method not in ("GET", "HEAD", "OPTIONS", "TRACE"):
            headers["X-CSRF-Token"] = csrf_token
        if extra_headers:
            headers.update(extra_headers)
        session = session or _session()
        try:
            if method in ("GET", "HEAD"):
                response = session.request(
                    method,
                    url,
                    headers=headers,
                    timeout=REQUEST_TIMEOUT,
                    allow_redirects=False,
                )
            else:
                response = session.request(
                    method,
                    url,
                    json=payload or {},
                    headers=headers,
                    timeout=REQUEST_TIMEOUT,
                    allow_redirects=False,
                )
        except requests.RequestException as error:
            raise UniomAPIError(
                _("Network error while contacting the Uniom management API: %s", error),
                transient=True,
            ) from error
        if 300 <= response.status_code < 400:
            # never follow a redirect: the validated host must answer itself
            raise UniomAPIError(
                _("Uniom answered with a redirect (HTTP %s) which is refused.", response.status_code),
                error_code=response.status_code,
            )
        try:
            data = response.json()
        except ValueError as error:
            raise UniomAPIError(
                _("Uniom answered with invalid JSON (HTTP %s).", response.status_code),
                error_code=response.status_code,
                transient=True,
            ) from error
        if not 200 <= response.status_code < 300:
            message = self._mgmt_error_text(data) or response.reason or _("Unknown error")
            raise UniomAPIError(
                message,
                error_code=response.status_code,
            )
        if isinstance(data, dict) and data.get("ok") is False:
            code = data.get("error_code") or response.status_code
            message = self._mgmt_error_text(data) or _("Unknown error")
            raise UniomAPIError(
                message,
                error_code=code,
            )
        return data

    def _mgmt_call(
        self, path, payload=None, session=None, csrf_token=None, method="POST", headers=None
    ):
        """Call a management API path with the given cookie session."""
        return self._mgmt_request(
            method,
            path,
            payload=payload,
            session=session,
            csrf_token=csrf_token,
            extra_headers=headers,
        )

    def _mgmt_get(self, path, session=None, csrf_token=None):
        """GET a management API path with the given cookie session."""
        return self._mgmt_request(
            "GET", path, payload=None, session=session, csrf_token=csrf_token
        )

    # ------------------------------------------------------------------
    # Account actions
    # ------------------------------------------------------------------
    def action_test_connection(self):
        self.ensure_one()
        try:
            result = self._call("getMe") or {}
        except UniomAPIError as error:
            return self._notify_warning(self._friendly_gateway_error(error))
        display = (
            result.get("title")
            or result.get("first_name")
            or result.get("username")
            or _("Account #%s", result.get("id"))
        )
        self.write(
            {
                "account_display": display,
                "account_details": json.dumps(result, indent=2, sort_keys=True, ensure_ascii=False),
            }
        )
        self._repair_own_message_directions()
        return self._notify_success(
            _("Connected as %(account)s via %(url)s", account=display, url=self.base_url)
        )

    def action_regenerate_webhook_secret(self):
        for connection in self:
            connection.webhook_secret = secrets.token_hex(16)
            connection.webhook_registered = False
        return True

    def action_register_webhook(self):
        """Register this Odoo instance as the webhook target with Uniom."""
        for connection in self:
            base = (
                self.env["ir.config_parameter"].sudo().get_str("web.base.url", "").rstrip("/")
            )
            if not base:
                raise UserError(
                    _("Set the 'web.base.url' system parameter to your Odoo base URL first.")
                )
            url = "%s/uniom/webhook/%s" % (base, connection.id)
            # Uniom refuses private hosts; validate on our side first so the
            # user gets an actionable message instead of a gateway 400.
            validate_public_http_url(url)
            try:
                connection._call(
                    "setWebhook",
                    {
                        "url": url,
                        "secret_token": connection.webhook_secret,
                        "allowed_updates": [
                            "message",
                            "edited_message",
                            "channel_post",
                            "edited_channel_post",
                            "deleted_messages",
                        ],
                        # NEVER drop the backlog on register: anything queued
                        # while polling (or while the webhook was down) must
                        # still be delivered afterwards.
                        "drop_pending_updates": False,
                    },
                )
            except UniomAPIError as error:
                return self._notify_warning(self._friendly_gateway_error(error))
            connection.write(
                {
                    "webhook_url": url,
                    "webhook_registered": True,
                    "inbound_mode": "webhook",
                }
            )
        return self._notify_success(_("Webhook registered."))

    def action_delete_webhook(self):
        for connection in self:
            try:
                connection._call("deleteWebhook", {"drop_pending_updates": False})
            except UniomAPIError as error:
                return self._notify_warning(self._friendly_gateway_error(error))
            connection.write({"webhook_url": False, "webhook_registered": False})
        return True

    def action_start_polling(self):
        """Cut this connection over to getUpdates polling.

        The webhook must be removed first, otherwise the gateway refuses
        every getUpdates call with a conflict. Pending updates are kept so
        nothing that arrived while the switch happens is lost.
        """
        for connection in self:
            try:
                connection._call("deleteWebhook", {"drop_pending_updates": False})
            except UniomAPIError as error:
                return self._notify_warning(self._friendly_gateway_error(error))
            connection.write(
                {
                    "inbound_mode": "polling",
                    "webhook_url": False,
                    "webhook_registered": False,
                    "last_poll_error": False,
                    "poll_backoff_until": False,
                }
            )
        return self._notify_success(
            _("Polling enabled: incoming updates are fetched by the cron.")
        )

    def action_stop_polling(self):
        """Switch back to webhook mode without touching the registration.

        The user presses Register Webhook when the instance is reachable.
        """
        self.write(
            {
                "inbound_mode": "webhook",
                "last_poll_error": False,
                "poll_backoff_until": False,
            }
        )
        return self._notify_success(
            _("Polling stopped. Register the webhook when your Odoo URL is reachable.")
        )

    def action_refresh_webhook_info(self):
        for connection in self:
            try:
                info = connection._call("getWebhookInfo") or {}
            except UniomAPIError as error:
                return self._notify_warning(self._friendly_gateway_error(error))
            url = info.get("url") or ""
            connection.write(
                {
                    "webhook_pending_count": int(info.get("pending_update_count") or 0),
                    "webhook_last_error": info.get("last_error_message") or False,
                    "webhook_registered": bool(url),
                    "webhook_url": url or False,
                }
            )
        return self._notify_success(_("Webhook status refreshed."))

    def action_get_contacts(self):
        """Return the gateway address book for the in-dashboard contacts tab."""
        self.ensure_one()
        contacts = self._call("getContacts") or []
        if isinstance(contacts, dict):
            contacts = contacts.get("users") or contacts.get("contacts") or []
        result = []
        for item in contacts if isinstance(contacts, list) else []:
            if not isinstance(item, dict) or item.get("id") is None:
                continue
            first = (item.get("first_name") or "").strip()
            last = (item.get("last_name") or "").strip()
            username = (item.get("username") or "").strip()
            name = " ".join(part for part in (first, last) if part) or username or str(item["id"])
            result.append(
                {
                    "id": str(item["id"]),
                    "name": name,
                    "username": username,
                    "phone": (item.get("phone_number") or item.get("phone") or ""),
                    "is_bot": bool(item.get("is_bot")),
                }
            )
        return result

    def action_sync_dialogs(self):
        """Seed the conversation list from the account's dialog list."""
        synced_at = fields.Datetime.now()
        total = 0
        for connection in self:
            seen_ids = set()
            offset = 0
            page_limit = 100
            while offset < 500:
                payload = {"limit": page_limit}
                if offset:
                    payload["offset"] = offset
                try:
                    dialogs = connection._call("getDialogs", payload) or []
                except UniomAPIError as error:
                    if offset == 0:
                        return self._notify_warning(self._friendly_gateway_error(error))
                    break
                if not isinstance(dialogs, list) or not dialogs:
                    break
                new_in_page = 0
                for item in dialogs:
                    if not isinstance(item, dict):
                        continue
                    raw_id = item.get("id")
                    key = str(raw_id) if raw_id is not None else None
                    if key is not None and key in seen_ids:
                        continue
                    if key is not None:
                        seen_ids.add(key)
                    connection._upsert_dialog(item, synced_at)
                    total += 1
                    new_in_page += 1
                if len(dialogs) < page_limit or new_in_page == 0:
                    break
                offset += len(dialogs)
            connection.sudo()._ensure_own_user_id()
            connection.write({"last_dialog_sync_at": synced_at})
        return self._notify_success(_("%s conversations synchronized.", total))

    def _upsert_dialog(self, item, synced_at):
        """Insert or refresh the uniom.chat row described by one DialogItem."""
        self.ensure_one()
        raw_id = item.get("id")
        if raw_id is None:
            return self.env["uniom.chat"]
        chat_id = canonicalize_chat_id(str(raw_id)) or str(raw_id)
        chat_model = self.env["uniom.chat"]
        valid_types = dict(chat_model._fields["chat_type"].selection)
        chat_type = item.get("type") if item.get("type") in valid_types else "unknown"
        full_name = " ".join(
            part for part in (item.get("first_name"), item.get("last_name")) if part
        )
        values = {
            "messenger_title": item.get("title") or full_name or item.get("username") or chat_id,
            "chat_type": chat_type,
            "messenger_username": item.get("username") or False,
            "messenger_photo_url": item.get("photo_url") or "",
        }
        # If the gateway includes last_message / top_message metadata on a dialog,
        # seed preview & timestamp immediately without waiting for history warm-up.
        top_msg = item.get("last_message") or item.get("top_message")
        if isinstance(top_msg, dict):
            top_kind = self._detect_message_kind(top_msg)
            top_body = self._compose_message_body(top_msg, top_kind)
            top_dt = _datetime_from_timestamp(top_msg.get("date"))
            if top_body:
                values["last_message_preview"] = top_body[:64]
                values["last_message_kind"] = top_kind
            if top_dt:
                values["last_message_date"] = top_dt
        elif item.get("last_message_text"):
            values["last_message_preview"] = str(item["last_message_text"])[:64]
            top_dt = _datetime_from_timestamp(item.get("last_message_date"))
            if top_dt:
                values["last_message_date"] = top_dt
        chat = chat_model.search(
            [("connection_id", "=", self.id), ("chat_id", "=", chat_id)], limit=1
        )
        if (not chat or not chat.partner_id) and chat_type not in (
            "group",
            "supergroup",
            "channel",
        ):
            # dialogs carry no phone: match explicit chat ids and @usernames
            # only, never create — creation stays with real inbound traffic
            partner = self._match_partner_for_dialog(chat_id, item.get("username"))
            if partner:
                values["partner_id"] = partner.id
        if chat:
            if (item.get("photo_url") or "") != (chat.messenger_photo_url or ""):
                # a changed remote avatar must not keep serving the old cache
                values["messenger_photo"] = False
                values["messenger_photo_updated_at"] = False
            if chat_type in ("group", "supergroup", "channel") and chat.partner_id:
                partner_cid = canonicalize_chat_id(chat.partner_id.uniom_chat_id or "") or (
                    chat.partner_id.uniom_chat_id or ""
                )
                if partner_cid != chat_id:
                    values["partner_id"] = False
            chat.write(values)
            return chat
        values.update(
            {
                "connection_id": self.id,
                "chat_id": chat_id,
                "company_id": (self.company_id or self.env.company).id,
            }
        )
        try:
            # unique(connection_id, chat_id): the dialog sync can race the
            # webhook creating the same conversation
            with self.env.cr.savepoint():
                return chat_model.create(values)
        except IntegrityError:
            chat = chat_model.search(
                [("connection_id", "=", self.id), ("chat_id", "=", chat_id)], limit=1
            )
            if chat:
                chat.write(values)
            return chat

    def _partner_company_domain(self):
        """Contacts an inbound chat may legitimately map to.

        Shared contacts (company_id = False) are opt-in per connection: by
        default a chat only ever matches the connection's own company, so an
        inbound message cannot post into another company's chatter.
        """
        self.ensure_one()
        if self.company_id and not self.allow_shared_contacts:
            return [("company_id", "=", self.company_id.id)]
        if self.company_id:
            return ["|", ("company_id", "=", self.company_id.id), ("company_id", "=", False)]
        return []

    def _scoped_partner(self, domain):
        """At most one match in this connection's company, else none.

        An ambiguous match (two contacts sharing a phone) is deliberately
        left unlinked for operator review instead of guessing.
        """
        self.ensure_one()
        rows = self.env["res.partner"].search(
            self._partner_company_domain() + list(domain), limit=2
        )
        return rows if len(rows) == 1 else self.env["res.partner"]

    def _match_partner_for_dialog(self, chat_id, username):
        """Match an existing contact for a dialog row. Read-only: dialogs
        carry display names, not verified phones, so this never creates."""
        partner = self.env["res.partner"]
        if chat_id:
            explicit = self._scoped_partner([("uniom_chat_id", "=", chat_id)])
            if explicit:
                return explicit
            if chat_id.startswith("+"):
                phone_like = self._scoped_partner(
                    [("phone", "in", _phone_candidates(chat_id))]
                )
                if phone_like:
                    return phone_like
        if username:
            handle = "@" + str(username).lstrip("@")
            named = self._scoped_partner([("uniom_chat_id", "=", handle)])
            if named:
                return named
        return partner

    def _notify_success(self, message):
        return {
            "type": "ir.actions.client",
            "tag": "display_notification",
            "params": {"title": _("Uniom"), "message": message, "type": "success", "sticky": False},
        }

    def _notify_warning(self, message, title=None):
        return {
            "type": "ir.actions.client",
            "tag": "display_notification",
            "params": {
                "title": title or _("Uniom"),
                "message": message,
                "type": "warning",
                "sticky": True,
            },
        }

    @api.model
    def _friendly_gateway_error(self, error):
        """Map a UniomAPIError to a one-line actionable message.

        Buttons must never surface raw tracebacks: 401/403 mean the key is
        dead, 429 means slow down, 5xx/network mean try later.
        """
        code = getattr(error, "error_code", None)
        if code in (401, 403):
            return _(
                "The API key was rejected (revoked or wrong account). "
                "Create a fresh key in your Uniom dashboard and update it here."
            )
        if code == 429:
            retry = getattr(error, "retry_after", None)
            if retry:
                return _("Too many requests — try again in %s seconds.", retry)
            return _("Too many requests — wait a minute and try again.")
        if code is not None and 500 <= code < 600:
            return _(
                "The Uniom gateway is having trouble (HTTP %s). "
                "Try again in a few minutes.", code,
            )
        text = str(error.args[0]) if error.args else str(error)
        # _call prefixes transport failures; keep them short for toasts
        return text[:300] if text else _("The Uniom gateway did not answer.")

    def _friendly_call(self, method, *args, **kwargs):
        """Call a button-style action; return None or human-readable error.

        Actions signal gateway failures either by raising (UserError
        family, incl. ValidationError) or by returning a warning
        notification — normalize both so wizard fallbacks actually
        trigger instead of silently assuming success. Never raises:
        wizard follow-up steps are best effort.
        """
        self.ensure_one()
        try:
            # isolate DB errors: without a savepoint a failed write aborts
            # the whole transaction and the wizard's next write dies with
            # InFailedSqlTransaction instead of a best-effort note
            with self.env.cr.savepoint():
                result = getattr(self, method)(*args, **kwargs)
        except UserError as error:
            return str(error.args[0]) if error.args else str(error)
        except Exception:  # noqa: BLE001 - wizard steps must never traceback
            _logger.exception("Uniom: %s failed unexpectedly", method)
            return _("The action failed unexpectedly; retry it from the connection form.")
        if isinstance(result, dict):
            params = result.get("params") or {}
            if params.get("type") == "warning":
                return params.get("message") or _("The action did not complete.")
        return None

    # ------------------------------------------------------------------
    # Inbound updates (webhook controller and getUpdates polling)
    # ------------------------------------------------------------------
    def _process_inbound_update(self, update):
        """Store one Telegram-shaped update; shared by webhook and polling.

        Returns True when a message row was created or updated. Media
        downloads and bus/chatter side effects are best effort: losing a
        preview or a bus ping must never lose the message itself.
        """
        self.ensure_one()
        if not self.env.uid or not self.env.company:
            company = self.company_id or self.env["res.company"].sudo().search([], limit=1)
            self = self.with_user(SUPERUSER_ID)
            if company:
                self = self.with_company(company)
        if not isinstance(update, dict):
            return False
        self.write({"last_webhook_at": fields.Datetime.now()})

        update_key = self._update_key(update)
        if update_key and self.env["uniom.message"].search_count(
            [("connection_id", "=", self.id), ("uniom_update_id", "=", update_key)], limit=1
        ):
            # webhook retry or the polling cron replaying an acknowledged page
            return False

        deleted_payload = update.get("deleted_messages")
        if isinstance(deleted_payload, dict):
            deleted_chat = canonicalize_chat_id(
                str(deleted_payload.get("chat_id") or "")
            ) or str(deleted_payload.get("chat_id") or "")
            raw_ids = (
                deleted_payload.get("message_ids")
                or deleted_payload.get("ids")
                or []
            )
            if not deleted_chat or not isinstance(raw_ids, list):
                return False
            deleted_keys = [str(item) for item in raw_ids if item is not None]
            if not deleted_keys:
                return False
            rows = self.env["uniom.message"].search(
                [
                    ("connection_id", "=", self.id),
                    ("chat_id", "=", deleted_chat),
                    ("uniom_message_id", "in", deleted_keys),
                ]
            )
            for row in rows:
                row.attachment_ids.unlink()
                row._remove_discuss_mirror()
                row._backend_write(
                    {
                        "deleted_on_messenger": True,
                        "body": "",
                        "attachment_id": False,
                        "message_kind": "text",
                    }
                )
                if row.chat_session_id:
                    row.chat_session_id._recompute_last_message()
            return bool(rows)

        # Wave 3A: inbound message_reaction updates
        reaction_payload = update.get("message_reaction")
        if isinstance(reaction_payload, dict):
            rx_chat_obj = reaction_payload.get("chat") or {}
            rx_chat_raw = str(
                (rx_chat_obj.get("id") if isinstance(rx_chat_obj, dict) else None)
                or reaction_payload.get("chat_id")
                or ""
            )
            rx_chat = canonicalize_chat_id(rx_chat_raw) or rx_chat_raw
            rx_msg_id = reaction_payload.get("message_id")
            if rx_chat and rx_msg_id is not None:
                row = self.env["uniom.message"].search(
                    [
                        ("connection_id", "=", self.id),
                        ("chat_id", "=", rx_chat),
                        ("uniom_message_id", "=", str(rx_msg_id)),
                    ],
                    limit=1,
                )
                if row:
                    new_rx = reaction_payload.get("new_reaction") or []
                    old_rx = reaction_payload.get("old_reaction") or []
                    existing = []
                    try:
                        existing = json.loads(row.reactions_json or "[]")
                    except (TypeError, ValueError):
                        existing = []
                    counts = {
                        item["emoji"]: {
                            "emoji": item["emoji"],
                            "count": int(item.get("count") or 1),
                            "chosen": bool(item.get("chosen")),
                        }
                        for item in existing
                        if isinstance(item, dict) and item.get("emoji")
                    }
                    def _rx_emojis(arr):
                        out = []
                        for r in arr if isinstance(arr, list) else []:
                            if isinstance(r, str) and r:
                                out.append(r)
                            elif isinstance(r, dict) and r.get("emoji"):
                                out.append(str(r["emoji"]))
                        return out
                    for em in _rx_emojis(old_rx):
                        if em in counts:
                            counts[em]["count"] = max(0, counts[em]["count"] - 1)
                            if counts[em]["count"] == 0:
                                counts.pop(em, None)
                    for em in _rx_emojis(new_rx):
                        if em in counts:
                            counts[em]["count"] += 1
                        else:
                            counts[em] = {"emoji": em, "count": 1, "chosen": False}
                    row._backend_write(
                        {"reactions_json": json.dumps(list(counts.values()), ensure_ascii=False)}
                    )
                    row._notify_bus()
                    return True
            return False

        # Wave 3A: inbound poll state updates
        poll_payload = update.get("poll")
        if isinstance(poll_payload, dict) and poll_payload.get("id"):
            row = self.env["uniom.message"].search(
                [
                    ("connection_id", "=", self.id),
                    ("poll_id", "=", str(poll_payload["id"])),
                ],
                limit=1,
            )
            if row:
                upd = {
                    "poll_is_closed": bool(poll_payload.get("is_closed")),
                    "poll_total_voters": int(poll_payload.get("total_voter_count") or 0),
                }
                if poll_payload.get("question"):
                    upd["poll_question"] = str(poll_payload["question"])
                opts = poll_payload.get("options") or []
                if isinstance(opts, list) and opts:
                    cleaned_opts = [
                        {
                            "text": str(o.get("text") or ""),
                            "voter_count": int(o.get("voter_count") or 0),
                        }
                        if isinstance(o, dict)
                        else {"text": str(o), "voter_count": 0}
                        for o in opts
                    ]
                    upd["poll_options_json"] = json.dumps(cleaned_opts, ensure_ascii=False)
                row._backend_write(upd)
                row._notify_bus()
                return True
            return False

        edited, message = self._extract_update_message(update)
        if not message:
            return False
        chat = message.get("chat") or {}
        # canonicalize so inbound and reply paths converge on one thread key
        raw_chat_id = str(chat.get("id") or "")
        chat_id = canonicalize_chat_id(raw_chat_id) or raw_chat_id
        if not chat_id:
            return False
        message_id = message.get("message_id")
        message_key = str(message_id) if message_id is not None else False
        kind = self._detect_message_kind(message)
        if kind == "unknown":
            # Bale history returns service/deleted envelopes with only
            # id/from/date; storing them produced endless "Unsupported
            # message" bubbles in every conversation.
            return False
        body = self._compose_message_body(message, kind)
        sender = message.get("from") or {}
        sender_chat = message.get("sender_chat") or {}
        sender_name = " ".join(
            part for part in (sender.get("first_name"), sender.get("last_name")) if part
        ).strip()
        sender_name = sender_name or (sender_chat.get("title") if isinstance(sender_chat, dict) else "") or ""
        sender_username = (sender.get("username") if isinstance(sender, dict) else "") or ""

        if edited and message_key:
            existing = self.env["uniom.message"].search(
                [
                    ("connection_id", "=", self.id),
                    ("chat_id", "=", chat_id),
                    ("uniom_message_id", "=", message_key),
                ],
                limit=1,
            )
            if existing:
                existing.write(
                    {
                        "body": body,
                        "message_kind": kind,
                        "date_edited": fields.Datetime.now(),
                        "edit_count": existing.edit_count + 1,
                        "uniom_update_id": update_key or existing.uniom_update_id,
                    }
                )
                if existing.chat_session_id:
                    existing.chat_session_id._touch_from(existing)
                return True

        if not edited and message_key:
            # the dashboard may already have backfilled this message via
            # getChatHistory; polling/webhook delivery must not duplicate it
            existing = self.env["uniom.message"].search(
                [
                    ("connection_id", "=", self.id),
                    ("chat_id", "=", chat_id),
                    ("uniom_message_id", "=", message_key),
                ],
                limit=1,
            )
            if existing:
                if update_key and existing.uniom_update_id != update_key:
                    existing.uniom_update_id = update_key
                return False
        partner = self._find_partner_for_chat(chat_id, sender, chat)
        if not partner:
            return False
        chat_session = self.env["uniom.chat"]._get_or_create_from_payload(
            self, chat_id, chat, partner=partner
        )
        values = {
            "connection_id": self.id,
            "chat_session_id": chat_session.id if chat_session else False,
            "direction": self._direction_for_sender(message),
            "state": "sent",
            "chat_id": chat_id,
            "partner_id": partner.id,
            "sender_name": sender_name,
            "sender_username": sender_username,
            "body": body,
            "message_kind": kind,
            "uniom_message_id": message_key,
            "uniom_update_id": update_key,
            "date_sent": _datetime_from_timestamp(message.get("date"))
            or fields.Datetime.now(),
            # anchor inbound records to the connection's company (not the
            # superuser default) so multi-company users see their threads
            "company_id": (self.company_id or partner.company_id).id,
            "record_res_model": "res.partner",
            "record_res_id": partner.id,
            "record_name": partner.display_name,
        }
        if isinstance(message, dict):
            fwd_name = self._extract_forward_from_name(message)
            if fwd_name:
                values["forward_from_name"] = fwd_name
            entities = message.get("entities") or message.get("caption_entities")
            if entities:
                values["entities_json"] = json.dumps(
                    entities, ensure_ascii=False, default=str
                )[:16000]
            reply = message.get("reply_to_message")
            reply_id = message.get("reply_to_message_id")
            if reply_id is None and isinstance(reply, dict):
                reply_id = reply.get("message_id")
            if reply_id is not None:
                values["reply_to_uniom_id"] = str(reply_id)
                if isinstance(reply, dict):
                    values["reply_to_preview"] = (
                        reply.get("text") or reply.get("caption") or ""
                    )[:140]
                    author = reply.get("from") if isinstance(reply.get("from"), dict) else {}
                    values["reply_to_author"] = author.get("first_name") or ""
                    values["reply_to_direction"] = self._direction_for_sender(reply)
        descriptor = self._get_media_descriptor(message, kind)
        if descriptor:
            values.update(
                {
                    "media_file_id": descriptor.get("file_id") or False,
                    "media_file_name": (descriptor.get("name") or "")[:255] or False,
                    "media_file_size": int(descriptor.get("file_size") or 0),
                    "media_mime_type": descriptor.get("mimetype") or False,
                    "media_width": int(descriptor.get("width") or 0),
                    "media_height": int(descriptor.get("height") or 0),
                    "media_duration": int(descriptor.get("duration") or 0),
                    "media_download_state": "pending" if descriptor.get("file_id") else "none",
                }
            )
            if descriptor.get("inline_thumbnail"):
                values["media_thumbnail"] = descriptor["inline_thumbnail"]
        if isinstance(message, dict):
            self._populate_interactive_values(values, message, kind)
        # media is downloaded after create(); mirror only once the file is
        # attached so Discuss gets the picture, not an empty bubble
        create_values = self.env["uniom.message"].with_context(
            **({"uniom_no_discuss_mirror": True} if descriptor else {})
        )
        try:
            with self.env.cr.savepoint():
                message_record = create_values.create(values)
        except IntegrityError:
            # the polling cron and a webhook replay raced past the pre-check
            return False

        if descriptor:
            try:
                self._download_inbound_media(message_record, descriptor)
            except Exception as err:  # noqa: BLE001 - a file must never lose the message
                message_record._backend_write(
                    {
                        "media_download_state": "failed",
                        "media_download_error": self._safe_error(err)[:255],
                    }
                )
                _logger.warning(
                    "Uniom: could not download media for message %s",
                    message_record.id,
                    exc_info=True,
                )
            if message_record.chat_session_id:
                message_record.chat_session_id._mirror_to_discuss(message_record)

        if message_record.direction == "in" and hasattr(partner, "message_post"):
            try:
                partner.message_post(
                    body=self._inbound_chatter_body(
                        body, kind, message_record.chat_session_id
                    ),
                    author_id=partner.id,
                    message_type="comment",
                    subtype_xmlid="mail.mt_comment",
                )
            except Exception:  # noqa: BLE001 - chatter must never lose the message
                _logger.warning(
                    "Uniom: could not post chatter for message %s",
                    message_record.id,
                    exc_info=True,
                )
        return True

    def _update_key(self, update):
        update_id = update.get("update_id")
        return str(update_id) if update_id is not None else False

    def _extract_update_message(self, update):
        for key in UPDATE_MESSAGE_KEYS:
            message = update.get(key)
            if isinstance(message, dict):
                return key.startswith("edited_"), message
        return False, None

    def _extract_forward_from_name(self, message):
        """Return display name of forwarded origin if present on a Message dict."""
        if not isinstance(message, dict):
            return ""
        origin = message.get("forward_origin")
        if isinstance(origin, dict):
            sender_user = origin.get("sender_user")
            if isinstance(sender_user, dict):
                return " ".join(
                    p for p in (sender_user.get("first_name"), sender_user.get("last_name")) if p
                ).strip() or sender_user.get("username") or ""
            sender_chat = origin.get("sender_chat") or origin.get("chat")
            if isinstance(sender_chat, dict):
                return sender_chat.get("title") or sender_chat.get("username") or ""
            if origin.get("sender_user_name"):
                return str(origin["sender_user_name"]).strip()
        if message.get("forward_sender_name"):
            return str(message["forward_sender_name"]).strip()
        fwd_user = message.get("forward_from")
        if isinstance(fwd_user, dict):
            return " ".join(
                p for p in (fwd_user.get("first_name"), fwd_user.get("last_name")) if p
            ).strip() or fwd_user.get("username") or ""
        fwd_chat = message.get("forward_from_chat")
        if isinstance(fwd_chat, dict):
            return fwd_chat.get("title") or fwd_chat.get("username") or ""
        return ""

    def _detect_message_kind(self, message):
        """Map a Telegram-shaped Message payload to our message_kind."""
        if message.get("photo"):
            return "photo"
        # animation payloads also carry a document object (the GIF file);
        # classify before document or every GIF lands as a plain file
        if message.get("animation"):
            return "video"
        if message.get("video") or message.get("video_note"):
            return "video"
        if message.get("audio"):
            return "audio"
        if message.get("voice"):
            return "voice"
        if message.get("sticker"):
            return "sticker"
        if message.get("document"):
            return "document"
        if message.get("location"):
            return "location"
        if message.get("contact"):
            return "contact"
        if message.get("poll"):
            return "poll"
        if any(
            message.get(key)
            for key in (
                "new_chat_members",
                "left_chat_member",
                "new_chat_title",
                "new_chat_photo",
                "delete_chat_photo",
                "group_chat_created",
                "supergroup_chat_created",
                "channel_chat_created",
                "pinned_message",
            )
        ):
            return "service"
        if message.get("text") is not None or message.get("caption") is not None:
            return "text"
        return "unknown"

    def _compose_service_body(self, message):
        """Human label for join/leave/title service envelopes."""
        members = message.get("new_chat_members") or []
        names = []
        for member in members:
            if isinstance(member, dict):
                name = " ".join(
                    part for part in (member.get("first_name"), member.get("last_name")) if part
                ).strip() or member.get("username") or ""
            else:
                name = str(member)
            if name:
                names.append(name)
        if names:
            return _("%(names)s joined the conversation", names=", ".join(names))
        left = message.get("left_chat_member")
        if isinstance(left, dict):
            name = " ".join(
                part for part in (left.get("first_name"), left.get("last_name")) if part
            ).strip() or left.get("username") or ""
            if name:
                return _("%(name)s left the conversation", name=name)
        if message.get("new_chat_title"):
            return _("Conversation renamed to %(title)s", title=message["new_chat_title"])
        if message.get("pinned_message"):
            return _("A message was pinned")
        if message.get("group_chat_created") or message.get("supergroup_chat_created"):
            return _("Group created")
        if message.get("channel_chat_created"):
            return _("Channel created")
        return _("Conversation updated")

    def _compose_message_body(self, message, kind):
        """Text/caption, or a readable label for media-only payloads."""
        text = (message.get("text") or message.get("caption") or "").strip()
        if text:
            # messengers cap texts around 4096 chars; keep hostile overlong
            # payloads from flooding the log and the chatter
            return text[:4096]
        if kind == "service":
            return self._compose_service_body(message)
        if kind == "photo":
            label = _("Photo")
        elif kind == "document":
            document = message.get("document") or {}
            label = _("Document: %(name)s", name=document.get("file_name") or _("file"))
        elif kind == "video":
            label = _("Video")
        elif kind == "audio":
            audio = message.get("audio") or {}
            title = audio.get("title") or audio.get("performer")
            label = _("Audio: %(name)s", name=title) if title else _("Audio")
        elif kind == "voice":
            label = _("Voice message")
        elif kind == "sticker":
            label = _("Sticker")
        elif kind == "location":
            location = message.get("location") or {}
            label = _(
                "Location: %(lat)s, %(lon)s",
                lat=location.get("latitude"),
                lon=location.get("longitude"),
            )
        elif kind == "contact":
            contact = message.get("contact") or {}
            full_name = " ".join(
                part
                for part in (contact.get("first_name"), contact.get("last_name"))
                if part
            )
            label = _(
                "Contact: %(name)s %(phone)s",
                name=full_name or _("contact"),
                phone=contact.get("phone_number") or "",
            )
        elif kind == "poll":
            poll = message.get("poll") or {}
            label = _("Poll: %(question)s", question=poll.get("question") or _("poll"))
        else:
            label = _("Unsupported message")
        return label[:4096]

    @staticmethod
    def _populate_interactive_values(values, message, kind):
        """Extract location/contact/poll structured fields from a gateway Message."""
        if kind == "location":
            loc = message.get("location") or message.get("venue", {}).get("location") or {}
            if isinstance(loc, dict):
                if loc.get("latitude") is not None:
                    try:
                        values["latitude"] = float(loc["latitude"])
                    except (TypeError, ValueError):
                        pass
                if loc.get("longitude") is not None:
                    try:
                        values["longitude"] = float(loc["longitude"])
                    except (TypeError, ValueError):
                        pass
        elif kind == "contact":
            contact = message.get("contact") or {}
            if isinstance(contact, dict):
                full_name = " ".join(
                    part for part in (contact.get("first_name"), contact.get("last_name")) if part
                ).strip()
                if full_name:
                    values["contact_name"] = full_name
                if contact.get("phone_number"):
                    values["contact_phone"] = str(contact["phone_number"])
        elif kind == "poll":
            poll = message.get("poll") or {}
            if isinstance(poll, dict):
                if poll.get("id"):
                    values["poll_id"] = str(poll["id"])
                if "is_closed" in poll:
                    values["poll_is_closed"] = bool(poll.get("is_closed"))
                if poll.get("total_voter_count") is not None:
                    try:
                        values["poll_total_voters"] = int(poll.get("total_voter_count") or 0)
                    except (TypeError, ValueError):
                        pass
                if poll.get("question"):
                    values["poll_question"] = str(poll["question"])
                options = poll.get("options") or []
                if isinstance(options, list) and options:
                    has_counts = any(
                        isinstance(opt, dict) and opt.get("voter_count") is not None
                        for opt in options
                    )
                    if has_counts:
                        cleaned = [
                            {
                                "text": str(opt.get("text") or ""),
                                "voter_count": int(opt.get("voter_count") or 0),
                            }
                            for opt in options
                            if isinstance(opt, dict) and opt.get("text")
                        ]
                    else:
                        cleaned = [
                            (opt.get("text") if isinstance(opt, dict) else str(opt))
                            for opt in options
                        ]
                        cleaned = [c for c in cleaned if c]
                    if cleaned:
                        values["poll_options_json"] = json.dumps(cleaned, ensure_ascii=False)
        raw_reactions = message.get("reactions") or message.get("reaction")
        if isinstance(raw_reactions, list) and raw_reactions:
            rx_list = []
            for item in raw_reactions:
                if isinstance(item, dict):
                    em = item.get("emoji") or (
                        item.get("type", {}).get("emoji")
                        if isinstance(item.get("type"), dict)
                        else None
                    )
                    if em:
                        rx_list.append(
                            {
                                "emoji": str(em),
                                "count": int(item.get("count") or item.get("total_count") or 1),
                                "chosen": bool(item.get("chosen") or item.get("is_chosen")),
                            }
                        )
                elif isinstance(item, str) and item:
                    rx_list.append({"emoji": item, "count": 1, "chosen": False})
            if rx_list:
                values["reactions_json"] = json.dumps(rx_list, ensure_ascii=False)

    @staticmethod
    def _normalize_inline_thumbnail(raw_value):
        if not raw_value or not isinstance(raw_value, str):
            return None
        val = raw_value.strip()
        if not val or len(val) > 32768:
            return None
        if val.startswith("data:image/"):
            return val
        try:
            decoded = base64.b64decode(val, validate=True)
        except Exception:  # noqa: BLE001
            return None
        if len(decoded) < 16 or len(decoded) > 24576:
            return None
        if decoded.startswith(b"\xff\xd8\xff"):
            mime = "image/jpeg"
        elif decoded.startswith(b"\x89PNG"):
            mime = "image/png"
        elif decoded.startswith(b"RIFF") and decoded[8:12] == b"WEBP":
            mime = "image/webp"
        else:
            return None
        return "data:%s;base64,%s" % (mime, base64.b64encode(decoded).decode("ascii"))

    @staticmethod
    def _extract_image_dimensions(content):
        if hasattr(content, "read"):
            content = content.read()
        if not content or not isinstance(content, (bytes, bytearray)):
            return 0, 0
        try:
            from PIL import Image  # noqa: PLC0415

            with Image.open(io.BytesIO(content)) as img:
                return int(img.width or 0), int(img.height or 0)
        except Exception:  # noqa: BLE001
            return 0, 0

    @staticmethod
    def _extract_video_thumbnail_and_meta(content):
        """Extract a lightweight JPEG poster data-URI and (width, height, duration) via ffmpeg/ffprobe."""
        if hasattr(content, "read"):
            content = content.read()
        if not content or not isinstance(content, (bytes, bytearray)) or len(content) < 64:
            return None, 0, 0, 0
        ffmpeg_bin = shutil.which("ffmpeg")
        ffprobe_bin = shutil.which("ffprobe")
        if not ffmpeg_bin and not ffprobe_bin:
            return None, 0, 0, 0
        thumb_uri = None
        width = height = duration = 0
        in_path = out_path = None
        try:
            with tempfile.NamedTemporaryFile(prefix="uniom_vid_", suffix=".mp4", delete=False) as fp:
                fp.write(content)
                in_path = fp.name
            out_path = in_path + ".jpg"
            if ffprobe_bin:
                try:
                    probe = subprocess.run(
                        [
                            ffprobe_bin,
                            "-v", "error",
                            "-select_streams", "v:0",
                            "-show_entries", "stream=width,height,duration:format=duration",
                            "-of", "json",
                            in_path,
                        ],
                        capture_output=True,
                        timeout=3,
                        check=False,
                    )
                    if probe.returncode == 0 and probe.stdout:
                        info = json.loads(probe.stdout.decode("utf-8", errors="ignore") or "{}")
                        streams = info.get("streams") or []
                        if streams and isinstance(streams[0], dict):
                            width = int(streams[0].get("width") or 0)
                            height = int(streams[0].get("height") or 0)
                            raw_dur = streams[0].get("duration") or (info.get("format") or {}).get("duration")
                            if raw_dur:
                                try:
                                    duration = max(0, int(round(float(raw_dur))))
                                except (TypeError, ValueError):
                                    duration = 0
                except Exception:  # noqa: BLE001
                    pass
            if ffmpeg_bin:
                for seek in ("0.25", "0"):
                    try:
                        res = subprocess.run(
                            [
                                ffmpeg_bin,
                                "-y",
                                "-ss", seek,
                                "-i", in_path,
                                "-frames:v", "1",
                                "-vf", "scale='min(320,iw)':-2",
                                "-q:v", "7",
                                out_path,
                            ],
                            capture_output=True,
                            timeout=4,
                            check=False,
                        )
                        if res.returncode == 0 and os.path.exists(out_path):
                            with open(out_path, "rb") as tf:
                                jpg = tf.read()
                            if 32 <= len(jpg) <= 24576:
                                thumb_uri = "data:image/jpeg;base64," + base64.b64encode(jpg).decode("ascii")
                                break
                    except Exception:  # noqa: BLE001
                        pass
        except Exception:  # noqa: BLE001
            pass
        finally:
            for path in (in_path, out_path):
                if path and os.path.exists(path):
                    try:
                        os.unlink(path)
                    except OSError:
                        pass
        return thumb_uri, width, height, duration

    def _download_thumbnail_data_uri(self, thumb_file_id, timeout=(3, 4)):
        """Download a tiny distinct gateway thumbnail (<=64KB) and return a data URI."""
        self.ensure_one()
        if not thumb_file_id:
            return None
        try:
            raw = self._download_file_bytes(thumb_file_id, timeout=timeout)
        except Exception:  # noqa: BLE001
            return None
        if not raw or len(raw) > 65536:
            return None
        if raw.startswith(b"\xff\xd8\xff"):
            mime = "image/jpeg"
        elif raw.startswith(b"\x89PNG"):
            mime = "image/png"
        elif raw.startswith(b"RIFF") and raw[8:12] == b"WEBP":
            mime = "image/webp"
        else:
            return None
        return "data:%s;base64,%s" % (mime, base64.b64encode(raw).decode("ascii"))

    def _get_media_descriptor(self, message, kind):
        """Pick the downloadable file carried by a media message."""
        if kind == "photo":
            photos = message.get("photo") or []
            if isinstance(photos, dict):
                photos = [photos]
            photos = [item for item in photos if isinstance(item, dict) and item.get("file_id")]
            if photos:
                # Telegram lists sizes ascending; max() also copes with
                # gateways that do not guarantee the order.
                best = max(
                    photos,
                    key=lambda item: (
                        item.get("file_size") or 0,
                        (item.get("width") or 0) * (item.get("height") or 0),
                    ),
                )
                smallest = min(
                    photos,
                    key=lambda item: (
                        item.get("file_size") or 0,
                        (item.get("width") or 0) * (item.get("height") or 0),
                    ),
                )
                thumb_fid = (
                    smallest.get("file_id")
                    if smallest.get("file_id") and smallest.get("file_id") != best.get("file_id")
                    else None
                )
                inline_thumb = self._normalize_inline_thumbnail(
                    best.get("inline_thumbnail") or smallest.get("inline_thumbnail")
                )
                return {
                    "file_id": best.get("file_id"),
                    "file_size": best.get("file_size"),
                    "width": best.get("width") or 0,
                    "height": best.get("height") or 0,
                    "name": "photo-%s.jpg" % (message.get("message_id") or "file"),
                    "mimetype": "image/jpeg",
                    "thumbnail_file_id": thumb_fid,
                    "inline_thumbnail": inline_thumb,
                }
        elif kind == "document":
            document = message.get("document") or {}
            thumb = document.get("thumbnail") or document.get("thumb") or {}
            mime = (document.get("mime_type") or "application/octet-stream").strip().lower()
            if mime == "image/jpg":
                mime = "image/jpeg"
            thumb_fid = thumb.get("file_id") if isinstance(thumb, dict) else None
            if thumb_fid == document.get("file_id"):
                thumb_fid = None
            return {
                "file_id": document.get("file_id"),
                "file_size": document.get("file_size"),
                "width": document.get("width") or (thumb.get("width") if isinstance(thumb, dict) else 0) or 0,
                "height": document.get("height") or (thumb.get("height") if isinstance(thumb, dict) else 0) or 0,
                "name": document.get("file_name") or "document",
                "mimetype": mime,
                "thumbnail_file_id": thumb_fid,
                "inline_thumbnail": self._normalize_inline_thumbnail(
                    document.get("inline_thumbnail")
                    or (thumb.get("inline_thumbnail") if isinstance(thumb, dict) else None)
                ),
            }
        elif kind == "video":
            video = (
                message.get("video")
                or message.get("video_note")
                or message.get("animation")
                or {}
            )
            thumb = video.get("thumbnail") or video.get("thumb") or {}
            thumb_fid = thumb.get("file_id") if isinstance(thumb, dict) else None
            if thumb_fid == video.get("file_id"):
                # Rubika reuses the full video file_id on thumbnail metadata; never
                # download the full video just to grab a thumbnail!
                thumb_fid = None
            return {
                "file_id": video.get("file_id"),
                "file_size": video.get("file_size"),
                "width": video.get("width") or 0,
                "height": video.get("height") or 0,
                "duration": video.get("duration") or 0,
                "name": video.get("file_name") or "video.mp4",
                "mimetype": video.get("mime_type") or "video/mp4",
                "thumbnail_file_id": thumb_fid,
                "inline_thumbnail": self._normalize_inline_thumbnail(
                    video.get("inline_thumbnail")
                    or (thumb.get("inline_thumbnail") if isinstance(thumb, dict) else None)
                ),
            }
        elif kind == "audio":
            audio = message.get("audio") or {}
            thumb = audio.get("thumbnail") or audio.get("thumb") or {}
            thumb_fid = thumb.get("file_id") if isinstance(thumb, dict) else None
            if thumb_fid == audio.get("file_id"):
                thumb_fid = None
            return {
                "file_id": audio.get("file_id"),
                "file_size": audio.get("file_size"),
                "duration": audio.get("duration") or 0,
                "name": audio.get("file_name") or audio.get("title") or "audio.mp3",
                "mimetype": audio.get("mime_type") or "audio/mpeg",
                "thumbnail_file_id": thumb_fid,
            }
        elif kind == "voice":
            voice = message.get("voice") or {}
            return {
                "file_id": voice.get("file_id"),
                "file_size": voice.get("file_size"),
                "duration": voice.get("duration") or 0,
                "name": "voice.ogg",
                "mimetype": voice.get("mime_type") or "audio/ogg",
            }
        elif kind == "sticker":
            sticker = message.get("sticker") or {}
            return {
                "file_id": sticker.get("file_id"),
                "file_size": sticker.get("file_size"),
                "width": sticker.get("width") or 0,
                "height": sticker.get("height") or 0,
                "name": "sticker.webp",
                "mimetype": sticker.get("mime_type") or "image/webp",
            }
        return None

    def _file_download_base_url(self):
        base = (self.base_url or DEFAULT_BASE_URL).strip().rstrip("/")
        if base.endswith("/bot"):
            base = base[:-4].rstrip("/")
        return base

    def _get_gateway_capabilities(self, force=False):
        """Auto-detect Wave 3A / Bot API capabilities from the connected gateway.

        Cached in ``gateway_capabilities_json`` for 6 hours so older public
        Uniom servers (e.g. 0.41.294) and newer Wave 3A servers (0.41.305+)
        both work seamlessly without broken controls or 404s.
        """
        self.ensure_one()
        defaults = {
            "version": self.gateway_version or "",
            "range_streaming": False,
            "reactions": False,
            "polls_vote": False,
            "polls_stop": False,
            "resolve_username": False,
            "chat_avatars": False,
            "copy_message": False,
            "delete_messages": False,
            "delete_chat_photo": False,
            "invite_links": False,
        }
        now = fields.Datetime.now()
        cached = None
        if self.gateway_capabilities_json:
            try:
                parsed = json.loads(self.gateway_capabilities_json)
                if isinstance(parsed, dict):
                    cached = {**defaults, **parsed}
            except (TypeError, ValueError):
                cached = None
        fresh = (
            cached is not None
            and not force
            and self.gateway_caps_checked_at
            and (now - self.gateway_caps_checked_at) < timedelta(hours=6)
        )
        if fresh:
            return cached
        # Never perform unmocked external HTTP probes inside unit tests
        from odoo.tools import config as odoo_config  # noqa: PLC0415

        if odoo_config.get("test_enable"):
            return cached or defaults

        base = self._file_download_base_url()
        openapi_url = f"{base}/openapi.json"
        try:
            validate_public_http_url(openapi_url)
            resp = _request("GET", openapi_url, timeout=(2, 3), allow_redirects=False)
            with resp:
                if resp.status_code == 200:
                    spec = resp.json() or {}
                    paths = spec.get("paths") or {}
                    info = spec.get("info") or {}
                    file_route = paths.get("/file/bot{token}/{file_path}") or {}
                    caps = {
                        "version": str(info.get("version") or ""),
                        "range_streaming": (
                            "head" in file_route or "/bot{token}/resolveUsername" in paths
                        ),
                        "reactions": "/bot{token}/setMessageReaction" in paths,
                        "polls_vote": "/bot{token}/votePoll" in paths,
                        "polls_stop": "/bot{token}/stopPoll" in paths,
                        "resolve_username": "/bot{token}/resolveUsername" in paths,
                        "chat_avatars": "/bot{token}/getChatAvatars" in paths,
                        "copy_message": "/bot{token}/copyMessage" in paths,
                        "delete_messages": "/bot{token}/deleteMessages" in paths,
                        "delete_chat_photo": "/bot{token}/deleteChatPhoto" in paths,
                        "invite_links": "/bot{token}/revokeChatInviteLink" in paths,
                    }
                    try:
                        with self.env.cr.savepoint():
                            self.sudo().write(
                                {
                                    "gateway_version": caps["version"] or False,
                                    "gateway_capabilities_json": json.dumps(caps),
                                    "gateway_caps_checked_at": now,
                                }
                            )
                    except Exception:  # noqa: BLE001 - concurrent lock harmless
                        pass
                    return caps
        except Exception:  # noqa: BLE001 - gateway offline or /openapi.json disabled
            _logger.debug(
                "Uniom capability probe skipped for connection %s", self.id, exc_info=True
            )
        return cached or defaults

    def _download_file_bytes(self, file_id, timeout=None):
        """getFile + stream the bytes, returning them (profile photos)."""
        self.ensure_one()
        if not file_id:
            return False
        file_info_timeout = timeout
        if isinstance(timeout, tuple) and len(timeout) == 2:
            file_info_timeout = (min(timeout[0], 5), min(timeout[1], 10))
        elif isinstance(timeout, (int, float)):
            file_info_timeout = min(timeout, 10)
        file_info = self._call("getFile", {"file_id": file_id}, timeout=file_info_timeout) or {}
        file_path = file_info.get("file_path")
        if not file_path:
            return False
        base = self._file_download_base_url()
        url = "%s/file/bot%s/%s" % (base, self.api_key, str(file_path).lstrip("/"))
        try:
            validate_public_http_url(url)
        except ValidationError as error:
            raise ValidationError(self._safe_error(error)) from None
        req_kwargs = {"stream": True}
        if timeout is not None:
            req_kwargs["timeout"] = timeout
        try:
            response = _request("GET", url, **req_kwargs)
        except requests.RequestException as error:
            raise UniomAPIError(
                _("Network error while downloading a file: %s", self._safe_error(error)),
                transient=True,
            ) from error
        with response:
            if response.status_code != 200:
                raise UniomAPIError(
                    _("File download failed (HTTP %s).", response.status_code),
                    error_code=response.status_code,
                )
            chunks = []
            total = 0
            for chunk in response.iter_content(chunk_size=64 * 1024):
                if not chunk:
                    continue
                total += len(chunk)
                if total > MAX_MEDIA_BYTES:
                    raise UniomAPIError(self._too_large_message())
                chunks.append(chunk)
            return b"".join(chunks)

    def _download_inbound_media(self, message_record, descriptor, timeout=None):
        """getFile + stream the bytes into an ir.attachment.

        The download URL is built from our own validated gateway base, so it
        is same-host by construction; it is re-validated before the request.
        """
        self.ensure_one()
        file_id = descriptor.get("file_id")
        if not file_id:
            return False
        file_info_timeout = timeout
        if isinstance(timeout, tuple) and len(timeout) == 2:
            file_info_timeout = (min(timeout[0], 5), min(timeout[1], 10))
        elif isinstance(timeout, (int, float)):
            file_info_timeout = min(timeout, 10)
        file_info = self._call("getFile", {"file_id": file_id}, timeout=file_info_timeout) or {}
        file_path = file_info.get("file_path")
        if not file_path:
            return False
        base = self._file_download_base_url()
        url = "%s/file/bot%s/%s" % (base, self.api_key, str(file_path).lstrip("/"))
        try:
            validate_public_http_url(url)
        except ValidationError as error:
            raise ValidationError(self._safe_error(error)) from None
        req_kwargs = {"stream": True}
        if timeout is not None:
            req_kwargs["timeout"] = timeout
        try:
            response = _request("GET", url, **req_kwargs)
        except requests.RequestException as error:
            raise UniomAPIError(
                _("Network error while downloading a file: %s", self._safe_error(error)),
                transient=True,
            ) from error
        with response:
            if response.status_code != 200:
                raise UniomAPIError(
                    _("File download failed (HTTP %s).", response.status_code),
                    error_code=response.status_code,
                )
            declared_size = file_info.get("file_size") or descriptor.get("file_size")
            if declared_size and int(declared_size) > MAX_MEDIA_BYTES:
                raise UniomAPIError(self._too_large_message())
            chunks = []
            total = 0
            for chunk in response.iter_content(chunk_size=64 * 1024):
                if not chunk:
                    continue
                total += len(chunk)
                if total > MAX_MEDIA_BYTES:
                    raise UniomAPIError(self._too_large_message())
                chunks.append(chunk)
            content = b"".join(chunks)
            header_type = (response.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        if header_type and "/" not in header_type:
            # some platform adapters answer with a bare extension ("png")
            header_type = mimetypes.guess_type("file." + header_type.lower())[0] or ""
        if header_type == "image/jpg":
            header_type = "image/jpeg"
        desc_type = (descriptor.get("mimetype") or "").strip().lower()
        if desc_type == "image/jpg":
            desc_type = "image/jpeg"
        # Do not let a generic application/octet-stream header clobber a known media MIME
        if header_type and header_type != "application/octet-stream":
            mimetype = header_type
        else:
            mimetype = desc_type or header_type or "application/octet-stream"
        attachment = self.env["ir.attachment"].sudo().create(
            {
                "name": descriptor.get("name") or "file",
                "raw": content,
                "mimetype": mimetype,
                "res_model": "uniom.message",
                "res_id": message_record.id,
            }
        )
        update_vals = {
            "media_download_state": "ready",
            "media_download_error": False,
            "media_file_size": len(content),
            "media_mime_type": mimetype,
        }
        if not message_record.attachment_id:
            update_vals["attachment_id"] = attachment.id
        if mimetype.startswith("video/") or message_record.message_kind == "video":
            thumb_uri, vw, vh, vdur = self._extract_video_thumbnail_and_meta(content)
            if thumb_uri:
                update_vals["media_thumbnail"] = thumb_uri
            if vw and not message_record.media_width:
                update_vals["media_width"] = vw
            if vh and not message_record.media_height:
                update_vals["media_height"] = vh
            if vdur and not message_record.media_duration:
                update_vals["media_duration"] = vdur
        elif mimetype.startswith("image/") and (not message_record.media_width or not message_record.media_height):
            iw, ih = self._extract_image_dimensions(content)
            if iw and not message_record.media_width:
                update_vals["media_width"] = iw
            if ih and not message_record.media_height:
                update_vals["media_height"] = ih
        message_record._backend_write(update_vals)
        chat = message_record.chat_session_id
        if chat and (
            not chat.last_message_date
            or (message_record.date_sent and message_record.date_sent >= chat.last_message_date)
        ):
            chat_vals = {
                "last_message_attachment_id": attachment.id,
                "last_message_attachment_mime": mimetype,
            }
            if update_vals.get("media_thumbnail"):
                chat_vals["last_message_thumbnail"] = update_vals["media_thumbnail"]
            chat.sudo().write(chat_vals)
        return attachment

    def _too_large_message(self):
        return _(
            "File is larger than the %(mb)s MB limit.",
            mb=MAX_MEDIA_BYTES // (1024 * 1024),
        )

    def _kind_label(self, kind):
        selection = self.env["uniom.message"]._fields["message_kind"].selection
        return dict(selection).get(kind, kind)

    def _inbound_chatter_body(self, body, kind, chat):
        base_url = (
            self.env["ir.config_parameter"].sudo().get_str("web.base.url", "").rstrip("/")
        )
        deep_link = (
            "%s/web#action=uniom_connector.action_uniom_chat_dashboard&uniom_chat_id=%s"
            % (base_url, chat.id)
        )
        # Markup (not str): message_post escapes plain str, which would show
        # literal <p> tags; every interpolated part is escaped above
        return Markup(
            '<p>%s</p><p>%s</p><p><a href="%s">%s</a></p>'
            % (
                html_escape(_("Incoming %(kind)s message", kind=self._kind_label(kind))),
                html_escape(body or ""),
                html_escape(deep_link),
                html_escape(_("Open in Uniom Conversations")),
            )
        )

    # ------------------------------------------------------------------
    # getUpdates polling
    # ------------------------------------------------------------------
    def _poll_once(self):
        """Fetch and store one getUpdates page; safe to call from the cron."""
        self.ensure_one()
        if self.inbound_mode != "polling":
            return 0
        now = fields.Datetime.now()
        if self.poll_backoff_until and self.poll_backoff_until > now:
            return 0
        payload = {"timeout": 0, "limit": POLL_LIMIT}
        if self.poll_offset:
            try:
                payload["offset"] = int(self.poll_offset)
            except (TypeError, ValueError):
                # a corrupted offset must not stop polling forever: the next
                # successful page rewrites it with max(update_id) + 1
                pass
        try:
            allowed_updates = json.loads(self.poll_allowed_updates or "[]")
        except (TypeError, ValueError):
            allowed_updates = []
        if isinstance(allowed_updates, list) and allowed_updates:
            # deleted_messages is needed for removals to reach the dashboard;
            # existing connections saved the old default without it
            if "deleted_messages" not in allowed_updates:
                allowed_updates = allowed_updates + ["deleted_messages"]
            payload["allowed_updates"] = allowed_updates
        try:
            updates = self._call("getUpdates", payload) or []
        except UniomAPIError as error:
            text = self._safe_error(error)
            values = {"last_poll_error": text}
            if error.error_code == 409 or "conflict" in text.lower():
                # a webhook is still registered: retry later, not every minute
                values["poll_backoff_until"] = fields.Datetime.add(
                    now, minutes=POLL_CONFLICT_BACKOFF_MINUTES
                )
            self.write(values)
            _logger.warning("Uniom polling failed for %s: %s", self.name, text)
            return 0

        if not isinstance(updates, list):
            updates = []
        max_update_id = None
        failed_ids = []
        for update in updates:
            if not isinstance(update, dict):
                continue
            update_id = update.get("update_id")
            try:
                numeric_id = int(update_id)
            except (TypeError, ValueError):
                numeric_id = None
            if numeric_id is not None and (max_update_id is None or numeric_id > max_update_id):
                max_update_id = numeric_id
            try:
                # one poison update must not block the rest of the page and
                # must not abort the whole cron transaction
                with self.env.cr.savepoint():
                    self._process_inbound_update(update)
            except Exception:  # noqa: BLE001 - keep polling the page
                _logger.exception("Uniom: could not process update %s", update_id)
                if numeric_id is not None:
                    failed_ids.append(numeric_id)
        values = {
            "last_poll_at": fields.Datetime.now(),
            "last_poll_error": False,
            "poll_backoff_until": False,
        }
        if max_update_id is not None:
            if failed_ids:
                first_failed = str(min(failed_ids))
                if first_failed == (self.poll_failed_update_id or ""):
                    streak = (self.poll_failed_streak or 0) + 1
                else:
                    streak = 1
                values["poll_failed_update_id"] = first_failed
                values["poll_failed_streak"] = streak
                if streak > MAX_POLL_FAILED_STREAK:
                    # permanently poison: holding the offset would wedge
                    # polling (the gateway page limit hides newer updates),
                    # so skip it loudly instead of retrying forever. The raw
                    # payload is kept as a dead letter for support replay.
                    dead = next(
                        (
                            u for u in updates
                            if isinstance(u, dict)
                            and str(u.get("update_id")) == first_failed
                        ),
                        None,
                    )
                    _logger.error(
                        "Uniom: dropping poison update %s after %s failed polls",
                        first_failed, streak,
                    )
                    values["poll_offset"] = str(max_update_id + 1)
                    values["last_poll_error"] = _(
                        "Update %s failed %s times and was skipped; "
                        "payload kept on the connection.", first_failed, streak,
                    )
                    values["poll_failed_update_id"] = False
                    values["poll_failed_streak"] = 0
                    values["poll_dead_update"] = json.dumps(
                        {
                            "skipped_at": fields.Datetime.now().isoformat(),
                            "update": dead,
                        },
                        default=str,
                    )[:10000]
                else:
                    # a transient failure (DB/deadlock, chatter error) must
                    # not lose the message: redeliver from the first failed
                    # update; successes later in the page dedupe by update id
                    values["poll_offset"] = first_failed
                    values["last_poll_error"] = _(
                        "%s update(s) failed processing and will be retried.", len(failed_ids)
                    )
            else:
                # acknowledging the page: the gateway drops everything below this
                values["poll_offset"] = str(max_update_id + 1)
                values["poll_failed_update_id"] = False
                values["poll_failed_streak"] = 0
        self.write(values)
        return len(updates)

    @api.model
    def _cron_cleanup_diagnostics(self):
        """Expire raw inbound payloads kept for support replay.

        The skipped-update payload can carry contact data, so it is kept for
        a week at most, then dropped; errors that are not needed anymore go
        with it.
        """
        cutoff = fields.Datetime.subtract(fields.Datetime.now(), days=7)
        stale = self.sudo().search(
            [("poll_dead_update", "!=", False), ("write_date", "<", cutoff)]
        )
        if stale:
            stale.write({"poll_dead_update": False})
        return True

    @api.model
    def _cron_poll_updates(self):
        connections = self.search([("active", "=", True), ("inbound_mode", "=", "polling")])
        for connection in connections:
            try:
                with self.env.cr.savepoint():
                    connection._poll_once()
            except Exception:  # noqa: BLE001 - never raise out of the cron
                _logger.exception(
                    "Uniom polling cron failed for connection %s", connection.id
                )
        return True

    @api.model
    def _cron_sync_presence(self):
        """Refresh last-seen for the 20 most stale recent private chats."""
        now = fields.Datetime.now()
        domain = [
            ("connection_id.active", "=", True),
            ("chat_type", "=", "private"),
            ("last_message_date", ">=", fields.Datetime.subtract(now, days=30)),
            "|",
            ("presence_updated_at", "=", False),
            ("presence_updated_at", "<", fields.Datetime.subtract(now, hours=6)),
        ]
        chats = self.env["uniom.chat"].search(
            domain,
            limit=20,
            order="presence_updated_at asc nulls first, id asc",
        )
        for chat in chats:
            try:
                with self.env.cr.savepoint():
                    chat.action_sync_presence()
            except Exception:  # noqa: BLE001 - never raise out of the cron
                _logger.exception("Uniom presence sync failed for chat %s", chat.id)
        return True

    # ------------------------------------------------------------------
    # Account helpers
    # ------------------------------------------------------------------
    def _own_user_id(self):
        """The account's own messenger user id, from the cached getMe JSON."""
        self.ensure_one()
        try:
            details = json.loads(self.account_details or "{}")
        except (TypeError, ValueError):
            return False
        if not isinstance(details, dict):
            return False
        own_id = details.get("id")
        return str(own_id) if own_id is not None else False

    def _ensure_own_user_id(self):
        """Return own messenger user id, lazily calling getMe once if uncached."""
        self.ensure_one()
        own_id = self._own_user_id()
        if own_id:
            return own_id
        if not self.api_key:
            return False
        cache_attr = "_uniom_own_id_attempted"
        attempted = getattr(self.env.cr, cache_attr, None)
        if attempted is None:
            attempted = set()
            setattr(self.env.cr, cache_attr, attempted)
        if self.id in attempted:
            return False
        attempted.add(self.id)
        try:
            result = self._call("getMe", timeout=(3, 5)) or {}
        except Exception:  # noqa: BLE001 - best-effort identity hydration
            _logger.debug(
                "Uniom: lazy getMe failed for connection %s", self.id, exc_info=True
            )
            return False
        if not isinstance(result, dict) or result.get("id") is None:
            return False
        display = (
            result.get("title")
            or " ".join(
                p for p in (result.get("first_name"), result.get("last_name")) if p
            ).strip()
            or result.get("username")
            or _("Account #%s", result.get("id"))
        )
        try:
            with self.env.cr.savepoint():
                super(UniomConnection, self.sudo()).write(
                    {
                        "account_display": display,
                        "account_details": json.dumps(
                            result, indent=2, sort_keys=True, ensure_ascii=False
                        ),
                    }
                )
            self._repair_own_message_directions()
        except Exception:  # noqa: BLE001 - read-only context must not break callers
            _logger.debug(
                "Uniom: could not persist getMe for connection %s", self.id, exc_info=True
            )
        return str(result["id"])

    def _own_identity(self):
        """Return (own_id, own_username, own_full_name) from cached getMe JSON."""
        self.ensure_one()
        try:
            details = json.loads(self.account_details or "{}")
        except (TypeError, ValueError):
            return (False, "", "")
        if not isinstance(details, dict):
            return (False, "", "")
        own_id = details.get("id")
        own_id_str = str(own_id) if own_id is not None else False
        own_username = (details.get("username") or "").lstrip("@").strip()
        own_full_name = " ".join(
            p for p in (details.get("first_name"), details.get("last_name")) if p
        ).strip()
        return (own_id_str, own_username, own_full_name)

    def _repair_own_message_directions(self, chat_ids=None):
        """Flip legacy direction='in' messages authored by our own account to 'out'.

        Historical messages imported before ``account_details`` was cached had no
        ``own_user_id`` to compare against and were saved as ``direction='in'``.
        """
        self.ensure_one()
        own_id, own_username, own_full_name = self._own_identity()
        if not own_id and not own_username:
            return 0
        Message = self.env["uniom.message"].sudo()
        base = [("connection_id", "=", self.id), ("direction", "=", "in")]
        if chat_ids:
            base.append(("chat_session_id", "in", list(chat_ids)))
        or_parts = []
        if own_username:
            or_parts.append([("sender_username", "=ilike", own_username)])
        if own_id:
            or_parts.append(
                [
                    ("chat_session_id.chat_id", "=", own_id),
                    ("chat_session_id.chat_type", "=", "private"),
                ]
            )
        if own_full_name and " " in own_full_name:
            or_parts.append(
                [
                    ("sender_name", "=", own_full_name),
                    ("sender_username", "in", [False, ""]),
                    ("chat_session_id.chat_type", "!=", "channel"),
                    ("chat_session_id.messenger_title", "!=", own_full_name),
                ]
            )
        if not or_parts:
            return 0
        if len(or_parts) == 1:
            domain = base + or_parts[0]
        else:
            domain = list(base) + ["|"] * (len(or_parts) - 1)
            for part in or_parts:
                if len(part) > 1:
                    domain += ["&"] * (len(part) - 1) + part
                else:
                    domain += part
        wrong_rows = Message.search(domain)
        if not wrong_rows:
            return 0
        chats = wrong_rows.mapped("chat_session_id")
        wrong_rows._backend_write({"direction": "out", "is_read": True})
        for chat in chats:
            chat.sudo()._recompute_last_message()
        return len(wrong_rows)

    def _direction_for_sender(self, message):
        """in/out for one Telegram-shaped message by its actual author.

        Only ``from`` and ``sender_chat`` identify the author. Forwarding
        metadata (``forward_from``) and ``via_bot`` must never decide the
        direction: a customer forwarding our message, or sending through our
        inline bot, is still an inbound message.

        Gateway ids arrive as int, str, or numeric strings, so both sides are
        coerced to text. A native ``out``/``is_outgoing`` flag wins when the
        route provides one. Unknown author → "in" (safer: inbound badges and
        chatter fire rather than silently dropping a customer message).
        """
        self.ensure_one()
        if not isinstance(message, dict):
            return "in"
        for key in ("out", "is_outgoing", "outgoing"):
            if message.get(key) is True:
                return "out"
        own_id = self._own_user_id()
        if not own_id:
            return "in"
        candidates = []
        for key in ("from", "sender_chat"):
            author = message.get(key)
            if isinstance(author, dict) and author.get("id") is not None:
                candidates.append(str(author["id"]))
        if not candidates:
            # self-chat: the only possible author of a private chat whose id
            # is our account id is us
            chat = message.get("chat")
            if (
                isinstance(chat, dict)
                and str(chat.get("id") or "") == own_id
                and chat.get("type") == "private"
            ):
                return "out"
            return "in"
        return "out" if own_id in candidates else "in"

    def _find_partner_for_chat(self, chat_id, sender, chat):
        partner = self.env["res.partner"]
        if chat_id:
            explicit = self._scoped_partner([("uniom_chat_id", "=", chat_id)])
            if explicit:
                return explicit
            if chat_id.startswith("+"):
                phone_like = self._scoped_partner(
                    [("phone", "in", _phone_candidates(chat_id))]
                )
                if phone_like:
                    return phone_like
        if not self.inbound_create_partner:
            return partner
        name = " ".join(
            part
            for part in (sender.get("first_name"), sender.get("last_name"))
            if part
        ) or sender.get("username") or chat.get("title") or _("Uniom contact %s", chat_id)
        values = {"name": name}
        if self.company_id:
            values["company_id"] = self.company_id.id
        if chat_id and chat_id.startswith("+"):
            values["phone"] = chat_id
        else:
            values["uniom_chat_id"] = chat_id
        return partner.create(values)

    # ------------------------------------------------------------------
    # Tools for other models
    # ------------------------------------------------------------------
    @api.model
    def _get_default_connection(self, company=None):
        """First active connection usable by *company* (a specific one or any)."""
        domain = [("active", "=", True)]
        if company:
            domain += ["|", ("company_id", "=", False), ("company_id", "=", company.id)]
        return self.search(domain, limit=1)
