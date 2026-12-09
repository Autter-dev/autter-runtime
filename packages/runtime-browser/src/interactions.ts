/**
 * Silent failures: failures that throw no error. A click that does nothing
 * (dead click), the same dead control clicked again and again (rage click),
 * and a form the app keeps rejecting. On by default; `initAutterBrowser`
 * starts it (it shares the click listener with `captureActions`).
 *
 * Privacy by construction: a control is named by its `data-autter-action`,
 * or by the tag names of its ancestors and its index among same-tag
 * siblings. Text, values, ids, classes and other attributes are never read;
 * an anchor's href only for its scheme, to skip mailto: and the like.
 *
 * Each signal is an `outcome` event (severity warning), at most 20 per page.
 */

export interface InteractionHooks {
	guard(fn: () => unknown): void;
	/** Send one signal as an `outcome` event. */
	signal(kind: string, message: string, context: Record<string, unknown>): void;
	route(): string;
	/** Noise suspected: offline, or a script or request already failed on this page. */
	blocked(): boolean;
}

interface Control {
	/** Clicks or submit attempts, dead clicks or rejected attempts, dead-click times in the streak. */
	n: number;
	d: number;
	s: number[];
	/** Reported already: 1 dead click, 2 rage click, 4 form rejected. */
	b: number;
	/** Control key and message label. */
	k: string;
	l: string;
}

/** What counts as a control, for the last action and for dead clicks. */
export const CONTROL = "button, a, [role='button'], input[type='submit'], input[type='button']";
const ACTION_RE = /^[a-zA-Z0-9_.:-]{1,80}$/;

/** The app's own name for an element (`data-autter-action`), or "". */
export const named = (el: Element): string => {
	const value = el.getAttribute("data-autter-action");
	return value && ACTION_RE.test(value) ? value : "";
};

/**
 * A route with id-like segments collapsed: `/orders/482913/items/9f3c…` →
 * `/orders/:id/items/:id`. Anything after `?` or `#` is dropped. A segment
 * becomes `:id` when it is a number, a UUID or 16+ hex digits; holds 6 or more
 * digits (a phone number, `order-123456`); holds `@`, `%` (encoded text such
 * as an email or a name), `=`, `+` or `~` (base64, a user's home); is longer
 * than 80; or is longer than 19 and mixes letters with digits or upper with
 * lower case (a token).
 */
