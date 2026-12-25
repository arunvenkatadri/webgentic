// agents.txt compatibility (SPEC §12). agents.txt (https://github.com/kaylacar/agents-txt, v1.0) is a
// robots.txt-style list of what agents can do on a site, at /.well-known/agents.txt and agents.json. Its
// identity is a self-declared User-Agent and its limits are advisory. It has no delegation, confirmation,
// events or spending limits: those stay in agent-policy.json, which is the file the gateway enforces.
//
// - `buildAgentsJson` / `renderAgentsTxt`: the site generates both files from its own policy and its MCP
//   server's tools/list, so they say the same thing as agent-policy.json and never need writing by hand.
//   The pointer to agent-policy.json is the top-level `Agent-Policy:` line, which a stock agents.txt
//   parser keeps as `metadata["Agent-Policy"]` in agents.json.
// - `parseAgentsTxt`: enough of the text format to read what the site wrote (and what a stock tool writes).
// - `reconcile`: what an agent should believe when the two files disagree. agent-policy.json wins on every
//   field; for rate limits the stricter of the two applies.
import type { AgentPolicy } from "./policy.ts";
import { parseRate } from "./policy.ts";

export type AgentsTxtWindow = "second" | "minute" | "hour" | "day";
export interface AgentsTxtRate {
  requests: number;
  window: AgentsTxtWindow;
}
export interface AgentsTxtParam {
  name: string;
  in: "query" | "path" | "header" | "body";
  type: "string" | "integer" | "number" | "boolean";
  required?: boolean;
  description?: string;
}
export interface AgentsTxtCapability {
  id: string;
  description: string;
  endpoint: string;
  method?: string;
  protocol: "REST" | "MCP" | "A2A" | "GraphQL" | "WebSocket";
  auth?: { type: "none" | "api-key" | "bearer-token" | "oauth2" | "hmac"; tokenEndpoint?: string; docsUrl?: string };
  rateLimit?: AgentsTxtRate;
  openapi?: string;
  parameters?: AgentsTxtParam[];
  scopes?: string[];
}
/** agents.json (agents.txt SPEC §4), the fields this demo uses. */
export interface AgentsJson {
  specVersion: string;
  site: { name: string; url: string; description?: string };
  capabilities: AgentsTxtCapability[];
  access: { allow: string[]; disallow: string[] };
  agents: Record<string, { rateLimit?: AgentsTxtRate; capabilities?: string[] }>;
  /** Unrecognised top-level lines of the text form; `Agent-Policy` is the pointer to agent-policy.json (SPEC §12). */
  metadata?: Record<string, string>;
}

/** An MCP tool as tools/list returns it. */
export interface ToolInfo {
  name: string;
  description?: string;
  inputSchema: { properties?: Record<string, { type?: string; description?: string }>; required?: string[] };
}

export const AGENTS_TXT_PATH = "/.well-known/agents.txt";
export const AGENTS_JSON_PATH = "/.well-known/agents.json";
export const POLICY_PATH = "/.well-known/agent-policy.json";
/** SPEC §12: the top-level line (and `metadata` key) that points to agent-policy.json. */
export const POINTER = "Agent-Policy";
/**
 * SPEC §12.2 (v8): the top-level line that says requests must be signed. agents.txt has no `Auth` value for
 * HTTP message signatures, and a stock parser keeps an unknown top-level line as metadata, so this is how a
 * stock file says it: `Agent-Policy-Signature: web-bot-auth; required=all` (every capability) or
 * `required=auth` (only capabilities with an `Auth` line, i.e. requests that carry the person's token).
 */
export const SIGNATURE_LINE = "Agent-Policy-Signature";

/** SPEC §12.2 (v8): what an agents.txt says about signing: the scheme, and which capabilities need it. */
export function signatureRequirement(doc: AgentsJson): { scheme: string; required: "all" | "auth" } | undefined {
  const v = doc.metadata?.[SIGNATURE_LINE];
  const m = v ? /^\s*([a-z0-9-]+)\s*;\s*required=(all|auth)\s*$/.exec(v) : null;
  return m ? { scheme: m[1], required: m[2] as "all" | "auth" } : undefined;
}

/** SPEC §12.2 (v8): does this capability need a signed request, by the file's own signature line? */
export const needsSignature = (doc: AgentsJson, c: AgentsTxtCapability) => {
  const r = signatureRequirement(doc);
  return !!r && (r.required === "all" || (!!c.auth && c.auth.type !== "none"));
};

/** SPEC §12: an action's capability id: agents.txt ids are lowercase letters, digits and hyphens, so `_` is written `-`. */
export const capabilityId = (action: string) => action.replace(/_/g, "-");

