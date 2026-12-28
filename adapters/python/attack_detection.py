"""Request summaries for Python web apps, so Autter can tell you when somebody
attacks your app.

One log record for each request, as ``@autter/runtime-node`` sends with
``attackDetection`` on: method, route, status, duration, request id, and

* ``autter.visitor``: which visitor sent it, as a keyed hash of the address.
  The address itself is never sent.
* ``autter.request.unmatched``: the app has no route for this path.
* ``autter.request.auth``: a sign-in attempt.

Off until you add the middleware, because with it requests of ordinary
visitors can be told apart too. ``AUTTER_ATTACK_DETECTION=off`` turns it off
without a code change. Bodies, headers, cookies and query strings are not read
into the record.

FastAPI and Starlette (add it last, so it is the outermost)::

    app.add_middleware(AttackDetectionASGI)

Flask (and other WSGI apps; without Flask an unknown path is not recognised)::

    app.wsgi_app = AttackDetectionWSGI(app.wsgi_app)

Django, first in ``MIDDLEWARE``::

    MIDDLEWARE = ["attack_detection.AttackDetectionDjango", ...]

The visitor's address must be the visitor's. Behind a proxy or load balancer,
either let the server resolve it (``uvicorn --proxy-headers`` with
``--forwarded-allow-ips``, werkzeug's ``ProxyFix``), or pass
``client_address``: a function that reads a header your host always
overwrites. When the address may be the proxy's, no visitor is recorded:
everybody would look like one attacker. For Django set
``AUTTER_CLIENT_ADDRESS_HEADER``, for example ``x-real-ip``.

It sends OTLP/HTTP JSON to ``OTEL_EXPORTER_OTLP_LOGS_ENDPOINT``, else
``OTEL_EXPORTER_OTLP_ENDPOINT`` + ``/v1/logs``, with
``OTEL_EXPORTER_OTLP_HEADERS``, from one background thread. It never delays or
fails a request: records are dropped when the queue is full or Autter cannot be
reached.

Copy this file and ``redact.py`` into your project. Standard library only
(Python 3.9+); ``opentelemetry-sdk`` is used when present, for the resource
``init_tracing()`` set up. Needs ingester 1.23.0.
"""

from __future__ import annotations

import atexit
import hashlib
import hmac
import ipaddress
import json
import logging
import os
import queue
import re
import threading
import time
import urllib.request
import uuid
from typing import Any, Callable, Iterable, Mapping, Optional, Sequence
from urllib.parse import unquote

try:  # imported as part of a package
    from .redact import normalize_client_ip, redact_text
except ImportError:
    from redact import normalize_client_ip, redact_text

LOGGER = logging.getLogger("autter.runtime")

ATTACK_DETECTION_ENV = "AUTTER_ATTACK_DETECTION"
SECRET_ENV = "AUTTER_DECOY_SECRET"
ADDRESS_HEADER_ENV = "AUTTER_CLIENT_ADDRESS_HEADER"
SECRET_MIN_LENGTH = 16
MAX_QUEUED = 5_000
MAX_BATCH = 500
FLUSH_SECONDS = 2.0

# The rest of this block mirrors packages/runtime-core (attack-signals.ts, decoy-engine.ts,
# request.ts); test-vectors/attack-signals.json holds both to the same answers.
_SIGN_IN = re.compile(
    r"^(?:/[\w.-]{1,40}){0,4}/(?:"
    r"(?:log|sign)[-_]?in(?:/(?:email|password|credentials|local|username|phone))?"
    r"|authenticate|auth/(?:local|password|token|callback/credentials)|oauth2?/token"
    r"|(?:verify|check)[-_](?:otp|code|password)"
    r")/?$",
    re.I | re.A,
)
_PRIVATE_V4 = re.compile(
    r"^(?:0|10|127|169\.254|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\."
)
_PRIVATE_V6 = re.compile(r"^(?:::1?$|f[cd]|fe[89ab])", re.I)
_CLOUDFLARE = (
    "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
    "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
    "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22", "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32",
    "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
)
_ID_SEGMENT = re.compile(r"^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9]+|[0-9a-f]{8,})$", re.I)
_REQUEST_ID = re.compile(r"^[\w.-]{8,128}$", re.A)
_FORWARDING = ("x-forwarded-for", "forwarded", "x-real-ip", "cf-connecting-ip", "true-client-ip")
# A route that only catches what no other did: Flask, Starlette, Django.
_CATCH_ALL = re.compile(r"^/?(?:<path:\w+>|\{\w+:path\}|\^?\(?\?*:?\.[*+]\)?\$?|\^?\(\?P<\w+>\.[*+]\)\$?)/?$")


