import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AttackSignals, normalizeRoutePath } from "../dist/index.js";

const vectors = JSON.parse(readFileSync(new URL("../../../test-vectors/attack-signals.json", import.meta.url), "utf8"));
const see = (over) => new AttackSignals({}).see({ method: "GET", url: "/", header: () => undefined, ...over });

test("the visitor's id is the one every adapter computes", () => {
	for (const { address, visitor } of vectors.visitors)
		assert.equal(createHmac("sha256", vectors.secret).update(see({ address }).clientText).digest("hex").slice(0, 32), visitor, address);
	for (const address of vectors.noVisitor) assert.equal(see({ address }).clientText, "", address);
});

test("sign-ins and route names agree too", () => {
	for (const { method, path, is } of vectors.signIn) assert.equal(see({ method, url: path, address: "203.0.113.7" }).signIn, is, `${method} ${path}`);
	for (const { path, route } of vectors.routes) assert.equal(normalizeRoutePath(path), route);
});
