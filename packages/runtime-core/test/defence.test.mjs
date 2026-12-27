import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
	DECOY_PATHS,
	DECOY_VARIANT_TEXT,
	DefenceTracker,
	compileDecoys,
	credentialCandidates,
	decoyAnswer,
	defenceMode,
	isPlanted,
	plantCredential,
	plantedId,
	plantedText,
	predictMove,
	redactText,
} from "../dist/index.js";

const sign = (text, secret = "project-secret") => createHmac("sha256", secret).update(text).digest("hex");
const plant = (id = "0123456789ab", secret) => plantCredential(id, sign(plantedText(id), secret), sign(DECOY_VARIANT_TEXT, secret));
const headers = (values) => (name) => values[name];
const MINUTE = 60_000;

test("every catalog path is a decoy, under a folder, encoded or in capitals too", () => {
	const find = compileDecoys();
	for (const path of DECOY_PATHS) assert.ok(find(path), path);
	assert.equal(find("/api/v1/.env").path, "/.env");
	assert.equal(find("/%2eenv?x=1").path, "/.env");
	assert.equal(find("//.GIT/config").path, "/.git/config");
});

test("paths people and tools really ask for are no decoy for an ordinary visitor", () => {
	const find = compileDecoys();
	for (const path of [
		"/", "/admin", "/login", "/config.json", "/swagger.json", "/openapi.json", "/graphql", "/metrics", "/actuator/health",
		"/robots.txt", "/.well-known/security.txt", "/environment", "/users.json", "/docs/.env-files", "/blog/how-to-use.env.html", "/%E0%A4%A",
	])
		assert.ok(find(path)?.deeper ?? true, path);
	assert.equal(find(`/${"a/".repeat(5000)}.env`), null);
});

test("an app adds its own decoys and takes paths out", () => {
	const find = compileDecoys(["/old-console"], (path) => path === "/wp-login.php");
	assert.equal(find("/old-console").kind, "custom");
	assert.equal(find("/wp-login.php"), null);
});

test("a planted credential is recognised in every place it is sent, and only with the right secret", () => {
	const { id, token, user } = plant();
	const basic = `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`;
	for (const [name, seen] of [
		["bearer", credentialCandidates(headers({ authorization: `Bearer ${token}` }), "/")],
		["basic", credentialCandidates(headers({ authorization: basic }), "/")],
		["api key", credentialCandidates(headers({ "x-api-key": token }), "/")],
		["cookie", credentialCandidates(headers({ cookie: `a=1; s=${token}` }), "/")],
		["url", credentialCandidates(headers({}), `/x?key=${token}`)],
	]) {
		assert.equal(seen.length, 1, name);
		assert.equal(seen[0].id, id);
		assert.ok(isPlanted(seen[0], sign(plantedText(id))));
		assert.ok(!isPlanted(seen[0], sign(plantedText(id), "another project")));
	}
	assert.deepEqual(credentialCandidates(headers({ authorization: "Bearer eyJhbGciOi" }), "/orders/42"), []);
});

test("a planted credential never has the shape of a real provider's key", () => {
	for (let i = 0; i < 20; i++) {
		const { token } = plant(plantedId(sign(String(i))), `s${i}`);
		assert.match(token, /^(svc|int|ops|app)_[0-9a-f]{32}$/);
		assert.equal(redactText(`key ${token}`), `key ${token}`);
	}
});

test("answers: a file with the credential, a password prompt, or a refusal, never cached", () => {
	const find = compileDecoys();
	const credential = plant();
	for (const path of DECOY_PATHS) {
		const match = find(path);
		const answer = decoyAnswer(match, credential);
		assert.equal(answer.headers["cache-control"], "no-store");
		assert.equal(answer.body.includes(credential.token), match.plants, path);
		assert.ok(!/<form|<input|<script/i.test(answer.body), path);
	}
	assert.equal(decoyAnswer(find("/wp-login.php"), null).status, 401);
	assert.equal(decoyAnswer(find("/.env"), null).status, 403);
});