def client_text(address: str) -> str:
    """The text whose signature is the visitor's id: the one decoys and rate limits use."""
    return f"autter-decoy|client|{address}"


def is_sign_in(method: str, path: str) -> bool:
    return method.upper() not in ("GET", "HEAD", "OPTIONS") and bool(_SIGN_IN.match(path))


def is_private_address(ip: str) -> bool:
    return bool(_PRIVATE_V4.match(ip) or _PRIVATE_V6.match(ip))


def normalize_route_path(path: str) -> str:
    pathname = re.split(r"[?#]", path, maxsplit=1)[0] or "/"
    return "/".join(":id" if _ID_SEGMENT.match(s) else s for s in pathname.split("/"))[:200]


def _networks(entries: Iterable[str]) -> list:
    out = []
    for entry in entries:
        try:
            out.append(ipaddress.ip_network(entry.strip(), strict=False))
        except ValueError:
            LOGGER.warning('[autter-runtime] attack detection: "%s" in allow is not an address or CIDR range', entry)
    return out


_CLOUDFLARE_NETWORKS = _networks(_CLOUDFLARE)


def _within(ip: str, networks: Sequence[Any]) -> bool:
    address = ipaddress.ip_address(ip)
    return any(address.version == network.version and address in network for network in networks)


def _globs(patterns: Optional[Sequence[str]]) -> Callable[[str], bool]:
    compiled = [
        re.compile("^" + "".join(".*" if p == "**" else "[^/]*" if p == "*" else re.escape(p) for p in re.split(r"(\*\*|\*)", g)) + "$")
        for g in patterns or ()
    ]
    return lambda path: any(c.match(path) for c in compiled)


# -- Sending -----------------------------------------------------------------


def _otlp_headers() -> dict[str, str]:
    raw = os.environ.get("OTEL_EXPORTER_OTLP_LOGS_HEADERS") or os.environ.get("OTEL_EXPORTER_OTLP_HEADERS") or ""
    pairs = (part.split("=", 1) for part in raw.split(",") if "=" in part)
    return {unquote(k).strip().lower(): unquote(v).strip() for k, v in pairs}


def _endpoint() -> str:
    own = os.environ.get("OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", "").strip()
    if own:
        return own
    base = os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT", "").strip().rstrip("/")
    return f"{base}/v1/logs" if base else ""


def _ingest_key(headers: Mapping[str, str]) -> str:
    bearer = re.match(r"^Bearer\s+(\S+)$", headers.get("authorization", ""), re.I)
    return headers.get("x-autter-key") or (bearer.group(1) if bearer else "")


def _value(value: Any) -> dict[str, Any]:
    if isinstance(value, bool):
        return {"boolValue": value}
    if isinstance(value, int):
        return {"intValue": str(value)}
    if isinstance(value, float):
        return {"doubleValue": value}
    return {"stringValue": str(value)}


def _attributes(values: Mapping[str, Any]) -> list[dict[str, Any]]:
    return [{"key": key, "value": _value(value)} for key, value in values.items()]


def _resource() -> dict[str, Any]:
    """What ``init_tracing()`` set up, else what the ``OTEL_*`` variables say."""
    try:
        from opentelemetry import trace

        found = getattr(trace.get_tracer_provider(), "resource", None)
        if found is not None:
            wanted = ("service.", "deployment.", "telemetry.sdk.language")
            return {k: v for k, v in found.attributes.items() if k.startswith(wanted)}
    except ImportError:
        pass
    pairs = (p.split("=", 1) for p in os.environ.get("OTEL_RESOURCE_ATTRIBUTES", "").split(",") if "=" in p)
    out: dict[str, Any] = {unquote(k).strip(): unquote(v).strip() for k, v in pairs}
    out = {k: v for k, v in out.items() if k.startswith(("service.", "deployment."))}
    name = os.environ.get("OTEL_SERVICE_NAME")
    if name:
        out["service.name"] = name
    return out


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """The key goes to the configured host and nowhere else."""

    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


