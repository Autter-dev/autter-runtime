import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { initAutterServer, runtimeContext } from "../dist/index.js";
import { captureRuntime, expectOperation } from "../dist/testing.js";
import { until } from "./support/wait.mjs";

test("logging.requests (experimental hook mode) summarises plain node:http requests", async () => {
	const collector = createServer((req, res) => {
		req.resume();
		req.on("end", () => res.end("{}"));
	});
	await new Promise((resolve) => collector.listen(0, "127.0.0.1", resolve));
	const sdk = initAutterServer({
		service: "hook",
		apiKey: "autter_rt_hook_mode_0123",
		endpoint: `http://127.0.0.1:${collector.address().port}`,
		captureGlobalErrors: false,
		autoFlush: false,
		memoryMetrics: false,
		logging: { console: false, requests: true, attackDetection: { clientAddress: (req) => req.headers["x-real-ip"] } },
	});
	const runtime = captureRuntime();
	// required after init so the HTTP instrumentation (CJS hook) patches it.
	const { createServer: create } = createRequire(import.meta.url)("http");
	const app = create((req, res) => {
		runtimeContext.set({ path: req.url });
		res.statusCode = req.url === "/fail" ? 503 : 200;
		res.end("ok");
	});
	await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
	try {
		const base = `http://127.0.0.1:${app.address().port}`;
		const ok = await fetch(`${base}/orders/123`, { headers: { "x-request-id": "hook-req-0001" } });
		assert.equal(ok.headers.get("x-request-id"), "hook-req-0001");
		await ok.text();
		await (await fetch(`${base}/fail`)).text();
		// Summaries are recorded when each response closes, which can be after
		// the client has read the body.
		const named = (name) => runtime.operations.some((e) => e.attributes["autter.operation.name"] === name);
		await (await fetch(`${base}/login`, { method: "POST", headers: { "x-real-ip": "203.0.113.9" } })).text();
		await until(() => named("GET /orders/:id") && named("GET /fail") && named("POST /login"));
		expectOperation(runtime, "GET /orders/:id").toHaveKind("request").toHaveRequestId("hook-req-0001").toHaveOutcome("succeeded");
		expectOperation(runtime, "GET /fail").toHaveOutcome("failed").toHaveContext({ "http.response.status_code": 503 });
		const signIn = runtime.operations.find((e) => e.attributes["autter.operation.name"] === "POST /login").attributes;
		assert.match(signIn["autter.visitor"], /^[0-9a-f]{32}$/);
		assert.equal(signIn["autter.request.auth"], true);
		assert.doesNotMatch(JSON.stringify(signIn), /203\.0\.113/);
	} finally {
		runtime.stop();
		await new Promise((resolve) => {
			app.close(resolve);
			app.closeAllConnections();
		});
		await sdk.shutdown();
		await new Promise((resolve) => {
			collector.close(resolve);
			collector.closeAllConnections();
		});
	}
});
