# Bot and country rules

> **Note:** Bot and country rules need `@autter/runtime-node` 1.23.0, `@autter/runtime-edge` 1.8.0 or `@autter/runtime-next` 1.15.0, or later.

Choose which bots and which countries your app turns away. They get `403 Forbidden`, and everybody else is served as usual.

The rules are off until you add them. They only record until you set `respond: "block"`.

## Add the rules

### Express

```js
const { autterRequests, autterAccessRules } = require("@autter/runtime-node");

app.set("trust proxy", 1); // the number of proxies in front of your app
app.use(autterRequests());
app.use(autterAccessRules({
  bots: ["ai-training", "scanners", "fake"],
  blockCountries: ["KP"],
  countryFrom: "cloudflare",
}));
// your routes
```

### Fastify

```js
const { autterFastify, autterFastifyAccessRules } = require("@autter/runtime-node");

// trustProxy takes your proxies' addresses.
const app = require("fastify")({ trustProxy: "10.0.0.0/8" });
app.register(autterFastify);
app.register(autterFastifyAccessRules, { bots: ["ai-training", "scanners", "fake"] });
```

### Koa

```js
const { autterKoaAccessRules } = require("@autter/runtime-node");

app.use(autterKoaAccessRules({ bots: ["ai-training", "scanners", "fake"] })); // before your routes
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
    accessRules: { bots: ["ai-training", "scanners"], blockCountries: ["KP"] },
  },
  async () => NextResponse.next(),
);
```

On Vercel, countries work without `countryFrom`.

### Cloudflare Workers

```ts
import { withAutter } from "@autter/runtime-edge";

export default withAutter(
  (env) => ({
    apiKey: env.AUTTER_RUNTIME_KEY,
    service: "edge-api",
    accessRules: { bots: ["ai-training", "scanners"], blockCountries: ["KP"] },
  }),
  handler,
);
```

Countries work without `countryFrom`.

| Option | What it does |
| --- | --- |
| `bots` | Kinds of bots to turn away. See the next table. |
| `userAgents` | More bots to turn away, by a piece of their user agent, at least 3 characters long. |
| `blockCountries` | Countries to turn away, as two-letter codes. Behind Cloudflare, `"T1"` is Tor. |
| `onlyCountries` | Turn away every country except these. |
| `countryFrom` | The service in front of your app that knows the visitor's country: `"cloudflare"`, `"vercel"`, `"cloudfront"`, `"fastly"`, or a function that reads a header. |
| `paths` | Paths the rules apply to. The default is every path. |
| `ignore` | Paths the rules never apply to, such as `/api/webhooks/**`. |
| `allow` | Addresses and ranges that are never turned away. |
| `respond` | `"watch"` records only and is the default. `"block"` answers 403. `"off"` does nothing. |

## Kinds of bots

| Kind | Which bots |
| --- | --- |
| `ai-training` | Crawlers that collect pages to train AI models, such as GPTBot and CCBot. |
| `ai-assistants` | Bots that open a page because a person asked an AI assistant about it, or for AI search. |
| `search` | Googlebot, Bingbot and other search engines. **Blocking them removes you from search results.** |
| `seo` | Link and ranking tools, such as AhrefsBot and SemrushBot. |
| `scanners` | Vulnerability scanners that say who they are, such as sqlmap and Nuclei. |
| `tools` | curl, python-requests and other HTTP libraries. Your own scripts, webhooks and API clients use these too. |
| `fake` | Bots that say they are a search engine and are not. Node only. |

For `fake`, the SDK asks DNS whether the address belongs to the search engine. It does this beside the request, so nobody waits, and the first requests from a new address get through. If DNS doesn't answer, nobody is turned away.

`/robots.txt` and `/.well-known/acme-challenge/**` are always open, so bots can read your rules and certificates can renew.

## Before you block

Start in watch mode. In your Runtime logs, the requests that would have been turned away have the attribute `autter.event.type` set to `access_rule`. Then set `respond: "block"`.

## Limits

- Bots are recognized by what they say about themselves. One that pretends to be a normal browser gets through. [Decoys](DECOYS.md) and [rate limits](RATE-LIMITS.md) go by what a visitor does.
- Country rules trust the header from `countryFrom`. If someone can reach your app without passing that service, they can write the header themselves.
- A request whose country isn't known gets through, also with `onlyCountries`. The SDK prints one warning.
- A VPN gives a visitor another country.

## Turn it off

Set `AUTTER_ACCESS_RULES=off`, or `watch` to only record, and restart the app.
