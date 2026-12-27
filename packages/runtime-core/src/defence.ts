import type { DecoyKind } from "./decoys.js";
import { compileIgnore } from "./request.js";

/**
 * Follows what one client does with the decoys, works out its likely next
 * move, and closes that way in for that client only.
 *
 * Everything here is a fixed rule, not a model: the same trail always gives
 * the same answer, and the answer names its reason. The limits are fixed too:
 *
 * - Scope: one client at a time. There is no rule for a service, a network or
 *   a country.
 * - Evidence: a client is shut out only after it used a planted credential.
 *   Touching decoys closes the predicted routes and nothing else.
 * - Time: every rule ends by itself (15 minutes, 24 hours at most).
 * - Number: at most `maxClients` clients. When it is full, nobody else is
 *   closed out: the app stays open.
 * - Mode: "watch" (default) records what it would have done. Only "block"
 *   turns requests away.
 */

export type DefenceMode = "off" | "watch" | "block";

export type AttackMove = "use-credential" | "guess-password" | "read-source" | "read-config" | "run-code";

/** What each decoy is usually a step towards, most likely first. */
const NEXT_MOVES: Record<DecoyKind, readonly AttackMove[]> = {
	"env-file": ["use-credential", "guess-password"],
	backup: ["use-credential", "guess-password"],
	"cloud-credentials": ["use-credential"],
	"source-control": ["read-source", "use-credential"],
	"admin-panel": ["guess-password"],
	debug: ["read-config", "use-credential"],
	"remote-exec": ["run-code"],
	custom: ["use-credential"],
};

/** The routes each move goes through. `**` is any depth, `*` one segment. */
const MOVE_ROUTES: Record<AttackMove, readonly string[]> = {
	"use-credential": ["/admin", "/admin/**", "/api/admin/**", "/internal/**", "/api/internal/**"],
	"guess-password": ["/login", "/signin", "/sign-in", "/admin/login", "/api/login", "/api/auth/**", "/auth/**"],
	"read-source": ["/.git/**", "/.svn/**", "/.hg/**"],
	"read-config": ["/actuator/**", "/debug/**", "/_debug/**", "/_profiler/**"],
	"run-code": ["/upload", "/upload/**", "/uploads/**", "/api/upload/**", "/cgi-bin/**"],
};

/** Distinct decoys a client touches before its next move is closed. */
export const CLOSE_AFTER_DECOYS = 3;
export const DEFAULT_BLOCK_MINUTES = 15;
export const MAX_BLOCK_MINUTES = 24 * 60;
export const DEFAULT_MAX_CLIENTS = 200;
export const MAX_MAX_CLIENTS = 1000;
/** A trail is forgotten after an hour without a new step. */
const TRAIL_TTL_MS = 60 * 60_000;
const MAX_TRAILS = 5000;
const MAX_STEPS = 20;

export interface DefenceLimits {
	/** Minutes a rule lasts. Default 15, at most 1440. */
	minutes?: number;
	/** Clients under a rule at once. Default 200, at most 1000. */
	maxClients?: number;
}

export interface DefenceStep {
	action: "touched" | "took" | "used";
	kind: DecoyKind;
	path: string;
	at: number;
}

export interface DefenceRule {
	/** "client": every request of this client. "routes": the predicted move's routes. */
	scope: "client" | "routes";
	move: AttackMove;
	reason: string;
	until: number;
}

export interface DefenceUpdate {
	/** Distinct decoys this client touched in the last hour. */
	decoys: number;
	next: AttackMove;
	/** Set when this step opened a rule or widened one. */
	opened?: DefenceRule;
	/** A rule was due and the limit on clients left it out. */
	full?: boolean;
}

interface Trail {
	steps: DefenceStep[];
	seenAt: number;
	rule?: DefenceRule;
}

const clamp = (value: number | undefined, fallback: number, max: number): number =>
	typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(1, Math.floor(value))) : fallback;

/** The likely next move: the latest step counts double, a tie goes to the later decoy's own order. */
export function predictMove(steps: readonly Pick<DefenceStep, "kind">[]): AttackMove {
	const scores = new Map<AttackMove, number>();
	steps.forEach((step, index) => {
		const weight = index === steps.length - 1 ? 2 : 1;
		NEXT_MOVES[step.kind].forEach((move, order) => {
			scores.set(move, (scores.get(move) ?? 0) + weight / (order + 1));
		});
	});
	const latest = steps[steps.length - 1];
	let best: AttackMove = latest ? NEXT_MOVES[latest.kind][0]! : "use-credential";
	for (const [move, score] of scores) if (score > (scores.get(best) ?? 0)) best = move;
	return best;
}

