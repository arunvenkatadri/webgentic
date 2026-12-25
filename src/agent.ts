// A demo agent. It reads agent-policy.json, finds the authorization servers through the site's protected
// resource metadata (RFC 9728), signs every request with one Web Bot Auth signature, and talks to the
// site's MCP server with the official MCP client (SDK v2, protocol 2026-07-28 by default), declaring the
// Agent Policy extension and URL-mode elicitation. Policy refusals, however they are delivered (HTTP
// 401/429, MCP tool result, JSON-RPC error), surface as `PolicyRefused`; so does the site asking the person
// (an InputRequiredResult with a URL-mode elicitation, or error -32042), as `needs_confirmation`.
//
// It also receives the site's events (SPEC §11): it opens a private receiver for each grant, subscribes
// there by webhook (MCP Events extension), checks each delivery's Standard Webhooks signature with the
// secret it chose, de-duplicates by `event_id`, and acts only on the structured offers, never on the event
// text. By default every offer goes to the person, on the site's own approval page, where picking an offer
// is the approval (one touch); it accepts on its own only when the person's `auto_accept` conditions hold
// (and the gateway checks them again, against the person's rules as they are now).
import { Client, StreamableHTTPClientTransport, ProtocolError, UrlElicitationRequiredError, withInputRequired, type ClientExtension } from "@modelcontextprotocol/client";
import { generateWebhookSecret, verifyWebhookRequest } from "@modelcontextprotocol/client/ext/events";
import { CallToolResultSchema } from "@modelcontextprotocol/core";
import { SubscribeEventsResultSchema, UnsubscribeEventsResultSchema } from "@modelcontextprotocol/core/ext/events";
import { generateNonce, sign as signWebBotAuth } from "web-bot-auth";
import { signerFromJWK } from "web-bot-auth/crypto";
import { SignJWT, decodeJwt, importJWK } from "jose";
import { randomUUID } from "node:crypto";
import type { AgentKey } from "./keys.ts";
import { contentDigest } from "./keys.ts";
import { EXTENSION_ID, EXTENSION_REVISION, autoAcceptFailures, type AgentPolicy, type AutoAcceptConditions } from "./policy.ts";
import type { AgentPolicyDetails } from "./auth-server.ts";
import { CLIENT_CAPABILITIES_META, CONFIRM_INPUT_KEY, REFUSAL_RPC_CODE, TOKEN_COMPONENTS, type AgentMeta } from "./gateway.ts";
import type { EventOffer, SiteEvent } from "./events.ts";
import { tokenClock } from "./clock.ts";
import type { InboxHandler, Inboxes } from "./operator.ts";
import { AGENTS_TXT_PATH, parseAgentsTxt, policyPointer, reconcile, signatureRequirement, type AgentsJson, type ToolInfo } from "./agents-txt.ts";

/** What the agent asks the AS for (SPEC §3.3 `authorization_details`). */
export interface GrantRequest {
  actions: string[];
  limits?: AgentPolicyDetails["limits"];
  events?: Record<string, { auto_accept?: Record<string, AutoAcceptConditions> }>;
}

export interface ConfirmationInfo {
  id: string;
  url: string;
  expires: string;
  display?: Record<string, any>;
  /** The site's proof: sent back on the retry (as MRTR `requestState`, or in `_meta`). */
  proof?: string;
  pushed_to?: string;
  status?: string;
  withdrawn?: boolean;
}

export interface RefusalBody {
  reason: string;
  detail: string;
  confirmation?: ConfirmationInfo;
  authorization?: string;
  limit?: { amount: number; currency: string; per?: string; remaining: number };
  [k: string]: unknown;
}

/** How a refusal arrived (SPEC §6), or how the site asked for the person (SPEC §5.1). */
export type Via = "http" | "tool-result" | "jsonrpc-error" | "input-required" | "url-elicitation-required";

export class PolicyRefused extends Error {
  constructor(
    readonly body: RefusalBody,
    readonly via: Via,
    readonly status?: number,
  ) {
    super(`${body.reason}: ${body.detail}`);
  }
}

