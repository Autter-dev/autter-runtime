import { promises as dns } from "node:dns";
import { normalizeClientIp, type SearchEngineCheck } from "@autter/runtime-core";

type Resolver = Pick<typeof dns, "reverse" | "resolve4" | "resolve6">;

const HOUR = 3_600_000;
const RETRY = 60_000;
const MAX_ADDRESSES = 5000;
const MAX_LOOKUPS = 20;
/** DNS answers that mean there is no such name, unlike a server that did not answer. */
const NO_NAME = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN"]);

/**
 * Whether an address is a search engine's, the way the engines say to check
 * it: the address has a name under the engine's domain, and that name leads
 * back to the address. The lookup runs beside the request, so the first
 * requests from a new address get through and nobody waits for DNS.
 */
export function searchEngineCheck(resolver: Resolver = dns): SearchEngineCheck {
	/** Names that lead back to the address; null while unknown. */
	const known = new Map<string, { names: string[] | null; until: number }>();
	let running = 0;

	async function look(address: string): Promise<void> {
		running++;
		try {
			const names: string[] = [];
			for (const name of (await resolver.reverse(address)).slice(0, 3)) {
				const back = await (address.includes(":") ? resolver.resolve6(name) : resolver.resolve4(name)).catch((error: { code?: string }) => {
					if (NO_NAME.has(error.code ?? "")) return [];
					throw error;
				});
				if (back.some((one) => normalizeClientIp(one) === address)) names.push(name.toLowerCase());
			}
			known.set(address, { names, until: Date.now() + 24 * HOUR });
		} catch (error) {
			const none = NO_NAME.has((error as { code?: string }).code ?? "");
			known.set(address, { names: none ? [] : null, until: Date.now() + (none ? HOUR : RETRY) });
		} finally {
			running--;
		}
	}

	return (domains, address) => {
		const now = Date.now();
		const entry = known.get(address);
		if ((!entry || entry.until < now) && running < MAX_LOOKUPS) {
			known.delete(address);
			known.set(address, { names: entry?.names ?? null, until: now + RETRY });
			if (known.size > MAX_ADDRESSES) known.delete(known.keys().next().value as string);
			void look(address);
		}
		const names = entry?.names;
		return names ? names.some((name) => domains.some((domain) => name.endsWith(domain))) : null;
	};
}
