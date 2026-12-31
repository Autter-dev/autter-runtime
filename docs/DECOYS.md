# Decoys


> **Note:** Decoys need `@autter/runtime-node` 1.22.0, `@autter/runtime-edge` 1.7.0 or `@autter/runtime-next` 1.14.0, or later.

Attackers and their AI agents ask every server for the same things: `/.env`, `/.git/config`, a database backup, an admin page. Autter Runtime can answer those requests with decoys. Your users never see them.

- **Deceive.** A decoy answers only where your app would have returned a 404. Some decoys contain a planted key that opens nothing.
- **Predict.** Autter Runtime follows what the visitor does and works out the likely next step with fixed rules. A visitor who takes a planted key will probably try your admin and internal routes.
- **Respond.** With blocking on, those routes close for that visitor. If the visitor uses the planted key, every route closes. Your app does this itself, on the same request.

Decoys are off until you add them. Blocking is off until you turn it on.

## Add decoys

You need a server ingest key. See [Getting started](GETTING-STARTED.md).

### Express

Add `autterDecoys()` after your routes and before your own 404 handler or single-page app fallback. Blocking also needs `autterRequests()` before your routes.

```js
const { autterRequests, autterDecoys } = require("@autter/runtime-node");

app.set("trust proxy", 1); // the number of proxies in front of your app
app.use(autterRequests());
// your routes
app.use(autterDecoys());
```

### Fastify

```js
const { autterFastify, autterFastifyDecoys } = require("@autter/runtime-node");

// trustProxy takes your proxies' addresses. With a number, nobody can be blocked.
const app = require("fastify")({ trustProxy: "10.0.0.0/8" });
app.register(autterFastify);
app.register(autterFastifyDecoys);
```

### Koa

```js
const { autterKoaDecoys } = require("@autter/runtime-node");

app.use(autterKoaDecoys()); // before your routes
```

### Next.js

In `proxy.ts`, or `middleware.ts` before Next.js 16. It runs before your pages, so list any decoy path that your app really serves in `ignore`.

```ts
import { NextResponse } from "next/server";
import { withAutter } from "@autter/runtime-next/edge";

export default withAutter(
  { apiKey: process.env.AUTTER_RUNTIME_KEY, service: "web", decoys: { beforeHandler: true } },
  async () => NextResponse.next(),
);
```

If the file exports a `config` with a `matcher`, make sure it covers the decoy paths. The common pattern that skips every path with a dot in it also skips `/.env`.

On Vercel, Autter reads the visitor's address itself. If you host Next.js yourself, tell it which header your proxy sets, or nobody can be blocked:

```ts
decoys: {
  beforeHandler: true,
  clientAddress: (request) => request.headers.get("x-real-ip"),
}
```

Use a header that your proxy always overwrites. A visitor can send any other header.

### Cloudflare Workers

```ts
import { withAutter } from "@autter/runtime-edge";

export default withAutter(
  (env) => ({ apiKey: env.AUTTER_RUNTIME_KEY, service: "edge-api", decoys: true }),
  handler,
);
```

If your worker answers unknown paths with `index.html`, use `decoys: { beforeHandler: true }`.

Python, Go and other languages have no decoys yet.

## Turn on blocking

Start in watch mode, which is the default. It records what it would have blocked. When the incidents look right, turn blocking on:

```js
app.use(autterDecoys({
  respond: "block",
  limits: { minutes: 15, maxClients: 200 },
  allow: ["203.0.113.0/24"], // your office and your own security scanner
}));
```

| What the visitor does | What closes |
| --- | --- |
| Asks for one or two decoys | Nothing |
| Asks for three different decoys, or takes a planted key | The routes that usually come next, for that visitor |
| Uses a planted key in a request header | Every route, for that visitor |

> **Note:** Blocking works on addresses. People in one office or on one mobile network can share an address, and are blocked together. Make sure your app sees each visitor's own address before you turn it on. Behind Cloudflare or a load balancer, that means your framework's proxy setting.

The limits are fixed:

- A block covers one address and ends by itself, after 15 minutes by default and 24 hours at most.
- At most 200 addresses are blocked at once by default, and 1,000 at most. When the list is full, your app stays open.
- Private addresses, Cloudflare's own addresses and addresses in `allow` are never blocked.
- A planted key in a link, or a decoy that a web page made the browser load, never blocks anyone. Otherwise an attacker could get your users blocked.
- Each server process blocks on what it saw. All of them recognize a planted key, but a block in one does not reach the others.

## Send them to a trap

A trap is a made-up company network on another host, where each clue opens one more made-up system. It costs an attacker time and holds nothing real.

If your Runtime setup in Autter shows a **Decoy trap** switch, turn it on to get an address of your own. Set `AUTTER_DECOY_TRAP` to that address, or pass it as an option. Keep it out of public code. It has to be an `https` address without a path, on another host than your app.

```js
app.use(autterDecoys({ trap: process.env.AUTTER_DECOY_TRAP }));
```

Some decoys describe a page in a sentence. A visitor who asks for that page then gets one line of text that says where it has moved, with the ID of the planted key. Nobody is redirected.

These always get your app's own 404 instead:

- Browsers, and requests that a web page caused, so a link to your domain can't lead your users there.
- Addresses in `allow`.
- Visitors who ask too often.

> **Note:** This needs `@autter/runtime-node` 1.25.0, `@autter/runtime-edge` 1.10.0 or `@autter/runtime-next` 1.17.0, or later.

## Turn it off

| Variable | Effect |
| --- | --- |
| `AUTTER_DECOYS=off` | No decoys and no blocking |
| `AUTTER_DEFENCE=watch` | Decoys stay, blocking only records |
| `AUTTER_DEFENCE=off` | Decoys stay, nobody is followed or blocked |
| `AUTTER_DECOY_TRAP=off` | Decoys stay, nobody is told of a trap |

Restart the app after you change one.

## What you get

When someone uses a planted key, Autter opens an incident with the **attack** badge. Its timeline shows which decoy the key came from, what the visitor did, what Autter expected next and what was closed. If the key was taken from one address and used from another, the incident says so.

From `@autter/runtime-node` 1.24.0, `-edge` 1.9.0 and `-next` 1.16.0, some decoys also mention a page in a plain sentence, without writing out its path. A scanner has nothing to copy. A visitor who asks for that page has read the file and understood it, which is what an AI agent does, or a person. The incident then says **Likely AI-driven**.

A single request for `/.env` opens nothing. Every server on the internet gets those. They stay in your logs, with the attribute `autter.event.type` set to `decoy`.

Decoy requests are left out of your request counts and routes.

## What it protects against

- People, scanners and AI agents that look for leaked configuration, keys, source code, backups and admin pages.
- An attacker who changes address between finding a key and using it. The key gives them away.

To notice attackers on your real routes, turn on [attack detection](ATTACK-DETECTION.md). To slow down password guessing and other bursts from one visitor, add [rate limits](RATE-LIMITS.md). To turn away bots and countries, add [bot and country rules](ACCESS-RULES.md). To stop database, shell and file path injections, add [injection protection](INJECTION.md).

Decoys do not stop traffic floods, attacks on your real routes, or someone who signs in with a real stolen password. It catches an attacker who looks around first, and it does not replace fixing the vulnerabilities themselves.

## Your own security scanner

A vulnerability scanner reports the decoys as leaked files. Add its address to `allow` and it gets your app's own 404.

## Data

A decoy record holds the decoy's path, whether the visitor followed a decoy's sentence, the planted key's ID and a keyed hash of the visitor's address. It never holds the address, the key or the URL that was requested.
