"""attack_detection.py: the shared vectors, sending, and the middlewares in
real FastAPI, Flask and Django apps (each skipped when it is not installed).

Run: python3 -m unittest discover -s adapters/python -v
"""

from __future__ import annotations

import ast
import asyncio
import json
import logging
import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from importlib.util import find_spec
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import attack_detection as ad  # noqa: E402

with open(os.path.join(HERE, "..", "..", "test-vectors", "attack-signals.json"), encoding="utf-8") as fh:
    VECTORS = json.load(fh)
KEY = VECTORS["secret"]
ENV = {
    "OTEL_EXPORTER_OTLP_ENDPOINT": "http://127.0.0.1:9",
    "OTEL_EXPORTER_OTLP_HEADERS": f"x-autter-key={KEY}",
    "AUTTER_ATTACK_DETECTION": "",
    "AUTTER_DECOY_SECRET": "",
    "AUTTER_CLIENT_ADDRESS_HEADER": "",
}
VISITOR = VECTORS["visitors"][0]["visitor"]
logging.getLogger("autter.runtime").setLevel(logging.ERROR)


class Kept:
    """Takes the place of the sender."""

    def __init__(self):
        self.records = []

    def put(self, record):
        self.records.append({a["key"]: next(iter(a["value"].values())) for a in record["attributes"]})

    def take(self):
        records, self.records = self.records, []
        return records


class WithEnv(unittest.TestCase):
    def setUp(self):
        patched = mock.patch.dict(os.environ, ENV)
        patched.start()
        self.addCleanup(patched.stop)


class SharedVectors(WithEnv):
    def test_visitors(self):
        detection = ad.AttackDetection(sender=Kept())
        for case in VECTORS["visitors"]:
            self.assertEqual(detection.visitor(case["address"], {}, False), case["visitor"], case["address"])
        for address in VECTORS["noVisitor"]:
            self.assertEqual(detection.visitor(address, {}, False), "", address)

    def test_sign_ins_and_routes(self):
        for case in VECTORS["signIn"]:
            self.assertEqual(ad.is_sign_in(case["method"], case["path"]), case["is"], case)
        for case in VECTORS["routes"]:
            self.assertEqual(ad.normalize_route_path(case["path"]), case["route"])


class Visitors(WithEnv):
    def test_a_proxy_is_never_taken_for_the_visitor(self):
        detection = ad.AttackDetection(sender=Kept())
        behind = {"x-forwarded-for": "203.0.113.7"}
        self.assertEqual(detection.visitor("198.51.100.1", behind, False), "")
        self.assertEqual(detection.visitor("203.0.113.7", behind, True), VISITOR)
        with mock.patch.dict(os.environ, {"AUTTER_CLIENT_ADDRESS_HEADER": "X-Real-IP"}):
            own = ad.AttackDetection(sender=Kept())
        self.assertEqual(own.visitor("10.0.0.1", {"x-real-ip": "203.0.113.7"}, False), VISITOR)

    def test_allowed_addresses_are_left_out(self):
        kept = Kept()
        detection = ad.AttackDetection(sender=kept, allow=["203.0.113.0/24", "nonsense"])
        detection.record(method="POST", path="/login", status=401, started=0, request_id="r" * 8, address="203.0.113.7", headers={}, resolved=False, route="/login")
        [record] = kept.records
        self.assertNotIn("autter.visitor", record)
        self.assertNotIn("autter.request.auth", record)

    def test_the_switch_and_a_missing_key_turn_it_off(self):
        for env in ({"AUTTER_ATTACK_DETECTION": "off"}, {"OTEL_EXPORTER_OTLP_HEADERS": ""}, {"OTEL_EXPORTER_OTLP_ENDPOINT": ""}):
            with mock.patch.dict(os.environ, env):
                self.assertFalse(ad.AttackDetection().enabled, env)
        with mock.patch.dict(os.environ, {"OTEL_EXPORTER_OTLP_HEADERS": f"authorization=Bearer%20{KEY}"}):
            self.assertEqual(ad.AttackDetection(sender=Kept()).visitor("203.0.113.7", {}, False), VISITOR)

    def test_no_address_and_no_secret_leaves(self):
        kept = Kept()
        detection = ad.AttackDetection(sender=kept, ignore=["/health", "/internal/**"])
        ask = dict(method="GET", status=404, started=0, request_id="r" * 8, address="203.0.113.7", headers={"cookie": "session=abc"}, resolved=False, route=None)
        detection.record(path="/health", **ask)
        detection.record(path="/internal/a/b", **ask)
        detection.record(path="/x/sk_live_abcdefghijklmnop", **ask)
        [record] = kept.records
        self.assertNotRegex(json.dumps(record), r"203\.0\.113|abcdefghijklmnop|session=")