const WINDOWS: Record<string, AgentsTxtWindow> = { sec: "second", min: "minute", hour: "hour", day: "day" };
const UNIT: Record<AgentsTxtWindow, string> = { second: "sec", minute: "min", hour: "hour", day: "day" };
/** `30/min` (Agent Policy §1) as an agents.txt rate (`30/minute`). */
export function toAgentsTxtRate(rate: string): AgentsTxtRate {
  const [n, u] = rate.split("/");
  parseRate(rate); // validates
  return { requests: Number(n), window: WINDOWS[u] };
}
export const fromAgentsTxtRate = (r: AgentsTxtRate) => `${r.requests}/${UNIT[r.window]}`;
/** Requests per millisecond: lower is stricter. */
const perMs = (r: AgentsTxtRate) => r.requests / parseRate(fromAgentsTxtRate(r)).windowMs;

const PARAM_TYPES = new Set(["string", "integer", "number", "boolean"]);
/** SPEC §12: `Param` lines come from the MCP tool's input schema; MCP arguments travel in the request body. */
export function paramsFromSchema(schema: ToolInfo["inputSchema"]): AgentsTxtParam[] {
  return Object.entries(schema.properties ?? {}).map(([name, p]) => ({
    name,
    in: "body",
    type: (PARAM_TYPES.has(String(p.type)) ? p.type : "string") as AgentsTxtParam["type"],
    ...((schema.required ?? []).includes(name) ? { required: true } : {}),
    ...(p.description ? { description: p.description } : {}),
  }));
}

/**
 * SPEC §12: agents.json generated from the policy and the MCP server's tools. One capability per action:
 * `Endpoint` = `connect.mcp`, `Protocol: MCP`, `Method: POST` (streamable HTTP), `Param` from the tool's
 * input schema. Actions that need a person say `Auth: oauth2`, with the first authorization server's
 * token endpoint; agents.txt has no `Auth` value for a signed request, so the top-level
 * `Agent-Policy-Signature` line says it (v8), and every capability's `Auth-Docs` is the agent-policy.json
 * URL. Two actions that map to one capability id are refused. `Agent: *` carries `defaults.rate.anonymous`: an agent known only by its
 * User-Agent is, at best, a signed agent with no person.
 */
export function buildAgentsJson(policy: AgentPolicy, tools: ToolInfo[], opts: { tokenEndpoint: string }): AgentsJson {
  const policyUrl = new URL(POLICY_PATH, policy.site.origin).href;
  // SPEC §12.2 (v8): two action names that map to one capability id can't both be described.
  const seen = new Map<string, string>();
  for (const a of Object.keys(policy.actions)) {
    const id = capabilityId(a);
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`action ${a} has no agents.txt capability id (lowercase letters, digits, - and _ only)`);
    if (seen.has(id)) throw new Error(`actions ${seen.get(id)} and ${a} both map to agents.txt capability ${id}`);
    seen.set(id, a);
  }
  return {
    specVersion: "1.0",
    site: { name: policy.site.name, url: policy.site.origin, description: `${policy.site.name}: flights, bookings and upgrades. What agents may do here, and how they prove who they act for, is in ${POINTER}.` },
    capabilities: Object.entries(policy.actions).map(([action, rule]) => {
      const tool = tools.find((t) => t.name === action);
      return {
        id: capabilityId(action),
        description: tool?.description ?? action,
        endpoint: policy.connect.mcp,
        method: "POST",
        protocol: "MCP",
        auth: rule.principal === "required" ? { type: "oauth2", tokenEndpoint: opts.tokenEndpoint, docsUrl: policyUrl } : { type: "none", docsUrl: policyUrl },
        parameters: tool ? paramsFromSchema(tool.inputSchema) : [],
      } satisfies AgentsTxtCapability;
    }),
    access: { allow: [], disallow: [] },
    agents: { "*": { rateLimit: toAgentsTxtRate(policy.defaults.rate.anonymous) } },
    metadata: {
      "Agents-JSON": new URL(AGENTS_JSON_PATH, policy.site.origin).href,
      [POINTER]: policyUrl,
      // SPEC §12.2 (v8): `defaults.unsigned: deny` means every request is signed; `read-only`, only those with a token.
      [SIGNATURE_LINE]: `web-bot-auth; required=${policy.defaults.unsigned === "deny" ? "all" : "auth"}`,
    },
  };
}