interface AuthServerMetadata {
  issuer: string;
  token_endpoint: string;
  revocation_endpoint: string;
  service_name?: string;
}

/** What the agent did with one webhook delivery. */
export interface EventRecord {
  event_id: string;
  type: string;
  outcome: "duplicate" | "notified" | "held" | "auto-accepted" | "accepted-after-asking" | "declined-by-person" | "refused" | "rejected" | "terminated" | "gap";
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
 * the person picks on the site's page, and that pick is the approval.
 */
export type OnAsk = (event: SiteEvent, offers: EventOffer[], whyNotAuto: Record<string, string[]>, autoRefusal?: RefusalBody) => void;

/**
 * The host shows a URL-mode elicitation to the person (SEP-1036): "Example Air needs you to approve this:
 * open the page". Returns when the person is back (the demo's stand-in for the browser tab closing).
 */
export type OnUrl = (url: string, message: string, confirmation: ConfirmationInfo) => Promise<unknown> | void;

export interface AgentOptions {
  /** `auto` (default): 2026-07-28 if the site serves it; `legacy`: the 2025-11-25 `initialize` handshake. */
  era?: "auto" | "legacy";
  /** Declare URL-mode elicitation (default true). An agent with no screen for its person says no. */
  urlElicitation?: boolean;
  /** Declare the Agent Policy extension (default true). Off: a stock MCP client. */
  extension?: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Agent implements InboxHandler {
  /** The person's key-bound token, once we have one. */
  token?: string;
  /** SPEC §3.4: the key-bound refresh token (offline access), so the agent can act on events later. */
  refresh?: string;
  /** Called when the agent gets a new access token from its refresh token (the demo prints it). */
  onRefresh?: (why: string) => void;
  grantId?: string;
  /** The person the grant is for (`sub`). */
  person?: string;
  /** What the person granted (SPEC §3.3 `authorization_details`). */
  details?: Omit<AgentPolicyDetails, "type">;
  /** The site's confirmation proof to send on the next tool call (SPEC §5.4). */
  confirmation?: string;
  /** The offer to accept on the next tool call (SPEC §11.4, `_meta`). */
  offer?: string;
  /** `auto` on the next tool call (SPEC §11.4, `_meta`). */
  accept?: string;
  /** Cancel the confirmation `confirmation` is for, on the next tool call (SPEC §5.2). */
  cancel?: boolean;
  /** Extra `_meta` under the extension id on the next call (tests). */
  extraMeta?: Record<string, unknown>;
  /** The operator's receivers (SPEC §11.1): the agent opens one per grant at consent time. */
  inboxes?: Inboxes;
  /** This grant's private receiver URL (its webhook subscriptions deliver here). */
  inbox?: string;
  /** SPEC §11.1: this grant's subscriptions: id -> event type. */
  readonly subscriptions = new Map<string, string>();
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
  /** SEP-1036: shows the site's approval page to the person. Unset: the agent can't (it tells no one). */
  onUrl?: OnUrl;
  /** `ask` (default): put offers to the person on the site's page. `hold`: do nothing with them (tests accept by hand). */
  offerHandling: "ask" | "hold" = "ask";
  readonly events: EventRecord[] = [];
  /**
   * SPEC §5.3 (v10): with no word from the host that the person is back (the CIBA path), the agent waits the
   * site's `retry_after` before each retry. This is the wait when the site gives none.
   */
  pollMs = 1000;
  /** The site's `retry_after` (seconds) for each pending confirmation, by id. */
  private retryAfter = new Map<string, number>();
  private seen = new Set<string>(); // event_id (at-least-once delivery, SPEC §11.2)
  private seenWebhooks = new Set<string>(); // webhook-id
  private secrets = new Map<string, string[]>(); // subscription id -> secrets
  private pendingSecrets = new Set<string>();
  private working: Promise<void> = Promise.resolve();
  client?: Client;
  /** Proofs that came as MRTR `requestState` (sent back that way). */
  private viaRequestState = new Set<string>();
  /** Confirmation id -> the person is back from the page. */
  private personBack = new Map<string, Promise<unknown>>();

