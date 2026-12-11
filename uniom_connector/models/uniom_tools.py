# Part of Uniom Messaging Gateway for Odoo. See LICENSE file for full
# copyright and licensing details.
"""Pure helpers for the Uniom connector: chat id canonicalization, base URL
validation and the API error type shared by every model."""

import ipaddress
import logging
import os
import re
import socket
from urllib.parse import urlparse

from odoo.exceptions import UserError, ValidationError
from odoo.tools.translate import _lt as _

DEFAULT_BASE_URL = "https://api.uniom.ir"

# model -> standard PDF report worth attaching (the only reports the module
# will ever render; also the guard against rendering arbitrary reports)
REPORT_BY_MODEL = {
    "sale.order": "sale.action_report_saleorder",
    "account.move": "account.account_invoices",
    "account.payment": "account.action_report_payment_receipt",
    "stock.picking": "stock.action_report_delivery",
}

# never schedule a retry further out than this (minutes), whatever the
# gateway's retry_after says
MAX_RETRY_DELAY_MINUTES = 1440

# Uniom accepts several destination spellings (Bot API compatible):
#   +989123456789   E.164 private chat
#   09123456789     local Iranian mobile -> canonicalized to +98...
#   989123456789    bare international -> canonicalized to +98...
#   -1001234567890  numeric group/channel id
#   @username       public channel or group
#   #12345          user id
#   u0.../g0...     platform GUIDs kept verbatim
_NUMERIC_RE = re.compile(r"^-?\d+$")
_GUID_RE = re.compile(r"^(?:u|g|c|b|r)0[a-z0-9]+$")


def canonicalize_chat_id(value):
    """Return the canonical Uniom chat id for ``value``, or ``False`` when it
    cannot be interpreted at all."""
    value = (value or "").strip()
    if not value:
        return False
    if _NUMERIC_RE.match(value):
        # local Iranian mobile: 09xxxxxxxxx (11 digits) -> +989xxxxxxxxx
        if len(value) == 11 and value.startswith("0"):
            return "+98" + value[1:]
        if len(value) == 12 and value.startswith("98"):
            return "+" + value
        return value
    if value.startswith(("@", "#")):
        return value if len(value) > 1 else False
    if value.startswith("+"):
        digits = value[1:].replace(" ", "")
        if digits.isdigit() and 7 <= len(digits) <= 15:
            return "+" + digits
        return False
    if _GUID_RE.match(value):
        return value
    return False


def parse_manual_chat_ids(value):
    """Parse a free-text list of destinations (one per line or comma
    separated) into canonical chat ids. Invalid entries are skipped."""
    results = []
    for chunk in re.split(r"[\n,;]+", value or ""):
        chat_id = canonicalize_chat_id(chunk)
        if chat_id:
            results.append(chat_id)
    return results


def _private_ip_detected(hostname):
    """Resolve *hostname* and report whether any resolved address is a
    loopback, private, link-local or otherwise reserved address."""
    try:
        infos = socket.getaddrinfo(hostname, None)
    except OSError:
        # Unresolvable hosts are rejected too: the request could never
        # succeed and a failure here keeps behaviour predictable.
        return True
    for info in infos:
        address = info[4][0]
        try:
            ip = ipaddress.ip_address(address)
        except ValueError:
            continue
        if not ip.is_global:
            return True
    return False


def env_allow_http():
    """Explicit opt-in for plain HTTP (test rigs / air-gapped LAN only).

    Set the system parameter ``uniom_connector.allow_http`` to ``1`` on a
    throwaway database; production installs stay HTTPS-only.
    """
    if os.environ.get("UNIOM_ALLOW_HTTP") == "1":
        return True
    try:
        from odoo.http import request

        return (
            request and request.env["ir.config_parameter"].sudo().get_str(
                "uniom_connector.allow_http"
            ) == "1"
        )
    except Exception:  # noqa: BLE001 - no request/db in pure unit contexts
        return False


