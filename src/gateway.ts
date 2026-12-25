// The Agent Policy gateway: sits in front of the MCP endpoint and enforces agent-policy.json.
//
// Per HTTP request (`authenticate`; refusals are HTTP 401/429, SPEC §6). SPEC §4.2 step 1: each request is
// counted against its rate as soon as the identity it is counted by is verified, and before anything that
// costs a network call or the person's attention (introspection, confirmation):
//   (a) unsigned §4.2       `defaults.unsigned`; rate per IP address, before anything else.
//   (b) agent    §3.1/§3.2  verify the one Web Bot Auth signature (tag="web-bot-auth"). With a person's
//                           token it must also cover @method, @target-uri, content-digest, authorization and
//                           the Agent-Policy-Confirmation / -Offer / -Accept headers when present, carry a
//                           nonce, and last at most 60 s. 30 s of clock skew is allowed.
//   (c) person   §3.3       verify the JWT locally against one of the trusted issuers (`aud` = MCP resource
//                           URI). Its `authorization_details` is a copy of the grant as of `iat` (§7), and
//                           `membership` counts only from `members.issuer` (§10).
//   (d) binding  §3.3       `act.sub` = Signature-Agent, `cnf.jkt` = signing keyid.
//   (e) rate     §4.2       signed per agent key, with a person per (person, key).
//   (f) revoked? §7         this site's own list first, then introspection at the AS. A grant revoked at
//                           either is `agent_revoked` (in-band, from `permit`).
// Key directories (§3.2) are cached for their max-age and fetched at most once a second per directory,
// whatever the keyid or address, and directories not fetched in the last day are capped in total
// (`defaults.rate.new_directories`, v8); a key that revoked itself at this site (§7) is refused before any fetch.
// Per JSON-RPC message (`guard`; refusals are MCP tool results or JSON-RPC errors -32040, SPEC §6):
//   (g) permit   §4         lifecycle always passes; tools/call against `actions`, resources/read against
//                           `resources`, the rest against `methods`; precedence §4.2: members §10, the
//                           token's actions, tier overrides, then the offer (§11.4: person-approved with a
//                           proof, or automatic within `auto_accept`) or confirmation proof (§5.3), before
//                           limits (§4.3); then a new confirmation (§5) if one is needed. An offer's
//                           confirmation lists every open offer from its event, and the person's pick on
//                           the card is the approval (§11.4). Write and spend, and automatic acceptance,
//                           use the person's permissions as they are now (v8, §7): the newest answer about
//                           the grant still within the AS's `agent_policy_grant_max_age` (the token's copy,
//                           or grant status, kept and reused), and that answer wins where they differ.
import type { Request, Response, NextFunction } from "express";
import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { SignJWT, calculateJwkThumbprint, decodeJwt, jwtVerify, type JWK, type JWTVerifyGetKey } from "jose";
import { verify as verifyWebBotAuth, HTTP_MESSAGE_SIGNATURES_DIRECTORY, type RequestDescriptor } from "web-bot-auth";
import { verifierFromJWK } from "web-bot-auth/crypto";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { autoAcceptFailures, durationMs, isLifecycle, matchResource, minDecisionMs, parseRate, type AgentPolicy, type Confirm, type Limit, type OfferFacts, type Rule } from "./policy.ts";
import { argsHash, contentDigest } from "./keys.ts";
import { tokenClock } from "./clock.ts";
import type { AgentPolicyDetails, ConfirmRequest, DisplayCard, DisplayChoice, EventSubscription, Membership } from "./auth-server.ts";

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
  | "grant_status_unavailable"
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
  /** SPEC §7 grant status: is the grant still active, and what does it allow now? By grant_id. */
  grantStatus: (
    grantId: string,
    resource: string,
  ) => Promise<{ active: boolean; sub?: string; act?: { sub?: string }; cnf?: { jkt?: string }; authorization_details?: AgentPolicyDetails[] }>;
  /** SPEC §7 (v8): the AS's `agent_policy_grant_max_age`: how long an answer about a grant may be relied on (≤ 60 s). */
  grantMaxAgeS: () => Promise<number>;
  /** SPEC §5.5 (v8): withdraw a card from the person's app; false if the AS can't (no cancel endpoint). */
  cancelConfirmation?: (authReqId: string) => Promise<boolean>;
  /** RFC 7009: the site endpoint forwards revocations here (SPEC §7). */
  revoke: (token: string) => Promise<void>;
  /** SPEC §5.5: the site asks the person through their AS (CIBA). */
  startConfirmation: (r: ConfirmRequest) => Promise<{ authReqId: string; expiresIn: number }>;
  /** `choice`: the offer_id the person picked on a card with choices (SPEC §11.4). */
  confirmationStatus: (authReqId: string) => Promise<{ status: "pending" | "approved" | "denied"; choice?: string }>;
}

/**
 * What the gateway learns about a grant from a verified token; the site's events use it (SPEC §11.1).
 * No token is kept: before each delivery the site asks the AS about the grant itself (SPEC §7).
 */
export interface GrantSeen {
  grantId: string;
  sub: string;
  iss: string;
  agent: string;
  jkt: string;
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
  /** The site's client_id at every AS (its Client ID Metadata Document URL, SPEC §5.5). */
  clientId?: string;
  /** SPEC §3.2: the least time between two fetches of one key directory, whatever the keyid or address (default 1000 ms). */
  directoryRefetchMs?: number;
  /** SPEC §3.2 (MAY): also limit, per IP address, how often a request may make the gateway fetch a key directory. Off by default. */
  directoryFetchRate?: string;
  /** SPEC §3.2 (v8): override `defaults.rate.new_directories` (tests). */
  newDirectoryRate?: string;
}