class Sender:
    """Batches records on one daemon thread. Safe across fork: each process starts its own."""

    def __init__(self, endpoint: str, headers: Mapping[str, str]):
        self.endpoint = endpoint
        self.headers = {**headers, "content-type": "application/json"}
        self._opener = urllib.request.build_opener(_NoRedirect)
        self._start()
        self._warned = False
        atexit.register(self.flush)

    def _start(self) -> None:
        self._pid = os.getpid()
        self._queue: queue.Queue = queue.Queue(MAX_QUEUED)
        self._sending = threading.Lock()
        self._lock = threading.Lock()
        self._thread: Optional[threading.Thread] = None

    def put(self, record: dict[str, Any]) -> None:
        if self._pid != os.getpid():
            self._start()
        try:
            self._queue.put_nowait(record)
        except queue.Full:
            return
        if self._thread is None:
            with self._lock:
                if self._thread is None:
                    self._thread = threading.Thread(target=self._run, name="autter-attack-detection", daemon=True)
                    self._thread.start()

    def _run(self) -> None:
        while True:
            time.sleep(FLUSH_SECONDS)
            self.flush()

    def flush(self) -> None:
        with self._sending:
            while True:
                batch = []
                while len(batch) < MAX_BATCH:
                    try:
                        batch.append(self._queue.get_nowait())
                    except queue.Empty:
                        break
                if not batch or not self._post(batch):
                    return

    def _post(self, records: list[dict[str, Any]]) -> bool:
        body = {
            "resourceLogs": [
                {
                    "resource": {"attributes": _attributes(_resource())},
                    "scopeLogs": [{"scope": {"name": "autter.python.attack_detection"}, "logRecords": records}],
                }
            ]
        }
        try:
            request = urllib.request.Request(self.endpoint, json.dumps(body).encode(), self.headers, method="POST")
            with self._opener.open(request, timeout=5):
                return True
        except Exception as error:  # noqa: BLE001 - telemetry never breaks the app
            if not self._warned:
                self._warned = True
                LOGGER.warning("[autter-runtime] attack detection: request summaries could not be sent (%s)", type(error).__name__)
            return False


# -- What a request says -----------------------------------------------------