  constructor(
    readonly operator: string, // our Signature-Agent origin (hosts the key directory and receivers)
    readonly key: AgentKey,
    readonly options: AgentOptions = {},
  ) {}

  /** The first AS the site lists (here, the person's own "Acme ID"). */
  get authServer() {
    return this.authServers[0];
  }

  /**
   * fetch() that signs the request: one Web Bot Auth signature (SPEC §3.2). With a person's token it also
   * covers @method, @target-uri, content-digest and authorization; everything Agent Policy adds to a
   * message is in the body, under content-digest.
   */
  signedFetch = async (input: string | URL | Request, init: RequestInit = {}, retried = false): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? init.body : "";
    headers.set("signature-agent", `sig1="${this.operator}"`);
    headers.set("content-digest", contentDigest(body));
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);

    const created = Math.floor(Date.now() / 1000) + this.clockOffset;
    const extra = this.token ? TOKEN_COMPONENTS.filter((c) => c !== "@target-uri") : ["content-digest"];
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
        await sleep((r.retry_after as number) * 1000);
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
    const declare: ClientExtension[] =
      this.options.extension === false
        ? []
        : [{ id: EXTENSION_ID, setup: (ctx) => void ctx.capability({ revision: EXTENSION_REVISION }) }]; // SPEC §0
    this.client = new Client(
      { name: "demo-agent", version: "0.12.0" },
      {
        versionNegotiation: { mode: this.options.era === "legacy" ? "legacy" : "auto" },
        capabilities: this.options.urlElicitation === false ? {} : { elicitation: { url: {} } },
        extensions: declare,
        inputRequired: { autoFulfill: false },
      } as any,
    );
    await this.client.connect(new StreamableHTTPClientTransport(new URL(this.policy!.connect.mcp), { fetch: this.signedFetch }));
    return this.client;
  }

  get mcp() {
    return this.client!;
  }

  /** What this client declares (SPEC §0): URL-mode elicitation unless it has no screen, and the extension. */
  capabilities(): Record<string, unknown> {
    return {
      ...(this.options.urlElicitation === false ? {} : { elicitation: { url: {} } }),
      ...(this.options.extension === false ? {} : { extensions: { [EXTENSION_ID]: { revision: EXTENSION_REVISION } } }),
    };
  }

  /** The era the connection landed on (SPEC §0). */
  get era() {
    return this.client?.getProtocolEra() === "modern" ? "2026-07-28" : "2025-11-25";
  }

  async listTools() {
    return (await this.client!.listTools()).tools;
  }

  /**
   * Call a tool; returns the parsed JSON result, or throws PolicyRefused. If the access token has expired
   * and the agent holds a refresh token, it refreshes once and retries the same call (SPEC §3.4).
   */
  async call(name: string, args: Record<string, unknown>) {
    const next = { offer: this.offer, accept: this.accept, confirmation: this.confirmation, cancel: this.cancel, extraMeta: this.extraMeta };
    const once = () => this.callOnce(name, args, next);
    try {
      try {
        return await once();
      } catch (err) {
        const e = unwrap(err);
        if (!(e instanceof PolicyRefused) || e.body.reason !== "invalid_token" || !this.refresh || !this.token || !isExpired(this.token)) throw e;
        await this.refreshToken();
        this.onRefresh?.(`the access token had expired; refreshed with the key-bound refresh token, then retried ${name}`);
        return await once();
      }
    } catch (err) {
      const e = unwrap(err);
      // SPEC §7: the site decided on the person's permissions as they are now, and they differ from this
      // token's copy: refresh, so the agent's own copy (and its next token) match. v9: an answer can only
      // narrow a token, so when the person has allowed more, the new token is what makes the call work:
      // retry it once.
      if (e instanceof PolicyRefused && e.body.token_out_of_date === true && (e.body.reason === "action_not_allowed" || e.body.reason === "over_limit") && this.refresh) {
        const before = this.details?.actions ?? [];
        const beforeLimit = this.details?.limits?.[name]?.amount;
        const synced = await this.syncGrant().then(
          (d) => {
            this.onRefresh?.(`the site checked ${e.body.reason === "over_limit" ? "her limit" : "what she allows"} as it is now (grant status), not this token's copy; refreshed the token, which carries the change`);
            return d;
          },
          () => undefined,
        );
        if (e.body.reason === "action_not_allowed" && synced?.actions.includes(name) && !before.includes(name)) return this.callOnce(name, args, next);
        const nowLimit = synced?.limits?.[name]?.amount;
        if (e.body.reason === "over_limit" && nowLimit !== undefined && (beforeLimit === undefined || nowLimit > beforeLimit)) return this.callOnce(name, args, next);
      }
      throw e;
    } finally {
      this.confirmation = undefined;
      this.offer = undefined;
      this.accept = undefined;
      this.cancel = undefined;
      this.extraMeta = undefined;
    }
  }

