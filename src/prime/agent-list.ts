/**
 * The agents the relay offers, as the panel shows them: the header badge, the pick-an-agent menu, and which harness a
 * new chat runs on. The last list that arrived is kept in the settings store, so a panel that opens while the relay
 * does not answer still has the agents' names (Tom, 2026-12-26: "Mastery coach is on old name in sitegeist": the one
 * request at start had failed, and the badge showed the id "quantcoach" until the panel was reopened).
 */
export interface PrimeAgentInfo {
	id: string;
	label: string;
	ok: boolean;
	/** The harnesses the relay can start chats on for this agent (relay 2026-11-15.4+; absent: prime only). */
	harnesses?: string[];
}

export const AGENT_LIST_SETTING = "prime.agentList";
/** A list older than this is fetched again when the panel comes to the front. */
export const AGENT_LIST_FRESH_MS = 5 * 60_000;
const RETRY_MS = [5_000, 15_000];
const RETRY_LAST_MS = 60_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The agents in a relay answer or a stored list; entries that are not agents are left out. */
export function parseAgentList(value: unknown): PrimeAgentInfo[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((a: unknown): PrimeAgentInfo[] => {
		if (!isRecord(a) || typeof a.id !== "string" || typeof a.label !== "string" || typeof a.ok !== "boolean")
			return [];
		const harnesses = Array.isArray(a.harnesses)
			? a.harnesses.filter((h): h is string => typeof h === "string")
			: undefined;
		return [{ id: a.id, label: a.label, ok: a.ok, ...(harnesses ? { harnesses } : {}) }];
	});
}

/** The agent's name, without the harness note the relay adds to main-pi ("main-pi (prime-agent)"). */
const agentName = (a: PrimeAgentInfo): string => a.label.replace(/\s*\(prime-agent\)$/, "");

/** The name for the badge and the chat; the id only for an agent no list has ever named. */
export function agentNameFor(list: readonly PrimeAgentInfo[], id: string): string {
	const found = list.find((a) => a.id === id);
	return found ? agentName(found) : id;
}

/** The pick-an-agent menu: here, and only here, an agent that does not answer is marked. */
export const agentMenuOptions = (list: readonly PrimeAgentInfo[]): { value: string; label: string }[] =>
	list.map((a) => ({ value: a.id, label: a.ok ? agentName(a) : `${agentName(a)} (offline)` }));

/**
 * The harness of a new chat: pi for every agent the relay offers pi for (Tom, 2026-11-15: "yes I'm fine with that"),
 * and for an agent no list has named yet: no agent has a prime body since 2026-12-25, so a prime chat would never
 * answer. Prime only when the list names the agent without pi.
 */
export function newChatHarnessFor(list: readonly PrimeAgentInfo[], id: string): "pi" | "prime" {
	const found = list.find((a) => a.id === id);
	return found && !found.harnesses?.includes("pi") ? "prime" : "pi";
}

/** Wait before try n+1 after n failed tries in a row (n from 1): 5 s, 15 s, then every 60 s. */
export const agentListRetryMs = (failures: number): number => RETRY_MS[failures - 1] ?? RETRY_LAST_MS;
