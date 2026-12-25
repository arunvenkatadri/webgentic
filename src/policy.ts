// The /.well-known/agent-policy.json document (SPEC.md §1).
// The shape is copied from the spec as written; only the origin changes so the demo can run on localhost.

/** SPEC §0 (v9): the MCP extension identifier (a placeholder until the extension has a home). */
export const EXTENSION_ID = "io.github.arunvenkatadri/agent-policy";
/** SPEC §0: the `revision` both sides advertise in their extension settings (SEP-3392). */
export const EXTENSION_REVISION = "0.12";
export const SPEC_VERSION = "agent-policy/0.12";
/** SPEC §0: the MCP Events extension (SEP-3415), which §11 delivers through. */
export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

export type Effect = "read" | "write" | "spend";
export type PrincipalRule = "none" | "optional" | "required";
export type Confirm = "none" | "principal";

export interface Limit {
  amount: number;
  currency: string;
  per: "transaction" | "day";
}

/** Per-tier overrides (SPEC §4.1, §10). They may only relax `confirm` or raise `ceiling`. */
export interface TierOverride {
  confirm?: Confirm;
  ceiling?: Limit;
}

/** One rule: used for `methods`, `actions` and `resources` (SPEC §4.1, §4.4). */
export interface Rule {
  effect: Effect;
  principal?: PrincipalRule;
  confirm?: Confirm;
  /** The site's maximum for anyone (SPEC §4.1, §4.3). */
  ceiling?: Limit;
  /** `server-quote`: the gateway prices the call itself and never trusts an amount the agent sends. */
  price?: "server-quote";
  /** `members`: needs a valid membership from `members.issuer` (SPEC §10). */
  audience?: "anyone" | "members";
  tiers?: Record<string, TierOverride>;
  /** SPEC §4.1, §4.3: the token must carry a personal limit for this action. */
  require_person_limit?: boolean;
}

export interface AgentPolicy {
  spec: typeof SPEC_VERSION;
  site: { name: string; origin: string };
  /**
   * `extension`: the MCP extension the site's MCP server advertises (SPEC §0); `agents_txt`: the site's
   * agents.txt, if it has one (SPEC §12).
   */
  connect: { mcp: string; protected_resource_metadata: string; extension: string; agents_txt?: string };
  identity: {
    agent: { accept: string[] };
    principal: { accept: string[]; binding: "agent-key" };
  };
  defaults: {
    unsigned: "deny" | "read-only";
    anonymous_agents: "read-only" | "none";
    /** `new_directories` (SPEC §3.2): key directories this site has not fetched in the last day, counted over all requests. */
    rate: { unsigned: string; anonymous: string; with_principal: string; new_directories: string };
    /**
     * SPEC §11.1 (v11): how long a receiver may answer only `410 Gone` before the site ends its subscription
     * (ISO 8601). Optional; the default, and the most, is PT24H.
     */
    gone_after?: string;
  };
  methods: Record<string, Rule>;
  actions: Record<string, Rule>;
  resources: Record<string, Rule>;
  members: { issuer: string; program: string; tiers: string[] };
  /**
   * SPEC §11: `offers` is the only place that says which actions an event's offers can lead to; `hold` is the
   * default offer hold, and `min_decision` the least time left on a hold for an offer to go on a card (both
   * ISO 8601; `min_decision` defaults to, and is never below, PT2M).
   */
  events: Record<string, { description: string; offers?: string[]; hold?: string; min_decision?: string }>;
  revoke: { endpoint: string };
  media: { index: string };
  terms: string;
}