  /** One tools/call, with what Agent Policy puts in the message (SPEC §5.4, §11.4: `_meta`, or MRTR). */
  private async callOnce(name: string, args: Record<string, unknown>, next: { offer?: string; accept?: string; confirmation?: string; cancel?: boolean; extraMeta?: Record<string, unknown> }) {
    const ours: AgentMeta & Record<string, unknown> = { ...next.extraMeta };
    if (next.offer) ours.offer = next.offer;
    if (next.accept) ours.accept = next.accept;
    const mrtr = !!next.confirmation && this.viaRequestState.has(next.confirmation);
    if (next.confirmation && !mrtr) ours.confirmation = next.confirmation;
    if (next.cancel && !mrtr) ours.cancel = true;
    const meta: Record<string, unknown> = Object.keys(ours).length ? { [EXTENSION_ID]: ours } : {};
    // SPEC §0 (v10): on 2025-11-25 a stateless server can't see what `initialize` declared, so a client that
    // knows the extension repeats its capabilities on every request, in the key 2026-07-28 uses.
    if (this.options.extension !== false && this.era === "2025-11-25") meta[CLIENT_CAPABILITIES_META] = this.capabilities();
    const params: Record<string, unknown> = { name, arguments: args, ...(Object.keys(meta).length ? { _meta: meta } : {}) };
    if (mrtr) {
      // MCP 2026-07-28 MRTR: echo the site's requestState, with the answer to its URL-mode request.
      params.requestState = next.confirmation;
      params.inputResponses = { [CONFIRM_INPUT_KEY]: { action: next.cancel ? "decline" : "accept" } };
    }
    let result: any;
    try {
      result = await this.client!.request({ method: "tools/call", params } as any, withInputRequired(CallToolResultSchema), { allowInputRequired: true } as any);
    } catch (err) {
      if (err instanceof UrlElicitationRequiredError) {
        // SEP-1036 on 2025-11-25: the site's details ride in the elicitation's `_meta`.
        const el = err.elicitations[0] as any;
        const body = el?._meta?.[EXTENSION_ID]?.agent_policy_refusal as RefusalBody | undefined;
        if (!body) throw err;
        this.presentUrl(el.url, el.message, body.confirmation!);
        throw this.refused(body, "url-elicitation-required");
      }
      throw err;
    }
    if (result?.resultType === "input_required") {
      // SPEC §5.1 (v9): the site asks the person through a URL-mode elicitation; its proof is the requestState.
      const req = result.inputRequests?.[CONFIRM_INPUT_KEY];
      const body = result._meta?.[EXTENSION_ID]?.agent_policy_refusal as RefusalBody | undefined;
      if (!req || !body) throw new Error(`input_required this agent does not understand: ${JSON.stringify(result.inputRequests)}`);
      body.confirmation = { ...body.confirmation!, proof: result.requestState };
      this.viaRequestState.add(result.requestState);
      this.presentUrl(req.params.url, req.params.message, body.confirmation);
      throw this.refused(body, "input-required");
    }
    const refusal = (result.structuredContent as { agent_policy_refusal?: RefusalBody } | undefined)?.agent_policy_refusal;
    if (result.isError && refusal) throw this.refused(refusal, "tool-result");
    const text = (result.content as { type: string; text: string }[])[0]?.text;
    return JSON.parse(text);
  }