/** The mode from an `AUTTER_DEFENCE` value: the off switch wins over the option. */
export function defenceMode(option: DefenceMode | undefined, env: string | undefined): DefenceMode {
	const value = env?.trim().toLowerCase();
	if (value === "off" || value === "0" || value === "false") return "off";
	if (value === "watch") return "watch";
	return option === "block" || option === "off" ? option : "watch";
}

export class DefenceTracker {
	private readonly trails = new Map<string, Trail>();
	private readonly minutes: number;
	/** When the last rule opened so far ends: a cheap "is anything closed" for every request. */
	private lastRuleEnds = 0;
	private readonly maxClients: number;
	private readonly routes: Record<AttackMove, (path: string) => boolean>;

	constructor(limits: DefenceLimits = {}) {
		this.minutes = clamp(limits.minutes, DEFAULT_BLOCK_MINUTES, MAX_BLOCK_MINUTES);
		this.maxClients = clamp(limits.maxClients, DEFAULT_MAX_CLIENTS, MAX_MAX_CLIENTS);
		this.routes = Object.fromEntries(
			Object.entries(MOVE_ROUTES).map(([move, globs]) => [move, compileIgnore(globs)]),
		) as Record<AttackMove, (path: string) => boolean>;
	}

	/** Add a step to a client's trail and open the rule it calls for, if any. */
	observe(client: string, step: Omit<DefenceStep, "at">, now = Date.now()): DefenceUpdate {
		const known = this.trails.get(client);
		const trail: Trail = known && now - known.seenAt <= TRAIL_TTL_MS ? known : { steps: [], seenAt: now };
		if (known?.rule && known.rule.until > now) trail.rule = known.rule;
		trail.seenAt = now;
		trail.steps.push({ ...step, at: now });
		if (trail.steps.length > MAX_STEPS) trail.steps.shift();
		// Newest last, so the oldest trail is the one to go.
		this.trails.delete(client);
		this.trails.set(client, trail);
		this.trim(now);

		const decoys = new Set(trail.steps.filter((s) => s.action !== "used").map((s) => s.path)).size;
		const next = predictMove(trail.steps);
		const wanted: Pick<DefenceRule, "scope" | "reason"> | null =
			step.action === "used"
				? { scope: "client", reason: "used a planted credential" }
				: step.action === "took"
					? { scope: "routes", reason: "took a planted credential" }
					: decoys >= CLOSE_AFTER_DECOYS
						? { scope: "routes", reason: `touched ${decoys} decoys` }
						: null;
		if (!wanted) return { decoys, next };
		const active = trail.rule && trail.rule.until > now ? trail.rule : undefined;
		// Never narrower: a client shut out stays shut out until its time is up.
		if (active && (active.scope === "client" || (wanted.scope === "routes" && active.move === next)))
			return { decoys, next };
		if (!active && this.activeRules(now) >= this.maxClients) return { decoys, next, full: true };
		trail.rule = { ...wanted, move: next, until: now + this.minutes * 60_000 };
		this.lastRuleEnds = Math.max(this.lastRuleEnds, trail.rule.until);
		return { decoys, next, opened: trail.rule };
	}

	/** Whether this client touched a decoy in the last hour. */
	knows(client: string, now = Date.now()): boolean {
		const trail = this.trails.get(client);
		return !!trail && now - trail.seenAt <= TRAIL_TTL_MS;
	}

	/** Whether any rule can still be running. */
	hasRules(now = Date.now()): boolean {
		return this.lastRuleEnds > now;
	}

	/** The rule that closes this request, or null. The caller decides on mode. */
	check(client: string, path: string, now = Date.now()): DefenceRule | null {
		const rule = this.trails.get(client)?.rule;
		if (!rule || rule.until <= now) return null;
		if (rule.scope === "client") return rule;
		return this.routes[rule.move](path.toLowerCase()) ? rule : null;
	}

	/** Lift a client's rule and forget its trail. */
	release(client: string): boolean {
		return this.trails.delete(client);
	}

	private activeRules(now: number): number {
		let count = 0;
		for (const trail of this.trails.values()) if (trail.rule && trail.rule.until > now) count += 1;
		return count;
	}

	/** Oldest trails go first; one with a rule still running is kept. */
	private trim(now: number): void {
		if (this.trails.size <= MAX_TRAILS) return;
		for (const [client, trail] of this.trails) {
			if (this.trails.size <= MAX_TRAILS) return;
			if (!trail.rule || trail.rule.until <= now) this.trails.delete(client);
		}
	}
}
