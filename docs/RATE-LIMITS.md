# Rate limits

> **Note:** Rate limits need a version newer than `@autter/runtime-node` 1.21.0, `@autter/runtime-edge` 1.6.1 or `@autter/runtime-next` 1.13.0.

One visitor who tries thousands of passwords, or an AI agent that asks for every path it can think of, sends far more requests than a person does. A rate limit answers `429 Too Many Requests` once a visitor passes the number you set. Everybody else is served as usual.

Rate limits are off until you add them. They only record until you set `respond: "block"`.

## Add rate limits

### Express

```js
const { autterRequests, autterRateLimit } = require("@autter/runtime-node");

app.set("trust proxy", 1); // the number of proxies in front of your app
app.use(autterRequests());
app.use(autterRateLimit({
  perMinute: 300,
  paths: { "/api/login": 10 },
}));
// your routes
```

If browsers call your app from another domain, mount it after your CORS middleware. Otherwise they can't read the 429.

### Fastify

```js
const { autterFastify, autterFastifyRateLimit } = require("@autter/runtime-node");

// trustProxy takes your proxies' addresses. With a number, nobody is limited.
const app = require("fastify")({ trustProxy: "10.0.0.0/8" });
app.register(autterFastify);
app.register(autterFastifyRateLimit, { perMinute: 300, paths: { "/api/login": 10 } });
```

### Koa

```js
const { autterKoaRateLimit } = require("@autter/runtime-node");

app.use(autterKoaRateLimit({ perMinute: 300, paths: { "/api/login": 10 } })); // before your routes
```

### Next.js

In `proxy.ts`, or `middleware.ts` before Next.js 16.

```ts
import { NextResponse } from "next/server";
import { withAutter } from "@autter/runtime-next/edge";

export default withAutter(
  {
    apiKey: process.env.AUTTER_RUNTIME_KEY,
    service: "web",
    rateLimit: { paths: { "/api/login": 10 } },
  },
  async () => NextResponse.next(),
);
```

On Vercel this is all you need. If you host Next.js yourself, also pass `clientAddress`, as for [decoys](DECOYS.md#add-decoys).

### Cloudflare Workers

```ts
import { withAutter } from "@autter/runtime-edge";

export default withAutter(
  (env) => ({
    apiKey: env.AUTTER_RUNTIME_KEY,
    service: "edge-api",
    rateLimit: { perMinute: 300 },
  }),
  handler,
);
```

Each Worker isolate counts by itself, so the real limit is higher than the number you set.

| Option | What it does |
| --- | --- |
| `perMinute` | Requests a minute from one visitor, over every path. |
| `paths` | Requests a minute from one visitor on a path. `*` matches one segment and `**` any depth. Each path is counted by itself. |
| `respond` | `"watch"` records only and is the default. `"block"` answers 429. `"off"` does nothing. |
| `allow` | Addresses and ranges that are never limited, such as your office. |
| `ignore` | Paths that are not counted, such as `/assets/**`. |

## Choose a number

Start in watch mode and look at who would have been limited. In your Runtime logs, those records have the attribute `autter.event.type` set to `rate_limit`. Then set `respond: "block"`.

People in one office or on one mobile network can share an address, and are counted together. Set `perMinute` well above what one busy person sends. A page with many images can send dozens of requests by itself.

## Limits

- Each server process counts by itself. With four processes, a visitor can send up to four times the number.
- Rate limits count addresses. An attacker who spreads requests over many addresses stays under them. [Decoys](DECOYS.md) can still catch that attacker, because a planted key gives them away from any address.
- They run inside your app, so they don't stop a flood that fills your network. Use your host's or CDN's protection for that.
- If your app can't see its visitors' own addresses, nobody is limited, and the SDK prints one warning.

## Turn it off

Set `AUTTER_RATE_LIMIT=off`, or `watch` to only record, and restart the app.
