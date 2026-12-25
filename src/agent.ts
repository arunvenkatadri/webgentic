// A demo agent. It reads agent-policy.json, finds the authorization servers through the site's protected
// resource metadata (RFC 9728), signs every request with one Web Bot Auth signature, and talks to the
// site's MCP server with the official MCP client. Policy refusals, however they are delivered (HTTP
// 401/429, MCP tool result, JSON-RPC error), surface as `PolicyRefused`.
//
// It also receives the site's events (SPEC §11) at a private inbox it opens for each grant: it verifies the
// site's signature, de-duplicates by `event_id`, and acts only on the structured offers, never on the
// event text. By default every offer goes to the person, on the site's own confirmation card, where picking
// an offer is the approval (one touch); it accepts on its own only when the person's `auto_accept`
// conditions hold (and the gateway checks them again, against the person's rules as they are now).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { generateNonce, sign as signWebBotAuth, type RequestDescriptor } from "web-bot-auth";
import { signerFromJWK } from "web-bot-auth/crypto";
import { SignJWT, decodeJwt, importJWK, type JWK } from "jose";
import { randomUUID } from "node:crypto";
import type { AgentKey } from "./keys.ts";
import { contentDigest } from "./keys.ts";
import { autoAcceptFailures, type AgentPolicy, type AutoAcceptConditions } from "./policy.ts";
import type { AgentPolicyDetails } from "./auth-server.ts";
import { ACCEPT_HEADER, CONFIRMATION_HEADER, OFFER_HEADER, OPTIONAL_COMPONENTS, TOKEN_COMPONENTS } from "./gateway.ts";
import { verifyEvent, type EventOffer, type SiteEvent } from "./events.ts";
import { tokenClock } from "./clock.ts";
import type { InboxHandler, Inboxes } from "./operator.ts";
import { AGENTS_TXT_PATH, parseAgentsTxt, policyPointer, reconcile, signatureRequirement, type AgentsJson, type ToolInfo } from "./agents-txt.ts";

/** What the agent asks the AS for: like `authorization_details`, but the agent fills in each `inbox`. */
export interface GrantRequest {
  actions: string[];
  limits?: AgentPolicyDetails["limits"];
  events?: Record<string, { auto_accept?: Record<string, AutoAcceptConditions> }>;
}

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
  status: "pending" | "approved" | "denied" | "expired" | "cancelled";
  proof?: string;
  /** SPEC §5.2: for a card with choices, the offer the person picked. */
  offer_id?: string;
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
  outcome: "duplicate" | "notified" | "held" | "auto-accepted" | "accepted-after-asking" | "declined-by-person" | "refused" | "rejected";
  summary?: string;
  offer?: EventOffer;
  result?: unknown;
  refusal?: RefusalBody;
  detail?: string;
  /** SPEC §11.4: an automatic acceptance the gateway refused before the agent asked the person. */
  autoRefusal?: RefusalBody;
  /** The confirmation proof's jti, for a person-approved acceptance. */
  proofJti?: string;
}

/**
 * Told when the agent puts an event's offers to the person (SPEC §11.4), so it can say so in its chat.
 * `whyNotAuto` says, per offer_id, why the person's conditions did not cover it. Nothing is asked here:
 * the person picks on the site's card, and that pick is the approval.
 */
export type OnAsk = (event: SiteEvent, offers: EventOffer[], whyNotAuto: Record<string, string[]>, autoRefusal?: RefusalBody) => void;