export function buildPolicy(origin: string, overrides: { unsigned?: AgentPolicy["defaults"]["unsigned"] } = {}): AgentPolicy {
  const usd = (amount: number) => ({ amount, currency: "USD", per: "transaction" as const });
  return {
    spec: SPEC_VERSION,
    site: { name: "Example Air", origin },

    connect: {
      mcp: `${origin}/mcp`,
      protected_resource_metadata: `${origin}/.well-known/oauth-protected-resource/mcp`,
      extension: EXTENSION_ID,
      agents_txt: `${origin}/.well-known/agents.txt`,
    },

    identity: {
      agent: { accept: ["web-bot-auth", "mcp-cimd"] },
      principal: { accept: ["oauth-bound-token", "ap2-mandate"], binding: "agent-key" },
    },

    defaults: {
      unsigned: overrides.unsigned ?? "deny",
      anonymous_agents: "read-only",
      rate: { unsigned: "10/min", anonymous: "30/min", with_principal: "120/min", new_directories: "10/min" },
    },

    methods: {
      "tools/list": { effect: "read" },
      "resources/list": { effect: "read" },
      "resources/templates/list": { effect: "read" },
      "resources/read": { effect: "read" },
      "prompts/list": { effect: "read" },
      "prompts/get": { effect: "read" },
      // SPEC §11 (v9): the Events extension's methods. Subscribing needs a person: events are per grant.
      "events/list": { effect: "read" },
      "events/subscribe": { effect: "read", principal: "required" },
      "events/unsubscribe": { effect: "read", principal: "required" },
    },

    actions: {
      search_flights: { effect: "read" },
      book_flight: {
        effect: "spend",
        principal: "required",
        confirm: "principal",
        ceiling: usd(5000),
        price: "server-quote",
        tiers: { gold: { ceiling: usd(10000) } },
      },
      change_seat: {
        effect: "write",
        principal: "required",
        confirm: "principal",
        tiers: { silver: { confirm: "none" }, gold: { confirm: "none" } },
      },
      request_upgrade: { effect: "spend", principal: "required", audience: "members", price: "server-quote" },
      rebook: { effect: "write", principal: "required", confirm: "principal" },
      cancel_booking: { effect: "write", principal: "required" },
    },

    resources: {
      "bookings://{id}": { effect: "read", principal: "required" },
    },

    members: {
      issuer: origin,
      program: "Example Air Miles",
      tiers: ["blue", "silver", "gold"],
    },

    events: {
      "flight.disruption": { description: "Delay, cancellation or missed connection", offers: ["rebook"], hold: "PT30M", min_decision: "PT3M" },
      "flight.gate_change": { description: "Gate or terminal changed" },
      "upgrade.available": { description: "An upgrade cleared or is on offer", offers: ["request_upgrade"], hold: "PT2H", min_decision: "PT10M" },
    },

    revoke: { endpoint: `${origin}/agent-policy/revoke` },
    media: { index: `${origin}/.well-known/media-index.json` },
    terms: `${origin}/agent-terms`,
  };
}

/**
 * Parse "60/min" style rates (`<count>/<sec|min|hour|day>`, SPEC §1). What each rate is counted per comes
 * from §4.2 step 1 (unsigned: per IP; signed: per key; with a person: per (person, key)).
 */
export function parseRate(rate: string): { count: number; windowMs: number } {
  const m = /^(\d+)\/(sec|min|hour|day)$/.exec(rate);
  if (!m) throw new Error(`bad rate ${rate}`);
  const unit = { sec: 1_000, min: 60_000, hour: 3_600_000, day: 86_400_000 }[m[2] as "sec"];
  return { count: Number(m[1]), windowMs: unit };
}