/** The text form (agents.txt SPEC §3) of an agents.json document. */
export function renderAgentsTxt(doc: AgentsJson): string {
  const lines = ["# agents.txt (generated from agent-policy.json; that file is the one that is enforced)", `Spec-Version: ${doc.specVersion}`, ""];
  lines.push(`Site-Name: ${doc.site.name}`, `Site-URL: ${doc.site.url}`);
  if (doc.site.description) lines.push(`Site-Description: ${doc.site.description}`);
  for (const [k, v] of Object.entries(doc.metadata ?? {})) lines.push(`${k}: ${v}`);
  for (const c of doc.capabilities) {
    lines.push("", `Capability: ${c.id}`, `  Endpoint: ${c.endpoint}`);
    if (c.method) lines.push(`  Method: ${c.method}`);
    lines.push(`  Protocol: ${c.protocol}`);
    if (c.auth) {
      if (c.auth.type !== "none") lines.push(`  Auth: ${c.auth.type}`);
      if (c.auth.tokenEndpoint) lines.push(`  Auth-Endpoint: ${c.auth.tokenEndpoint}`);
      if (c.auth.docsUrl) lines.push(`  Auth-Docs: ${c.auth.docsUrl}`);
    }
    if (c.rateLimit) lines.push(`  Rate-Limit: ${c.rateLimit.requests}/${c.rateLimit.window}`);
    if (c.description) lines.push(`  Description: ${c.description}`);
    if (c.openapi) lines.push(`  OpenAPI: ${c.openapi}`);
    if (c.scopes?.length) lines.push(`  Scopes: ${c.scopes.join(",")}`);
    for (const p of c.parameters ?? []) lines.push(`  Param: ${p.name} (${p.in}, ${p.type}${p.required ? ", required" : ""})${p.description ? ` - ${p.description}` : ""}`);
  }
  for (const [name, a] of Object.entries(doc.agents)) {
    lines.push("", `Agent: ${name}`);
    if (a.rateLimit) lines.push(`  Rate-Limit: ${a.rateLimit.requests}/${a.rateLimit.window}`);
    if (a.capabilities) lines.push(`  Capabilities: ${a.capabilities.join(", ")}`);
  }
  return lines.join("\n") + "\n";
}

const parseTxtRate = (v: string): AgentsTxtRate => {
  const m = /^(\d+)\/(second|minute|hour|day)$/.exec(v.trim());
  if (!m) throw new Error(`bad agents.txt Rate-Limit ${v}`);
  return { requests: Number(m[1]), window: m[2] as AgentsTxtWindow };
};

/** Parse the agents.txt text format (SPEC §3 of agents.txt): header, site, metadata, Capability and Agent blocks. */
export function parseAgentsTxt(text: string): AgentsJson {
  const doc: AgentsJson = { specVersion: "", site: { name: "", url: "" }, capabilities: [], access: { allow: [], disallow: [] }, agents: {}, metadata: {} };
  let cap: AgentsTxtCapability | undefined;
  let agent: AgentsJson["agents"][string] | undefined;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const indented = /^(\s{2,}|\t)/.test(raw);
    const i = raw.indexOf(":");
    if (i < 0) continue;
    const key = raw.slice(0, i).trim().toLowerCase();
    const value = raw.slice(i + 1).trim();
    if (indented && cap) {
      if (key === "endpoint") cap.endpoint = value;
      else if (key === "method") cap.method = value.toUpperCase();
      else if (key === "protocol") cap.protocol = value as AgentsTxtCapability["protocol"];
      else if (key === "auth") cap.auth = { ...cap.auth, type: value as NonNullable<AgentsTxtCapability["auth"]>["type"] };
      else if (key === "auth-endpoint") cap.auth = { type: cap.auth?.type ?? "none", ...cap.auth, tokenEndpoint: value };
      else if (key === "auth-docs") cap.auth = { type: cap.auth?.type ?? "none", ...cap.auth, docsUrl: value };
      else if (key === "rate-limit") cap.rateLimit = parseTxtRate(value);
      else if (key === "description") cap.description = value;
      else if (key === "openapi") cap.openapi = value;
      else if (key === "scopes") cap.scopes = value.split(",").map((s) => s.trim());
      else if (key === "param") {
        const m = /^(\S+)\s+\((\w+),\s*(\w+)(,\s*required)?\)(?:\s+-\s+(.*))?$/.exec(value);
        if (!m) throw new Error(`bad agents.txt Param ${value}`);
        (cap.parameters ??= []).push({ name: m[1], in: m[2] as AgentsTxtParam["in"], type: m[3] as AgentsTxtParam["type"], ...(m[4] ? { required: true } : {}), ...(m[5] ? { description: m[5] } : {}) });
      }
      continue;
    }
    if (indented && agent) {
      if (key === "rate-limit") agent.rateLimit = parseTxtRate(value);
      else if (key === "capabilities") agent.capabilities = value.split(",").map((s) => s.trim());
      continue;
    }
    cap = undefined;
    agent = undefined;
    if (key === "spec-version") doc.specVersion = value;
    else if (key === "site-name") doc.site.name = value;
    else if (key === "site-url") doc.site.url = value;
    else if (key === "site-description") doc.site.description = value;
    else if (key === "allow") doc.access.allow.push(value);
    else if (key === "disallow") doc.access.disallow.push(value);
    else if (key === "capability") {
      cap = { id: value, description: "", endpoint: "", method: "GET", protocol: "REST", auth: { type: "none" } };
      doc.capabilities.push(cap);
    } else if (key === "agent") agent = doc.agents[value] = {};
    else doc.metadata![raw.slice(0, i).trim()] = value; // keys keep their case in metadata, like a stock parser
  }
  for (const c of doc.capabilities) if (c.auth && !c.auth.tokenEndpoint && !c.auth.docsUrl && c.auth.type === "none") c.auth = { type: "none" };
  return doc;
}