/** SPEC §7 (v8): the person's permissions, from one answer about the grant: the token's copy or a grant status answer. */
export interface GrantAnswer {
  source: "token" | "grant_status";
  /** When the answer was given (the token's `iat`, or when grant status answered), on the token clock. */
  at: number;
  actions: string[];
  limits: Record<string, Limit>;
  events: Record<string, EventSubscription>;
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
  /** The token's `iat` (ms, token clock): its copy of the grant is an answer given then (SPEC §7). */
  iat: number;
  /** The token's own copy of `actions`, `limits` and `events`, kept when the current answer replaces them. */
  tokenCopy?: { actions: string[]; limits: Record<string, Limit>; events: Record<string, EventSubscription> };
  /** SPEC §7 (v8): the answer about the grant this request was decided on. */
  current?: GrantAnswer;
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
  status: "pending" | "approved" | "denied" | "expired" | "cancelled";
  proof?: string;
  /** Its proof has been used (SPEC §5.4: single use). */
  used?: boolean;
  display: DisplayCard;
  /** Set when the person is being asked about an event's offers (SPEC §11.4): the event, and the offers on the card. */
  eventId?: string;
  choices?: string[];
  /** The offer the proof is bound to (SPEC §5.4 `offer_id`): the person's pick. */
  offerId?: string;
  /** No later than the earliest `hold_until` on the card (SPEC §5.1). */
  holdUntil?: number;
}

/** SPEC §11.2 offer, as the site keeps it. */
export interface Offer {
  offer_id: string;
  /** The event type it was made in: picks the person's `auto_accept` entry and `min_decision` (SPEC §11.4). */
  eventType: string;
  /** The event it was made in: its offers go on one card (SPEC §11.4). */
  eventId: string;
  eventSummary: string;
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
/** SPEC §3.2: how long a fetched key directory is kept (the operator's max-age; the demo operator sends 60). */
const DIRECTORY_MAX_AGE_MS = 60_000;
/** SPEC §3.2: at most one fetch of a given key directory per this long. */
export const DIRECTORY_REFETCH_MS = 1_000;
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
  /** SPEC §4.3: spend held for open confirmations, by confirmation id (released on use, denial or expiry). */
  private reservations = new Map<string, { key: string; amount: number; until: number }[]>();
  /** SPEC §3.2: fetched key directories, by URL. */
  private directories = new Map<string, { keys: JWK[]; until: number }>();
  private directoryFetches = new Map<string, number[]>(); // ip -> fetch times (optional per-IP budget)
  private lastDirectoryFetch = new Map<string, number>(); // directory URL -> last fetch (SPEC §3.2)
  /** SPEC §3.2 (v8): directories fetched successfully, and when; one not fetched in the last day counts as new. */
  private knownDirectories = new Map<string, number>();
  private newDirectoryFetches: number[] = [];
  private newDirectoryRate;
  /** SPEC §7 (v8): the newest grant status answer per grant, reused while it is fresh (the AS's max-age). */
  private grantAnswers = new Map<string, GrantAnswer>();
  /** How many times this gateway has asked grant status (tests). */
  grantStatusAsks = 0;
  /** SPEC §7: keys that revoked themselves at this site, by keyid. Refused before any directory fetch. */
  readonly revokedKeys = new Set<string>();
  private directoryRate;
  private refetchMs: number;
  private rates;
  private proofKey: { privateKey: KeyObject; publicKey: KeyObject };
  private issuers: Map<string, TrustedIssuer>;

