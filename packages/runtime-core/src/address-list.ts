import { normalizeClientIp } from "./client-ip.js";

/** The address as 16-bit groups: 2 for IPv4, 8 for IPv6. Takes `normalizeClientIp` output. */
function groups(ip: string): number[] {
	if (!ip.includes(":")) {
		const [a = 0, b = 0, c = 0, d = 0] = ip.split(".").map(Number);
		return [(a << 8) | b, (c << 8) | d];
	}
	const [head = "", tail] = ip.split("::");
	const parse = (text: string) => (text ? text.split(":").map((part) => Number.parseInt(part, 16)) : []);
	const left = parse(head);
	if (tail === undefined) return left;
	const right = parse(tail);
	return [...left, ...new Array<number>(Math.max(0, 8 - left.length - right.length)).fill(0), ...right];
}

/**
 * Whether a normalised address is on a list of addresses and CIDR ranges
 * (`203.0.113.7`, `10.0.0.0/8`, `2001:db8::/32`). An entry that is neither is
 * reported to `invalid` and matches nothing.
 */
export function compileAddresses(entries: readonly string[] = [], invalid: (entry: string) => void = () => {}): (ip: string) => boolean {
	const ranges: Array<{ parts: number[]; bits: number }> = [];
	for (const entry of entries) {
		const [address = "", size, extra] = entry.trim().split("/");
		const ip = normalizeClientIp(address);
		const parts = ip ? groups(ip) : [];
		const most = parts.length * 16;
		const bits = size === undefined ? most : /^\d{1,3}$/.test(size) ? Number(size) : -1;
		if (!ip || extra !== undefined || bits < 0 || bits > most) invalid(entry);
		else ranges.push({ parts, bits });
	}
	return (ip) => {
		if (!ranges.length) return false;
		const parts = groups(ip);
		return ranges.some(
			(range) =>
				range.parts.length === parts.length &&
				parts.every((part, index) => {
					const left = Math.min(16, Math.max(0, range.bits - index * 16));
					return part >> (16 - left) === range.parts[index]! >> (16 - left);
				}),
		);
	};
}
