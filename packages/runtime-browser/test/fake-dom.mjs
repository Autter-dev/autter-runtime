// A tiny fake DOM for the silent-failure tests (not a test file itself):
// elements with tag names, attributes, parents and siblings; a document and
// window whose listeners can be fired; a MutationObserver the test triggers;
// and a fresh copy of the SDK per page (initAutterBrowser runs once per page).
import { readFileSync } from "node:fs";

/** Matches the few selectors the SDK uses: `tag`, `[attr]`, `[attr='v']`, `tag[attr='v']`, comma lists. */
function matches(el, selector) {
	return selector.split(",").some((part) => {
		const m = /^([a-z]*)(?:\[([\w-]+)(?:='([^']*)')?\])?$/.exec(part.trim());
		if (!m) throw new Error("fake DOM: unsupported selector " + part);
		const [, tag, attr, value] = m;
		if (tag && el.tagName !== tag.toUpperCase()) return false;
		if (attr && el.attrs[attr] === undefined) return false;
		if (attr && value !== undefined && String(el.attrs[attr]).toLowerCase() !== value) return false;
		return true;
	});
}

export class FakeElement {
	constructor(tag, attrs = {}, children = []) {
		this.tagName = tag.toUpperCase();
		this.attrs = attrs;
		this.children = [];
		this.parentElement = null;
		for (const child of children) this.append(child);
	}
	append(child) {
		child.parentElement = this;
		this.children.push(child);
		return child;
	}
	get previousElementSibling() {
		const siblings = this.parentElement?.children ?? [];
		return siblings[siblings.indexOf(this) - 1] ?? null;
	}
	getAttribute(name) {
		return this.attrs[name] === undefined ? null : String(this.attrs[name]);
	}
	closest(selector) {
		for (let el = this; el; el = el.parentElement) if (matches(el, selector)) return el;
		return null;
	}
	/** First descendant matching the selector, depth first. */
	querySelector(selector) {
		for (const child of this.children) {
			if (matches(child, selector)) return child;
			const found = child.querySelector(selector);
			if (found) return found;
		}
		return null;
	}
}

export const h = (tag, attrs, ...children) => new FakeElement(tag, attrs, children);

/** sessionStorage for one tab: pass the same one to the next page() for a full page load in that tab. */
export class FakeStorage {
	constructor() { this.map = new Map(); }
	getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
	setItem(key, value) { this.map.set(key, String(value)); }
	removeItem(key) { this.map.delete(key); }
}

function target() {
	const listeners = new Map();
	return {
		listeners,
		addEventListener(name, fn) {
			if (!listeners.has(name)) listeners.set(name, []);
			listeners.get(name).push(fn);
		},
		removeEventListener(name, fn) {
			const list = listeners.get(name) ?? [];
			if (list.includes(fn)) list.splice(list.indexOf(fn), 1);
		},
		fire(name, event = {}) {
			for (const fn of [...(listeners.get(name) ?? [])]) fn({ type: name, ...event });
		},
	};
}

export class FakeMutationObserver {
	static all = [];
	constructor(callback) {
		this.callback = callback;
		this.observing = false;
		FakeMutationObserver.all.push(this);
	}
	observe() { this.observing = true; }
	disconnect() { this.observing = false; }
	/** A DOM change: delivered only while observing, like a real observer. */
	static mutate() {
		for (const observer of FakeMutationObserver.all) if (observer.observing) observer.callback([], observer);
	}
}

let pages = 0;

/**
 * Set up a page and start a fresh SDK on it. `t` is the node:test context:
 * its mock timers (setTimeout and Date) drive the 1.5 s watch and the clock.
 */
export async function page(t, options = {}, { path = "/orders/482913/items/9f3c2a1b4d5e6f708192a3b4c5d6e7f8", online = true, observer = FakeMutationObserver, wait = 1000, storage = new FakeStorage(), width = 1280, userAgent = undefined, webdriver = false } = {}) {
	// A second page in one test (a full page load): the clock starts again.
	try { t.mock.timers.reset(); } catch { /* Not enabled yet. */ }
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-01T10:00:00Z") });
	FakeMutationObserver.all = [];
	/** Every payload sent with fetch or sendBeacon, in the order sent (a beacon's body is read later). */
	const sent = [];
	const doc = target();
	const win = target();
	const responses = [];
	const body = h("body", {});
	Object.assign(doc, { readyState: "complete", visibilityState: "visible", activeElement: body, body });
	Object.assign(win, {
		innerWidth: width,
		history: {
			// The URL's path becomes location.pathname, like a browser.
			pushState(_state, _title, url) { if (url != null) globalThis.location.pathname = String(url).split(/[?#]/)[0]; },
			replaceState(_state, _title, url) { if (url != null) globalThis.location.pathname = String(url).split(/[?#]/)[0]; },
		},
		fetch: async () => {
			const status = responses.shift() ?? 200;
			if (status === "fail") throw new TypeError("Failed to fetch");
			return { status, headers: { get: () => null } };
		},
	});
	globalThis.Element = FakeElement;
	// `observer: null`: a browser without MutationObserver.
	if (observer) globalThis.MutationObserver = observer;
	else delete globalThis.MutationObserver;
	globalThis.window = win;
	globalThis.document = doc;
	globalThis.location = { href: `https://app.example.test${path}?token=secret`, pathname: path, hostname: "app.example.test", origin: "https://app.example.test" };
	// A fresh tab session per page unless the test passes one on (a full page load).
	// (Node 25+ has its own sessionStorage, shared by every test in the file.)
	try {
		Object.defineProperty(globalThis, "sessionStorage", { configurable: true, writable: true, value: storage });
	} catch {
		globalThis.sessionStorage = storage;
	}
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
		onLine: online,
		userAgent,
		webdriver,
		sendBeacon(_url, blob) { sent.push(blob); return true; },
	} });
	globalThis.fetch = async (_url, init) => {
		sent.push(init.body);
		return { status: 202, headers: { get: () => null } };
	};
	const chunk = /from "\.\/(chunk-[\w-]+\.js)"/.exec(readFileSync(new URL("../dist/index.js", import.meta.url), "utf8"))[1];
	// A counter, not Math.random (a test may mock it): every page a fresh SDK.
	const sdk = await import(`../dist/${chunk}?page=${++pages}`);
	sdk.initAutterBrowser({ endpoint: "/api/autter-runtime", service: "web", sessionTracking: false, captureBehavior: false, captureTimings: false, ...options });
	// Clicks in the first second (hydration) are not watched.
	if (wait) t.mock.timers.tick(wait);
	return {
		sdk,
		document: doc,
		window: win,
		body,
		/** Put an element tree in the page body. */
		add(el) { return body.append(el); },
		/** A trusted primary-button click on `el` (or on `target` inside it). */
		click(el, event = {}) { doc.fire("click", { target: el, isTrusted: true, button: 0, ...event }); },
		submit(form) { doc.fire("submit", { target: form }); },
		invalid(field) { doc.fire("invalid", { target: field }); },
		/** Queue the status of the next window.fetch responses ("fail": a network error). */
		respond(...statuses) { responses.push(...statuses); },
		tick(ms) { t.mock.timers.tick(ms); },
		/** Navigate in the page (history API), as an SPA router does. */
		go(url) { win.history.pushState({}, "", url); },
		/** The page is hidden (tab switch, app switch) or shown again. */
		hide() { doc.visibilityState = "hidden"; doc.fire("visibilitychange"); },
		show() { doc.visibilityState = "visible"; doc.fire("visibilitychange"); },
		/** The page unloads. */
		unload() { win.fire("pagehide"); },
		storage,
		async events() {
			return (await this.payloads()).flatMap((payload) => payload.events);
		},
		/** Every payload sent so far, in the order sent, envelope included (flushes first). */
		async payloads() {
			sdk.flush();
			const out = [];
			for (const item of sent.splice(0)) out.push(JSON.parse(typeof item === "string" ? item : await item.text()));
			return out;
		},
		/** The behaviour steps sent so far, as their context. */
		async steps() {
			return (await this.events()).filter((event) => event.name === "autter:step").map((event) => event.context);
		},
		async outcomes() {
			return (await this.events()).filter((event) => event.type === "outcome");
		},
	};
}

/** Let the patched fetch's `.then` run. */
export const settle = () => new Promise((resolve) => setImmediate(resolve));