class Copied(unittest.TestCase):
    def test_it_needs_only_redact_and_the_standard_library(self):
        with open(os.path.join(HERE, "attack_detection.py"), encoding="utf-8") as source:
            tree = ast.parse(source.read())
        top = {n.module or "" for n in tree.body if isinstance(n, ast.ImportFrom)} | {a.name for n in tree.body if isinstance(n, ast.Import) for a in n.names}
        self.assertFalse({name.split(".")[0] for name in top} & {"opentelemetry", "django", "flask", "fastapi", "starlette", "asgiref"})


class Sending(WithEnv):
    def test_it_sends_otlp_json_and_survives_a_dead_endpoint(self):
        got = []

        class Stub(BaseHTTPRequestHandler):
            def do_POST(self):
                got.append((self.path, self.headers["x-autter-key"], json.loads(self.rfile.read(int(self.headers["content-length"])))))
                self.send_response(200)
                self.end_headers()

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Stub)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        with mock.patch.dict(os.environ, {"OTEL_EXPORTER_OTLP_ENDPOINT": f"http://127.0.0.1:{server.server_port}", "OTEL_SERVICE_NAME": "shop"}):
            detection = ad.AttackDetection()
            for path in ("/a", "/b"):
                detection.record(method="GET", path=path, status=200, started=0, request_id="r" * 8, address="203.0.113.7", headers={}, resolved=False, route=path)
            detection._sender.flush()
        [(path, key, body)] = got
        self.assertEqual((path, key), ("/v1/logs", KEY))
        self.assertEqual(len(body["resourceLogs"][0]["scopeLogs"][0]["logRecords"]), 2)
        dead = ad.AttackDetection()
        dead.record(method="GET", path="/a", status=200, started=0, request_id="r" * 8, address="203.0.113.7", headers={}, resolved=False, route="/a")
        dead._sender.flush()  # does not raise


def asgi_get(app, path, method="GET", client=("203.0.113.7", 50000), headers=()):
    async def run():
        out = {}

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(message):
            if message["type"] == "http.response.start":
                out.update(status=message["status"], headers=dict(message["headers"]))

        scope = {
            "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method, "path": path, "raw_path": path.encode(),
            "query_string": b"token=hidden", "root_path": "", "scheme": "http", "server": ("shop.test", 80), "client": client, "headers": list(headers),
        }
        try:
            await app(scope, receive, send)
        except RuntimeError:
            pass
        return out

    return asyncio.run(run())


