// The Agent Policy gateway: sits in front of the MCP endpoint and enforces agent-policy.json.
//
// Per HTTP request (`authenticate`; refusals are HTTP 401/429, SPEC §6):
//   (a) agent    §3.1/§3.2  verify the one Web Bot Auth signature (tag="web-bot-auth"). With a person's
//                           token it must also cover @method, @target-uri, content-digest, authorization and
//                           the Agent-Policy-Confirmation / -Offer / -Accept headers when present, carry a
//                           nonce, and last at most 60 s. 30 s of clock skew is allowed. Unsigned:
//                           `defaults.unsigned`.
//   (b) person   §3.3, §7   verify the JWT against one of the trusted issuers (`aud` = MCP resource URI);
//                           then revocation: this site's own list first, then introspection at the AS. A
//                           grant revoked at either is `agent_revoked` (in-band, from `permit`). Read actions,
//                           limits and event choices from `authorization_details`, and `membership` only
//                           from `members.issuer` (§10).
//   (c) binding  §3.3       `act.sub` = Signature-Agent, `cnf.jkt` = signing keyid.
//   (d) rate     §4.2       unsigned per IP, signed per agent key, with a person per (person, key).
// Per JSON-RPC message (`guard`; refusals are MCP tool results or JSON-RPC errors -32040, SPEC §6):
//   (e) permit   §4         lifecycle always passes; tools/call against `actions`, resources/read against
//                           `resources`, the rest against `methods`; precedence §4.2: members §10, the
//                           token's actions, then the offer (§11.4: person-approved with a proof, or
//                           automatic within `auto_accept`) or confirmation proof (§5.3), before limits
//                           (§4.3); then a new confirmation (§5) if one is needed.
import type { Request, Response, NextFunction } from "express";
import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { SignJWT, calculateJwkThumbprint, decodeJwt, jwtVerify, type JWK, type JWTVerifyGetKey } from "jose";
import { verify as verifyWebBotAuth, HTTP_MESSAGE_SIGNATURES_DIRECTORY, type RequestDescriptor } from "web-bot-auth";
import { verifierFromJWK } from "web-bot-auth/crypto";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { autoAcceptFailures, durationMs, isLifecycle, matchResource, parseRate, type AgentPolicy, type Confirm, type Limit, type OfferFacts, type Rule } from "./policy.ts";
import { argsHash, contentDigest } from "./keys.ts";
import type { AgentPolicyDetails, ConfirmRequest, DisplayCard, EventSubscription, Membership } from "./auth-server.ts";

/** SPEC §6. The first four go in HTTP responses; the rest in MCP tool results (or JSON-RPC errors). */
export type Reason =
  | "invalid_signature"
  | "invalid_token"
  | "binding_mismatch"
  | "rate_limited"
  | "missing_principal"
  | "action_not_allowed"
  | "members_only"
  | "unknown_action"
  | "over_limit"
  | "needs_confirmation"
  | "confirmation_denied"
  | "confirmation_mismatch"
  | "offer_invalid"
  | "auto_accept_not_allowed"
  | "agent_revoked";

const HTTP_STATUS: Partial<Record<Reason, number>> = {
  invalid_signature: 401,
  invalid_token: 401,
  binding_mismatch: 401,
  rate_limited: 429,
};

/** SPEC §6: JSON-RPC error code for refusals of non-tool methods. */
export const REFUSAL_RPC_CODE = -32040;
/** SPEC §5.4 and §11.4 headers. */
export const CONFIRMATION_HEADER = "agent-policy-confirmation";
export const OFFER_HEADER = "agent-policy-offer";
export const ACCEPT_HEADER = "agent-policy-accept";
/** Signed as extra components whenever present (SPEC §3.2). */
export const OPTIONAL_COMPONENTS = [CONFIRMATION_HEADER, OFFER_HEADER, ACCEPT_HEADER];
/** SPEC §3.2: what the one Web Bot Auth signature must also cover when the request carries a token. */
export const TOKEN_COMPONENTS = ["@method", "@target-uri", "content-digest", "authorization"];
export const MAX_SIGNATURE_LIFETIME_S = 60;
export const CLOCK_SKEW_S = 30;

export class Refusal extends Error {
  constructor(
    readonly reason: Reason,
    readonly detail: string,
    readonly extra: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(`${reason}: ${detail}`);
  }
  get status() {
    return HTTP_STATUS[this.reason];
  }
  /** The one body shape for every delivery channel (SPEC §6). */
  body() {
    return { agent_policy_refusal: { reason: this.reason, detail: this.detail, ...this.extra } };
  }
  send(res: Response) {
    res.status(this.status ?? 403).set(this.headers).json(this.body());
  }
}

/** An authorization server the site trusts (listed in its RFC 9728 metadata). */
export interface TrustedIssuer {
  issuer: string;
  keys: JWTVerifyGetKey;
  /** RFC 7662: is the token still active? (SPEC §7) */
  introspect: (token: string) => Promise<boolean>;
  /** RFC 7009: the site endpoint forwards revocations here (SPEC §7). */
  revoke: (token: string) => Promise<void>;
  /** SPEC §5.5: the site asks the person through their AS (CIBA). */
  startConfirmation: (r: ConfirmRequest) => Promise<{ authReqId: string; expiresIn: number }>;
  confirmationStatus: (authReqId: string) => Promise<"pending" | "approved" | "denied">;
}