export const routeTemplate = (path: string): string =>
	String(path).split(/[?#]/)[0]!.split("/").map((s) =>
		/^(\d+|[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}|[\da-f]{16,})$|(\d\D*){6}|[@%=+~]/i.test(s) || s.length > 80 ||
			(s.length > 19 && /[a-z]/i.test(s) && /\d|[A-Z].*[a-z]|[a-z].*[A-Z]/.test(s))
			? ":id"
			: s,
	).join("/");

const tag = (el: Element) => el.tagName.toLowerCase();

/**
 * True when the click's effect could happen where the observer cannot see
 * it: inside a shadow tree (a web component), or in a canvas or media
 * element the control sits beside (a map's zoom button, a player's toolbar).
 * Such a control is never called dead.
 */
function unseen(e: MouseEvent, el: Element): boolean {
	if (tag(el).includes("-") || (e.composedPath && e.composedPath()[0] !== e.target)) return true;
	for (let p = el.parentElement, i = 0; p && i < 4 && tag(p) != "body"; p = p.parentElement, i++)
		if (tag(p).includes("-") || p.querySelector("canvas,video,audio")) return true;
	return false;
}

/** `click:save-settings`, or `click:main>section>div>form>button.2` from tag names only. */
export function controlKey(group: string, el: Element): string {
	let key = named(el).toLowerCase();
	if (!key) {
		let index = 1;
		for (let s = el.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === el.tagName) index++;
		key = tag(el) + "." + index + (/^(a|button|input|form)$/.test(tag(el)) ? "" : ":role-button");
		for (let p = el.parentElement, i = 0; p && i < 6 && tag(p) != "body"; p = p.parentElement, i++) key = tag(p) + ">" + key;
	}
	return (group + ":" + key).replace(/[^a-z0-9:>_.-]/g, "").slice(0, 160);
}

/**
 * Start watching. Returns the hook the tracker reports to: 0 a request
 * started, 1 a response arrived (status), 2 the route changed, 3 a click or
 * submit on a control (event, control). Undefined when the browser has no
 * MutationObserver: the feature is then off.
 */
export function startInteractions(h: InteractionHooks, network: boolean): ((kind: number, a?: any, b?: any) => void) | undefined {
	if (typeof MutationObserver === "undefined") return;
	const born = Date.now();
	const seen: Record<string, Control> = {};
	let watches: Array<{ c: Control; at: number; f: Element | null }> = [];
	let observer: MutationObserver | undefined;
	/** The last click on a form's submit control, and the last submit. */
	let attempt: { f: Element; c: Control; at: number; x?: 1 } | undefined;
	let submitted: { c: Control; at: number } | undefined;
	let reports = 0;

	const control = (group: string, el: Element): Control => {
		const k = controlKey(group, el);
		return seen[k] || (seen[k] = { n: 0, d: 0, s: [], b: 0, k, l: group + ":" + (named(el) || tag(el)) });
	};
	const report = (kind: string, bit: number, c: Control, message: string) => {
		if (c.b & bit || reports > 19) return;
		c.b |= bit;
		reports++;
		h.signal(kind, message, {
			"autter.interaction": kind,
			"autter.control": c.k,
			"autter.control.route": routeTemplate(h.route()),
			"autter.control.clicks": c.n,
			"autter.control.dead": c.d,
			...(h.blocked() ? { "autter.interaction.blocked": true } : {}),
		});
	};
	const effect = () => h.guard(alive);
	/** Observe the page (and a page about to unload) only while a click is watched. */
	const watching = (on: boolean) => {
		if (on) observer!.observe(document, { childList: true, attributes: true, characterData: true, subtree: true });
		else observer!.disconnect();
		window[on ? "addEventListener" : "removeEventListener"]("beforeunload", effect);
	};
	/** Something happened: every watched click had an effect. */
	const alive = () => {
		if (!watches.length) return;
		for (const w of watches) w.c.s = [];
		watches = [];
		watching(false);
	};
	const nav = () => {
		alive();
		if (submitted && Date.now() - submitted.at <= 5000) submitted.c.d = 0;
		submitted = undefined;
	};
	const reject = (c: Control) => {
		if (++c.d > 1) report("form_rejected", 4, c, `${c.l} was rejected ${c.d} times`);
	};
	const end = (w: (typeof watches)[number]) => {
		const i = watches.indexOf(w);
		if (i < 0) return;
		if (document.activeElement !== w.f) return alive();
		watches.splice(i, 1);
		if (!watches.length) watching(false);
		const c = w.c;
		c.d++;
		(c.s = c.s.filter((at) => w.at - at <= 2000)).push(w.at);
		report("dead_click", 1, c, `Clicking ${c.l} did nothing`);
		if (c.s.length > 2) report("rage_click", 2, c, `Repeated clicks on ${c.l} did nothing`);
	};
	const click = (e: MouseEvent, el: Element) => {
		const name = el.tagName;
		const form = el.closest("form");
		if (e.isTrusted === false || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey ||
			Date.now() - born < 1000 || document.readyState == "loading" ||
			(e.target as Element).closest("canvas,video,audio,iframe,object,embed,[contenteditable],[data-autter-ignore]") ||
			el.getAttribute("disabled") != null || el.getAttribute("aria-disabled") == "true" || unseen(e, el)) return;
		const type = el.getAttribute("type") || "";
		if (form && (name == "BUTTON" ? !/^button$/i.test(type) : name == "INPUT" && /^submit$/i.test(type))) {
			// A submit attempt: the form path decides.
			const c = control("submit", form);
			c.n++;
			attempt = { f: form, c, at: Date.now() };
			return;
		}
		// Without the request hooks a click that only sends a request would look dead.
		if (!network || name == "A" && (el.getAttribute("target") == "_blank" || el.getAttribute("download") != null ||
			/^\s*(mailto|tel|sms|javascript):/i.test(el.getAttribute("href") || ""))) return;
		if (!watches.length) {
			observer = observer || new MutationObserver(effect);
			watching(true);
		}
		const c = control("click", el);
		c.n++;
		const w = { c, at: Date.now(), f: document.activeElement };
		watches.push(w);
		setTimeout(h.guard, 1500, () => end(w));
	};
	const submit = (form: Element) => {
		alive();
		const a = attempt;
		const c = control("submit", form);
		if (!a || a.f !== form || Date.now() - a.at > 1000) c.n++;
		attempt = undefined;
		submitted = { c, at: Date.now() };
	};
	const response = (status: number) => {
		const s = submitted;
		if (!s || Date.now() - s.at > 5000) return;
		if (status > 199 && status < 300) {
			s.c.d = 0;
			submitted = undefined;
		} else if ([400, 409, 422].includes(status)) {
			submitted = undefined;
			reject(s.c);
		}
	};

	// Native validation blocked a submit attempt (`invalid` does not bubble):
	// every invalid field of one attempt counts once.
	document.addEventListener("invalid", (e) => h.guard(() => {
		const a = attempt;
		if (a && !a.x && Date.now() - a.at < 1000 && (e.target as HTMLInputElement).form === a.f) {
			a.x = 1;
			reject(a.c);
		}
	}), true);
	for (const name of "scroll copy cut paste play pause volumechange seeking ratechange fullscreenchange toggle change input selectionchange visibilitychange".split(" "))
		document.addEventListener(name, effect, { capture: true, passive: true });
	// Effects that leave no trace in the page: a copy to the clipboard, a
	// download built in memory. The call goes through unchanged.
	const tap = (owner: any, method: string) => h.guard(() => {
		const original = owner[method];
		if (typeof original == "function")
			owner[method] = function (this: unknown, ...args: unknown[]) {
				effect();
				return original.apply(this, args);
			};
	});
	tap(navigator.clipboard, "writeText");
	tap(navigator.clipboard, "write");
	tap(URL, "createObjectURL");
	window.addEventListener("pagehide", effect);
	window.addEventListener("blur", effect);
	window.addEventListener("hashchange", () => h.guard(nav));
	return (kind, a, b) => h.guard(() => {
		if (kind == 3) a.type == "submit" ? submit(b) : click(a, b);
		else if (kind == 1) response(a);
		else kind ? nav() : alive();
	});
}