def validate_public_http_url(url, resolve_dns=True):
    """Validate a server-side request target. Only http/https is allowed and
    localhost, loopback, private, link-local and reserved targets are refused
    (SSRF hardening, mirroring the Uniom gateway's own webhook policy).

    The URL is additionally parsed the way the HTTP stack (urllib3) parses
    it: backslashes and control characters make different parsers disagree
    about the host being dialed, so they are rejected outright.
    """
    url = (url or "").strip()
    if any(char in url for char in "\\\t\r\n\0"):
        raise ValidationError(_("Invalid URL: control characters are not allowed."))
    parsed = urlparse(url)
    allow_http = (
        os.environ.get("UNIOM_ALLOW_HTTP") == "1"
        or env_allow_http()
    )
    if parsed.scheme == "http" and not allow_http:
        raise ValidationError(
            _(
                "Only HTTPS gateway URLs are accepted (credentials and message "
                "content travel in the clear over HTTP)."
            )
        )
    if parsed.scheme not in ("http", "https"):
        raise ValidationError(
            _("Only http:// and https:// URLs are allowed, got: %s", url or _("empty"))
        )
    hostname = parsed.hostname
    if not hostname:
        raise ValidationError(_("The URL %s has no host.", url))
    # cross-check with the transport's own parser: when it disagrees with
    # urlparse about the host, the URL is ambiguous and must be refused
    try:
        from urllib3.util import parse_url as parse_url_transport

        try:
            transport_host = parse_url_transport(url).host
        except ValueError as error:  # e.g. invalid port (LocationParseError)
            raise ValidationError(
                _("Invalid URL %s: rejected by the HTTP stack (%s).", url, error)
            ) from error
        if transport_host != hostname:
            raise ValidationError(
                _("Ambiguous URL %s: the HTTP stack resolves a different host than the validator.", url)
            )
    except ImportError:
        pass
    # Test rigs talk to a gateway running on the same machine. Opt in with
    # UNIOM_ALLOW_PRIVATE=1 *and* the HTTP opt-in above; production leaves
    # both unset, so loopback/private targets stay refused.
    allow_private = (
        os.environ.get("UNIOM_ALLOW_PRIVATE") == "1" and allow_http
    )
    if not allow_private:
        if hostname in ("localhost",) or hostname.endswith(".local") or hostname.endswith(".internal"):
            raise ValidationError(
                _("Host %s is not allowed: private or local hosts are refused.", hostname)
            )
        try:
            ip = ipaddress.ip_address(hostname)
        except ValueError:
            ip = None
        if ip is not None and not ip.is_global:
            raise ValidationError(
                _("IP address %s is not allowed: only public addresses are accepted.", hostname)
            )
        if ip is None and resolve_dns and _private_ip_detected(hostname):
            raise ValidationError(
                _("Host %s resolves to a private or reserved address and is refused.", hostname)
            )
    return url


_SECRET_PATTERNS = (
    (re.compile(r"(bot)([0-9A-Za-z_-]{16,})"), r"\1***"),
    (re.compile(r"(uniom_)[0-9A-Za-z_-]{16,}"), r"\1***"),
    (re.compile(r"(pat_)[0-9A-Za-z_-]{16,}"), r"\1***"),
)


class SecretRedactor(logging.Filter):
    """Strip bot keys, PATs and webhook secrets from log records.

    Traces can carry the request URL (the key is a path segment) or a
    serialized payload; redacting at the logger covers every call site,
    including third-party libraries that format our exceptions.
    """

    def _scrub(self, value):
        if not isinstance(value, str):
            return value
        for pattern, repl in _SECRET_PATTERNS:
            value = pattern.sub(repl, value)
        return value

    def filter(self, record):
        record.msg = self._scrub(record.msg)
        if isinstance(record.args, tuple):
            record.args = tuple(self._scrub(arg) for arg in record.args)
        elif isinstance(record.args, dict):
            record.args = {k: self._scrub(v) for k, v in record.args.items()}
        return True


def install_secret_redaction(*loggers):
    """Attach the filter once per logger (idempotent)."""
    for target in loggers:
        if not any(isinstance(f, SecretRedactor) for f in target.filters):
            target.addFilter(SecretRedactor())


class UniomAPIError(UserError):
    """The Uniom Bot API answered ``ok: false`` or the HTTP transport failed.

    Attributes carry what the queue needs to decide between an immediate
    failure, a delayed retry, or "outcome unknown, never retry" (504):
    """

    def __init__(self, message, error_code=None, retry_after=None, transient=None):
        super().__init__(message)
        self.error_code = error_code
        self.retry_after = retry_after
        # ``transient`` defaults to the Uniom error semantics documented in
        # BOT_API.md: 429 and 5xx (except 504) are retry-worthy, 4xx are not.
        if transient is None:
            transient = error_code == 429 or (
                error_code is not None and 500 <= error_code < 600 and error_code != 504
            )
        self.transient = transient