/**
 * What the gateway learns about a grant from a verified token; the site's events use it (SPEC §11.1).
 * `token` is the latest one seen, kept so the site can introspect before each delivery.
 */
export interface GrantSeen {
  grantId: string;
  sub: string;
  iss: string;
  agent: string;
  jkt: string;
  token: string;
  events: Record<string, EventSubscription>;
}

export interface GatewayOptions {
  policy: AgentPolicy;
  issuers: TrustedIssuer[];
  /** `price: "server-quote"`: the site's own price for a spend action. */
  quote: (action: string, args: Record<string, unknown>) => { amount: number; currency: string } | undefined;
  /** The site's currency conversion (SPEC §4.3). */
  convert: (amount: number, from: string, to: string) => number | undefined;
  /** SPEC §5.1 card text for an action. */
  describe: (action: string, args: Record<string, unknown>) => { summary: string; items: { label: string; value: string }[] };
  /** Fetch an operator's key directory (injectable: the demo maps the https operator host to localhost). */
  fetchDirectory?: (url: string) => Promise<{ keys: JWK[] }>;
  /** Called for each verified, unrevoked token. */
  onGrant?: (g: GrantSeen) => void;
}

export interface Principal {
  sub: string;
  iss: string;
  grantId: string;
  token: string;
  actions: string[];
  limits: Record<string, Limit>;
  events: Record<string, EventSubscription>;
  /** Only from `members.issuer` (SPEC §10). */
  membership?: Membership;
  /** Revoked at this site or at the AS (SPEC §7): `agent_revoked` for anything an anonymous agent couldn't do. */
  revoked?: "here" | "at the authorization server";
}

export interface Caller {
  signed: boolean;
  agent?: string; // Signature-Agent URI (the operator)
  jkt?: string; // signing key thumbprint == keyid
  ip: string;
  principal?: Principal;
  /** `Agent-Policy-Confirmation` header, if any. */
  proof?: string;
  /** `Agent-Policy-Offer` header, if any. */
  offer?: string;
  /** `Agent-Policy-Accept` header, if any (`auto`, SPEC §11.4). */
  accept?: string;
  /** Set by `permit` when an accepted offer sets the price (passed on to the MCP server). */
  price?: { amount: number; currency: string };
}

interface Confirmation {
  id: string;
  sub: string;
  jkt: string;
  agent: string;
  iss: string;
  action: string;
  argsHash: string;
  authReqId: string;
  expires: number;
  status: "pending" | "approved" | "denied" | "expired";
  proof?: string;
  display: DisplayCard;
  /** Set when the person is being asked about an offer (SPEC §11.4); the proof is then bound to it. */
  offerId?: string;
}

/** SPEC §11.2 offer, as the site keeps it. */
export interface Offer {
  offer_id: string;
  /** The event type it was made in: picks the token's `auto_accept` entry (SPEC §11.4). */
  eventType: string;
  action: string;
  args: Record<string, unknown>;
  price: { amount: number; currency: string };
  hold_until: string;
  facts: OfferFacts;
  display: { summary: string };
  sub: string;
  grantId: string;
  used: boolean;
  /** How it was accepted, so the site can show later who decided (SPEC §11.4). */
  accepted?: { how: "person"; proof_jti: string; at: string } | { how: "auto"; conditions: Record<string, unknown>; at: string };
}

type Decision = { kind: "forward" } | { kind: "respond"; message: JSONRPCMessage } | { kind: "drop" };
type Signed = Caller & { jkt: string; agent: string };

const DAY_MS = 86_400_000;
const PROOF_TTL_S = 300;
const CONFIRMATION_TTL_MS = 120_000;
const PROOF_TYP = "agent-policy-confirmation+jwt";

export class Gateway {
  /** Site-side revocations, by grant_id (SPEC §7). */
  readonly revoked = new Set<string>();
  /** Offers made in events (SPEC §11), by offer_id. */
  readonly offers = new Map<string, Offer>();
  private nonces = new Map<string, number>(); // nonce -> expiry (replay cache, SPEC §3.2)
  private rate = new Map<string, number[]>();
  private spend = new Map<string, { t: number; amount: number }[]>(); // `${sub} ${jkt} ${action}` -> rolling 24 h
  private confirmations = new Map<string, Confirmation>(); // id -> confirmation
  private openConfirmation = new Map<string, string>(); // `${sub} ${jkt} ${action} ${argsHash}` -> id
  private usedProofs = new Set<string>(); // proof jti
  private rates;
  private proofKey: { privateKey: KeyObject; publicKey: KeyObject };
  private issuers: Map<string, TrustedIssuer>;

  constructor(private opts: GatewayOptions) {
    this.rates = {
      unsigned: parseRate(opts.policy.defaults.rate.unsigned),
      anonymous: parseRate(opts.policy.defaults.rate.anonymous),
      with_principal: parseRate(opts.policy.defaults.rate.with_principal),
    };
    this.proofKey = generateKeyPairSync("ed25519");
    this.issuers = new Map(opts.issuers.map((i) => [i.issuer, i]));
  }

  private get prm() {
    return this.opts.policy.connect.protected_resource_metadata;
  }

  // ================================================================================================
  // Per HTTP request: (a)-(d)
  // ================================================================================================

