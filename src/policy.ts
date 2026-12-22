// The /.well-known/agent-policy.json document (SPEC.md, top of file).
// Shape is copied from the spec verbatim; only the origin changes so the demo can run on localhost.

export type Effect = "read" | "write" | "spend";
export type PrincipalRule = "none" | "optional" | "required";

export interface ActionRule {
  effect: Effect;
  principal?: PrincipalRule;
  limit?: { amount: number; currency: string; per: "transaction" | "day" };
  confirm?: "none" | "principal";
}

export interface AgentPolicy {
  spec: "agent-policy/0.2";
  site: { name: string; origin: string };
  connect: { mcp: string };
  identity: {
    agent: { accept: string[] };
    principal: { accept: string[]; authorize: string; binding: "agent-key" };
  };
  actions: Record<string, ActionRule>;
  defaults: { anonymous_agents: "read-only" | "none"; rate: string };
  media: { index: string };
  revoke: { endpoint: string };
  terms: string;
}

/**
 * @param origin  the site's origin (e.g. http://localhost:4000)
 * @param authorize the authorization server's authorize URL. The spec example puts it on the site's own
 *                  origin; the demo runs the fake AS as a separate server, which the spec allows.
 */
export function buildPolicy(origin: string, authorize: string): AgentPolicy {
  return {
    spec: "agent-policy/0.2",
    site: { name: "Example Air", origin },

    connect: { mcp: `${origin}/mcp` },

    identity: {
      agent: { accept: ["web-bot-auth", "mcp-cimd"] },
      principal: { accept: ["oauth-actor-token", "ap2-mandate"], authorize, binding: "agent-key" },
    },

    actions: {
      search_flights: { effect: "read" },
      book_flight: {
        effect: "spend",
        principal: "required",
        limit: { amount: 2000, currency: "USD", per: "transaction" },
        confirm: "principal",
      },
      cancel_booking: { effect: "write", principal: "required" },
    },

    defaults: { anonymous_agents: "read-only", rate: "60/min" },

    media: { index: `${origin}/.well-known/media-index.json` },

    revoke: { endpoint: `${origin}/agent-policy/revoke` },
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