/**
 * SPEC §12: the pointer an agent may follow. It must be on the same origin as the agents.txt that names it
 * (agents.txt section 8.5: a file speaks only for its own domain); anything else is ignored.
 */
export function policyPointer(doc: AgentsJson, agentsTxtUrl: string): string | undefined {
  const p = doc.metadata?.[POINTER];
  if (!p) return undefined;
  try {
    return new URL(p).origin === new URL(agentsTxtUrl).origin ? new URL(p).href : undefined;
  } catch {
    return undefined;
  }
}

/** What an agent should believe about one action when both files describe it (SPEC §12). */
export interface Reconciled {
  action: string;
  endpoint: string;
  protocol: "MCP";
  method: "POST";
  parameters: AgentsTxtParam[];
  /** For an agent with no person: the stricter of `defaults.rate.anonymous` and any agents.txt rate that covers it. */
  anonymousRate: string;
}

/**
 * SPEC §12: agent-policy.json wins on every field it has (endpoint, protocol, method, parameters, auth and
 * everything agents.txt lacks); for rate limits the stricter applies. Capabilities that name no action in
 * the policy are not callable (the gateway refuses them: `unknown_action`); actions missing from agents.txt
 * are governed by the policy alone. Returns what to use, and each disagreement found.
 */
export function reconcile(policy: AgentPolicy, tools: ToolInfo[], doc: AgentsJson): { actions: Reconciled[]; conflicts: string[] } {
  const conflicts: string[] = [];
  const byId = new Map(doc.capabilities.map((c) => [c.id, c]));
  const ids = new Map(Object.keys(policy.actions).map((a) => [capabilityId(a), a]));
  for (const c of doc.capabilities) if (!ids.has(c.id)) conflicts.push(`${c.id}: in agents.txt but not in agent-policy.json; not callable (unknown_action)`);
  const star = doc.agents["*"]?.rateLimit;
  const actions = Object.keys(policy.actions).map((action) => {
    const tool = tools.find((t) => t.name === action);
    const ours = { endpoint: policy.connect.mcp, protocol: "MCP" as const, method: "POST" as const, parameters: tool ? paramsFromSchema(tool.inputSchema) : [] };
    const c = byId.get(capabilityId(action));
    if (!c) conflicts.push(`${capabilityId(action)}: missing from agents.txt; agent-policy.json governs`);
    else {
      if (c.endpoint !== ours.endpoint) conflicts.push(`${c.id}: Endpoint ${c.endpoint} ≠ ${ours.endpoint}; agent-policy.json wins`);
      if (c.protocol !== ours.protocol) conflicts.push(`${c.id}: Protocol ${c.protocol} ≠ MCP; agent-policy.json wins`);
      if ((c.method ?? "GET") !== ours.method) conflicts.push(`${c.id}: Method ${c.method ?? "GET"} ≠ POST; agent-policy.json wins`);
      const key = (ps: AgentsTxtParam[] = []) => JSON.stringify(ps.map((p) => [p.name, p.in, p.type, !!p.required]).sort());
      if (key(c.parameters) !== key(ours.parameters)) conflicts.push(`${c.id}: Param lines differ from the MCP tool's input schema; agent-policy.json (and MCP) win`);
    }
    // Rates: the stricter applies.
    let rate = toAgentsTxtRate(policy.defaults.rate.anonymous);
    for (const r of [star, c?.rateLimit]) {
      if (!r) continue;
      if (perMs(r) < perMs(rate)) {
        conflicts.push(`${capabilityId(action)}: Rate-Limit ${r.requests}/${r.window} is stricter than defaults.rate.anonymous (${policy.defaults.rate.anonymous}); the stricter applies`);
        rate = r;
      } else if (perMs(r) > perMs(rate)) conflicts.push(`${capabilityId(action)}: Rate-Limit ${r.requests}/${r.window} is looser than defaults.rate.anonymous (${policy.defaults.rate.anonymous}); the stricter applies`);
    }
    return { action, ...ours, anonymousRate: fromAgentsTxtRate(rate) };
  });
  return { actions, conflicts: [...new Set(conflicts)] };
}