  constructor(private opts: GatewayOptions) {
    this.rates = {
      unsigned: parseRate(opts.policy.defaults.rate.unsigned),
      anonymous: parseRate(opts.policy.defaults.rate.anonymous),
      with_principal: parseRate(opts.policy.defaults.rate.with_principal),
    };
    this.directoryRate = opts.directoryFetchRate ? parseRate(opts.directoryFetchRate) : undefined;
    this.newDirectoryRate = parseRate(opts.newDirectoryRate ?? opts.policy.defaults.rate.new_directories);
    this.refetchMs = opts.directoryRefetchMs ?? DIRECTORY_REFETCH_MS;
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
        // SPEC §6, §12.2 (v8): say where the rules are, for an agent that found this site through agents.txt.
        throw new Refusal("invalid_signature", "unsigned requests are refused here (defaults.unsigned: deny); sign with Web Bot Auth", {
          policy: new URL("/.well-known/agent-policy.json", this.opts.policy.site.origin).href,
        });
      }
      caller = { signed: false, ip };
      this.checkRate(caller); // SPEC §4.2 step 1: per IP, before anything else
    } else {
      caller = { signed: true, ip, ...(await this.verifySignature(req, hasToken)) };
      if (hasToken) caller.principal = await this.verifyPrincipal(req, caller as Signed);
      // SPEC §4.2 step 1: per key (or per person and key) as soon as that is verified, and before
      // introspection, so refused and flooding requests count and cost the AS nothing.
      this.checkRate(caller);
      if (caller.principal) await this.checkRevoked(caller.principal, caller as Signed);
    }
    caller.proof = req.get(CONFIRMATION_HEADER);
    caller.offer = req.get(OFFER_HEADER);
    caller.accept = req.get(ACCEPT_HEADER);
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

  /**
   * The key that signed: look `keyid` up in the directory named by Signature-Agent (SPEC §3.2). Directories
   * are cached for their max-age. A request whose key is not in the cached copy (or with no cached copy)
   * makes the gateway fetch the directory, which costs a network call before anything is verified, so one
   * directory is fetched at most once per `directoryRefetchMs`, whatever the keyid or address: a flood of
   * made-up keyids costs the site one fetch a second, and an operator's honest new keys (published before
   * use) wait at most that long. Optionally, fetches are also counted per IP address.
   */
  private async resolveKey(agentUri: string | undefined, keyid: string | undefined, ip: string, onRate: (r: Refusal) => void) {
    if (!agentUri || !keyid) throw new Error("signature needs a keyid and a Signature-Agent");
    const dirUrl = new URL(HTTP_MESSAGE_SIGNATURES_DIRECTORY, agentUri).href;
    const find = async (keys: JWK[]) => {
      for (const key of keys) if ((await calculateJwkThumbprint(key, "sha256")) === keyid) return key;
      return undefined;
    };
    // SPEC §7: a key that revoked itself here is refused at once, without a fetch.
    if (this.revokedKeys.has(keyid)) throw new Error(`key ${keyid} was revoked at this site by its holder (§7)`);
    const cached = this.directories.get(dirUrl);
    let key = cached && cached.until > Date.now() ? await find(cached.keys) : undefined;
    if (!key) {
      const now = Date.now();
      const limited = (detail: string, retryAfter: number) => {
        const r = new Refusal("rate_limited", detail, { retry_after: retryAfter }, { "Retry-After": String(retryAfter) });
        onRate(r);
        return r;
      };
      // SPEC §3.2: per directory, whatever the keyid or address.
      const last = this.lastDirectoryFetch.get(dirUrl);
      if (last !== undefined && now - last < this.refetchMs) {
        throw limited(`${agentUri}'s key directory was fetched less than ${this.refetchMs / 1000} s ago and does not list this key; retry (§3.2)`, Math.max(1, Math.ceil((last + this.refetchMs - now) / 1000)));
      }
      // SPEC §3.2 (v8): directories this site has not fetched in the last day are capped in total, whatever
      // the address or Signature-Agent, so naming many made-up operators can't make it fetch without bound.
      const known = this.knownDirectories.get(dirUrl);
      const isNew = known === undefined || now - known > DAY_MS;
      if (isNew) {
        this.newDirectoryFetches = this.newDirectoryFetches.filter((t) => t > now - this.newDirectoryRate.windowMs);
        if (this.newDirectoryFetches.length >= this.newDirectoryRate.count) {
          throw limited(
            `too many key directories this site has not seen before (defaults.rate.new_directories ${this.opts.newDirectoryRate ?? this.opts.policy.defaults.rate.new_directories}); retry (§3.2)`,
            Math.max(1, Math.ceil((this.newDirectoryFetches[0] + this.newDirectoryRate.windowMs - now) / 1000)),
          );
        }
        this.newDirectoryFetches.push(now);
      }
      if (this.directoryRate) {
        const recent = (this.directoryFetches.get(ip) ?? []).filter((t) => t > now - this.directoryRate!.windowMs);
        if (recent.length >= this.directoryRate.count) {
          throw limited("too many key directory fetches from this address (§3.2)", Math.max(1, Math.ceil((recent[0] + this.directoryRate.windowMs - now) / 1000)));
        }
        recent.push(now);
        this.directoryFetches.set(ip, recent);
      }
      this.lastDirectoryFetch.set(dirUrl, now);
      const dir = await (this.opts.fetchDirectory ?? defaultFetchDirectory)(dirUrl);
      this.directories.set(dirUrl, { keys: dir.keys, until: now + DIRECTORY_MAX_AGE_MS });
      this.knownDirectories.set(dirUrl, now);
      key = await find(dir.keys);
    }
    if (!key) throw new Error(`key ${keyid} is not in ${agentUri}'s key directory`);
    return verifierFromJWK(key as any);
  }

  /** Demo and test hook: the cached key directories' max-age has passed (SPEC §7 key compromise). */
  expireDirectoryCache() {
    this.directories.clear();
    this.lastDirectoryFetch.clear();
  }

  /**
   * SPEC §3.2: one Web Bot Auth signature, verified with Cloudflare's `web-bot-auth` library. A site that
   * only checks plain Web Bot Auth would accept every request the demo agent sends; a site that honours
   * tokens adds `requiredComponents`, `nonce` and the 60 s rule.
   */
  private async verifySignature(req: Request, hasToken: boolean, selfRevocation = false): Promise<{ agent: string; jkt: string }> {
    this.checkDigest(req, hasToken || selfRevocation);
    // SPEC §7: a key's revocation of itself must cover its body and carry a nonce, like a request with a token.
    const required = hasToken ? [...TOKEN_COMPONENTS, ...OPTIONAL_COMPONENTS.filter((h) => req.get(h))] : selfRevocation ? ["content-digest"] : [];
    let rateRefusal: Refusal | undefined;
    try {
      const v = await verifyWebBotAuth(this.descriptor(req), {
        algorithms: ["ed25519"],
        requiredComponents: required,
        requiredParameters: hasToken || selfRevocation ? ["nonce"] : [],
        clockSkew: CLOCK_SKEW_S,
        resolver: (c) => this.resolveKey(c.signatureAgent?.uri, c.keyid, req.ip ?? "unknown", (r) => (rateRefusal = r)),
      });
      if (!v.signatureAgent) throw new Error("Signature-Agent must be signed");
      const lifetime = (v.expires.getTime() - v.created.getTime()) / 1000;
      if (hasToken && lifetime > MAX_SIGNATURE_LIFETIME_S) throw new Error(`expires must be at most ${MAX_SIGNATURE_LIFETIME_S} s after created (§3.2)`);
      if (v.nonce) this.checkNonce(v.nonce, v.expires.getTime() + CLOCK_SKEW_S * 1000); // kept until expires + skew (§3.2)
      return { agent: v.signatureAgent.uri, jkt: v.keyid };
    } catch (err) {
      throw rateRefusal ?? asSignatureRefusal(err);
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
        currentDate: tokenClock.date(),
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

    const details = ((claims.authorization_details as AgentPolicyDetails[] | undefined) ?? []).filter((d) => d.type === "agent-policy");
    // SPEC §10: honour `membership` only from `members.issuer`; ignore it from anyone else.
    const membership = iss.issuer === this.opts.policy.members.issuer ? (claims.membership as Membership | undefined) : undefined;
    const p: Principal = {
      sub: claims.sub,
      iss: iss.issuer,
      grantId,
      token,
      iat: Number(claims.iat ?? 0) * 1000,
      actions: details.flatMap((d) => d.actions ?? []),
      limits: Object.assign({}, ...details.map((d) => d.limits ?? {})),
      events: Object.assign({}, ...details.map((d) => d.events ?? {})),
      membership: membership && this.opts.policy.members.tiers.includes(membership.tier) ? membership : undefined,
    };
    return p;
  }

  /**
   * SPEC §7 check order: this site's own revocation list, then the AS. The JWT has already been checked for
   * signature, expiry and audience, so an inactive answer from introspection means revoked: that is
   * agent_revoked in-band, the same reason every site gives for the same grant.
   */
  private async checkRevoked(p: Principal, caller: Signed) {
    p.revoked = this.revoked.has(p.grantId) ? "here" : !(await this.issuers.get(p.iss)!.introspect(p.token)) ? "at the authorization server" : undefined;
    if (!p.revoked) this.opts.onGrant?.({ grantId: p.grantId, sub: p.sub, iss: p.iss, agent: caller.agent, jkt: caller.jkt, events: p.events });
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

  /** SPEC §4.2 step 6, §10: tier overrides can only relax `confirm` or raise `ceiling`. */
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

    // SPEC §4.2 steps 2-3 (step 1, rates, ran per HTTP request in `authenticate`).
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
    // SPEC §4.2 step 4, §10: member-only actions, before the token's action list.
    if (rule.audience === "members" && !p.membership) {
      throw new Refusal("members_only", `${name} is for ${policy.members.program} members; sign in with ${policy.site.name} (${policy.members.issuer})`, {
        action: name,
        members: { issuer: policy.members.issuer, program: policy.members.program },
      });
    }
    // SPEC §7 (v8): write and spend are decided on the person's permissions as they are now: the newest
    // fresh answer about the grant (the token's copy, or grant status). Reads read nothing from the grant.
    if (rule.effect !== "read") await this.currentGrant(p, caller as Signed, caller.accept !== undefined);
    // SPEC §4.2 step 5: the grant limits write and spend only. Reads follow the anonymous rule.
    if (rule.effect !== "read" && !p.actions.includes(name)) {
      const stale = p.current?.source === "grant_status" && !!p.tokenCopy?.actions.includes(name);
      throw new Refusal(
        "action_not_allowed",
        stale ? `the person no longer allows ${name} (grant status; the token's copy is out of date)` : `the person's token does not allow ${name}`,
        { action: name, allowed: p.actions, checked_against: p.current?.source ?? "token", ...(stale ? { token_out_of_date: true } : {}) },
      );
    }
    if (kind !== "tool") {
      if (caller.offer || caller.accept) throw new Refusal("offer_invalid", "offers apply to tool calls only", { action: name });
      return;
    }

    const c = caller as Signed;
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const hash = argsHash(args);
    const eff = this.effective(rule, p); // SPEC §4.2 step 6: tier overrides decide `confirm` and the ceiling

    // SPEC §4.2 step 7, §11.4: the offer, and how it was decided.
    if (caller.accept !== undefined && !caller.offer) throw new Refusal("offer_invalid", "Agent-Policy-Accept needs an Agent-Policy-Offer", { action: name });
    // SPEC §11.4 (v8): one way of deciding per call, so the site's record of who decided is never ambiguous.
    if (caller.accept !== undefined && caller.proof) {
      throw new Refusal("offer_invalid", "send Agent-Policy-Accept: auto or a confirmation proof, not both; the proof was not used up", { action: name, offer_id: caller.offer });
    }
    // Starting a card (an offer, no proof, not automatic): the offer sent only names the event; its own hold
    // and limits are checked with the event's other offers when the card is drawn (SPEC §11.4).
    const startsCard = !!caller.offer && caller.accept === undefined && !caller.proof;
    const offer = caller.offer ? this.checkOffer(caller.offer, name, args, p, { holdLater: startsCard }) : undefined;
    const auto = offer && caller.accept !== undefined ? await this.checkAutoAccept(offer, caller.accept, p, c) : undefined;
    // By default every offer goes to the person: a person-approved acceptance needs a proof, whatever the
    // action's `confirm` or the member's tier. An automatic one needs none: the conditions were checked.
    const needsConfirm = offer ? !auto : eff.confirm === "principal";

    // SPEC §5.3: the proof is checked before limits.
    const proved = needsConfirm && caller.proof ? await this.verifyProof(caller.proof, p.sub, c.jkt, name, hash, offer?.offer_id) : undefined;
    const proofJti = proved?.jti;

    // SPEC §4.1, §4.3 (step 8): the person's own limits, priced by the site or by the offer's binding price.
    if (rule.require_person_limit && !p.limits[name]) {
      throw new Refusal("over_limit", `${policy.site.name} requires a personal limit for ${name} (require_person_limit), and the token gives none`, {
        action: name,
        limit: { amount: 0, currency: eff.ceiling?.currency ?? "USD", per: eff.ceiling?.per ?? "transaction", remaining: 0 },
      });
    }
    const price = this.price(name, rule, eff.ceiling, p, args, offer);
    if (startsCard) {
      await this.confirm(c, p, name, args, price, offer); // always refuses: needs_confirmation (or why not)
      return;
    }
    // SPEC §4.3: an approved call uses the spend its confirmation held, so other calls can't take it meanwhile.
    // The same request's own open confirmation does not count against it either.
    if (price) this.checkLimits(c, p, name, eff.ceiling, price, proved?.confirmationId ?? this.openConfirmation.get(this.confirmKey(p, c.jkt, name, hash, offer)));

    if (needsConfirm) {
      if (proved) this.consumeProof(proved.jti, this.confirmKey(p, c.jkt, name, hash, offer), proved.confirmationId);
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
  createOffer(o: Omit<Offer, "offer_id" | "used" | "accepted" | "hold_until" | "eventId" | "eventSummary"> & { hold_until?: string; eventId?: string; eventSummary?: string }): Offer {
    const hold = this.opts.policy.events[o.eventType]?.hold ?? "PT30M";
    const offer_id = `of_${randomUUID().slice(0, 8)}`;
    const offer: Offer = { hold_until: new Date(Date.now() + durationMs(hold)).toISOString(), eventId: offer_id, eventSummary: o.display.summary, ...o, offer_id, used: false };
    this.offers.set(offer.offer_id, offer);
    return offer;
  }

  private checkOffer(id: string, action: string, args: Record<string, unknown>, p: Principal, opts: { holdLater?: boolean } = {}): Offer {
    const invalid = (why: string) => new Refusal("offer_invalid", `offer ${id} ${why}`, { action, offer_id: id });
    const o = this.offers.get(id);
    if (!o) throw invalid("is unknown");
    // SPEC §11.2: the event type's `offers` list is the only place that says which actions an offer can lead to.
    if (!(this.opts.policy.events[o.eventType]?.offers ?? []).includes(action)) throw invalid(`cannot be used: ${o.eventType} offers do not lead to ${action}`);
    if (o.used) throw invalid("has already been used");
    if (!opts.holdLater && Date.parse(o.hold_until) < Date.now()) throw invalid("is past its hold_until");
    if (o.sub !== p.sub || o.grantId !== p.grantId) throw invalid("was made to a different person or grant");
    if (o.action !== action) throw invalid(`is for ${o.action}, not ${action}`);
    if (argsHash(o.args) !== argsHash(args)) throw invalid("was made for different arguments");
    return o;
  }

  /**
   * SPEC §11.4 automatic acceptance: the person's `auto_accept` for the offer's event type, as it is now,
   * must name this action, every condition must hold against the offer's facts, and the price must be 0.
   * "As it is now" is the grant status (SPEC §7), asked for this call: the person may have changed or
   * turned off the rule at their AS since the token was issued, and the token's copy is not used. If grant
   * status can't be had, or names another person, agent or key, the call is refused (fails closed: the
   * agent puts the offer to the person). Returns the conditions that held (recorded with the acceptance).
   */
  private async checkAutoAccept(o: Offer, accept: string, p: Principal, c: Signed): Promise<Record<string, unknown>> {
    const refuse = (why: string, stale = false) =>
      new Refusal("auto_accept_not_allowed", `offer ${o.offer_id}: ${why}`, {
        action: o.action,
        offer_id: o.offer_id,
        checked_against: p.current?.source ?? "grant_status",
        ...(stale ? { token_out_of_date: true } : {}),
      });
    if (accept !== "auto") throw refuse(`Agent-Policy-Accept must be "auto", not "${accept}"`);
    const cur = p.current ?? (await this.currentGrant(p, c, true));
    const conditions = cur.events[o.eventType]?.auto_accept?.[o.action];
    if (!conditions) {
      const inToken = cur.source === "grant_status" && !!p.tokenCopy?.events[o.eventType]?.auto_accept?.[o.action];
      throw refuse(
        inToken
          ? `the person has turned off auto_accept for ${o.action} on ${o.eventType} (grant status; the token's copy is out of date); put the offer to the person`
          : `the person has no auto_accept for ${o.action} on ${o.eventType}; put the offer to the person`,
        inToken,
      );
    }
    const why = autoAcceptFailures(conditions, o);
    if (why.length) {
      const tokenRule = p.tokenCopy?.events[o.eventType]?.auto_accept?.[o.action];
      throw refuse(why.join("; "), cur.source === "grant_status" && JSON.stringify(tokenRule) !== JSON.stringify(conditions));
    }
    return conditions;
  }

  // --- SPEC §7 (v8) the person's permissions as they are now ---------------------------------------

  /**
   * SPEC §7 (v8): the grant decides; a token carries a copy of it as of its `iat`. A write or spend is
   * checked against the newest answer about the grant that is still fresh (no older than the AS's
   * `agent_policy_grant_max_age`, at most 60 s): the token's own copy, or a grant status answer this site
   * keeps. If neither is fresh, the site asks grant status now and keeps the answer. Where the answer
   * differs from the token's copy, the answer wins, in both directions. Grant status that can't be had is
   * `grant_status_unavailable` (or, for an automatic acceptance, `auto_accept_not_allowed`: the offer goes
   * to the person); an inactive grant is `agent_revoked`. The answer replaces the token's
   * `actions`, `limits` and `events` on `p` for the rest of this request.
   */
  private async currentGrant(p: Principal, c: Signed, auto: boolean): Promise<GrantAnswer> {
    if (p.current) return p.current;
    const iss = this.issuers.get(p.iss)!;
    const maxAgeMs = (await iss.grantMaxAgeS().catch(() => 0)) * 1000;
    const now = tokenClock.now();
    const fromToken: GrantAnswer = { source: "token", at: p.iat, actions: p.actions, limits: p.limits, events: p.events };
    const kept = this.grantAnswers.get(p.grantId);
    let answer = [fromToken, kept]
      .filter((a): a is GrantAnswer => !!a && now - a.at >= 0 && now - a.at < maxAgeMs)
      .sort((a, b) => b.at - a.at)[0];
    if (!answer) {
      const unavailable = (why: string) =>
        auto
          ? new Refusal("auto_accept_not_allowed", `${why}; put the offer to the person`, { checked_against: "grant_status" })
          : new Refusal("grant_status_unavailable", `${why}; try again shortly`, { checked_against: "grant_status", retry_after: 5 });
      let st: Awaited<ReturnType<TrustedIssuer["grantStatus"]>>;
      try {
        this.grantStatusAsks++;
        st = await iss.grantStatus(p.grantId, this.opts.policy.connect.mcp);
      } catch {
        throw unavailable("the person's authorization server did not answer grant status, and this site has no fresh answer about the grant");
      }
      if (!st.active) {
        p.revoked = "at the authorization server";
        throw new Refusal("agent_revoked", "the person's grant to this agent is not active (grant status)", { grant_id: p.grantId });
      }
      if (st.sub !== p.sub || st.act?.sub !== c.agent || st.cnf?.jkt !== c.jkt) throw new Refusal("agent_revoked", "grant status names a different person, agent or key", { grant_id: p.grantId });
      answer = { source: "grant_status", at: now, ...detailsOf(st.authorization_details) };
      this.grantAnswers.set(p.grantId, answer);
    }
    p.tokenCopy = { actions: p.actions, limits: p.limits, events: p.events };
    p.actions = answer.actions;
    p.limits = answer.limits;
    p.events = answer.events;
    p.current = answer;
    return answer;
  }

  // --- SPEC §4.3 limits -------------------------------------------------------------------------

  private spentKey = (p: Principal, jkt: string, action: string) => `${p.sub} ${jkt} ${action}`;

  /** Spent in the last 24 h, plus what open confirmations hold (SPEC §4.3), except `exceptConfirmation`'s. */
  private spentToday(key: string, exceptConfirmation?: string) {
    const now = Date.now();
    const recent = (this.spend.get(key) ?? []).filter((s) => s.t > now - DAY_MS);
    this.spend.set(key, recent);
    let held = 0;
    for (const [id, rs] of this.reservations) {
      if (id === exceptConfirmation) continue;
      for (const r of rs) if (r.key === key && r.until > now) held += r.amount;
    }
    return recent.reduce((sum, s) => sum + s.amount, 0) + held;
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
  private checkLimits(c: Signed, p: Principal, action: string, ceiling: Limit | undefined, price: { amount: number; currency: string }, exceptConfirmation?: string) {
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
    const checked = limits.map((l) => ({ ...l, remaining: Math.max(0, l.limit.amount - (l.limit.per === "day" ? this.spentToday(key, exceptConfirmation) : 0)) }));
    const exceeded = checked.filter((l) => amount > l.remaining);
    if (exceeded.length === 0) return;
    const t = checked.reduce((a, b) => (b.remaining < a.remaining ? b : a));
    throw new Refusal(
      "over_limit",
      `${amount} ${currency} is over the ${exceeded.map((e) => `${e.source} of ${e.limit.amount} ${currency} per ${e.limit.per}`).join(" and the ")}` +
        (t.limit.per === "day" ? ` (${t.remaining} left today)` : ""),
      {
        action,
        amount,
        limit: { amount: t.limit.amount, currency, per: t.limit.per, remaining: t.remaining },
        ...(p.current ? { checked_against: p.current.source } : {}),
        // SPEC §7 (v8): the person changed this limit at their AS since the token was issued.
        ...(p.current?.source === "grant_status" && JSON.stringify(p.tokenCopy?.limits[action]) !== JSON.stringify(p.limits[action]) ? { token_out_of_date: true } : {}),
      },
    );
  }

  // --- SPEC §5 confirmation -----------------------------------------------------------------------

  /** One open confirmation per (person, key, action, args); for offers, one per (person, key, event): every offer of the event is on its card. */
  private confirmKey = (p: Principal, jkt: string, action: string, hash: string, offer?: Offer) =>
    offer ? `${p.sub} ${jkt} event ${offer.eventId}` : `${p.sub} ${jkt} ${action} ${hash}`;

  /**
   * SPEC §11.4: the offers to put on one card: every open offer from the event the agent named (through any
   * one of its offers) for this person and grant that the call could run: at least the event type's
   * `min_decision` left on its hold, and its price within the limits now. If none qualifies, the refusal is the one the
   * offer the agent sent would get.
   */
  private choicesFor(offer: Offer, c: Signed, p: Principal): Offer[] {
    const now = Date.now();
    const why = (o: Offer): Refusal | undefined => {
      if (Date.parse(o.hold_until) < now) return new Refusal("offer_invalid", `offer ${o.offer_id} is past its hold_until`, { action: o.action, offer_id: o.offer_id });
      // SPEC §11.4: the event type's min_decision (at least PT2M).
      const min = minDecisionMs(this.opts.policy, o.eventType);
      if (Date.parse(o.hold_until) - now < min) {
        return new Refusal("offer_invalid", `offer ${o.offer_id} has less than ${min / 60_000} minutes left on its hold (${o.eventType} min_decision), too little to ask the person`, {
          action: o.action,
          offer_id: o.offer_id,
        });
      }
      const rule = this.opts.policy.actions[o.action];
      if (!rule) return new Refusal("unknown_action", `${o.action} is not covered by agent-policy.json`);
      try {
        const eff = this.effective(rule, p);
        const price = this.price(o.action, rule, eff.ceiling, p, o.args, o);
        if (price) this.checkLimits(c, p, o.action, eff.ceiling, price);
        return undefined;
      } catch (e) {
        if (e instanceof Refusal) return e;
        throw e;
      }
    };
    const sameEvent = [...this.offers.values()].filter(
      (o) => o.eventId === offer.eventId && o.sub === p.sub && o.grantId === p.grantId && !o.used && p.actions.includes(o.action),
    );
    const allowed = sameEvent.filter((o) => !why(o));
    if (allowed.length === 0) throw why(offer)!;
    return allowed.sort((a, b) => this.eventOrder(a) - this.eventOrder(b));
  }

  /** Offers keep the order the event listed them in. */
  private eventOrder(o: Offer) {
    return [...this.offers.keys()].indexOf(o.offer_id);
  }

  /**
   * SPEC §5.3 when the call carries no proof. With an offer, this is how the event's offers are put to the
   * person (§11.4): one card with every open offer as a choice; picking one is the approval.
   */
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
    const offers = offer ? this.choicesFor(offer, caller, p) : [];
    const choices: DisplayChoice[] = offers.map((o) => ({ offer_id: o.offer_id, action: o.action, summary: o.display.summary, ...o.price, hold_until: o.hold_until }));
    // SPEC §5.1: a confirmation never outlives the hold of an offer on its card.
    const holdUntil = offer ? Math.min(...offers.map((o) => Date.parse(o.hold_until))) : undefined;
    const only = offers.length === 1 ? offers[0] : undefined;
    const onlyText = only ? this.opts.describe(only.action, only.args) : undefined;
    const display: DisplayCard = offer
      ? {
          site: this.opts.policy.site.name,
          action,
          summary: only ? only.display.summary : `${offer.eventSummary}: choose one of ${offers.length}`,
          ...(only ? { amount: only.price.amount, currency: only.price.currency } : {}),
          items: only ? [...onlyText!.items, { label: "Offer", value: only.offer_id }, { label: "Held until", value: only.hold_until }] : [{ label: "Held until", value: new Date(holdUntil!).toISOString() }],
          choices,
        }
      : {
          site: this.opts.policy.site.name,
          action,
          summary: text.summary,
          ...(price ? { amount: price.amount, currency: price.currency } : {}), // always the site's own price (SPEC §5.1)
          items: text.items,
        };
    const started = await iss.startConfirmation({
      client_id: this.opts.clientId ?? this.opts.policy.site.origin,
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
      // SPEC §5.1: no later than the earliest hold_until of the offers on the card.
      expires: Math.min(Date.now() + CONFIRMATION_TTL_MS, Date.now() + started.expiresIn * 1000, holdUntil ?? Infinity),
      status: "pending",
      display,
      eventId: offer?.eventId,
      choices: offer ? offers.map((o) => o.offer_id) : undefined,
      holdUntil,
    };
    this.confirmations.set(c.id, c);
    this.openConfirmation.set(reqKey, c.id);
    // SPEC §4.3: hold the spend while the person decides (for a card with choices, the dearest choice per
    // action), so the call after the approval is not refused for a limit something else used meanwhile.
    const held = new Map<string, number>();
    if (offer) {
      for (const o of offers) {
        const rule = this.opts.policy.actions[o.action];
        const pr = this.price(o.action, rule, this.effective(rule, p).ceiling, p, o.args, o);
        const key = this.spentKey(p, caller.jkt, o.action);
        if (pr) held.set(key, Math.max(held.get(key) ?? 0, pr.amount));
      }
    } else if (price) held.set(this.spentKey(p, caller.jkt, action), price.amount);
    if (held.size) this.reservations.set(c.id, [...held].map(([key, amount]) => ({ key, amount, until: c.expires })));
    throw new Refusal("needs_confirmation", `${display.summary}${display.amount !== undefined ? ` for ${display.amount} ${display.currency}` : ""} needs the person to ${offers.length > 1 ? "choose" : "approve"}`, {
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
      this.reservations.delete(c.id);
      return;
    }
    const answer = await this.issuers.get(c.iss)!.confirmationStatus(c.authReqId);
    c.status = answer.status;
    if (c.status === "denied") this.reservations.delete(c.id);
    if (c.status === "approved" && c.choices) {
      // SPEC §11.4: the person's pick on the card is the approval; the proof is bound to that offer and its args.
      const chosen = answer.choice ? this.offers.get(answer.choice) : c.choices.length === 1 ? this.offers.get(c.choices[0]) : undefined;
      if (!chosen || !c.choices.includes(chosen.offer_id) || chosen.used) {
        c.status = "denied";
        this.reservations.delete(c.id);
        return;
      }
      c.offerId = chosen.offer_id;
      c.action = chosen.action;
      c.argsHash = argsHash(chosen.args);
    }
    if (c.status === "approved") {
      c.proof = await this.mintProof(c);
      // The hold lasts as long as the proof can be used; then it lapses on its own.
      const exp = Number(decodeJwt(c.proof).exp) * 1000;
      for (const r of this.reservations.get(c.id) ?? []) r.until = exp;
    } else if (c.status === "denied") this.reservations.delete(c.id);
  }

  /** SPEC §5.5 (v8): the site's own record of a confirmation, for its link page. */
  confirmationState(id: string) {
    return this.confirmations.get(id)?.status;
  }

  /** Test hook: let a pending confirmation run out. */
  expireConfirmation(id: string) {
    const c = this.confirmations.get(id);
    if (c) c.expires = Date.now() - 1;
    for (const r of this.reservations.get(id) ?? []) r.until = Date.now() - 1;
  }

  /**
   * SPEC §5.4: a JWS bound to sub, cnf.jkt, the action, the hash of the exact arguments and, for an offer,
   * `offer_id`. `exp` is at most 5 minutes, and never after the hold of the offer it approves.
   */
  private mintProof(c: Confirmation) {
    const exp = Math.floor(Math.min(Date.now() + PROOF_TTL_S * 1000, c.offerId ? Date.parse(this.offers.get(c.offerId)!.hold_until) : Infinity) / 1000);
    return new SignJWT({ cnf: { jkt: c.jkt }, action: c.action, args_sha256: c.argsHash, confirmation_id: c.id, ...(c.offerId ? { offer_id: c.offerId } : {}) })
      .setProtectedHeader({ alg: "EdDSA", typ: PROOF_TYP })
      .setIssuer(this.opts.policy.site.origin)
      .setAudience(this.opts.policy.connect.mcp)
      .setSubject(c.sub)
      .setIssuedAt()
      .setExpirationTime(exp)
      .setJti(randomUUID())
      .sign(this.proofKey.privateKey);
  }

  /** Returns the proof's jti if it matches this exact request; does not consume it. SPEC §5.3: else confirmation_mismatch. */
  private async verifyProof(proof: string, sub: string, jkt: string, action: string, hash: string, offerId?: string): Promise<{ jti: string; confirmationId: string }> {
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
    if (this.confirmations.get(String(claims.confirmation_id))?.status === "cancelled") throw mismatch("is for a confirmation the agent cancelled");
    if (this.usedProofs.has(String(claims.jti))) throw mismatch("has already been used");
    return { jti: String(claims.jti), confirmationId: String(claims.confirmation_id) };
  }

  private consumeProof(jti: string, reqKey: string, confirmationId: string) {
    this.usedProofs.add(jti); // single use
    const c = this.confirmations.get(confirmationId);
    if (c) c.used = true;
    this.openConfirmation.delete(reqKey);
    this.reservations.delete(confirmationId); // the held spend becomes real spend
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
        // SPEC §5.2: for a card with choices, `offer_id` says which offer the person picked.
        res.json({ id: c.id, status: c.status, expires: new Date(c.expires).toISOString(), ...(c.proof ? { proof: c.proof } : {}), ...(c.proof && c.offerId ? { offer_id: c.offerId } : {}) });
      } catch (err) {
        if (err instanceof Refusal) err.send(res);
        else res.status(500).json({ error: String(err) });
      }
    };
  }

  /**
   * SPEC §5.2: DELETE status_url (signed, the key that asked): the agent no longer needs this confirmation.
   * It ends as `cancelled`: its held spend is released at once (§4.3), its proof (if any) stops working,
   * and the next matching call starts a new confirmation.
   */
  cancelHandler() {
    return async (req: Request, res: Response) => {
      try {
        const caller = await this.authenticate(req);
        const c = this.confirmations.get(String(req.params.id));
        if (!c || c.jkt !== caller.jkt || (caller.principal && caller.principal.sub !== c.sub)) {
          res.status(404).json({ error: "not_found" });
          return;
        }
        await this.refresh(c);
        if (c.used || (c.status !== "pending" && c.status !== "approved" && c.status !== "cancelled")) {
          res.status(409).json({ id: c.id, status: c.used ? "used" : c.status, error: "not_open" });
          return;
        }
        const wasPending = c.status === "pending";
        c.status = "cancelled";
        c.proof = undefined;
        this.reservations.delete(c.id);
        for (const [k, id] of this.openConfirmation) if (id === c.id) this.openConfirmation.delete(k);
        // SPEC §5.5 (v8): withdraw the card from the person's app. Whatever the AS says (or if it can't),
        // the confirmation stays cancelled here: an approval that arrives later is never turned into a proof.
        const withdrawn = wasPending ? await (this.issuers.get(c.iss)?.cancelConfirmation?.(c.authReqId) ?? Promise.resolve(false)).catch(() => false) : false;
        res.json({ id: c.id, status: c.status, withdrawn });
      } catch (err) {
        if (err instanceof Refusal) err.send(res);
        else res.status(500).json({ error: String(err) });
      }
    };
  }

  // --- SPEC §11.1 is this grant still active? (before each event delivery) -------------------------------

  /**
   * SPEC §7, §11.1: this site's revocation list first, then the AS's grant status, asked by grant_id (not
   * by token, so the answer does not depend on whether the grant's last access token has expired). The
   * answer must name the same person, agent and key the site learned the grant with.
   */
  async grantActive(g: GrantSeen): Promise<{ active: boolean; why?: string; events?: Record<string, EventSubscription> }> {
    if (this.revoked.has(g.grantId)) return { active: false, why: "grant revoked here" };
    const iss = this.issuers.get(g.iss);
    const st = iss ? await iss.grantStatus(g.grantId, this.opts.policy.connect.mcp) : { active: false };
    if (!st.active) return { active: false, why: "the authorization server says the grant is not active" };
    if (st.sub !== g.sub || st.act?.sub !== g.agent || st.cnf?.jkt !== g.jkt) return { active: false, why: "the grant status names a different person, agent or key" };
    // SPEC §7: what the grant allows now (the person may have changed it at their AS since the last token).
    // Deliveries always ask afresh (v8); the answer is the newest this site has, so calls may reuse it.
    const answer: GrantAnswer = { source: "grant_status", at: tokenClock.now(), ...detailsOf(st.authorization_details) };
    this.grantAnswers.set(g.grantId, answer);
    return { active: true, events: answer.events };
  }

  // --- SPEC §7 site revocation endpoint ---------------------------------------------------------------

  /**
   * POST revoke.endpoint with the bound token in Authorization, signed under §3.2. Revokes the grant here
   * (every token from it gets agent_revoked) and forwards the revocation to the AS (RFC 7009).
   *
   * With no token and the body `{ "key": "<keyid>" }`, signed by that key (covering content-digest, with a
   * nonce), the key revokes itself here (SPEC §7 key compromise): refused at once with invalid_signature,
   * without waiting for the cached directory to expire. Only a key can revoke itself, so nobody can revoke
   * another's key, and a thief holding it can only stop it working. Not counted against the key's rate
   * (§4.2 step 1), so a thief can't use the rate up to block it.
   */
  revokeHandler() {
    return async (req: Request, res: Response) => {
      try {
        if (!req.get("authorization") && req.body && typeof req.body === "object" && "key" in req.body) {
          const { jkt } = await this.verifySignature(req, false, true);
          if (req.body.key !== jkt) throw new Refusal("invalid_signature", "a key can revoke only itself: sign with the key you name (§7)");
          this.revokedKeys.add(jkt);
          res.json({ revoked: { key: jkt } });
          return;
        }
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

/** The `agent-policy` entries of `authorization_details`, merged. */
function detailsOf(details: AgentPolicyDetails[] | undefined) {
  const d = (details ?? []).filter((x) => x.type === "agent-policy");
  return {
    actions: d.flatMap((x) => x.actions ?? []),
    limits: Object.assign({}, ...d.map((x) => x.limits ?? {})) as Record<string, Limit>,
    events: Object.assign({}, ...d.map((x) => x.events ?? {})) as Record<string, EventSubscription>,
  };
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