  /** Express middleware: authenticates, then leaves the caller on `req.caller` and `req.auth`. */
  middleware() {
    return async (req: Request, res: Response, next: NextFunction) => {
      try {
        const caller = await this.authenticate(req);
        (req as any).caller = caller;
        // The MCP server reads the verified identities from `extra.authInfo`. `extra` is kept by reference,
        // so `permit` can add the offer price before the call is forwarded.
        (req as any).auth = {
          token: caller.principal?.token ?? "",
          clientId: caller.agent ?? "unsigned",
          scopes: [],
          extra: { sub: caller.principal?.sub, agent: caller.agent, jkt: caller.jkt, membership: caller.principal?.membership },
        };
        next();
      } catch (err) {
        if (err instanceof Refusal) err.send(res);
        else next(err);
      }
    };
  }

  async authenticate(req: Request): Promise<Caller> {
    const hasToken = !!req.get("authorization");
    const signed = !!(req.get("signature") || req.get("signature-input"));
    const ip = req.ip ?? "unknown";
    let caller: Caller;

    if (!signed) {
      if (hasToken) throw new Refusal("invalid_signature", "a request that carries a person's token must be signed (§3.2)");
      if (this.opts.policy.defaults.unsigned === "deny") {
        throw new Refusal("invalid_signature", "unsigned requests are refused here (defaults.unsigned: deny); sign with Web Bot Auth");
      }
      caller = { signed: false, ip };
    } else {
      caller = { signed: true, ip, ...(await this.verifySignature(req, hasToken)) };
      if (hasToken) caller.principal = await this.verifyPrincipal(req, caller as Signed);
    }
    caller.proof = req.get(CONFIRMATION_HEADER);
    caller.offer = req.get(OFFER_HEADER);
    caller.accept = req.get(ACCEPT_HEADER);
    this.checkRate(caller);
    return caller;
  }

  private descriptor(req: Request): RequestDescriptor {
    const fields: { name: string; value: string }[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) fields.push({ name: req.rawHeaders[i], value: req.rawHeaders[i + 1] });
    return { kind: "request", method: req.method, targetUri: `${req.protocol}://${req.get("host")}${req.originalUrl}`, fields };
  }

  private checkDigest(req: Request, required: boolean) {
    const header = req.get("content-digest");
    if (!header) {
      if (required) throw new Refusal("invalid_signature", "Content-Digest is required (§3.2)");
      return;
    }
    const raw: Buffer = (req as any).rawBody ?? Buffer.alloc(0);
    if (header !== contentDigest(raw)) throw new Refusal("invalid_signature", "Content-Digest does not match the body");
  }

  /** The key that signed: look `keyid` up in the directory named by Signature-Agent. */
  private async resolveKey(agentUri: string | undefined, keyid: string | undefined) {
    if (!agentUri || !keyid) throw new Error("signature needs a keyid and a Signature-Agent");
    const dirUrl = new URL(HTTP_MESSAGE_SIGNATURES_DIRECTORY, agentUri).href;
    const dir = await (this.opts.fetchDirectory ?? defaultFetchDirectory)(dirUrl);
    for (const key of dir.keys) {
      if ((await calculateJwkThumbprint(key, "sha256")) === keyid) return verifierFromJWK(key as any);
    }
    throw new Error(`key ${keyid} is not in ${agentUri}'s key directory`);
  }

  /**
   * SPEC §3.2: one Web Bot Auth signature, verified with Cloudflare's `web-bot-auth` library. A site that
   * only checks plain Web Bot Auth would accept every request the demo agent sends; a site that honours
   * tokens adds `requiredComponents`, `nonce` and the 60 s rule.
   */
  private async verifySignature(req: Request, hasToken: boolean): Promise<{ agent: string; jkt: string }> {
    this.checkDigest(req, hasToken);
    const required = hasToken ? [...TOKEN_COMPONENTS, ...OPTIONAL_COMPONENTS.filter((h) => req.get(h))] : [];
    try {
      const v = await verifyWebBotAuth(this.descriptor(req), {
        algorithms: ["ed25519"],
        requiredComponents: required,
        requiredParameters: hasToken ? ["nonce"] : [],
        clockSkew: CLOCK_SKEW_S,
        resolver: (c) => this.resolveKey(c.signatureAgent?.uri, c.keyid),
      });
      if (!v.signatureAgent) throw new Error("Signature-Agent must be signed");
      const lifetime = (v.expires.getTime() - v.created.getTime()) / 1000;
      if (hasToken && lifetime > MAX_SIGNATURE_LIFETIME_S) throw new Error(`expires must be at most ${MAX_SIGNATURE_LIFETIME_S} s after created (§3.2)`);
      if (v.nonce) this.checkNonce(v.nonce, v.expires.getTime() + CLOCK_SKEW_S * 1000); // kept until expires + skew (§3.2)
      return { agent: v.signatureAgent.uri, jkt: v.keyid };
    } catch (err) {
      throw asSignatureRefusal(err);
    }
  }

  private checkNonce(nonce: string, expiresMs: number) {
    const now = Date.now();
    for (const [n, exp] of this.nonces) if (exp < now) this.nonces.delete(n);
    if (this.nonces.has(nonce)) throw new Refusal("invalid_signature", "replayed request: nonce already seen (§3.2)");
    this.nonces.set(nonce, expiresMs);
  }

  private invalidToken(detail: string) {
    return new Refusal("invalid_token", detail, { authorization: this.prm }, {
      "WWW-Authenticate": `Bearer error="invalid_token", error_description="${detail.replace(/"/g, "'")}", resource_metadata="${this.prm}"`,
    });
  }

