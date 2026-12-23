// The /.well-known/agent-policy.json document (SPEC.md §1).
// The shape is copied from the spec as written; only the origin changes so the demo can run on localhost.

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
  /** The action can be taken by accepting an event offer (SPEC §11). */
  offers?: boolean;
  /** SPEC §4.3: the token must carry a personal limit for this action. */
  require_person_limit?: boolean;
}

export interface AgentPolicy {
  spec: "agent-policy/0.4";
  site: { name: string; origin: string };
  connect: { mcp: string; protected_resource_metadata: string };
  identity: {
    agent: { accept: string[] };
    principal: { accept: string[]; binding: "agent-key" };
  };
  defaults: {
    unsigned: "deny" | "read-only";
    anonymous_agents: "read-only" | "none";
    rate: { unsigned: string; anonymous: string; with_principal: string };
  };
  methods: Record<string, Rule>;
  actions: Record<string, Rule>;
  resources: Record<string, Rule>;
  members: { issuer: string; program: string; tiers: string[] };
  events: Record<string, { description: string; offers?: string[] }>;
  confirmation: { status: string };
  revoke: { endpoint: string };
  media: { index: string };
  terms: string;
}

export function buildPolicy(origin: string, overrides: { unsigned?: AgentPolicy["defaults"]["unsigned"] } = {}): AgentPolicy {
  const usd = (amount: number) => ({ amount, currency: "USD", per: "transaction" as const });
  return {
    spec: "agent-policy/0.4",
    site: { name: "Example Air", origin },

    connect: {
      mcp: `${origin}/mcp`,
      protected_resource_metadata: `${origin}/.well-known/oauth-protected-resource/mcp`,
    },

    identity: {
      agent: { accept: ["web-bot-auth", "mcp-cimd"] },
      principal: { accept: ["oauth-bound-token", "ap2-mandate"], binding: "agent-key" },
    },

    defaults: {
      unsigned: overrides.unsigned ?? "deny",
      anonymous_agents: "read-only",
      rate: { unsigned: "10/min per ip", anonymous: "30/min", with_principal: "120/min" },
    },

    methods: {
      "tools/list": { effect: "read" },
      "resources/list": { effect: "read" },
      "resources/templates/list": { effect: "read" },
      "resources/read": { effect: "read" },
      "prompts/list": { effect: "read" },
      "prompts/get": { effect: "read" },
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
      rebook: { effect: "write", principal: "required", confirm: "principal", offers: true },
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
      "flight.disruption": { description: "Delay, cancellation or missed connection", offers: ["rebook"] },
      "flight.gate_change": { description: "Gate or terminal changed" },
      "upgrade.available": { description: "An upgrade cleared or is on offer", offers: ["request_upgrade"] },
    },

    confirmation: { status: `${origin}/agent-policy/confirmations/{id}` },
    revoke: { endpoint: `${origin}/agent-policy/revoke` },
    media: { index: `${origin}/.well-known/media-index.json` },
    terms: `${origin}/agent-terms`,
  };
}

/** Parse "60/min" style rates. A trailing " per ip" (SPEC §1 `rate.unsigned`) only names the key. */
export function parseRate(rate: string): { count: number; windowMs: number } {
  const m = /^(\d+)\/(sec|min|hour|day)(?: per [a-z]+)?$/.exec(rate);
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

/** SPEC §4.4 step 1: lifecycle messages are always allowed once the signature checks out. */
export const LIFECYCLE_METHODS = new Set(["initialize", "ping"]);
export const isLifecycle = (method: string) => LIFECYCLE_METHODS.has(method) || method.startsWith("notifications/");