test("the next move follows the trail, and the latest step weighs most", () => {
	assert.equal(predictMove([{ kind: "env-file" }]), "use-credential");
	assert.equal(predictMove([{ kind: "admin-panel" }]), "guess-password");
	assert.equal(predictMove([{ kind: "source-control" }]), "read-source");
	assert.equal(predictMove([{ kind: "env-file" }, { kind: "remote-exec" }]), "run-code");
	assert.equal(predictMove([{ kind: "env-file" }, { kind: "backup" }, { kind: "cloud-credentials" }, { kind: "admin-panel" }]), "guess-password");
});

test("one touched decoy closes nothing; taking a credential closes the predicted routes for that client only", () => {
	const t = new DefenceTracker();
	assert.equal(t.observe("a", { action: "touched", kind: "admin-panel", path: "/wp-login.php" }, 0).opened, undefined);
	assert.equal(t.check("a", "/login", 1), null);
	const taken = t.observe("a", { action: "took", kind: "env-file", path: "/.env" }, 2);
	assert.equal(taken.opened.scope, "routes");
	assert.equal(taken.next, "use-credential");
	assert.ok(t.check("a", "/Admin/users", 3));
	assert.equal(t.check("a", "/products", 3), null);
	assert.equal(t.check("b", "/admin/users", 3), null);
});

test("three different decoys close the next move; the same one three times does not", () => {
	const t = new DefenceTracker();
	for (let i = 0; i < 5; i++) assert.equal(t.observe("a", { action: "touched", kind: "debug", path: "/server-status" }, i).opened, undefined);
	t.observe("a", { action: "touched", kind: "debug", path: "/phpinfo.php" }, 6);
	assert.equal(t.observe("a", { action: "touched", kind: "remote-exec", path: "/shell.php" }, 7).opened.reason, "touched 3 decoys");
});

test("using a planted credential shuts the client out everywhere, until its time is up", () => {
	const t = new DefenceTracker({ minutes: 10 });
	t.observe("a", { action: "took", kind: "env-file", path: "/.env" }, 0);
	assert.equal(t.observe("a", { action: "used", kind: "env-file", path: "/.env" }, 1).opened.scope, "client");
	assert.ok(t.check("a", "/products", 2));
	// A later, weaker step neither narrows the rule nor extends it.
	assert.equal(t.observe("a", { action: "touched", kind: "debug", path: "/server-status" }, 9 * MINUTE).opened, undefined);
	assert.ok(t.check("a", "/products", 10 * MINUTE));
	assert.equal(t.check("a", "/products", 10 * MINUTE + 1), null);
});

test("the limits hold: 24 hours at most, and a full list leaves the app open", () => {
	const long = new DefenceTracker({ minutes: 1e9 });
	assert.equal(long.observe("a", { action: "used", kind: "env-file", path: "/.env" }, 0).opened.until, 24 * 60 * MINUTE);
	const small = new DefenceTracker({ maxClients: 1 });
	small.observe("a", { action: "used", kind: "env-file", path: "/.env" }, 0);
	assert.equal(small.observe("b", { action: "used", kind: "env-file", path: "/.env" }, 1).full, true);
	assert.equal(small.check("b", "/", 2), null);
	assert.ok(small.release("a"));
	assert.equal(small.check("a", "/", 3), null);
	assert.ok(small.observe("b", { action: "used", kind: "env-file", path: "/.env" }, 4).opened);
});

test("a flood of clients does not push out a running rule or grow without end", () => {
	const t = new DefenceTracker();
	t.observe("bad", { action: "used", kind: "env-file", path: "/.env" }, 0);
	for (let i = 0; i < 6000; i++) t.observe(`c${i}`, { action: "touched", kind: "debug", path: "/server-status" }, 1);
	assert.ok(t.check("bad", "/", 2));
	assert.equal(t.release("c0"), false);
	assert.equal(t.release("c5999"), true);
});

test("watch is the default, and the off switch wins over the option", () => {
	assert.equal(defenceMode(undefined, undefined), "watch");
	assert.equal(defenceMode("block", undefined), "block");
	assert.equal(defenceMode("block", "off"), "off");
	assert.equal(defenceMode("block", "watch"), "watch");
	assert.equal(defenceMode("watch", "block"), "watch");
});