/** Does a resource URI match a pattern like `bookings://{id}`? Each `{x}` matches one non-empty segment. */
export function matchResource(pattern: string, uri: string): boolean {
  const re = pattern
    .split(/(\{[^}]+\})/)
    .map((part) => (part.startsWith("{") ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${re}$`).test(uri);
}

/**
 * SPEC §4.4 step 1: lifecycle messages are always allowed once the signature checks out. `server/discover`
 * is the 2026-07-28 lifecycle request; `initialize` and `ping` are the 2025-11-25 ones.
 */
export const LIFECYCLE_METHODS = new Set(["initialize", "ping", "server/discover"]);
export const isLifecycle = (method: string) => LIFECYCLE_METHODS.has(method) || method.startsWith("notifications/");

// ================================================================================================
// SPEC §11.4: automatic acceptance conditions, tested against an offer's machine-checkable `facts`.
// Shared by the agent (its own check before trying) and the gateway (the check that counts).
// ================================================================================================

/** SPEC §11.4 defined conditions. An entry with none of them is invalid. */
export interface AutoAcceptConditions {
  same_day?: boolean;
  same_destination?: boolean;
  /** ISO 8601 duration, e.g. "PT2H": the new departure at most this long after the original one. */
  max_later?: string;
  /** ISO 8601 duration: the new arrival at most this long after the original one. */
  max_arrives_later?: string;
  /** Must be 0 in this version. */
  max_price?: number;
  [site_defined: string]: unknown;
}

/** SPEC §11.2 `facts`. `original_departs` / `original_destination` are what `same_day` / `same_destination` compare with (§11.4). */
export interface OfferFacts {
  departs?: string; // ISO 8601 with the departure airport's offset
  arrives?: string;
  destination?: string;
  /** New departure minus original departure (ISO 8601 duration). */
  later_by?: string;
  /** New arrival minus original arrival (ISO 8601 duration, 0 if earlier). */
  arrives_later_by?: string;
  original_departs?: string;
  original_arrives?: string;
  original_destination?: string;
  [k: string]: unknown;
}

export const DEFINED_CONDITIONS = ["same_day", "same_destination", "max_later", "max_arrives_later", "max_price"];

/**
 * SPEC §11.4 `same_day`: the local date of `iso`, read in the UTC offset of `reference` (the original
 * departure's, i.e. the original departure airport's), so an offer from another airport is compared on the
 * day the person was going to travel.
 */
export function localDateIn(iso: string, reference: string): string {
  const off = /([+-])(\d{2}):(\d{2})$|Z$/.exec(reference);
  if (!off) throw new Error(`no UTC offset in ${reference}`);
  const minutes = off[0] === "Z" ? 0 : (off[1] === "-" ? -1 : 1) * (Number(off[2]) * 60 + Number(off[3]));
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString().slice(0, 10);
}

/** SPEC §11.4: the floor (and default) for an event type's `min_decision`. */
export const MIN_DECISION_FLOOR = "PT2M";

/**
 * SPEC §11.4: how long an offer of this event type must have left on its hold to go on a card: the type's
 * `min_decision`, never less than PT2M (a lower or missing value is PT2M).
 */
export function minDecisionMs(policy: Pick<AgentPolicy, "events">, eventType: string): number {
  const floor = durationMs(MIN_DECISION_FLOOR);
  const set = policy.events[eventType]?.min_decision;
  return Math.max(floor, set ? durationMs(set) : floor);
}

/** SPEC §11.1 (v11): the default, and the most, a receiver may answer only 410 before its subscription ends. */
export const GONE_AFTER_MAX = "PT24H";

/** SPEC §11.1 (v11): `defaults.gone_after`, never more than PT24H (missing: PT24H). */
export function goneAfterMs(policy: Pick<AgentPolicy, "defaults">): number {
  const max = durationMs(GONE_AFTER_MAX);
  const set = policy.defaults.gone_after;
  return Math.min(max, set ? durationMs(set) : max);
}

/** ISO 8601 duration (days, hours, minutes, seconds: what offers use) to milliseconds. */
export function durationMs(d: string): number {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(d);
  if (!m || d === "P" || d.endsWith("T")) throw new Error(`bad ISO 8601 duration ${d}`);
  const [, D, H, M, S] = m.map((x) => Number(x ?? 0));
  return (((D * 24 + H) * 60 + M) * 60 + S) * 1000;
}

/** Milliseconds to an ISO 8601 duration ("PT5H40M", "P1DT0H"). */
export function isoDuration(ms: number): string {
  const min = Math.round(ms / 60_000);
  const d = Math.floor(min / 1440);
  const h = Math.floor((min % 1440) / 60);
  const m = min % 60;
  return `P${d ? `${d}D` : ""}T${h}H${m ? `${m}M` : ""}`;
}

/**
 * Every reason the conditions do not hold for this offer (empty: they all hold). Fails closed: no
 * conditions, a condition this code does not know, a missing fact, or any price above 0.
 */
export function autoAcceptFailures(
  conditions: AutoAcceptConditions | undefined,
  offer: { price: { amount: number; currency: string }; facts?: OfferFacts },
): string[] {
  if (!conditions || typeof conditions !== "object") return ["the person set no auto_accept rule for this action"];
  const names = Object.keys(conditions);
  const why: string[] = [];
  if (names.length === 0) why.push("an auto_accept entry with no conditions is invalid");
  const unknown = names.filter((n) => !DEFINED_CONDITIONS.includes(n));
  if (unknown.length) why.push(`unknown condition ${unknown.join(", ")}`);
  if (offer.price.amount !== 0) why.push(`the offer costs ${offer.price.amount} ${offer.price.currency}; paid offers always go to the person`);
  const f = offer.facts ?? {};
  if (conditions.same_day) {
    if (!f.departs || !f.original_departs) why.push("same_day: the offer's facts need departs and original_departs");
    else {
      // SPEC §11.4: both dates read in the original departure airport's offset.
      const was = localDateIn(f.original_departs, f.original_departs);
      const now = localDateIn(f.departs, f.original_departs);
      if (now !== was) why.push(`not the same day (${now}, was ${was})`);
    }
  }
  if (conditions.same_destination) {
    if (!f.destination || !f.original_destination) why.push("same_destination: the offer's facts need destination and original_destination");
    else if (f.destination !== f.original_destination) why.push(`not the same destination (${f.destination}, was ${f.original_destination})`);
  }
  if (conditions.max_later !== undefined) {
    try {
      if (!f.later_by) why.push("max_later: the offer does not say how much later it is");
      else if (durationMs(f.later_by) > durationMs(String(conditions.max_later))) why.push(`${f.later_by} later, more than ${conditions.max_later}`);
    } catch (e) {
      why.push((e as Error).message);
    }
  }
  if (conditions.max_arrives_later !== undefined) {
    try {
      if (!f.arrives_later_by) why.push("max_arrives_later: the offer does not say how much later it arrives");
      else if (durationMs(f.arrives_later_by) > durationMs(String(conditions.max_arrives_later))) why.push(`arrives ${f.arrives_later_by} later, more than ${conditions.max_arrives_later}`);
    } catch (e) {
      why.push((e as Error).message);
    }
  }
  if (conditions.max_price !== undefined && conditions.max_price !== 0) why.push("max_price must be 0 in this version");
  return why;
}