  private async verifyPrincipal(req: Request, caller: Signed): Promise<Principal> {
    const token = (req.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    let iss: TrustedIssuer | undefined;
    try {
      iss = this.issuers.get(String(decodeJwt(token).iss));
    } catch (err) {
      throw this.invalidToken((err as Error).message);
    }
    if (!iss) throw this.invalidToken("token is from an authorization server this site does not trust");
    let claims;
    try {
      ({ payload: claims } = await jwtVerify(token, iss.keys, {
        issuer: iss.issuer,
        audience: this.opts.policy.connect.mcp, // SPEC §3.3: aud = the MCP resource URI
      }));
    } catch (err) {
      throw this.invalidToken((err as Error).message);
    }
    const act = claims.act as { sub?: string } | undefined;
    const cnf = claims.cnf as { jkt?: string } | undefined;
    const grantId = claims.grant_id as string | undefined;
    if (!claims.sub || !act?.sub || !cnf?.jkt || !grantId) throw this.invalidToken("token needs `sub`, `act.sub`, `cnf.jkt` and `grant_id`");
    if (act.sub !== caller.agent) {
      throw new Refusal("binding_mismatch", `token was issued to agent ${act.sub}, but the request is signed by ${caller.agent}`);
    }
    if (cnf.jkt !== caller.jkt) throw new Refusal("binding_mismatch", "token's cnf.jkt does not match the key that signed this request");

    // SPEC §7 check order: this site's own revocation list, then the AS. The JWT has already been checked
    // for signature, expiry and audience, so an inactive answer from introspection means revoked: that is
    // agent_revoked in-band, the same reason every site gives for the same grant.
    const revoked: Principal["revoked"] = this.revoked.has(grantId)
      ? "here"
      : !(await iss.introspect(token))
        ? "at the authorization server"
        : undefined;

    const details = ((claims.authorization_details as AgentPolicyDetails[] | undefined) ?? []).filter((d) => d.type === "agent-policy");
    // SPEC §10: honour `membership` only from `members.issuer`; ignore it from anyone else.
    const membership = iss.issuer === this.opts.policy.members.issuer ? (claims.membership as Membership | undefined) : undefined;
    const p: Principal = {
      sub: claims.sub,
      iss: iss.issuer,
      grantId,
      token,
      actions: details.flatMap((d) => d.actions ?? []),
      limits: Object.assign({}, ...details.map((d) => d.limits ?? {})),
      events: Object.assign({}, ...details.map((d) => d.events ?? {})),
      membership: membership && this.opts.policy.members.tiers.includes(membership.tier) ? membership : undefined,
      revoked,
    };
    if (!revoked) this.opts.onGrant?.({ grantId, sub: p.sub, iss: p.iss, agent: caller.agent, jkt: caller.jkt, token, events: p.events });
    return p;
  }

  private checkRate(caller: Caller) {
    const [key, limit, name] = caller.principal
      ? [`p ${caller.principal.sub} ${caller.jkt}`, this.rates.with_principal, "with_principal"]
      : caller.signed
        ? [`k ${caller.jkt}`, this.rates.anonymous, "anonymous"]
        : [`ip ${caller.ip}`, this.rates.unsigned, "unsigned"];
    const now = Date.now();
    const recent = (this.rate.get(key) ?? []).filter((t) => t > now - limit.windowMs);
    if (recent.length >= limit.count) {
      const retryAfter = Math.max(1, Math.ceil((recent[0] + limit.windowMs - now) / 1000));
      throw new Refusal("rate_limited", `over defaults.rate.${name} (${(this.opts.policy.defaults.rate as any)[name]})`, { retry_after: retryAfter }, {
        "Retry-After": String(retryAfter),
      });
    }
    recent.push(now);
    this.rate.set(key, recent);
  }

  // ================================================================================================
  // Per JSON-RPC message: (e)
  // ================================================================================================

  /**
   * Put the gateway between the MCP transport and the server: every incoming message (each one in a
   * legacy batch, too) is checked; refused requests are answered here and never reach the server.
   * Call after `server.connect(transport)`.
   */
  guard(transport: Transport, caller: Caller, authExtra?: Record<string, unknown>) {
    const forward = transport.onmessage!;
    transport.onmessage = (message, extra) => {
      this.decide(caller, message).then(
        (d) => {
          if (d.kind === "forward") {
            if (authExtra) authExtra.price = caller.price;
            forward(message, extra);
          } else if (d.kind === "respond") void transport.send(d.message);
        },
        (err) => {
          const id = (message as { id?: string | number }).id;
          if (id !== undefined) void transport.send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err) } });
        },
      );
    };
  }

  async decide(caller: Caller, message: JSONRPCMessage): Promise<Decision> {
    const msg = message as { id?: string | number; method?: string; params?: any };
    if (!msg.method || isLifecycle(msg.method)) return { kind: "forward" }; // SPEC §4.4 step 1 (and responses)
    const isTool = msg.method === "tools/call";
    try {
      await this.permit(caller, msg.method, msg.params ?? {});
      return { kind: "forward" };
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      if (msg.id === undefined) return { kind: "drop" };
      const body = err.body();
      if (isTool) {
        // SPEC §6 in-band: a tool result, so stock MCP clients show it to the model.
        return {
          kind: "respond",
          message: {
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: true },
          },
        };
      }
      // SPEC §6 in-band for any other method: JSON-RPC error -32040 with the body in `data`.
      return { kind: "respond", message: { jsonrpc: "2.0", id: msg.id, error: { code: REFUSAL_RPC_CODE, message: err.message, data: body } } };
    }
  }

  /** SPEC §4.4: which rule governs this message. */
  private ruleFor(method: string, params: any): { rule?: Rule; kind: "tool" | "resource" | "method"; name: string } {
    const { policy } = this.opts;
    if (method === "tools/call") return { rule: policy.actions[params.name], kind: "tool", name: String(params.name) };
    if (method === "resources/read") {
      const uri = String(params.uri);
      const pattern = Object.keys(policy.resources).find((p) => matchResource(p, uri));
      if (pattern) return { rule: policy.resources[pattern], kind: "resource", name: pattern };
      return { rule: policy.methods[method], kind: "method", name: uri };
    }
    return { rule: policy.methods[method], kind: "method", name: method };
  }

  /** SPEC §4.2 step 4, §10: tier overrides can only relax `confirm` or raise `ceiling`. */
  private effective(rule: Rule, p: Principal): { confirm: Confirm; ceiling?: Limit; tier?: string } {
    let confirm: Confirm = rule.confirm ?? "none";
    let ceiling = rule.ceiling;
    const tier = p.membership?.tier;
    const o = tier ? rule.tiers?.[tier] : undefined;
    if (o?.confirm === "none") confirm = "none";
    if (o?.ceiling && (!ceiling || (o.ceiling.currency === ceiling.currency && o.ceiling.per === ceiling.per && o.ceiling.amount > ceiling.amount))) {
      ceiling = o.ceiling;
    }
    return { confirm, ceiling, tier: o ? tier : undefined };
  }

  private async permit(caller: Caller, method: string, params: any) {
    const { policy } = this.opts;
    const { rule, kind, name } = this.ruleFor(method, params);
    if (!rule) throw new Refusal("unknown_action", `${kind === "tool" ? name : method} is not covered by agent-policy.json`);

    let p = caller.principal;
    // SPEC §7: a revoked grant still lets the agent make the reads an anonymous agent could make, so it
    // has no reason to drop the token. Anything else is agent_revoked.
    if (p?.revoked) {
      const anonymousCould = caller.signed && policy.defaults.anonymous_agents !== "none" && rule.effect === "read" && rule.principal !== "required" && rule.audience !== "members";
      if (!anonymousCould) throw new Refusal("agent_revoked", `the person's grant to this agent was revoked ${p.revoked}`, { action: name, grant_id: p.grantId });
      p = undefined;
    }

    // SPEC §4.2 steps 1-2.
    if (!p) {
      const why =
        rule.principal === "required"
          ? `${name} needs a person behind the agent (principal: required)`
          : !caller.signed && rule.effect !== "read"
            ? `unsigned clients are read-only (defaults.unsigned), and ${name} is effect: ${rule.effect}`
            : caller.signed && policy.defaults.anonymous_agents === "none"
              ? "anonymous agents may do nothing here (defaults.anonymous_agents: none)"
              : caller.signed && rule.effect !== "read"
                ? `agents with no person are read-only (defaults.anonymous_agents), and ${name} is effect: ${rule.effect}`
                : undefined;
      if (why) throw new Refusal("missing_principal", why, { action: name, authorization: this.prm });
      if (caller.offer || caller.accept) throw new Refusal("offer_invalid", "an offer can only be accepted with the person's token", { action: name });
      return;
    }
    // SPEC §4.2 step 3, §10: member-only actions, before the token's action list.
    if (rule.audience === "members" && !p.membership) {
      throw new Refusal("members_only", `${name} is for ${policy.members.program} members; sign in with ${policy.site.name} (${policy.members.issuer})`, {
        action: name,
        members: { issuer: policy.members.issuer, program: policy.members.program },
      });
    }
    // SPEC §4.2 step 4: the token limits write and spend only. Reads follow the anonymous rule.
    if (rule.effect !== "read" && !p.actions.includes(name)) {
      throw new Refusal("action_not_allowed", `the person's token does not allow ${name}`, { action: name, allowed: p.actions });
    }
    if (kind !== "tool") {
      if (caller.offer || caller.accept) throw new Refusal("offer_invalid", "offers apply to tool calls only", { action: name });
      return;
    }

    const c = caller as Signed;
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const hash = argsHash(args);
    const eff = this.effective(rule, p);

    // SPEC §4.2 step 5, §11.4: the offer, and how it was decided.
    if (caller.accept !== undefined && !caller.offer) throw new Refusal("offer_invalid", "Agent-Policy-Accept needs an Agent-Policy-Offer", { action: name });
    const offer = caller.offer ? this.checkOffer(caller.offer, name, args, p) : undefined;
    const auto = offer && caller.accept !== undefined ? this.checkAutoAccept(offer, caller.accept, p) : undefined;
    // By default every offer goes to the person: a person-approved acceptance needs a proof, whatever the
    // action's `confirm` or the member's tier. An automatic one needs none: the conditions were checked.
    const needsConfirm = offer ? !auto : eff.confirm === "principal";

    // SPEC §5.3: the proof is checked before limits.
    const proofJti = needsConfirm && caller.proof ? await this.verifyProof(caller.proof, p.sub, c.jkt, name, hash, offer?.offer_id) : undefined;

    // SPEC §4.1, §4.3 (step 7): the person's own limits, priced by the site or by the offer's binding price.
    if (rule.require_person_limit && !p.limits[name]) {
      throw new Refusal("over_limit", `${policy.site.name} requires a personal limit for ${name} (require_person_limit), and the token gives none`, {
        action: name,
        limit: { amount: 0, currency: eff.ceiling?.currency ?? "USD", per: eff.ceiling?.per ?? "transaction", remaining: 0 },
      });
    }
    const price = this.price(name, rule, eff.ceiling, p, args, offer);
    if (price) this.checkLimits(c, p, name, eff.ceiling, price);

    if (needsConfirm) {
      if (proofJti) this.consumeProof(proofJti, this.confirmKey(p, c.jkt, name, hash, offer));
      else await this.confirm(c, p, name, args, price, offer);
    }
    if (offer) {
      offer.used = true;
      const at = new Date().toISOString();
      offer.accepted = auto ? { how: "auto", conditions: auto, at } : { how: "person", proof_jti: proofJti!, at };
    }
    if (price) this.spend.set(this.spentKey(p, c.jkt, name), [...(this.spend.get(this.spentKey(p, c.jkt, name)) ?? []), { t: Date.now(), amount: price.amount }]);
    caller.price = offer ? { ...offer.price } : undefined;
  }

  // --- SPEC §11 offers --------------------------------------------------------------------------

  /** Make an offer for an event (SPEC §11.2). Bound to `sub`, `grant_id` and the exact arguments. */
  createOffer(o: Omit<Offer, "offer_id" | "used" | "accepted" | "hold_until"> & { hold_until?: string }): Offer {
    const hold = this.opts.policy.events[o.eventType]?.hold ?? "PT30M";
    const offer: Offer = { hold_until: new Date(Date.now() + durationMs(hold)).toISOString(), ...o, offer_id: `of_${randomUUID().slice(0, 8)}`, used: false };
    this.offers.set(offer.offer_id, offer);
    return offer;
  }

  private checkOffer(id: string, action: string, args: Record<string, unknown>, p: Principal): Offer {
    const invalid = (why: string) => new Refusal("offer_invalid", `offer ${id} ${why}`, { action, offer_id: id });
    const o = this.offers.get(id);
    if (!o) throw invalid("is unknown");
    // SPEC §11.2: the event type's `offers` list is the only place that says which actions an offer can lead to.
    if (!(this.opts.policy.events[o.eventType]?.offers ?? []).includes(action)) throw invalid(`cannot be used: ${o.eventType} offers do not lead to ${action}`);
    if (o.used) throw invalid("has already been used");
    if (Date.parse(o.hold_until) < Date.now()) throw invalid("is past its hold_until");
    if (o.sub !== p.sub || o.grantId !== p.grantId) throw invalid("was made to a different person or grant");
    if (o.action !== action) throw invalid(`is for ${o.action}, not ${action}`);
    if (argsHash(o.args) !== argsHash(args)) throw invalid("was made for different arguments");
    return o;
  }

  /**
   * SPEC §11.4 automatic acceptance: the token's `auto_accept` for the offer's event type must name this
   * action, every condition must hold against the offer's facts, and the price must be 0. Returns the
   * conditions that held (recorded with the acceptance).
   */
  private checkAutoAccept(o: Offer, accept: string, p: Principal): Record<string, unknown> {
    const refuse = (why: string) => new Refusal("auto_accept_not_allowed", `offer ${o.offer_id}: ${why}`, { action: o.action, offer_id: o.offer_id });
    if (accept !== "auto") throw refuse(`Agent-Policy-Accept must be "auto", not "${accept}"`);
    const conditions = p.events[o.eventType]?.auto_accept?.[o.action];
    if (!conditions) throw refuse(`the person's token has no auto_accept for ${o.action} on ${o.eventType}; put the offer to the person`);
    const why = autoAcceptFailures(conditions, o);
    if (why.length) throw refuse(why.join("; "));
    return conditions;
  }

  // --- SPEC §4.3 limits -------------------------------------------------------------------------

  private spentKey = (p: Principal, jkt: string, action: string) => `${p.sub} ${jkt} ${action}`;

  private spentToday(key: string) {
    const now = Date.now();
    const recent = (this.spend.get(key) ?? []).filter((s) => s.t > now - DAY_MS);
    this.spend.set(key, recent);
    return recent.reduce((sum, s) => sum + s.amount, 0);
  }

  /** The site's price in the ceiling's currency, or undefined if no limit can apply to this call. */
  private price(action: string, rule: Rule, ceiling: Limit | undefined, p: Principal, args: Record<string, unknown>, offer?: Offer) {
    if (rule.effect !== "spend" && !ceiling && !p.limits[action] && !offer) return undefined;
    // SPEC §11.2: an offer's price is binding and replaces the action's server-quote.
    const q = offer ? offer.price : this.opts.quote(action, args);
    if (!q) {
      if (rule.effect !== "spend") return undefined; // a write with no price: nothing to count
      throw new Refusal("over_limit", `the site cannot price this ${action} request, so it cannot check the limit`, { action });
    }
    const currency = ceiling?.currency ?? q.currency;
    const amount = this.opts.convert(q.amount, q.currency, currency);
    if (amount === undefined) throw new Refusal("over_limit", `cannot convert ${q.currency} to ${currency}`, { action });
    return { amount, currency };
  }

  /** SPEC §4.3: every limit in its own period; refuse if any is exceeded; report the one with least left. */
  private checkLimits(c: Signed, p: Principal, action: string, ceiling: Limit | undefined, price: { amount: number; currency: string }) {
    const { amount, currency } = price;
    const key = this.spentKey(p, c.jkt, action);
    const limits: { limit: Limit; source: string }[] = [];
    if (ceiling) limits.push({ limit: ceiling, source: ceiling === this.opts.policy.actions[action]?.ceiling ? "site ceiling" : "tier ceiling" });
    const own = p.limits[action];
    if (own) {
      const converted = this.opts.convert(own.amount, own.currency, currency);
      if (converted === undefined) throw new Refusal("over_limit", `cannot convert the person's limit from ${own.currency} to ${currency}`, { action });
      limits.push({ limit: { ...own, amount: converted, currency }, source: "person's limit" });
    }
    const checked = limits.map((l) => ({ ...l, remaining: Math.max(0, l.limit.amount - (l.limit.per === "day" ? this.spentToday(key) : 0)) }));
    const exceeded = checked.filter((l) => amount > l.remaining);
    if (exceeded.length === 0) return;
    const t = checked.reduce((a, b) => (b.remaining < a.remaining ? b : a));
    throw new Refusal(
      "over_limit",
      `${amount} ${currency} is over the ${exceeded.map((e) => `${e.source} of ${e.limit.amount} ${currency} per ${e.limit.per}`).join(" and the ")}` +
        (t.limit.per === "day" ? ` (${t.remaining} left today)` : ""),
      { action, amount, limit: { amount: t.limit.amount, currency, per: t.limit.per, remaining: t.remaining } },
    );
  }

  // --- SPEC §5 confirmation -----------------------------------------------------------------------

  private confirmKey = (p: Principal, jkt: string, action: string, hash: string, offer?: Offer) => `${p.sub} ${jkt} ${action} ${hash} ${offer?.offer_id ?? ""}`;

  /** SPEC §5.3 when the call carries no proof. With an offer, this is how the offer is put to the person (§11.4). */
  private async confirm(caller: Signed, p: Principal, action: string, args: Record<string, unknown>, price?: { amount: number; currency: string }, offer?: Offer) {
    const hash = argsHash(args);
    const reqKey = this.confirmKey(p, caller.jkt, action, hash, offer);

    const openId = this.openConfirmation.get(reqKey);
    const open = openId ? this.confirmations.get(openId) : undefined;
    if (open) {
      await this.refresh(open);
      if (open.status === "denied") {
        this.openConfirmation.delete(reqKey); // once: the call after this starts a new confirmation
        throw new Refusal("confirmation_denied", "the person said no", { action, confirmation: this.publicConfirmation(open) });
      }
      if (open.status === "pending" || open.status === "approved") {
        throw new Refusal(
          "needs_confirmation",
          open.status === "approved" ? "the person approved; fetch the proof from status_url and retry with it" : "waiting for the person to approve",
          { action, confirmation: this.publicConfirmation(open) },
        );
      }
      // SPEC §5.3: expired unanswered: the person never said no, so the next call asks again.
      this.openConfirmation.delete(reqKey);
    }

    const iss = this.issuers.get(p.iss)!;
    const text = this.opts.describe(action, args);
    const display: DisplayCard = {
      site: this.opts.policy.site.name,
      action,
      summary: offer ? offer.display.summary : text.summary,
      ...(price ? { amount: price.amount, currency: price.currency } : {}), // always the site's own price (SPEC §5.1)
      items: offer ? [...text.items, { label: "Offer", value: offer.offer_id }, { label: "Held until", value: offer.hold_until }] : text.items,
    };
    const started = await iss.startConfirmation({
      client_id: this.opts.policy.site.origin,
      login_hint: p.sub,
      binding_message: display.summary, // SPEC §5.5: the summary only
      authorization_details: [{ type: "agent-policy-confirmation", agent: caller.agent, display }],
    });
    const c: Confirmation = {
      id: `c_${randomUUID().slice(0, 8)}`,
      sub: p.sub,
      jkt: caller.jkt,
      agent: caller.agent,
      iss: p.iss,
      action,
      argsHash: hash,
      authReqId: started.authReqId,
      // An offer's confirmation never outlives the offer's hold (README, v4 feedback).
      expires: Math.min(Date.now() + CONFIRMATION_TTL_MS, Date.now() + started.expiresIn * 1000, offer ? Date.parse(offer.hold_until) : Infinity),
      status: "pending",
      display,
      offerId: offer?.offer_id,
    };
    this.confirmations.set(c.id, c);
    this.openConfirmation.set(reqKey, c.id);
    throw new Refusal("needs_confirmation", `${display.summary}${price ? ` for ${price.amount} ${price.currency}` : ""} needs the person to approve`, {
      action,
      ...(offer ? { offer_id: offer.offer_id } : {}),
      confirmation: this.publicConfirmation(c),
    });
  }

  private publicConfirmation(c: Confirmation) {
    return {
      id: c.id,
      status_url: this.opts.policy.confirmation.status.replace("{id}", c.id),
      url: `${this.opts.policy.site.origin}/approve/${c.id}`, // SPEC §5.5 link fallback
      expires: new Date(c.expires).toISOString(),
      display: c.display,
    };
  }

  private async refresh(c: Confirmation) {
    if (c.status !== "pending") return;
    if (Date.now() > c.expires) {
      c.status = "expired";
      return;
    }
    c.status = await this.issuers.get(c.iss)!.confirmationStatus(c.authReqId);
    if (c.status === "approved") c.proof = await this.mintProof(c);
  }

  /** Test hook: let a pending confirmation run out. */
  expireConfirmation(id: string) {
    const c = this.confirmations.get(id);
    if (c) c.expires = Date.now() - 1;
  }

  /** SPEC §5.4: a JWS bound to sub, cnf.jkt, the action and the hash of the exact arguments. */
  private mintProof(c: Confirmation) {
    // `offer_id` is the demo's addition: §5.4 has no claim tying a proof to the offer it approved.
    return new SignJWT({ cnf: { jkt: c.jkt }, action: c.action, args_sha256: c.argsHash, confirmation_id: c.id, ...(c.offerId ? { offer_id: c.offerId } : {}) })
      .setProtectedHeader({ alg: "EdDSA", typ: PROOF_TYP })
      .setIssuer(this.opts.policy.site.origin)
      .setAudience(this.opts.policy.connect.mcp)
      .setSubject(c.sub)
      .setIssuedAt()
      .setExpirationTime(`${PROOF_TTL_S}s`)
      .setJti(randomUUID())
      .sign(this.proofKey.privateKey);
  }

  /** Returns the proof's jti if it matches this exact request; does not consume it. SPEC §5.3: else confirmation_mismatch. */
  private async verifyProof(proof: string, sub: string, jkt: string, action: string, hash: string, offerId?: string): Promise<string> {
    const mismatch = (why: string) =>
      new Refusal("confirmation_mismatch", `the confirmation proof ${why}; the person was not asked again and the proof was not used up`, { action });
    let claims;
    try {
      ({ payload: claims } = await jwtVerify(proof, this.proofKey.publicKey, {
        issuer: this.opts.policy.site.origin,
        audience: this.opts.policy.connect.mcp,
        typ: PROOF_TYP,
      }));
    } catch (err) {
      throw mismatch(`is not valid (${(err as Error).message})`);
    }
    if (claims.sub !== sub) throw mismatch("was issued for a different person");
    if ((claims.cnf as { jkt?: string } | undefined)?.jkt !== jkt) throw mismatch("was issued to a different agent key");
    if (claims.action !== action) throw mismatch(`was issued for ${claims.action}, not ${action}`);
    if (claims.args_sha256 !== hash) throw mismatch("does not match these arguments");
    if (claims.offer_id !== offerId) throw mismatch(claims.offer_id ? `was for offer ${claims.offer_id}` : "was not given for an offer");
    if (this.usedProofs.has(String(claims.jti))) throw mismatch("has already been used");
    return String(claims.jti);
  }

  private consumeProof(jti: string, reqKey: string) {
    this.usedProofs.add(jti); // single use
    this.openConfirmation.delete(reqKey);
  }

  /** GET confirmation.status: signed GETs; only the key that asked may read it (SPEC §5.2). */
  statusHandler() {
    return async (req: Request, res: Response) => {
      try {
        const caller = await this.authenticate(req);
        const c = this.confirmations.get(String(req.params.id));
        if (!c || c.jkt !== caller.jkt || (caller.principal && caller.principal.sub !== c.sub)) {
          res.status(404).json({ error: "not_found" });
          return;
        }
        await this.refresh(c);
        res.json({ id: c.id, status: c.status, expires: new Date(c.expires).toISOString(), ...(c.proof ? { proof: c.proof } : {}) });
      } catch (err) {
        if (err instanceof Refusal) err.send(res);
        else res.status(500).json({ error: String(err) });
      }
    };
  }

  // --- SPEC §11.1 is this grant still active? (before each event delivery) -------------------------------

  /** This site's revocation list first, then introspection of the latest token seen for the grant. */
  async grantActive(g: GrantSeen): Promise<{ active: boolean; why?: string }> {
    if (this.revoked.has(g.grantId)) return { active: false, why: "grant revoked here" };
    const iss = this.issuers.get(g.iss);
    if (!iss || !(await iss.introspect(g.token))) return { active: false, why: "the authorization server says the grant is not active" };
    return { active: true };
  }

  // --- SPEC §7 site revocation endpoint ---------------------------------------------------------------

  /**
   * POST revoke.endpoint with the bound token in Authorization, signed under §3.2. Revokes the grant here
   * (every token from it gets agent_revoked) and forwards the revocation to the AS (RFC 7009).
   */
  revokeHandler() {
    return async (req: Request, res: Response) => {
      try {
        const caller = await this.authenticate(req);
        const p = caller.principal;
        if (!p) {
          throw new Refusal("invalid_token", "send the bound token to revoke in Authorization", { authorization: this.prm }, {
            "WWW-Authenticate": `Bearer resource_metadata="${this.prm}"`,
          });
        }
        this.revoked.add(p.grantId);
        await this.issuers.get(p.iss)!.revoke(p.token);
        res.json({ revoked: { grant_id: p.grantId, sub: p.sub }, forwarded_to: p.iss });
      } catch (err) {
        if (err instanceof Refusal) err.send(res);
        else res.status(500).json({ error: String(err) });
      }
    };
  }
}

function asSignatureRefusal(err: unknown): Refusal {
  if (err instanceof Refusal) return err;
  const e = err as Error & { cause?: Error };
  return new Refusal("invalid_signature", e.cause?.message ? `${e.message}: ${e.cause.message}` : e.message);
}

async function defaultFetchDirectory(url: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`key directory ${url} returned ${res.status}`);
  return (await res.json()) as { keys: JWK[] };
}