  /** A refusal; for a pending ask, remember the site's `retry_after` (SPEC §5.3, v10). */
  private refused(body: RefusalBody, via: Via) {
    if (body.reason === "needs_confirmation" && body.confirmation?.id && typeof body.retry_after === "number") this.retryAfter.set(body.confirmation.id, body.retry_after);
    return new PolicyRefused(body, via);
  }

  /** Show the site's page to the person, once per confirmation. */
  private presentUrl(url: string, message: string, c: ConfirmationInfo) {
    if (this.personBack.has(c.id) || !this.onUrl) return;
    this.personBack.set(c.id, Promise.resolve(this.onUrl(url, message, c)).catch(() => undefined));
  }

  /** Wait until the person is back from the site's page (the host's URL-mode elicitation), if it was shown. */
  async waitForPerson(c: ConfirmationInfo) {
    await this.personBack.get(c.id);
  }

  /**
   * After needs_confirmation: wait for the person (back from the page, or, with nothing to wait on, a
   * pause), then retry with the proof, until the site says something other than "still waiting".
   */
  async awaitConfirmation(name: string, args: Record<string, unknown>, c: ConfirmationInfo, opts: { offer?: string; timeoutMs?: number } = {}) {
    const deadline = Date.now() + (opts.timeoutMs ?? 120_000);
    // SPEC §5.3 (v10): retry at once when the host says the person is back from the page; with no such
    // word, wait the site's `retry_after` first, and between retries.
    const wait = () => sleep((this.retryAfter.get(c.id) ?? this.pollMs / 1000) * 1000);
    if (this.personBack.has(c.id)) await this.personBack.get(c.id);
    else await wait();
    for (;;) {
      try {
        this.confirmation = c.proof;
        this.offer = opts.offer;
        return await this.call(name, args);
      } catch (err) {
        if (!(err instanceof PolicyRefused) || err.body.reason !== "needs_confirmation" || err.body.confirmation?.id !== c.id || Date.now() > deadline) throw err;
        await wait();
      }
    }
  }

  /** SPEC §5.2 (v9): the agent cancels a confirmation by retrying with the proof and a `decline`/`cancel`. */
  async cancelConfirmation(name: string, args: Record<string, unknown>, c: ConfirmationInfo, offer?: string) {
    this.confirmation = c.proof;
    this.cancel = true;
    this.offer = offer;
    try {
      await this.call(name, args);
    } catch (err) {
      if (err instanceof PolicyRefused) return err.body;
      throw err;
    }
    throw new Error("cancel ran the call");
  }

  async readResource(uri: string) {
    try {
      const res = await this.client!.readResource({ uri });
      return JSON.parse((res.contents[0] as { text: string }).text);
    } catch (err) {
      throw unwrap(err);
    }
  }

  /**
   * Ask an authorization server for a token bound to this agent's key (SPEC §3.3). Each call is a new
   * consent, so a new grant. If the person wants events, the agent then opens a private receiver for this
   * grant and subscribes there to each event type (SPEC §11.1); the previous grant's receiver closes.
   * The default AS is the first one the site lists, which SPEC §10 says is `members.issuer`.
   */
  async requestToken(user: string, request: GrantRequest, issuer = this.authServer.issuer) {
    const as = this.authServers.find((a) => a.issuer === issuer);
    if (!as) throw new Error(`${issuer} is not an authorization server for ${this.policy!.site.name}`);
    const wantsEvents = Object.keys(request.events ?? {}).length > 0;
    if (wantsEvents && !this.inboxes) throw new Error("this agent has no operator receivers to get events with");
    const details: Omit<AgentPolicyDetails, "type"> = { ...request };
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
    if (!body.access_token) throw new Error(`authorization failed: ${body.error} ${body.error_description ?? ""}`);
    this.closeInbox();
    this.token = body.access_token;
    this.refresh = body.refresh_token;
    this.grantId = body.grant_id;
    this.person = user;
    this.details = details;
    if (wantsEvents && this.client) await this.subscribeEvents();
    return this.token;
  }

