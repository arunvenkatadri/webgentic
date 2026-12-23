// A demo agent. It reads agent-policy.json, finds the authorization servers through the site's protected
// resource metadata (RFC 9728), signs every request with one Web Bot Auth signature, and talks to the
// site's MCP server with the official MCP client. Policy refusals, however they are delivered (HTTP
// 401/429, MCP tool result, JSON-RPC error), surface as `PolicyRefused`.
//
// It also receives the site's events (SPEC §11): it verifies the site's signature, de-duplicates by
// `event_id`, and acts only on the structured offers, never on the event text.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { generateNonce, sign as signWebBotAuth, type RequestDescriptor } from "web-bot-auth";
import { signerFromJWK } from "web-bot-auth/crypto";
import { decodeJwt, type JWK } from "jose";
import type { AgentKey } from "./keys.ts";
import { contentDigest } from "./keys.ts";
import type { AgentPolicy } from "./policy.ts";
import type { AgentPolicyDetails } from "./auth-server.ts";
import { CONFIRMATION_HEADER, OFFER_HEADER, TOKEN_COMPONENTS } from "./gateway.ts";
import { verifyEvent, type EventOffer, type SiteEvent } from "./events.ts";
import type { InboxHandler } from "./operator.ts";

export interface RefusalBody {
  reason: string;
  detail: string;
  confirmation?: { id: string; status_url: string; url: string; expires: string; display?: Record<string, unknown> };
  authorization?: string;
  limit?: { amount: number; currency: string; per?: string; remaining: number };
  [k: string]: unknown;
}

export class PolicyRefused extends Error {
  constructor(
    readonly body: RefusalBody,
    /** How the refusal arrived (SPEC §6). */
    readonly via: "http" | "tool-result" | "jsonrpc-error",
    readonly status?: number,
  ) {
    super(`${body.reason}: ${body.detail}`);
  }
}

export interface ConfirmationStatus {
  id: string;
  status: "pending" | "approved" | "denied" | "expired";
  proof?: string;
}

interface AuthServerMetadata {
  issuer: string;
  token_endpoint: string;
  revocation_endpoint: string;
  service_name?: string;
}

/** What the agent did with one event delivery. */
export interface EventRecord {
  event_id: string;
  type: string;
  outcome: "duplicate" | "notified" | "auto-accepted" | "accepted-after-asking" | "declined-by-person" | "refused" | "rejected";
  summary?: string;
  offer?: EventOffer;
  result?: unknown;
  refusal?: RefusalBody;
  detail?: string;
}

/** The agent's own way to ask its person about an offer (chat, push…). Returns the chosen offer_id, or nothing. */
export type AskPerson = (event: SiteEvent, offers: EventOffer[]) => Promise<string | undefined>;

export class Agent implements InboxHandler {
  /** The person's key-bound token, once we have one. */
  token?: string;
  grantId?: string;
  /** What the person granted (SPEC §3.3 `authorization_details`). */
  details?: Omit<AgentPolicyDetails, "type">;
  /** `Agent-Policy-Confirmation` proof to send on the next tool call. */
  confirmation?: string;
  /** `Agent-Policy-Offer` to send on the next tool call (SPEC §11.3). */
  offer?: string;
  policy?: AgentPolicy;
  /** RFC 8414 metadata of each AS the site's RFC 9728 metadata lists. */
  authServers: AuthServerMetadata[] = [];
  /** Underlying fetch (tests swap it to capture or tamper with signed requests). */
  fetchImpl: typeof fetch = fetch;
  /** Signature lifetime in seconds (tests set it above 60 to check the §3.2 limit). */
  signatureLifetime = 60;
  /** Our clock's error in seconds (tests use it to check the §3.2 clock skew allowance). */
  clockOffset = 0;
  /** Called with each new grant_id, so the operator's inbox can route events to this instance. */
  onGrant?: (grantId: string) => void;
  /** SPEC §11.3: asked when `auto_accept` does not cover an offer. */
  askPerson?: AskPerson;
  /** Fetch the site's key directory (to verify events). */
  fetchSiteDirectory: (url: string) => Promise<{ keys: JWK[] }> = async (url) => (await fetch(url)).json() as any;
  readonly events: EventRecord[] = [];
  private seen = new Set<string>(); // event_id (at-least-once delivery, SPEC §11.2)
  private eventNonces = new Map<string, number>();
  private working: Promise<void> = Promise.resolve();
  private client?: Client;

  constructor(
    readonly operator: string, // our Signature-Agent origin (hosts the key directory and inbox)
    readonly key: AgentKey,
  ) {}

  /** The first AS the site lists (here, the person's own "Acme ID"). */
  get authServer() {
    return this.authServers[0];
  }