class AttackDetection:
    """Shared by the three middlewares.

    * ``client_address``: a function from the request's headers (a mapping with
      lower-case names) to the visitor's address.
    * ``allow``: addresses and CIDR ranges to leave out: your office, your own
      security scanner.
    * ``sign_in_paths``: your own paths that check a password or code (``*`` is
      one segment, ``**`` any depth), added to the built-in list.
    * ``ignore``: paths never recorded, such as health checks.
    """

    def __init__(
        self,
        *,
        client_address: Optional[Callable[[Mapping[str, str]], Optional[str]]] = None,
        allow: Sequence[str] = (),
        sign_in_paths: Sequence[str] = (),
        ignore: Sequence[str] = (),
        sender: Optional[Any] = None,
    ):
        header = os.environ.get(ADDRESS_HEADER_ENV, "").strip().lower()
        self._client_address = client_address or ((lambda headers: headers.get(header)) if header else None)
        self._allow = _networks(allow)
        self._own_sign_in = _globs([p.lower() for p in sign_in_paths])
        self._ignore = _globs(ignore)
        self._warned = False
        headers = _otlp_headers()
        secret = os.environ.get(SECRET_ENV) or _ingest_key(headers)
        self._secret = secret if len(secret) >= SECRET_MIN_LENGTH else ""
        off = os.environ.get(ATTACK_DETECTION_ENV, "").strip().lower() in ("off", "0", "false")
        endpoint = _endpoint()
        self.enabled = not off and bool(self._secret) and (sender is not None or endpoint.startswith(("http://", "https://")))
        if not off and not self.enabled:
            LOGGER.warning(
                "[autter-runtime] attack detection is off: it needs OTEL_EXPORTER_OTLP_ENDPOINT and the ingest key in "
                "OTEL_EXPORTER_OTLP_HEADERS (or %s, at least %d characters)",
                SECRET_ENV,
                SECRET_MIN_LENGTH,
            )
        self._sender = sender if sender is not None else (Sender(endpoint, headers) if self.enabled else None)

    def request_id(self, headers: Mapping[str, str]) -> str:
        given = headers.get("x-request-id", "").strip()
        return given if _REQUEST_ID.match(given) else str(uuid.uuid4())

    def visitor(self, address: Any, headers: Mapping[str, str], resolved: bool) -> Optional[str]:
        """The visitor's id, "" when the address may not be the visitor's, None for one you trust.

        ``resolved``: the server replaced its peer's address by the forwarded one."""
        if self._client_address is not None:
            address, resolved = self._client_address(headers), True
        ip = normalize_client_ip(address)
        if ip and _within(ip, self._allow):
            return None
        forwarded = any(headers.get(name) for name in _FORWARDING)
        if not ip or is_private_address(ip) or _within(ip, _CLOUDFLARE_NETWORKS) or (forwarded and not resolved):
            if not self._warned and (not ip or forwarded):
                self._warned = True
                LOGGER.warning(
                    "[autter-runtime] attack detection: the visitor's own address is unknown, so attacks can't be told "
                    "from other traffic. Set your server's proxy setting, or client_address / %s",
                    ADDRESS_HEADER_ENV,
                )
            return ""
        return hmac.new(self._secret.encode(), client_text(ip).encode(), hashlib.sha256).hexdigest()[:32]

    def record(
        self,
        *,
        method: str,
        path: str,
        status: int,
        started: float,
        request_id: str,
        address: Any,
        headers: Mapping[str, str],
        resolved: bool,
        route: Optional[str],
        knows_routes: bool = True,
    ) -> None:
        """Never raises. ``route`` is the template the app matched, None when it matched none."""
        try:
            if self._sender is None or self._ignore(path):
                return
            path = re.sub(r"/{2,}", "/", path) or "/"
            visitor = self.visitor(address, headers, resolved)
            caught = route is not None and bool(_CATCH_ALL.match(route))
            shown = redact_text(route if route is not None else normalize_route_path(path))
            outcome = "failed" if status >= 500 else "succeeded"
            method = re.sub(r"[^A-Z]", "", method.upper())[:16]
            attributes: dict[str, Any] = {
                "autter.event.type": "operation",
                "autter.operation.kind": "request",
                "autter.operation.id": str(uuid.uuid4()),
                "autter.operation.name": f"{method} {shown}",
                "autter.operation.outcome": outcome,
                "autter.operation.duration_ms": round((time.monotonic() - started) * 1000),
                "autter.request.id": request_id,
                "http.request.method": method,
                "http.route": shown,
                "http.response.status_code": status,
            }
            if visitor is not None:
                if visitor:
                    attributes["autter.visitor"] = visitor
                if knows_routes and status == 404 and (route is None or caught):
                    attributes["autter.request.unmatched"] = True
                if status == 404 and caught:
                    attributes["autter.request.path"] = redact_text(normalize_route_path(path))
                if is_sign_in(method, path) or (method not in ("GET", "HEAD", "OPTIONS") and self._own_sign_in(path.lower())):
                    attributes["autter.request.auth"] = True
            self._sender.put(
                {
                    "timeUnixNano": str(time.time_ns()),
                    "severityNumber": 17 if outcome == "failed" else 9,
                    "severityText": "ERROR" if outcome == "failed" else "INFO",
                    "body": {"stringValue": f"{method} {shown}: {outcome}"},
                    "attributes": _attributes(attributes),
                }
            )
        except Exception:  # noqa: BLE001 - telemetry never breaks the app
            LOGGER.debug("attack detection: a request was not recorded", exc_info=True)


# -- ASGI: FastAPI, Starlette ------------------------------------------------


def _asgi_route(scope: Mapping[str, Any], root_path: str) -> Optional[str]:
    route = scope.get("route")  # FastAPI
    template = getattr(route, "path", None)
    # A mounted app's routes don't know their prefix.
    prefix = str(scope.get("root_path") or "")
    prefix = prefix[len(root_path):] if prefix.startswith(root_path) else ""
    if isinstance(template, str):
        return template if prefix and template.startswith(prefix) else prefix + template
    endpoint = scope.get("endpoint")  # Starlette names no template
    # Still the mounted app itself: it has no route for this path, or no such file.
    if endpoint is None or hasattr(endpoint, "routes") or hasattr(endpoint, "lookup_path"):
        return None
    return normalize_route_path(str(scope.get("path") or "/"))