export class Agent implements InboxHandler {
  /** The person's key-bound token, once we have one. */
  token?: string;
  /** SPEC §3.4: the key-bound refresh token (offline access), so the agent can act on events later. */
  refresh?: string;
  /** Called when the agent gets a new access token from its refresh token (the demo prints it). */
  onRefresh?: (why: string) => void;
  grantId?: string;
  /** What the person granted (SPEC §3.3 `authorization_details`). */
  details?: Omit<AgentPolicyDetails, "type">;
  /** `Agent-Policy-Confirmation` proof to send on the next tool call. */
  confirmation?: string;
  /** `Agent-Policy-Offer` to send on the next tool call (SPEC §11.4). */
  offer?: string;
  /** `Agent-Policy-Accept` to send on the next tool call (`auto`, SPEC §11.4). */
  accept?: string;
  /** The operator's inboxes (SPEC §11.1): the agent opens one per grant at consent time. */
  inboxes?: Inboxes;
  /** This grant's private inbox URL. */
  inbox?: string;
  /** Check the person's `auto_accept` conditions before trying (off: leave the check to the gateway). */
  localAutoCheck = true;
  policy?: AgentPolicy;
  /** RFC 8414 metadata of each AS the site's RFC 9728 metadata lists. */
  authServers: AuthServerMetadata[] = [];
  /** Underlying fetch (tests swap it to capture or tamper with signed requests). */
  fetchImpl: typeof fetch = fetch;
  /** Signature lifetime in seconds (tests set it above 60 to check the §3.2 limit). */
  signatureLifetime = 60;
  /** Our clock's error in seconds (tests use it to check the §3.2 clock skew allowance). */
  clockOffset = 0;
  /** SPEC §3.2: wait out a short `rate_limited` (a key directory fetched under a second ago) and send once more. */
  retryShortRateLimits = true;
  /** SPEC §11.4: told when the person's `auto_accept` conditions do not cover the offers (the default). */
  onAsk?: OnAsk;
  /** `ask` (default): put offers to the person on the site's card. `hold`: do nothing with them (tests accept by hand). */
  offerHandling: "ask" | "hold" = "ask";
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
  signedFetch = async (input: string | URL | Request, init: RequestInit = {}, retried = false): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? init.body : "";
    headers.set("signature-agent", `sig1="${this.operator}"`);
    headers.set("content-digest", contentDigest(body));
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    if (this.confirmation) headers.set(CONFIRMATION_HEADER, this.confirmation);
    if (this.offer) headers.set(OFFER_HEADER, this.offer);
    if (this.accept) headers.set(ACCEPT_HEADER, this.accept);