  /**
   * SPEC §11.1 (v9): a private receiver for this grant, and one Events-extension webhook subscription per
   * event type there, each with its own secret. `types` defaults to every type in the grant.
   */
  async subscribeEvents(types = Object.keys(this.details?.events ?? {})) {
    this.inbox ??= this.inboxes!.open(this);
    const out: { type: string; id: string; refreshBefore?: string }[] = [];
    for (const type of types) {
      const secret = generateWebhookSecret();
      this.pendingSecrets.add(secret);
      try {
        const r = await this.client!.request(
          { method: "events/subscribe", params: { name: type, arguments: {}, delivery: { mode: "webhook", url: this.inbox, secret } } } as any,
          SubscribeEventsResultSchema,
        );
        this.secrets.set(r.id, [secret]);
        this.subscriptions.set(r.id, type);
        out.push({ type, id: r.id, refreshBefore: (r as any).refreshBefore });
      } catch (err) {
        throw unwrap(err);
      } finally {
        this.pendingSecrets.delete(secret);
      }
    }
    return out;
  }

  /** SPEC §11.1: end this grant's subscriptions at the site (events/unsubscribe). */
  async unsubscribeEvents() {
    // SPEC §11.1 (v10): ending a subscription needs a live token, which the key-bound refresh token gives.
    if (this.subscriptions.size && this.token && this.refresh && isExpired(this.token)) await this.refreshToken();
    for (const [id, type] of [...this.subscriptions]) {
      await this.client!.request({ method: "events/unsubscribe", params: { name: type, arguments: {}, delivery: { mode: "webhook", url: this.inbox } } } as any, UnsubscribeEventsResultSchema).catch(() => undefined);
      this.subscriptions.delete(id);
    }
  }

  /** SPEC §11.1: close this grant's receiver. A delivery that still comes gets 410 Gone, which drops that delivery (v10); unsubscribe first. */
  closeInbox() {
    if (this.inbox) this.inboxes?.close(this.inbox);
    this.inbox = undefined;
    this.subscriptions.clear();
  }