class AttackDetectionASGI:
    def __init__(self, app: Any, **options: Any):
        self.app = app
        self.detection = AttackDetection(**options)

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope.get("type") != "http" or not self.detection.enabled:
            await self.app(scope, receive, send)
            return
        started = time.monotonic()
        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers") or ()}
        client = scope.get("client") or (None, None)
        method, path = scope.get("method") or "", scope.get("path") or "/"
        root_path = str(scope.get("root_path") or "")
        request_id = self.detection.request_id(headers)
        status = 500  # it raised before it answered

        async def answer(message: Any) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
                sent = list(message.get("headers") or ())
                if not any(k.lower() == b"x-request-id" for k, _ in sent):
                    message = {**message, "headers": [*sent, (b"x-request-id", request_id.encode("latin-1"))]}
            await send(message)

        try:
            await self.app(scope, receive, answer)
        finally:
            self.detection.record(
                method=method,
                path=path,
                status=status,
                started=started,
                request_id=request_id,
                address=client[0],
                headers=headers,
                # uvicorn's proxy headers leave port 0 beside the address they put there.
                resolved=client[1] == 0,
                route=_asgi_route(scope, root_path),
            )


# -- WSGI: Flask -------------------------------------------------------------


def _wsgi_headers(environ: Mapping[str, Any]) -> dict[str, str]:
    return {k[5:].replace("_", "-").lower(): v for k, v in environ.items() if k.startswith("HTTP_") and isinstance(v, str)}


class AttackDetectionWSGI:
    def __init__(self, app: Any, **options: Any):
        self.app = app
        self.detection = AttackDetection(**options)

    def __call__(self, environ: Any, start_response: Any) -> Any:
        if not self.detection.enabled:
            return self.app(environ, start_response)
        started = time.monotonic()
        headers = _wsgi_headers(environ)
        method, path = environ.get("REQUEST_METHOD", ""), environ.get("PATH_INFO") or "/"
        request_id = self.detection.request_id(headers)
        status, request = 500, None

        def answer(line: str, sent: list, *rest: Any) -> Any:
            nonlocal status, request
            status = int(line.split(" ", 1)[0])
            request = environ.get("werkzeug.request")  # Flask's, gone once the app returns
            if not any(name.lower() == "x-request-id" for name, _ in sent):
                sent = [*sent, ("X-Request-Id", request_id)]
            return start_response(line, sent, *rest)

        try:
            return self.app(environ, answer)
        finally:
            rule = getattr(request, "url_rule", None)
            is_file = getattr(rule, "endpoint", "") == "static" or str(getattr(rule, "endpoint", "")).endswith(".static")
            before = environ.get("werkzeug.proxy_fix.orig") or {}
            self.detection.record(
                method=method,
                path=path,
                status=status,
                started=started,
                request_id=request_id,
                address=environ.get("REMOTE_ADDR"),
                headers=headers,
                resolved=bool(before) and before.get("REMOTE_ADDR") != environ.get("REMOTE_ADDR"),
                route=None if rule is None or is_file else rule.rule,
                knows_routes=hasattr(request, "url_rule"),
            )


# -- Django ------------------------------------------------------------------


class AttackDetectionDjango:
    """Works under WSGI and ASGI. Options come from ``AUTTER_ATTACK_DETECTION_OPTIONS``, a dict in your settings."""

    sync_capable = True
    async_capable = True

    def __init__(self, get_response: Any):
        from asgiref.sync import iscoroutinefunction, markcoroutinefunction
        from django.conf import settings

        self.get_response = get_response
        self.detection = AttackDetection(**getattr(settings, "AUTTER_ATTACK_DETECTION_OPTIONS", {}))
        self._is_async = iscoroutinefunction(get_response)
        if self._is_async:
            markcoroutinefunction(self)

    def __call__(self, request: Any) -> Any:
        if self._is_async:
            return self._answer_async(request)
        started = time.monotonic()
        return self._done(request, self.get_response(request), started)

    async def _answer_async(self, request: Any) -> Any:
        started = time.monotonic()
        return self._done(request, await self.get_response(request), started)

    def _done(self, request: Any, response: Any, started: float) -> Any:
        if not self.detection.enabled:
            return response
        headers = {name.lower(): value for name, value in request.headers.items()}
        request_id = self.detection.request_id(headers)
        if not response.has_header("X-Request-Id"):
            response["X-Request-Id"] = request_id
        match = getattr(request, "resolver_match", None)
        self.detection.record(
            method=request.method or "",
            path=request.path_info or "/",
            status=response.status_code,
            started=started,
            request_id=request_id,
            address=request.META.get("REMOTE_ADDR"),
            headers=headers,
            resolved=False,
            route=None if match is None else match.route if match.route.startswith(("/", "^")) else f"/{match.route}",
        )
        return response
