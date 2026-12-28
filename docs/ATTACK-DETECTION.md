# Attack detection

> **Note:** Attack detection needs `@autter/runtime-node` 1.24.0, `@autter/runtime-edge` 1.9.0 or `@autter/runtime-next` 1.16.0, or later, and ingester 1.23.0. For Python, copy `adapters/python/attack_detection.py`.

Each request an attacker sends can look harmless. What gives them away is all of their requests together: 40 pages that don't exist, then 12 admin routes that refuse them, then one that doesn't.

With attack detection on, each request summary says which visitor sent it. Autter then follows each visitor over time and tells you when one of them behaves like an attacker, whether that is a person, a script or an AI agent.

The setup guides turn it on for new apps. In an app you already have it is off until you add it, and updating the SDK never turns it on, because with it the requests of ordinary visitors can be told apart too. It never blocks anyone. To block, see [decoys](DECOYS.md), [rate limits](RATE-LIMITS.md) and [injection protection](INJECTION.md).

## Turn it on

You need a server ingest key. See [Getting started](GETTING-STARTED.md).

### Express

```js
const { autterRequests } = require("@autter/runtime-node");

app.set("trust proxy", 1); // the number of proxies in front of your app
app.use(autterRequests({ attackDetection: true }));
// your routes
```

### Fastify

```js
const { autterFastify } = require("@autter/runtime-node");

const app = require("fastify")({ trustProxy: "10.0.0.0/8" }); // your proxies' addresses
app.register(autterFastify, { attackDetection: true });
```

### Next.js, and other handlers that take a `Request`

A `Request` has no address, so say which header your host sets:

```ts
import { withRuntimeRequest } from "@autter/runtime-next/server";

export const POST = withRuntimeRequest(handler, {
  attackDetection: { clientAddress: (request) => request.headers.get("x-real-ip") },
});
```

Next.js answers an unknown path before your code runs. Add [decoys](DECOYS.md#nextjs) to notice visitors who look for hidden pages.

### Cloudflare Workers

```ts
import { withAutter } from "@autter/runtime-edge";

export default withAutter(
  (env) => ({ apiKey: env.AUTTER_RUNTIME_KEY, service: "edge-api", attackDetection: true }),
  handler,
);
```

### Without middleware

With `logging: { requests: true }` in `initAutterServer`, add `attackDetection: true` beside it.

### Python

Copy `attack_detection.py` and `redact.py` from [`adapters/python`](../adapters/python) into your project. It uses the same `OTEL_EXPORTER_OTLP_*` variables as [the rest of the Python setup](INTEGRATIONS.md#python-django-fastapi-flask-celery).

```python
# FastAPI and Starlette: add it last, so that it sees every request
from attack_detection import AttackDetectionASGI
app.add_middleware(AttackDetectionASGI)

# Flask
from attack_detection import AttackDetectionWSGI
app.wsgi_app = AttackDetectionWSGI(app.wsgi_app)

# Django, in settings.py
MIDDLEWARE = ["attack_detection.AttackDetectionDjango", ...]
```

### Go and other languages

There is no package yet. Request spans alone are not enough: they are sampled, so the counts would be too low. An app can send the records itself, see [What is recorded](#what-is-recorded).

## Make sure your app sees the visitor's address

Behind a proxy, a load balancer or Cloudflare, your app may see the proxy's address for everybody. Autter can then not tell visitors apart, records no visitor and logs one warning.

| Where | Setting |
| --- | --- |
| Express | `trust proxy` |
| Fastify | `trustProxy`, with your proxies' addresses |
| FastAPI | `uvicorn --proxy-headers --forwarded-allow-ips` |
| Flask | werkzeug's `ProxyFix` |
| Django | `AUTTER_CLIENT_ADDRESS_HEADER=x-real-ip` |
| Anywhere | `clientAddress`, or `client_address` in Python |

Use a header that your host always overwrites. A visitor can send any other header.

An app with no proxy in front should set `clientAddress` too, to the connection's own address. Otherwise a visitor who sends a made-up `X-Forwarded-For` gets no ID, because your app looks as if it were behind a proxy.

## Options

```js
app.use(autterRequests({
  attackDetection: {
    signInPaths: ["/account/pin"],  // your own paths that check a password or code
    allow: ["203.0.113.0/24"],      // your office and your own security scanner
  },
}));
```

`/login`, `/signin`, `/auth/token`, `/verify-otp` and similar paths are known already.

If one visitor can reach several of your services, give all of them the same `AUTTER_DECOY_SECRET` (16 characters or more). Without it, each ingest key gives the visitor a different ID.

## Turn it off

- **Without a code change:** set `AUTTER_ATTACK_DETECTION=off` and restart. On Cloudflare Workers, set it as a variable of the Worker.
- **For good:** remove `attackDetection` from your code, or the middleware in Python, and deploy.

Request summaries keep working without the visitor's ID. Decoys, rate limits and injection protection have their own switches. What was recorded before goes away after the times in [What is recorded](#what-is-recorded).

## What Autter looks for

| Step | Example |
| --- | --- |
| Mapping | Asks for many different paths that don't exist |
| Testing access | Is refused with 401 or 403 on many different routes |
| Guessing passwords | Fails to sign in again and again |
| Causing errors | Sends input that breaks several routes |
| Setting off a trap | Asks for a decoy or tries an injection |
| Getting in | Gets an answer from a route that refused them |

One step alone is rarely an attack, so most of them count only together. Fixed rules decide, never an AI model. An incident has the **attack** badge, a timeline, and the request IDs to look up in your own access logs.

An incident says **Likely AI-driven** when a planted trap was read and understood, or a planted key was used within two minutes. That is a clue and not proof.

## What it misses

- An attacker who goes slowly and stays under every limit.
- An attacker who uses a new address for each request. Autter notices many failed sign-ins spread over many addresses, but not much more.
- Someone who signs in with a real stolen password.
- A route that wrongly answers everybody. Nothing was refused, so nothing stands out.
- Failed sign-ins that your app answers with 200 or a redirect instead of 400, 401 or 403.
- Koa, plain `node:http` and handlers that take a `Request` can't say whether the app knows a path. Mapping goes unnoticed there, unless you add decoys.

## What is recorded

These attributes are added to the request summary, a log record with `autter.operation.kind` set to `request`:

| Attribute | Meaning |
| --- | --- |
| `autter.visitor` | The visitor, as a keyed hash of the address (32 hex characters) |
| `autter.request.unmatched` | `true` when the app answered 404 and has no route for the path |
| `autter.request.path` | The path, with IDs replaced, when a catch-all route answered 404 |
| `autter.request.auth` | `true` for an attempt to sign in |

The address itself never leaves your app, and neither do cookies, headers, bodies or query strings. The hash is made with your ingest key or `AUTTER_DECOY_SECRET`, so nobody else can work out an address from it.

The hash still singles out one visitor, so treat it as personal data where the law does, and mention it in your privacy notice. Autter keeps each visitor's counts for 7 days, and the request summaries as long as your other logs.

The visitor's ID is the first 32 characters of the hex HMAC-SHA256 of `autter-decoy|client|<address>`, with the key as the secret. IPv6 addresses are lower case and compressed. `test-vectors/attack-signals.json` has examples to check your own code against.
