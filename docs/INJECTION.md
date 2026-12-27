# Injection protection

> **Note:** Injection protection needs `@autter/runtime-node` 1.23.0 or `@autter/runtime-next` 1.15.0, or later. It runs in Node, not in edge functions or Cloudflare Workers.

An injection happens when your code puts what a visitor sent into a database query, a shell command or a file path, and the visitor sends something that changes what it does. For example, `' OR '1'='1` in a login form can turn a search for one user into a list of all of them.

The SDK looks at the finished query, command or path just before it runs, and compares it with what the visitor sent in this request. If the visitor's text goes beyond the one value it should be, it is an injection. A name like O'Brien, or a query with parameters, is left alone.

It is off until you add it, and only records until you set `respond: "block"`.

## Add it

### Express, Fastify and fetch apps

Call it once when your app starts. It needs the request middleware you already use (`autterRequests()`, `autterFastify` or `withRuntimeRequest`), because that is how it knows what the visitor sent.

```js
const { autterRequests, autterInjection } = require("@autter/runtime-node");

autterInjection({ respond: "watch" });

app.use(autterRequests());
app.use(express.json());
// your routes
```

### Koa

```js
const { autterKoaInjection } = require("@autter/runtime-node");

app.use(autterKoaInjection({ respond: "watch" })); // first
```

### Next.js

In `instrumentation.ts`:

```ts
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { autterInjection } = await import("@autter/runtime-next");
    autterInjection({ respond: "watch" });
  }
}
```

Then wrap each route handler you want to protect, for example in `app/api/login/route.ts`. **Handlers you don't wrap, pages and Server Actions are not protected.**

```ts
import { withRuntimeRequest } from "@autter/runtime-next";

export const POST = withRuntimeRequest(async (request) => {
  // ...
});
```

| Option | What it does |
| --- | --- |
| `respond` | `"watch"` records only and is the default. `"block"` makes the query, command or file call fail. `"off"` does nothing. |
| `protect` | What to look at: `"sql"`, `"shell"` and `"files"`. The default is all three. |
| `ignore` | Paths of requests to leave alone, such as an admin page where people type SQL on purpose. |
| `drivers` | Database clients the SDK can't find by itself. See the next section. |

## What it covers

| Kind | Covered |
| --- | --- |
| SQL | `pg`, `mysql`, `mysql2` and `better-sqlite3`, and libraries that use them, such as Knex and Drizzle. |
| Shell | `exec`, `execSync`, and `spawn` or `execFile` with `shell: true`. |
| Files | Opening, reading, writing, listing and deleting files with `node:fs`. |

Pass these clients in `drivers`:

```js
autterInjection({ drivers: [sql] });          // your postgres.js client
autterInjection({ drivers: [DatabaseSync] }); // node:sqlite
autterInjection({ drivers: [pg] });           // a driver your bundler copied into your code
```

## When something is blocked

The call fails with an `AutterInjectionError`, which has `status: 403` and `code: "AUTTER_INJECTION_BLOCKED"`. The query, command or file call never runs. Your own error handling decides what the visitor sees.

Autter opens an incident with the **attack** badge that names the place in your code, or the route in a Next.js build. In watch mode the severity is high, because the injection ran. The record never holds what the visitor sent or the query.

Blocking gives you time. The code still needs a fix: pass values as query parameters, run programs with a list of arguments, and check that a path is still inside its folder.

## Limits

- It sees the URL, route parameters, cookies, most headers and the body your framework parsed. If you read the raw body yourself, it isn't seen.
- Text that was stored earlier and used in a query later is not recognized, because it isn't part of this request.
- A visitor who can choose a column name or a sort order is not flagged. Check those against a list in your code.
- If a visitor types words that are also in your query, such as `users where`, it can be taken for an injection. Queries that never change are remembered and left alone. Use watch mode first.
- Not covered: Prisma's own query engine, MongoDB, SQL Server and Oracle, and requests your server is tricked into making.

## Turn it off

Set `AUTTER_INJECTION=off`, or `watch` to only record, and restart the app.