class Frameworks(WithEnv):
    """The same requests, and the same records, in each framework."""

    def check(self, get, kept, template):
        def one(path, method="GET"):
            get(path, method)
            [record] = kept.take()
            self.assertEqual(record["autter.visitor"], VISITOR)
            self.assertNotIn("hidden", json.dumps(record))
            return record

        found = one("/orders/42")
        self.assertEqual((found["http.route"], found["http.response.status_code"]), (template, "200"))
        self.assertNotIn("autter.request.unmatched", found)
        # The app has the route, and says there is no such order.
        gone = one("/orders/404")
        self.assertEqual((gone["http.route"], gone["http.response.status_code"]), (template, "404"))
        self.assertNotIn("autter.request.unmatched", gone)
        nowhere = one("/wp-admin/setup.php")
        self.assertEqual((nowhere["http.route"], nowhere["autter.request.unmatched"]), ("/wp-admin/setup.php", True))
        login = one("/login", "POST")
        self.assertEqual((login["http.response.status_code"], login["autter.request.auth"]), ("401", True))
        broken = one("/broken")
        self.assertEqual((broken["http.response.status_code"], broken["autter.operation.outcome"]), ("500", "failed"))

    @unittest.skipUnless(find_spec("fastapi"), "FastAPI is not installed")
    def test_fastapi(self):
        from fastapi import APIRouter, FastAPI, HTTPException

        app, kept, files = FastAPI(), Kept(), FastAPI()

        @files.get("/list")
        async def listing():
            return []

        @app.get("/orders/{order_id}")
        async def order(order_id: int):
            if order_id == 404:
                raise HTTPException(404)
            return {}

        @app.post("/login")
        async def login():
            raise HTTPException(401)

        @app.get("/broken")
        async def broken():
            raise RuntimeError("broken")

        router = APIRouter(prefix="/v1")

        @router.get("/me")
        async def me():
            return {}

        app.include_router(router)
        app.mount("/files", files)
        app.add_middleware(ad.AttackDetectionASGI, sender=kept)
        self.check(lambda path, method: asgi_get(app, path, method), kept, "/orders/{order_id}")
        for path, route, unmatched in (("/v1/me", "/v1/me", None), ("/files/list", "/files/list", None), ("/files/.env", "/files/.env", True)):
            asgi_get(app, path)
            [record] = kept.take()
            self.assertEqual((record["http.route"], record.get("autter.request.unmatched")), (route, unmatched), path)
        answer = asgi_get(app, "/v1/me", headers=[(b"x-request-id", b"given-id-1")])
        self.assertEqual(answer["headers"][b"x-request-id"], b"given-id-1")
        self.assertEqual(kept.take()[0]["autter.request.id"], "given-id-1")

        @app.get("/{rest:path}")
        async def rest(rest: str):
            raise HTTPException(404)

        asgi_get(app, "/.git/config")
        [record] = kept.take()
        self.assertEqual((record["autter.request.unmatched"], record["autter.request.path"]), (True, "/.git/config"))

    @unittest.skipUnless(find_spec("uvicorn"), "uvicorn is not installed")
    def test_uvicorn_marks_an_address_it_resolved(self):
        from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

        kept = Kept()

        async def plain(scope, receive, send):
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b""})

        app = ad.AttackDetectionASGI(plain, sender=kept)
        forwarded = [(b"x-forwarded-for", b"203.0.113.7")]
        asgi_get(ProxyHeadersMiddleware(app, trusted_hosts="198.51.100.1"), "/", client=("198.51.100.1", 1234), headers=forwarded)
        self.assertEqual(kept.take()[0]["autter.visitor"], VISITOR)
        asgi_get(app, "/", client=("198.51.100.1", 1234), headers=forwarded)
        self.assertNotIn("autter.visitor", kept.take()[0])

    @unittest.skipUnless(find_spec("flask"), "Flask is not installed")
    def test_flask(self):
        from flask import Flask, abort
        from werkzeug.middleware.proxy_fix import ProxyFix

        app, kept = Flask(__name__), Kept()

        @app.get("/orders/<int:order_id>")
        def order(order_id):
            return ({}, 200) if order_id != 404 else abort(404)

        @app.post("/login")
        def login():
            abort(401)

        @app.get("/broken")
        def broken():
            raise RuntimeError("broken")

        app.wsgi_app = ad.AttackDetectionWSGI(app.wsgi_app, sender=kept)
        client = app.test_client()
        peer = {"REMOTE_ADDR": "203.0.113.7"}
        self.check(lambda path, method: client.open(f"{path}?token=hidden", method=method, environ_base=peer), kept, "/orders/<int:order_id>")
        client.get("/static/.env", environ_base=peer)
        self.assertTrue(kept.take()[0]["autter.request.unmatched"])
        app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1)
        client.get("/orders/1", environ_base={"REMOTE_ADDR": "198.51.100.1"}, headers={"X-Forwarded-For": "203.0.113.7"})
        self.assertEqual(kept.take()[0]["autter.visitor"], VISITOR)

    @unittest.skipUnless(find_spec("django"), "Django is not installed")
    def test_django(self):
        import types

        import django
        from django.conf import settings

        kept = Kept()
        urls = types.ModuleType("attack_detection_test_urls")
        sys.modules[urls.__name__] = urls
        settings.configure(
            ALLOWED_HOSTS=["*"], ROOT_URLCONF=urls.__name__, SECRET_KEY="test", USE_TZ=True,
            MIDDLEWARE=["attack_detection.AttackDetectionDjango", "django.middleware.common.CommonMiddleware"],
            AUTTER_ATTACK_DETECTION_OPTIONS={"sender": kept},
        )
        django.setup()
        from django.http import Http404, HttpResponse
        from django.test import AsyncClient, Client
        from django.urls import path
        from django.views.decorators.csrf import csrf_exempt

        def order(request, order_id):
            if order_id == 404:
                raise Http404
            return HttpResponse("ok")

        def broken(request):
            raise RuntimeError("broken")

        urls.urlpatterns = [
            path("orders/<int:order_id>", order),
            path("login", csrf_exempt(lambda request: HttpResponse(status=401))),
            path("broken", broken),
        ]
        logging.getLogger("django.request").setLevel(logging.CRITICAL)
        client = Client(raise_request_exception=False, REMOTE_ADDR="203.0.113.7")
        self.check(lambda path, method: client.generic(method, f"{path}?token=hidden"), kept, "/orders/<int:order_id>")

        async def ask():
            return await AsyncClient(raise_request_exception=False).get("/orders/1", headers={"x-request-id": "given-id-1"})

        self.assertEqual(asyncio.run(ask())["X-Request-Id"], "given-id-1")
        self.assertEqual(kept.take()[0]["http.route"], "/orders/<int:order_id>")


if __name__ == "__main__":
    unittest.main()
