// The /.well-known/agent-policy.json document (SPEC.md §1).
// The shape is copied from the spec as written; only the origin changes so the demo can run on localhost.

export type Effect = "read" | "write" | "spend";
export type PrincipalRule = "none" | "optional" | "required";

export interface Limit {
  amount: number;
  currency: string;
  per: "transaction" | "day";
}

/** One rule: used for `methods`, `actions` and `resources` (SPEC §4.1, §4.4). */
export interface Rule {
  effect: Effect;
  principal?: PrincipalRule;
  confirm?: "none" | "principal";
  /** The site's maximum for anyone (SPEC §4.1, §4.3). */
  ceiling?: Limit;
  /** `server-quote`: the gateway prices the call itself and never trusts an amount the agent sends. */
  price?: "server-quote";
}

export interface AgentPolicy {
  spec: "agent-policy/0.3";
  site: { name: string; origin: string };
  connect: { mcp: string; protected_resource_metadata: string };
  identity: {
    agent: { accept: string[] };
    principal: { accept: string[]; binding: "agent-key" };
  };
  defaults: {
    unsigned: "deny" | "read-only";
    anonymous_agents: "read-only" | "none";
    rate: { anonymous: string; with_principal: string };
  };
  methods: Record<string, Rule>;
  actions: Record<string, Rule>;
  resources: Record<string, Rule>;
  confirmation: { status: string };
  revoke: { endpoint: string };
  media: { index: string };
  terms: string;
}

export function buildPolicy(origin: string, overrides: { unsigned?: AgentPolicy["defaults"]["unsigned"] } = {}): AgentPolicy {
  return {
    spec: "agent-policy/0.3",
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
      rate: { anonymous: "30/min", with_principal: "120/min" },
    },

    methods: {
      "tools/list": { effect: "read" },
      "resources/list": { effect: "read" },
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
        ceiling: { amount: 5000, currency: "USD", per: "transaction" },
        price: "server-quote",
      },
      cancel_booking: { effect: "write", principal: "required" },
    },

    resources: {
      "bookings://{id}": { effect: "read", principal: "required" },
    },

    confirmation: { status: `${origin}/agent-policy/confirmations/{id}` },
    revoke: { endpoint: `${origin}/agent-policy/revoke` },
    media: { index: `${origin}/.well-known/media-index.json` },
    terms: `${origin}/agent-terms`,
  };
}

/** Parse "60/min" style rates. */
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

/** Protocol lifecycle messages that no policy can sensibly refuse (see README "Spec feedback", v2 #3). */
export const LIFECYCLE_METHODS = new Set(["initialize", "ping"]);
export const isLifecycle = (method: string) => LIFECYCLE_METHODS.has(method) || method.startsWith("notifications/");