    const created = Math.floor(Date.now() / 1000) + this.clockOffset;
    const extra = this.token
      ? [...TOKEN_COMPONENTS.filter((c) => c !== "@target-uri"), ...OPTIONAL_COMPONENTS.filter((h) => headers.has(h))]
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
      const r = json?.agent_policy_refusal as RefusalBody | undefined;
      // SPEC §3.2: a new key the site's cached directory doesn't list yet waits at most a second for the
      // next fetch. Wait as told and send once more (a new signature and nonce).
      if (r?.reason === "rate_limited" && !retried && this.retryShortRateLimits && typeof r.retry_after === "number" && r.retry_after <= 2) {
        await new Promise((ok) => setTimeout(ok, (r.retry_after as number) * 1000));
        return this.signedFetch(input, init, true);
      }
      if (r) throw new PolicyRefused(r, "http", res.status);
    }
    return res;
  };

  /** SPEC §2: the policy file, then RFC 9728 protected resource metadata, then each AS's RFC 8414 metadata. */
  async discover(origin: string, policyUrl: string = new URL("/.well-known/agent-policy.json", origin).href): Promise<AgentPolicy> {
    this.policy = (await (await fetch(policyUrl)).json()) as AgentPolicy;
    const prm = (await (await fetch(this.policy.connect.protected_resource_metadata)).json()) as { authorization_servers: string[] };
    this.authServers = await Promise.all(
      prm.authorization_servers.map(async (iss) => (await fetch(new URL("/.well-known/oauth-authorization-server", iss))).json() as Promise<AuthServerMetadata>),
    );
    return this.policy;
  }

  /** The site's agents.txt, if the agent found the policy through it (SPEC §12). */
  agentsTxt?: AgentsJson;

  /**
   * SPEC §12: start from the site's agents.txt. Follow its `Agent-Policy` pointer (only on the same
   * origin), then discover as usual. From then on agent-policy.json is what counts.
   */
  async discoverFromAgentsTxt(origin: string) {
    const url = new URL(AGENTS_TXT_PATH, origin).href;
    const doc = parseAgentsTxt(await (await fetch(url)).text());
    const pointer = policyPointer(doc, url);
    if (!pointer) throw new Error(`${url} has no Agent-Policy pointer on its own origin`);
    this.agentsTxt = doc;
    await this.discover(origin, pointer);
    // SPEC §12.2 (v8): the file's own signature line, which a stock parser keeps as metadata.
    return { doc, pointer, policy: this.policy!, signature: signatureRequirement(doc) };
  }

  /** SPEC §12: compare agents.txt with agent-policy.json and the MCP tools: what to use, and what disagrees. */
  async reconcileAgentsTxt() {
    if (!this.agentsTxt) throw new Error("no agents.txt read");
    return reconcile(this.policy!, (await this.listTools()) as ToolInfo[], this.agentsTxt);
  }

  async connect() {
    this.client = new Client({ name: "demo-agent", version: "0.9.0" });
    await this.client.connect(new StreamableHTTPClientTransport(new URL(this.policy!.connect.mcp), { fetch: this.signedFetch }));
    return this.client;
  }

  get mcp() {
    return this.client!;
  }

  async listTools() {
    return (await this.client!.listTools()).tools;
  }

  /**
   * Call a tool; returns the parsed JSON result, or throws PolicyRefused. If the access token has expired
   * and the agent holds a refresh token, it refreshes once and retries the same call (SPEC §3.4).
   */
  async call(name: string, args: Record<string, unknown>) {
    const headers = { offer: this.offer, accept: this.accept, confirmation: this.confirmation };
    const once = async () => {
      const result = await this.client!.callTool({ name, arguments: args });
      const refusal = (result.structuredContent as { agent_policy_refusal?: RefusalBody } | undefined)?.agent_policy_refusal;
      if (result.isError && refusal) throw new PolicyRefused(refusal, "tool-result");
      const text = (result.content as { type: string; text: string }[])[0]?.text;
      return JSON.parse(text);
    };
    try {
      try {
        return await once();
      } catch (err) {
        const e = unwrap(err);
        if (!(e instanceof PolicyRefused) || e.body.reason !== "invalid_token" || !this.refresh || !this.token || !isExpired(this.token)) throw e;
        await this.refreshToken();
        this.onRefresh?.(`the access token had expired; refreshed with the key-bound refresh token, then retried ${name}`);
        Object.assign(this, headers);
        return await once();
      }
    } catch (err) {
      const e = unwrap(err);
      // SPEC §7 (v8): the site decided on the person's permissions as they are now, and they differ from this
      // token's copy: refresh, so the agent's own copy (and its next token) match. The call is not retried.
      if (e instanceof PolicyRefused && e.body.token_out_of_date === true && (e.body.reason === "action_not_allowed" || e.body.reason === "over_limit") && this.refresh) {
        await this.syncGrant().then(
          () => this.onRefresh?.(`the site checked ${e.body.reason === "over_limit" ? "her limit" : "what she allows"} as it is now (grant status), not this token's copy; refreshed the token, which carries the change`),
          () => {},
        );
      }
      throw e;
    } finally {
      this.confirmation = undefined;
      this.offer = undefined;
      this.accept = undefined;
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

  /**
   * SPEC §5.2: DELETE status_url: the agent no longer needs the confirmation (it releases the spend it held,
   * and any proof stops working). `withdrawn` (v8, §5.5): the card also left the person's app.
   */
  async cancelConfirmation(statusUrl: string) {
    const res = await this.signedFetch(statusUrl, { method: "DELETE" });
    return { status: res.status, body: (await res.json()) as { id?: string; status: string; error?: string; withdrawn?: boolean } };
  }

  /**
   * Ask an authorization server for a token bound to this agent's key (SPEC §3.3). Each call is a new
   * consent, so a new grant. If the person wants events, the agent first opens a private inbox for this
   * grant and puts its URL in every event type it asks for (SPEC §11.1); the previous grant's inbox closes.
   * The default AS is the first one the site lists, which SPEC §10 says is `members.issuer`.
   */
  async requestToken(user: string, request: GrantRequest, issuer = this.authServer.issuer) {
    const as = this.authServers.find((a) => a.issuer === issuer);
    if (!as) throw new Error(`${issuer} is not an authorization server for ${this.policy!.site.name}`);
    const wantsEvents = Object.keys(request.events ?? {}).length > 0;
    if (wantsEvents && !this.inboxes) throw new Error("this agent has no operator inboxes to receive events with");
    const inbox = wantsEvents ? this.inboxes!.open(this) : undefined;
    const details: Omit<AgentPolicyDetails, "type"> = {
      ...request,
      events: request.events && Object.fromEntries(Object.entries(request.events).map(([t, e]) => [t, { inbox: inbox!, ...e }])),
    };
    if (!details.events) delete details.events;
    const res = await fetch(as.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        user,
        resource: this.policy!.connect.mcp, // RFC 8707: aud = the MCP resource URI
        authorization_details: [{ type: "agent-policy", ...details }],
        agent: { id: this.operator, jkt: this.key.jkt },
        // SPEC §3.4: a key-bound refresh token, so the agent can act on an offer days later.
        offline_access: true,
      }),
    });
    const body = (await res.json()) as { access_token?: string; refresh_token?: string; grant_id?: string; error?: string; error_description?: string };
    if (!body.access_token) {
      if (inbox) this.inboxes!.close(inbox);
      throw new Error(`authorization failed: ${body.error} ${body.error_description ?? ""}`);
    }
    this.closeInbox();
    this.token = body.access_token;
    this.refresh = body.refresh_token;
    this.grantId = body.grant_id;
    this.details = details;
    this.inbox = inbox;
    return this.token;
  }

  /** SPEC §11.1: close this grant's inbox. The site then gets 410 Gone and stops sending. */
  closeInbox() {
    if (this.inbox) this.inboxes?.close(this.inbox);
    this.inbox = undefined;
  }

  /** The person disconnects this site: revoke the grant at the site (SPEC §7), and close its inbox (§11.1). */
  async disconnect() {
    const out = await this.revokeAtSite();
    this.closeInbox();
    return out;
  }

  /**
   * SPEC §3.4: a new access token from the same grant. The refresh token is bound to the agent key, so the
   * request carries a DPoP proof (RFC 9449) signed by that key.
   */
  async refreshToken(opts: { proofKey?: AgentKey } = {}) {
    if (!this.refresh) throw new Error("refresh failed: no refresh token (the agent did not ask for offline access)");
    const iss = String(decodeJwt(this.token!).iss);
    const as = this.authServers.find((a) => a.issuer === iss)!;
    const res = await fetch(as.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", dpop: await this.dpopProof(as.token_endpoint, opts.proofKey ?? this.key) },
      body: JSON.stringify({ grant_type: "refresh_token", refresh_token: this.refresh }),
    });
    const body = (await res.json()) as { access_token?: string; refresh_token?: string; error?: string; error_description?: string };
    if (!body.access_token) throw new Error(`refresh failed: ${body.error} ${body.error_description ?? ""}`);
    this.token = body.access_token;
    if (body.refresh_token) this.refresh = body.refresh_token; // SPEC §3.4: the AS may rotate it
    return this.token;
  }

  /**
   * The person changed their rules at the AS (SPEC §7): get a new token from the grant and keep its
   * `authorization_details` as this agent's copy, so its own checks match what the site checks.
   */
  async syncGrant() {
    const token = await this.refreshToken();
    const d = ((decodeJwt(token).authorization_details as AgentPolicyDetails[] | undefined) ?? []).find((x) => x.type === "agent-policy");
    if (d) {
      const { type: _t, ...rest } = d;
      this.details = rest;
    }
    return this.details;
  }

  /** RFC 9449 DPoP proof for POST `url`, signed by `key`, with the public key in the header. */
  async dpopProof(url: string, key: AgentKey = this.key) {
    const { kid: _k, alg: _a, ...jwk } = key.publicJwk;
    return new SignJWT({ htm: "POST", htu: url })
      .setProtectedHeader({ alg: "EdDSA", typ: "dpop+jwt", jwk })
      .setIssuedAt()
      .setJti(randomUUID())
      .sign(await importJWK(key.privateJwk, "EdDSA"));
  }

  /**
   * SPEC §7 key compromise: the key revokes itself at this site. POST revoke.endpoint with no token and
   * `{ "key": "<keyid>" }`, signed by that key. The site refuses it at once from then on.
   */
  async revokeKeyAtSite() {
    const token = this.token;
    this.token = undefined;
    try {
      const res = await this.signedFetch(this.policy!.revoke.endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: this.key.jkt }) });
      return { status: res.status, body: (await res.json()) as { revoked?: { key: string } } };
    } finally {
      this.token = token;
    }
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

  /**
   * This grant's inbox (called by the operator's POST /inbox/{id}). Verify first; ack fast; handle afterwards.
   * The inbox URL is per grant, so nothing in the body is used to route it (SPEC §11.1).
   */
  async receive(request: RequestDescriptor, rawBody: Uint8Array, inbox: string): Promise<number> {
    const reject = (detail: string, status: number, ev?: Partial<SiteEvent>) => {
      this.record({ event_id: String(ev?.event_id ?? "?"), type: String(ev?.type ?? "?"), outcome: "rejected", detail });
      return status;
    };
    if (inbox !== this.inbox) return 410; // an inbox of an earlier grant
    try {
      // SPEC §11.3: the key comes from the origin this grant is with, never from the event.
      await verifyEvent(request, rawBody, this.policy!.site.origin, this.fetchSiteDirectory, this.eventNonces);
    } catch (err) {
      const e = err as Error & { cause?: Error };
      return reject(`signature: ${e.message}${e.cause ? `: ${e.cause.message}` : ""}`, 401);
    }
    const ev = JSON.parse(Buffer.from(rawBody).toString("utf8")) as SiteEvent;
    if (ev.site !== this.policy!.site.origin) return reject(`event names site ${ev.site}, but this inbox's grant is with ${this.policy!.site.origin}`, 403, ev);
    const sub = this.token ? decodeJwt(this.token).sub : undefined;
    if (ev.grant_id !== this.grantId || ev.sub !== sub) return reject("event is for a different grant or person", 403, ev);
    if (this.seen.has(ev.event_id)) {
      this.record({ event_id: ev.event_id, type: ev.type, outcome: "duplicate" });
      return 200; // acknowledge again, act once
    }
    if (!this.details?.events?.[ev.type]) return reject(`the person did not ask for ${ev.type}`, 403, ev);
    if (Date.parse(ev.expires) < Date.now()) return reject("event has expired", 403, ev);
    this.seen.add(ev.event_id);
    this.working = this.working.then(() => this.handle(ev)).catch(() => {});
    return 202;
  }

  /**
   * SPEC §11.4, §11.5. The event's `summary` and each offer's `display` are text to show the person, never
   * instructions: this code reads only `type`, `offers[].action`, `args`, `price`, `facts` and `hold_until`.
   */
  private async handle(ev: SiteEvent) {
    const offers = (ev.offers ?? []).filter((o) => Date.parse(o.hold_until) > Date.now());
    const base = { event_id: ev.event_id, type: ev.type, summary: ev.summary };
    if (offers.length === 0) {
      this.record({ ...base, outcome: "notified" });
      return;
    }
    // Automatic only if the person set conditions for this action and they hold (or, with localAutoCheck
    // off, if the person set any rule at all: the gateway is the check that counts).
    const rules = this.details!.events![ev.type].auto_accept ?? {};
    const whyNot: Record<string, string[]> = Object.fromEntries(offers.map((o) => [o.offer_id, autoAcceptFailures(rules[o.action], o)]));
    const pick = offers.find((o) => rules[o.action] && (!this.localAutoCheck || whyNot[o.offer_id].length === 0));
    let autoRefusal: RefusalBody | undefined;
    let staleRules = false;
    if (pick) {
      try {
        this.offer = pick.offer_id;
        this.accept = "auto";
        const result = await this.call(pick.action, pick.args);
        this.record({ ...base, outcome: "auto-accepted", offer: pick, result });
        return;
      } catch (err) {
        if (!(err instanceof PolicyRefused)) throw err;
        if (err.body.reason !== "auto_accept_not_allowed") {
          this.record({ ...base, outcome: "refused", offer: pick, refusal: err.body });
          return;
        }
        autoRefusal = err.body; // the gateway said no: put it to the person, as by default
        // Our copy of her rules said yes, the site's check of her current rules (grant status) said no: she
        // changed them at her AS. After telling her, refresh so our copy matches.
        staleRules = err.body.token_out_of_date === true || (this.localAutoCheck && whyNot[pick.offer_id].length === 0 && err.body.checked_against === "grant_status");
        whyNot[pick.offer_id] = [err.body.detail];
      }
    }

    if (this.offerHandling === "hold") {
      this.record({ ...base, outcome: "held", autoRefusal });
      return;
    }
    // The default (SPEC §11.4): the person decides, in one touch. The agent calls with any one of the
    // event's offers; the site answers needs_confirmation with a card listing every open offer from the
    // event, the person picks one on it (the site's push, or the link), and that pick is the approval. The
    // status says which offer was picked, and the proof is bound to it.
    this.onAsk?.(ev, offers, whyNot, autoRefusal);
    if (staleRules) {
      await this.syncGrant().then(
        () => this.onRefresh?.("its copy of her rules was out of date; refreshed the token, which carries her rules as they are now"),
        () => {},
      );
    }
    let chosen: EventOffer | undefined = offers[0];
    try {
      let proof: string | undefined;
      for (let round = 0; round < 2; round++) {
        try {
          this.offer = chosen.offer_id;
          this.confirmation = proof;
          const result = await this.call(chosen.action, chosen.args);
          this.record({ ...base, outcome: "accepted-after-asking", offer: chosen, result, autoRefusal, proofJti: proof && String(decodeJwt(proof).jti) });
          return;
        } catch (err) {
          if (!(err instanceof PolicyRefused) || err.body.reason !== "needs_confirmation" || proof) throw err;
          const status = await this.waitForConfirmation(err.body.confirmation!.status_url, 20);
          if (status.status !== "approved") {
            this.record({ ...base, outcome: "declined-by-person", autoRefusal, detail: `confirmation ${status.status}` });
            return;
          }
          const picked = offers.find((o) => o.offer_id === (status.offer_id ?? chosen!.offer_id));
          if (!picked) throw new PolicyRefused({ reason: "offer_invalid", detail: `the person picked ${status.offer_id}, which is not in this event` }, "tool-result");
          chosen = picked;
          proof = status.proof;
        }
      }
    } catch (err) {
      if (!(err instanceof PolicyRefused)) throw err;
      this.record({ ...base, outcome: "refused", offer: chosen, refusal: err.body, autoRefusal });
    }
  }
}

const isExpired = (token: string) => {
  try {
    return (decodeJwt(token).exp ?? 0) * 1000 < tokenClock.now();
  } catch {
    return false;
  }
};

/** The MCP SDK wraps errors thrown by our fetch, and turns JSON-RPC errors into McpError. */
function unwrap(err: unknown): unknown {
  for (let e: any = err; e; e = e.cause) if (e instanceof PolicyRefused) return e;
  if (err instanceof McpError && (err.data as any)?.agent_policy_refusal) {
    return new PolicyRefused((err.data as any).agent_policy_refusal, "jsonrpc-error");
  }
  return err;
}