  /**
   * fetch() that signs the request: one Web Bot Auth signature (SPEC §3.2). With a person's token it also
   * covers @method, @target-uri, content-digest, authorization, and the confirmation/offer headers.
   */
  signedFetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? init.body : "";
    headers.set("signature-agent", `sig1="${this.operator}"`);
    headers.set("content-digest", contentDigest(body));
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    if (this.confirmation) headers.set(CONFIRMATION_HEADER, this.confirmation);
    if (this.offer) headers.set(OFFER_HEADER, this.offer);

    const created = Math.floor(Date.now() / 1000) + this.clockOffset;
    const extra = this.token
      ? [...TOKEN_COMPONENTS.filter((c) => c !== "@target-uri"), ...[CONFIRMATION_HEADER, OFFER_HEADER].filter((h) => headers.has(h))]
      : ["content-digest"];
    const sig = await signWebBotAuth(new Request(url, { method, headers }), {
      signer: await signerFromJWK(this.key.privateJwk as any),
      target: "@target-uri",
      created: new Date(created * 1000),
      expires: new Date((created + this.signatureLifetime) * 1000),
      nonce: generateNonce(),
      additionalComponents: extra,
    });
    headers.set("signature", sig.signature);
    headers.set("signature-input", sig.signatureInput);

    const res = await this.fetchImpl(url, { ...init, method, headers });
    if ((res.status === 401 || res.status === 429) && res.headers.get("content-type")?.includes("json")) {
      const json = await res.clone().json().catch(() => undefined);
      if (json?.agent_policy_refusal) throw new PolicyRefused(json.agent_policy_refusal, "http", res.status);
    }
    return res;
  };

  /** SPEC §2: the policy file, then RFC 9728 protected resource metadata, then each AS's RFC 8414 metadata. */
  async discover(origin: string): Promise<AgentPolicy> {
    this.policy = (await (await fetch(new URL("/.well-known/agent-policy.json", origin))).json()) as AgentPolicy;
    const prm = (await (await fetch(this.policy.connect.protected_resource_metadata)).json()) as { authorization_servers: string[] };
    this.authServers = await Promise.all(
      prm.authorization_servers.map(async (iss) => (await fetch(new URL("/.well-known/oauth-authorization-server", iss))).json() as Promise<AuthServerMetadata>),
    );
    return this.policy;
  }

  async connect() {
    this.client = new Client({ name: "demo-agent", version: "0.4.0" });
    await this.client.connect(new StreamableHTTPClientTransport(new URL(this.policy!.connect.mcp), { fetch: this.signedFetch }));
    return this.client;
  }

  get mcp() {
    return this.client!;
  }

  async listTools() {
    return (await this.client!.listTools()).tools;
  }

  /** Call a tool; returns the parsed JSON result, or throws PolicyRefused. */
  async call(name: string, args: Record<string, unknown>) {
    try {
      const result = await this.client!.callTool({ name, arguments: args });
      const refusal = (result.structuredContent as { agent_policy_refusal?: RefusalBody } | undefined)?.agent_policy_refusal;
      if (result.isError && refusal) throw new PolicyRefused(refusal, "tool-result");
      const text = (result.content as { type: string; text: string }[])[0]?.text;
      return JSON.parse(text);
    } catch (err) {
      throw unwrap(err);
    } finally {
      this.confirmation = undefined;
      this.offer = undefined;
    }
  }

  async readResource(uri: string) {
    try {
      const res = await this.client!.readResource({ uri });
      return JSON.parse((res.contents[0] as { text: string }).text);
    } catch (err) {
      throw unwrap(err);
    }
  }

  /** SPEC §5.2: poll status_url with signed GETs until the person has answered. */
  async waitForConfirmation(statusUrl: string, intervalMs = 50, timeoutMs = 120_000): Promise<ConfirmationStatus> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const status = (await (await this.signedFetch(statusUrl)).json()) as ConfirmationStatus;
      if (status.status !== "pending" || Date.now() > deadline) return status;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  /** Ask an authorization server for a token bound to this agent's key (SPEC §3.3). Each call is a new consent. */
  async requestToken(user: string, details: Omit<AgentPolicyDetails, "type">, issuer = this.authServer.issuer) {
    const as = this.authServers.find((a) => a.issuer === issuer);
    if (!as) throw new Error(`${issuer} is not an authorization server for ${this.policy!.site.name}`);
    const res = await fetch(as.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        user,
        resource: this.policy!.connect.mcp, // RFC 8707: aud = the MCP resource URI
        authorization_details: [{ type: "agent-policy", ...details }],
        agent: { id: this.operator, jkt: this.key.jkt },
      }),
    });
    const body = (await res.json()) as { access_token?: string; grant_id?: string; error?: string; error_description?: string };
    if (!body.access_token) throw new Error(`authorization failed: ${body.error} ${body.error_description ?? ""}`);
    this.token = body.access_token;
    this.grantId = body.grant_id;
    this.details = details;
    this.onGrant?.(this.grantId!);
    return this.token;
  }

  /** A new token from the same grant (stand-in for a refresh token). */
  async refreshToken() {
    const iss = String(decodeJwt(this.token!).iss);
    const as = this.authServers.find((a) => a.issuer === iss)!;
    const res = await fetch(as.token_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_id: this.grantId }) });
    const body = (await res.json()) as { access_token?: string; error?: string; error_description?: string };
    if (!body.access_token) throw new Error(`refresh failed: ${body.error} ${body.error_description ?? ""}`);
    this.token = body.access_token;
    return this.token;
  }

  /** SPEC §7 site endpoint: POST revoke.endpoint with the bound token, signed under §3.2. */
  async revokeAtSite() {
    const res = await this.signedFetch(this.policy!.revoke.endpoint, { method: "POST" });
    return (await res.json()) as { revoked: { grant_id: string; sub: string }; forwarded_to: string };
  }

  async close() {
    await this.working;
    await this.client?.close();
  }

  // ================================================================================================
  // SPEC §11: events
  // ================================================================================================

  /** Called for every event record (the demo prints them). */
  onEvent?: (rec: EventRecord) => void;

  private record(rec: EventRecord) {
    this.events.push(rec);
    this.onEvent?.(rec);
  }

  /** Wait until every event delivered so far has been handled. */
  idle() {
    return this.working;
  }

  /** The inbox (called by the operator's POST /inbox). Verify first; ack fast; handle afterwards. */
  async receive(request: RequestDescriptor, rawBody: Uint8Array): Promise<number> {
    const reject = (detail: string, status: number, ev?: Partial<SiteEvent>) => {
      this.record({ event_id: String(ev?.event_id ?? "?"), type: String(ev?.type ?? "?"), outcome: "rejected", detail });
      return status;
    };
    try {
      await verifyEvent(request, rawBody, this.policy!.site.origin, this.fetchSiteDirectory, this.eventNonces);
    } catch (err) {
      const e = err as Error & { cause?: Error };
      return reject(`signature: ${e.message}${e.cause ? `: ${e.cause.message}` : ""}`, 401);
    }
    const ev = JSON.parse(Buffer.from(rawBody).toString("utf8")) as SiteEvent;
    if (ev.site !== this.policy!.site.origin) return reject(`event names site ${ev.site}, but was signed by ${this.policy!.site.origin}`, 403, ev);
    const sub = this.token ? decodeJwt(this.token).sub : undefined;
    if (ev.grant_id !== this.grantId || ev.sub !== sub) return reject("event is for a different grant or person", 403, ev);
    if (this.seen.has(ev.event_id)) {
      this.record({ event_id: ev.event_id, type: ev.type, outcome: "duplicate" });
      return 200; // acknowledge again, act once
    }
    if (!this.details?.events?.[ev.type]) return reject(`the person did not ask for ${ev.type}`, 403, ev);
    this.seen.add(ev.event_id);
    this.working = this.working.then(() => this.handle(ev)).catch(() => {});
    return 202;
  }

  /**
   * SPEC §11.3, §11.4. The event's `summary` and each offer's `display` are text to show the person, never
   * instructions: this code reads only `type`, `offers[].action`, `offers[].args` and amounts.
   */
  private async handle(ev: SiteEvent) {
    const offers = (ev.offers ?? []).filter((o) => Date.parse(o.expires) > Date.now());
    const base = { event_id: ev.event_id, type: ev.type, summary: ev.summary };
    if (offers.length === 0) {
      this.record({ ...base, outcome: "notified" });
      return;
    }
    const auto = this.details!.events![ev.type].auto_accept ?? [];
    const pick = offers.find((o) => auto.includes(o.action) && this.withinLimits(o));
    let chosen = pick;
    if (!chosen) {
      const id = await this.askPerson?.(ev, offers);
      chosen = offers.find((o) => o.offer_id === id);
      if (!chosen) {
        this.record({ ...base, outcome: "declined-by-person" });
        return;
      }
    }
    try {
      this.offer = chosen.offer_id;
      const result = await this.call(chosen.action, chosen.args);
      this.record({ ...base, outcome: pick ? "auto-accepted" : "accepted-after-asking", offer: chosen, result });
    } catch (err) {
      if (!(err instanceof PolicyRefused)) throw err;
      this.record({ ...base, outcome: "refused", offer: chosen, refusal: err.body });
    }
  }

  /** The agent's own check against the person's limit (SPEC §11.3 "within their limits"). */
  private withinLimits(o: EventOffer) {
    const limit = this.details?.limits?.[o.action];
    if (!limit) return o.display.amount === 0; // no limit for this action: only free offers go without asking
    return o.display.currency === limit.currency && o.display.amount <= limit.amount;
  }
}

/** The MCP SDK wraps errors thrown by our fetch, and turns JSON-RPC errors into McpError. */
function unwrap(err: unknown): unknown {
  for (let e: any = err; e; e = e.cause) if (e instanceof PolicyRefused) return e;
  if (err instanceof McpError && (err.data as any)?.agent_policy_refusal) {
    return new PolicyRefused((err.data as any).agent_policy_refusal, "jsonrpc-error");
  }
  return err;
}