  /** The person disconnects this site: end the subscriptions, revoke the grant at the site (SPEC §7), close the receiver. */
  async disconnect() {
    await this.unsubscribeEvents();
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
   * This grant's receiver (called by the operator). Check the Standard Webhooks signature with the secret
   * this agent chose for the subscription (the SDK's `verifyWebhookRequest` also answers the endpoint
   * challenge); ack fast; handle afterwards. The receiver URL is per grant, so nothing in the body is used
   * to route it (SPEC §11.1).
   */
  async receive(request: Request, inbox: string): Promise<Response> {
    const ok = (status = 200) => new Response(null, { status });
    if (inbox !== this.inbox) return ok(410); // a receiver of an earlier grant
    const v = await verifyWebhookRequest(request, { forSubscription: (id) => this.secrets.get(id), pending: () => this.pendingSecrets });
    if (v.kind === "verification" || v.kind === "rejected") {
      if (v.kind === "rejected") this.record({ event_id: "?", type: "?", outcome: "rejected", detail: `signature: ${v.response.status}` });
      return v.response;
    }
    const type = this.subscriptions.get(v.subscriptionId) ?? "?";
    // Control bodies are deduplicated by webhook-id; events by their own event_id below (SPEC §11.3), so a
    // resend after a lost ack is recorded as a duplicate and acknowledged again.
    if (v.kind !== "event") {
      if (this.seenWebhooks.has(v.webhookId)) return ok();
      this.seenWebhooks.add(v.webhookId);
    }
    if (v.kind === "terminated") {
      // SPEC §11.1: the site ended the subscription (the grant was revoked: Forbidden).
      this.subscriptions.delete(v.subscriptionId);
      this.secrets.delete(v.subscriptionId);
      this.record({ event_id: v.webhookId, type, outcome: "terminated", detail: v.error.message });
      return ok();
    }
    if (v.kind === "gap") {
      this.record({ event_id: v.webhookId, type, outcome: "gap" });
      return ok();
    }
    const reject = (detail: string, ev?: Partial<SiteEvent>) => {
      this.record({ event_id: String(ev?.event_id ?? "?"), type: String(ev?.type ?? "?"), outcome: "rejected", detail });
      return ok(); // acknowledged: there is nothing to retry
    };
    const ev = v.event.data as SiteEvent;
    if (ev.site !== this.policy!.site.origin) return reject(`event names site ${ev.site}, but this grant is with ${this.policy!.site.origin}`, ev);
    if (ev.grant_id !== this.grantId || ev.sub !== this.person) return reject("event is for a different grant or person", ev);
    if (ev.type !== type) return reject(`event type ${ev.type} on the ${type} subscription`, ev);
    if (this.seen.has(ev.event_id)) {
      this.record({ event_id: ev.event_id, type: ev.type, outcome: "duplicate" });
      return ok(); // acknowledge again, act once
    }
    if (!this.details?.events?.[ev.type]) return reject(`the person did not ask for ${ev.type}`, ev);
    if (Date.parse(ev.expires) < Date.now()) return reject("event has expired", ev);
    this.seen.add(ev.event_id);
    this.working = this.working.then(() => this.handle(ev)).catch(() => {});
    return ok(202);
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
    // event's offers; the site answers with its approval page (a URL-mode elicitation) listing every open
    // offer from the event, the person picks one there, and that pick is the approval. If she picked
    // another offer than the one the agent sent, the site says which (`offer_chosen`), with its proof.
    this.onAsk?.(ev, offers, whyNot, autoRefusal);
    if (staleRules) {
      await this.syncGrant().then(
        () => this.onRefresh?.("its copy of her rules was out of date; refreshed the token, which carries her rules as they are now"),
        () => {},
      );
    }
    let chosen: EventOffer = offers[0];
    try {
      try {
        this.offer = chosen.offer_id;
        const result = await this.call(chosen.action, chosen.args);
        this.record({ ...base, outcome: "accepted-after-asking", offer: chosen, result, autoRefusal });
        return;
      } catch (err) {
        if (!(err instanceof PolicyRefused) || err.body.reason !== "needs_confirmation") throw err;
        const c = err.body.confirmation!;
        try {
          const result = await this.awaitConfirmation(chosen.action, chosen.args, c, { offer: chosen.offer_id });
          this.record({ ...base, outcome: "accepted-after-asking", offer: chosen, result, autoRefusal, proofJti: String(decodeJwt(c.proof!).jti) });
          return;
        } catch (e2) {
          if (!(e2 instanceof PolicyRefused)) throw e2;
          if (e2.body.reason === "confirmation_denied") {
            this.record({ ...base, outcome: "declined-by-person", autoRefusal, detail: "confirmation denied" });
            return;
          }
          if (e2.body.reason !== "offer_chosen") throw e2;
          const picked = offers.find((o) => o.offer_id === e2.body.offer_id);
          if (!picked) throw new PolicyRefused({ reason: "offer_invalid", detail: `the person picked ${e2.body.offer_id}, which is not in this event` }, "tool-result");
          chosen = picked;
          const proof = (e2.body.confirmation as ConfirmationInfo).proof!;
          this.offer = picked.offer_id;
          this.confirmation = proof;
          const result = await this.call(picked.action, picked.args);
          this.record({ ...base, outcome: "accepted-after-asking", offer: picked, result, autoRefusal, proofJti: String(decodeJwt(proof).jti) });
          return;
        }
      }
    } catch (err) {
      if (!(err instanceof PolicyRefused)) throw err;
      if (err.body.reason === "needs_confirmation") {
        this.record({ ...base, outcome: "declined-by-person", autoRefusal, detail: "no answer" });
        return;
      }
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

/** The MCP SDK wraps errors thrown by our fetch, and turns JSON-RPC errors into ProtocolError. */
function unwrap(err: unknown): unknown {
  for (let e: any = err; e; e = e.cause) if (e instanceof PolicyRefused) return e;
  if (err instanceof ProtocolError && (err.code === REFUSAL_RPC_CODE || (err.data as any)?.agent_policy_refusal)) {
    const body = (err.data as any)?.agent_policy_refusal;
    if (body) return new PolicyRefused(body, "jsonrpc-error");
  }
  return err;
}
