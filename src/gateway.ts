// The Agent Policy gateway: sits in front of the MCP endpoint and enforces agent-policy.json.
//
// Per HTTP request (`authenticate`; refusals are HTTP 401/429, SPEC §6). SPEC §4.2 step 1: each request is
// counted against its rate as soon as the identity it is counted by is verified, and before anything that
// costs a network call or the person's attention (introspection, confirmation):
//   (a) unsigned §4.2       `defaults.unsigned`; rate per IP address, before anything else.
//   (b) agent    §3.1/§3.2  verify the one Web Bot Auth signature (tag="web-bot-auth"). With a person's
//                           token it must also cover @method, @target-uri, content-digest and authorization,
//                           carry a nonce, and last at most 60 s. 30 s of clock skew is allowed. Everything
//                           Agent Policy adds to a message (v9: `_meta` under the extension id, MRTR
//                           `requestState`) is in the body, so content-digest covers it.
//   (c) person   §3.3       verify the JWT locally against one of the trusted issuers (`aud` = MCP resource
//                           URI). Its `authorization_details` is a copy of the grant as of `iat` (§7), and
//                           `membership` counts only from `members.issuer` (§10).
//   (d) binding  §3.3       `act.sub` = Signature-Agent, `cnf.jkt` = signing keyid.
//   (e) rate     §4.2       signed per agent key, with a person per (person, key).
//   (f) revoked? §7         this site's own list first, then introspection at the AS. A grant revoked at
//                           either is `agent_revoked` (in-band, from `permit`).
// Key directories (§3.2) are cached for their max-age and fetched at most once a second per directory,
// whatever the keyid or address, and directories not fetched in the last day are capped in total
// (`defaults.rate.new_directories`); a key that revoked itself at this site (§7) is refused before any fetch.
// Per JSON-RPC message (`mcpHandler`; one message per HTTP request: MCP has had no batches since 2025-06-18):
//   (g) permit   §4         lifecycle always passes; tools/call against `actions`, resources/read against
//                           `resources`, the rest (the Events extension's methods too) against `methods`;
//                           precedence §4.2: members §10, the token's actions, tier overrides, then the
//                           offer (§11.4: person-approved with a proof, or automatic within `auto_accept`)
//                           or confirmation proof (§5.3), before limits (§4.3); then a new confirmation (§5)
//                           if one is needed. Write and spend, and automatic acceptance, use the person's
//                           permissions as they are now (§7), and an answer about the grant can only narrow
//                           the token's copy (v9): widening needs a new token.
//   (h) deliver  §5, §6     a refusal is a tool result (tools/call) or JSON-RPC error -32010. The person is
//                           asked the MCP way (v9, §5.1): on 2026-07-28 an InputRequiredResult with a URL-mode
//                           elicitation to the site's approval page and the proof as `requestState`; on
//                           2025-11-25, error -32042 (URLElicitationRequiredError); to a client that can't
//                           open a URL, or whose person set approvals to come to their phone (v11), an
//                           in-band `needs_confirmation` and a CIBA push through the person's AS. One
//                           channel per confirmation, never both (v11, §5.5).
import type { Request, Response, NextFunction } from "express";
import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { SignJWT, calculateJwkThumbprint, decodeJwt, decodeProtectedHeader, jwtVerify, type JWK, type JWTVerifyGetKey } from "jose";
import { verify as verifyWebBotAuth, HTTP_MESSAGE_SIGNATURES_DIRECTORY, type RequestDescriptor } from "web-bot-auth";
import { verifierFromJWK } from "web-bot-auth/crypto";
import { EXTENSION_ID, autoAcceptFailures, durationMs, isLifecycle, matchResource, minDecisionMs, parseRate, type AgentPolicy, type Confirm, type Limit, type OfferFacts, type Rule } from "./policy.ts";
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
  | "event_not_allowed"
  | "members_only"
  | "unknown_action"
  | "over_limit"
  | "needs_confirmation"
  | "confirmation_denied"
  | "confirmation_cancelled"
  | "confirmation_mismatch"
  | "offer_chosen"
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

/**
 * SPEC §6: JSON-RPC error code for refusals of non-tool methods. v9: -32010, in the range MCP leaves to
 * implementations (-32000 to -32019); v8's -32040 is in the range 2026-07-28 reserves for MCP itself.
 */
export const REFUSAL_RPC_CODE = -32010;
/** SEP-1036 URLElicitationRequiredError (2025-11-25). */
export const URL_ELICITATION_REQUIRED = -32042;
/** SPEC §5.1 (v9): the key of the site's URL-mode request in an InputRequiredResult's `inputRequests`. */
export const CONFIRM_INPUT_KEY = "agent-policy/confirmation";
/** MCP 2026-07-28 per-request envelope keys. */
export const PROTOCOL_VERSION_META = "io.modelcontextprotocol/protocolVersion";
export const CLIENT_CAPABILITIES_META = "io.modelcontextprotocol/clientCapabilities";
/** SPEC §3.2: what the one Web Bot Auth signature must also cover when the request carries a token. */
export const TOKEN_COMPONENTS = ["@method", "@target-uri", "content-digest", "authorization"];
export const MAX_SIGNATURE_LIFETIME_S = 60;
export const CLOCK_SKEW_S = 30;

/** SPEC §5.4, §11.4 (v9): what an agent puts in `params._meta["io.github.arunvenkatadri/agent-policy"]`. */
export interface AgentMeta {
  /** The site's confirmation proof (a JWS), when the site's ask did not use MRTR's `requestState`. */
  confirmation?: string;
  /** The offer this call accepts. */
  offer?: string;
  /** `auto`: accepted under the person's `auto_accept` conditions. */
  accept?: string;
  /** The agent no longer needs the confirmation the proof is for. */
  cancel?: boolean;
}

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

/** SPEC §7: one grant status answer. (v10 cut v9's per-answer `max_age`: the AS's metadata says it.) */
export interface GrantStatusAnswer {
  active: boolean;
  /**
   * SPEC §5.1 (v11): the person as the AS names them to the site's own client. With pairwise identifiers it
   * differs from the token's `sub`; the site uses it for the approval page's sign-in and CIBA's login_hint.
   */
  sub?: string;
  act?: { sub?: string };
  cnf?: { jkt?: string };
  authorization_details?: AgentPolicyDetails[];
}

/** An authorization server the site trusts (listed in its RFC 9728 metadata). */
export interface TrustedIssuer {
  issuer: string;
  keys: JWTVerifyGetKey;
  /** RFC 7662: is the token still active? (SPEC §7) */
  introspect: (token: string) => Promise<boolean>;
  /** SPEC §7 grant status: is the grant still active, and what does it allow now? By grant_id. */
  grantStatus: (grantId: string, resource: string) => Promise<GrantStatusAnswer>;
  /**
   * SPEC §7: how long an answer about a grant may be relied on, in seconds: `agent_policy_grant_max_age` (at
   * most 60), or, while the site's grant-change subscription at this AS is live (§7.3: v10, refreshed in the
   * last minute and found in place), `agent_policy_grant_events_max_age` (at most 900).
   */
  grantMaxAgeS: () => Promise<number>;
  /** SPEC §5.5: withdraw a card from the person's app; false if the AS can't (no cancel endpoint). */
  cancelConfirmation?: (authReqId: string) => Promise<boolean>;
  /** RFC 7009: the site endpoint forwards revocations here (SPEC §7). */
  revoke: (token: string) => Promise<void>;
  /** SPEC §5.5 (v11): the AS can push an `agent-policy-confirmation` card (it lists the type). */
  canPush?: () => Promise<boolean>;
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
  /** Called when a grant is revoked at this site's endpoint (the site ends its event subscriptions, §11.1). */
  onRevoke?: (grantId: string) => void | Promise<void>;
  /** The site's client_id at every AS (its Client ID Metadata Document URL, SPEC §5.5). */
  clientId?: string;
  /** SPEC §3.2: the least time between two fetches of one key directory, whatever the keyid or address (default 1000 ms). */
  directoryRefetchMs?: number;
  /** SPEC §3.2 (MAY): also limit, per IP address, how often a request may make the gateway fetch a key directory. Off by default. */
  directoryFetchRate?: string;
  /** SPEC §3.2: override `defaults.rate.new_directories` (tests). */
  newDirectoryRate?: string;
  /**
   * SPEC §5.3 (v10): `retry_after` on a pending ask: the least seconds a client with no word from its host
   * waits before retrying (default 1). v10 cut v9's MAY to hold a pending retry open.
   */
  retryAfterS?: number;
  /**
   * SPEC §5.1 (v10): who is signed in on the approval page (an OpenID Connect session at the grant's issuer,
   * kept by the site), and how to send someone to sign in there.
   */
  approvalSession?: {
    who: (req: Request) => { iss: string; sub: string } | undefined;
    signIn: (req: Request, res: Response, c: { iss: string; sub: string; returnTo: string }) => void | Promise<void>;
  };
}

/** SPEC §7: the person's permissions, from one answer about the grant: the token's copy or a grant status answer. */
export interface GrantAnswer {
  source: "token" | "grant_status";
  /** When the answer was given (the token's `iat`, or when grant status answered), on the token clock. */
  at: number;
  actions: string[];
  limits: Record<string, Limit>;
  events: Record<string, EventSubscription>;
  /** SPEC §5.5 (v11): the person set that approvals come to their phone. Not a permission: used as given. */
  confirmChannel?: "ciba";
}

export interface Principal {
  sub: string;
  iss: string;
  grantId: string;
  token: string;
  actions: string[];
  limits: Record<string, Limit>;
  events: Record<string, EventSubscription>;
  /** SPEC §5.5 (v11): from the newest fresh answer about the grant (the token's copy until then). */
  confirmChannel?: "ciba";
  /** Only from `members.issuer` (SPEC §10). */
  membership?: Membership;
  /** The token's `iat` (ms, token clock): its copy of the grant is an answer given then (SPEC §7). */
  iat: number;
  /** The token's own copy of `actions`, `limits` and `events`, kept when the current answer narrows them. */
  tokenCopy?: { actions: string[]; limits: Record<string, Limit>; events: Record<string, EventSubscription> };
  /** SPEC §7: the answer about the grant this request was decided on. */
  current?: GrantAnswer;
  /** v9 (§7): what the current answer allows that the token's copy does not (the agent should refresh). */
  widened?: { actions: string[] };
  /** Revoked at this site or at the AS (SPEC §7): `agent_revoked` for anything an anonymous agent couldn't do. */
  revoked?: "here" | "at the authorization server";
}

/** SPEC §0 (v9): what the client said it can do, from its capabilities. */
export interface ClientView {
  era: "2026-07-28" | "2025-11-25";
  /** It declared URL-mode elicitation (SEP-1036). */
  canUrl: boolean;
  /** It declared this extension. */
  knowsExtension: boolean;
}

export interface Caller {
  signed: boolean;
  agent?: string; // Signature-Agent URI (the operator)
  jkt?: string; // signing key thumbprint == keyid
  ip: string;
  principal?: Principal;
  /** The message's confirmation proof: MRTR `requestState`, or `_meta[ext].confirmation` (SPEC §5.4). */
  proof?: string;
  /** Where the proof came from. */
  proofFrom?: "requestState" | "_meta";
  /** `_meta[ext].offer` (SPEC §11.4). */
  offer?: string;
  /** `_meta[ext].accept` (`auto`, SPEC §11.4). */
  accept?: string;
  /** SPEC §5.2 (v9): the agent cancels the confirmation its proof is for. */
  cancel?: boolean;
  client?: ClientView;
  /** Set by `permit` when an accepted offer sets the price (passed on to the MCP server). */
  price?: { amount: number; currency: string };
}

interface Confirmation {
  id: string;
  /** The token's `sub`: the proof, limits and offers are bound to it. */
  sub: string;
  /** SPEC §5.1 (v11): the person as grant status names them to this site: who must sign in on the page. */
  personSub: string;
  jkt: string;
  agent: string;
  iss: string;
  action: string;
  argsHash: string;
  /** Set when the person was also asked through their AS (CIBA, SPEC §5.5). */
  authReqId?: string;
  expires: number;
  status: "pending" | "approved" | "denied" | "expired" | "cancelled";
  /** The proof issued with the ask (SPEC §5.4): honoured once the person approves. */
  proof: string;
  proofJti: string;
  /** Its proof has been used (SPEC §5.4: single use). */
  used?: boolean;
  display: DisplayCard;
  /** What the person sees (on the approval page, or pushed by their AS). */
  request: ConfirmRequest;
  /** Set when the person is being asked about an event's offers (SPEC §11.4): the event, and the offers on the card. */
  eventId?: string;
  choices?: string[];
  /** The offer the person picked (SPEC §11.4). */
  offerId?: string;
  /** The proof for the picked offer, when it is not the one the agent sent (SPEC §11.4, v9 `offer_chosen`). */
  pickProof?: string;
  /** No later than the earliest `hold_until` on the card (SPEC §5.1). */
  holdUntil?: number;
  /** Resolves when the person has answered (or the confirmation ended). */
  settled: Promise<void>;
  settle: () => void;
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

type JsonRpcRequest = { jsonrpc: "2.0"; id?: string | number; method?: string; params?: any };
type Decision = { kind: "forward" } | { kind: "respond"; message: Record<string, unknown> } | { kind: "drop" };
type Signed = Caller & { jkt: string; agent: string };

const DAY_MS = 86_400_000;
/** SPEC §3.2: how long a fetched key directory is kept (the operator's max-age; the demo operator sends 60). */
const DIRECTORY_MAX_AGE_MS = 60_000;
/** SPEC §3.2: at most one fetch of a given key directory per this long. */
export const DIRECTORY_REFETCH_MS = 1_000;
const PROOF_TTL_S = 300;
const CONFIRMATION_TTL_MS = 120_000;
export const PROOF_TYP = "agent-policy-confirmation+jwt";

export class Gateway {
  /** Site-side revocations, by grant_id (SPEC §7). */
  readonly revoked = new Set<string>();
  /** Offers made in events (SPEC §11), by offer_id. */
  readonly offers = new Map<string, Offer>();
  private nonces = new Map<string, number>(); // nonce -> expiry (replay cache, SPEC §3.2)
  private rate = new Map<string, number[]>();
  private spend = new Map<string, { t: number; amount: number }[]>(); // `${sub} ${jkt} ${action}` -> rolling 24 h
  private confirmations = new Map<string, Confirmation>(); // id -> confirmation
  /** SPEC §7.3 (v9): when the AS last said each grant changed (token clock); older answers are not fresh. */
  private grantChangedAt = new Map<string, number>();
  /** SPEC §7.3 (v9): when the site's grant-change subscription at each AS last had a gap or ended. */
  private issuerGapAt = new Map<string, number>();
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
  /** SPEC §5.1 (v11): grant_id -> the `sub` grant status gave this site's client (the bridge to the ID token). */
  private personSubs = new Map<string, string>();
  /** How many times this gateway has asked grant status (tests). */
  grantStatusAsks = 0;
  /** SPEC §7: keys that revoked themselves at this site, by keyid. Refused before any directory fetch. */
  readonly revokedKeys = new Set<string>();
  private directoryRate;
  private refetchMs: number;
  private retryAfterS: number;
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
    this.retryAfterS = opts.retryAfterS ?? 1;
    this.proofKey = generateKeyPairSync("ed25519");
    this.issuers = new Map(opts.issuers.map((i) => [i.issuer, i]));
  }

  private get prm() {
    return this.opts.policy.connect.protected_resource_metadata;
  }

  // ================================================================================================
  // Per HTTP request: (a)-(d)
  // ================================================================================================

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
    const required = hasToken ? TOKEN_COMPONENTS : selfRevocation ? ["content-digest"] : [];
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
      confirmChannel: details.some((d) => d.confirm_channel === "ciba") ? "ciba" : undefined,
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
  // Per JSON-RPC message: (g), (h)
  // ================================================================================================

  /**
   * The MCP endpoint: authenticate the HTTP request, read what the client declared and what it put in the
   * message for Agent Policy, decide, and either answer here or pass the message on to `forward` (the MCP
   * server). The verified identities go to the server in `req.auth` (`extra`: sub, agent, jkt, grant_id,
   * membership, and the offer's binding price when one was accepted).
   */
  mcpHandler(forward: (req: Request, res: Response, body: unknown) => void | Promise<void>) {
    return async (req: Request, res: Response, next: NextFunction) => {
      let caller: Caller;
      try {
        caller = await this.authenticate(req);
      } catch (err) {
        if (err instanceof Refusal) return void err.send(res);
        return next(err);
      }
      const msg = req.body as JsonRpcRequest | JsonRpcRequest[] | undefined;
      if (Array.isArray(msg)) {
        // MCP removed JSON-RPC batches in 2025-06-18; this profile targets 2025-11-25 and 2026-07-28.
        return void res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "JSON-RPC batches are not part of MCP since 2025-06-18; send one message per request" } });
      }
      this.readMessage(req, caller, msg);
      const extra: Record<string, unknown> = {
        sub: caller.principal?.sub,
        agent: caller.agent,
        jkt: caller.jkt,
        grant_id: caller.principal && !caller.principal.revoked ? caller.principal.grantId : undefined,
        membership: caller.principal?.membership,
      };
      (req as any).auth = { token: caller.principal?.token ?? "", clientId: caller.agent ?? "unsigned", scopes: [], extra };
      try {
        const d = msg?.method ? await this.decide(caller, msg) : ({ kind: "forward" } as Decision);
        if (d.kind === "respond") return void res.json(d.message);
        if (d.kind === "drop") return void res.status(202).end();
        extra.price = caller.price;
        if (msg?.params && msg.method === "tools/call") {
          // The site's own MRTR state ends here: the MCP server behind the gateway never asked for input.
          delete msg.params.requestState;
          delete msg.params.inputResponses;
        }
        await forward(req, res, msg);
      } catch (err) {
        const id = msg?.id;
        if (id === undefined) return void res.status(500).end();
        res.json({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err) } });
      }
    };
  }

  /** SPEC §0 (v9): the client's era and capabilities, and what the message carries for Agent Policy. */
  private readMessage(req: Request, caller: Caller, msg: JsonRpcRequest | undefined) {
    const params = msg?.params ?? {};
    const meta = (params._meta ?? {}) as Record<string, any>;
    const era: ClientView["era"] = meta[PROTOCOL_VERSION_META] ? "2026-07-28" : "2025-11-25";
    // SPEC §0 (v10): the capabilities are read from this request alone. On 2026-07-28 every request carries
    // them; on 2025-11-25 a stateless server has no record of `initialize`, so a client that knows the
    // extension repeats them in the same `_meta` key, and one that doesn't counts as having no URL
    // elicitation (in-band refusal, CIBA). v10 cut v9's memory of `initialize` per agent key.
    const caps: Record<string, any> = meta[CLIENT_CAPABILITIES_META] ?? (msg?.method === "initialize" ? (params.capabilities ?? {}) : {});
    caller.client = { era, canUrl: !!caps.elicitation?.url, knowsExtension: !!caps.extensions?.[EXTENSION_ID] };
    const ours = (meta[EXTENSION_ID] ?? {}) as AgentMeta;
    caller.offer = typeof ours.offer === "string" ? ours.offer : undefined;
    caller.accept = ours.accept === undefined ? undefined : String(ours.accept);
    const state = typeof params.requestState === "string" ? params.requestState : undefined;
    caller.proof = state ?? (typeof ours.confirmation === "string" ? ours.confirmation : undefined);
    caller.proofFrom = state ? "requestState" : caller.proof ? "_meta" : undefined;
    const answer = params.inputResponses?.[CONFIRM_INPUT_KEY]?.action;
    caller.cancel = ours.cancel === true || answer === "decline" || answer === "cancel";
    void req;
  }

  async decide(caller: Caller, msg: JsonRpcRequest): Promise<Decision> {
    if (!msg.method || isLifecycle(msg.method)) return { kind: "forward" }; // SPEC §4.4 step 1 (and responses)
    const isTool = msg.method === "tools/call";
    const modern = caller.client?.era === "2026-07-28";
    try {
      await this.permit(caller, msg.method, msg.params ?? {});
      return { kind: "forward" };
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      if (msg.id === undefined) return { kind: "drop" };
      const body = err.body();
      const conf = err.reason === "needs_confirmation" ? (err.extra.confirmation as PublicConfirmation | undefined) : undefined;
      // SPEC §5.5 (v11): a confirmation pushed to the person's phone goes out on that channel only.
      if (conf && isTool && caller.client?.canUrl && !conf.pushed_to) {
        const { proof, ...shown } = conf;
        const message = `${this.opts.policy.site.name}: ${err.detail}. Open this page to review it.`;
        const ours = { agent_policy_refusal: { ...body.agent_policy_refusal, confirmation: shown } };
        if (modern) {
          // SPEC §5.1 (v9), MCP 2026-07-28 MRTR: a URL-mode elicitation to the site's approval page. The proof is
          // the `requestState` (integrity-protected, bound to the person, the key and the call); the client
          // echoes it on its retry, which is how the site learns the person has answered.
          return {
            kind: "respond",
            message: {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                resultType: "input_required",
                inputRequests: { [CONFIRM_INPUT_KEY]: { method: "elicitation/create", params: { mode: "url", url: conf.url, message } } },
                requestState: proof,
                _meta: { [EXTENSION_ID]: ours },
              },
            },
          };
        }
        // SPEC §5.1 (v9), 2025-11-25: SEP-1036 URLElicitationRequiredError. Our details (and the proof, for the
        // retry's `_meta`) ride in the elicitation's own `_meta`, the one place clients keep (SPEC §5.6 gap).
        return {
          kind: "respond",
          message: {
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: URL_ELICITATION_REQUIRED,
              message: err.detail,
              data: { elicitations: [{ mode: "url", elicitationId: conf.id, url: conf.url, message, _meta: { [EXTENSION_ID]: { agent_policy_refusal: { ...body.agent_policy_refusal } } } }] },
            },
          },
        };
      }
      if (isTool) {
        // SPEC §6 in-band: a tool result, so stock MCP clients show it to the model.
        return {
          kind: "respond",
          message: {
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: true, ...(modern ? { resultType: "complete" } : {}) },
          },
        };
      }
      // SPEC §6 in-band for any other method: JSON-RPC error -32010 with the body in `data`.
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
    // SPEC §11.1 (v9): an Events subscription is per grant, and only for a type the person allows now.
    if (method === "events/subscribe") {
      const type = String(params.name ?? "");
      if (!policy.events[type]) throw new Refusal("event_not_allowed", `${type} is not an event type in agent-policy.json`, { event: type });
      await this.currentGrant(p, caller as Signed, false);
      if (!p.events[type]) {
        throw new Refusal("event_not_allowed", `the person's grant does not ask for ${type}`, {
          event: type,
          checked_against: p.current?.source ?? "token",
          ...(p.tokenCopy?.events[type] ? { token_out_of_date: true } : {}),
        });
      }
      if (params.delivery?.mode !== "webhook") throw new Refusal("event_not_allowed", "this site delivers Agent Policy events by webhook only (SPEC §11.1)", { event: type });
      return;
    }
    // SPEC §7: write and spend are decided on the person's permissions as they are now: the token's copy,
    // narrowed by the newest fresh answer about the grant. Reads read nothing from the grant.
    if (rule.effect !== "read") await this.currentGrant(p, caller as Signed, caller.accept !== undefined);
    // SPEC §4.2 step 5: the grant limits write and spend only. Reads follow the anonymous rule.
    if (rule.effect !== "read" && !p.actions.includes(name)) {
      const removed = p.current?.source === "grant_status" && !!p.tokenCopy?.actions.includes(name);
      const added = !!p.widened?.actions.includes(name);
      throw new Refusal(
        "action_not_allowed",
        removed
          ? `the person no longer allows ${name} (grant status; the token's copy is out of date)`
          : added
            ? `the person now allows ${name} (grant status), but this token's copy does not, and an answer about the grant can only narrow a token: get a new token from the grant and retry`
            : `the person's token does not allow ${name}`,
        { action: name, allowed: p.actions, checked_against: p.current?.source ?? "token", ...(removed || added ? { token_out_of_date: true } : {}) },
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

    // SPEC §5.2 (v9): the agent cancels the confirmation its proof is for (an MRTR retry answering `decline`
    // or `cancel`, or `_meta` `cancel: true` with the proof). Nothing runs.
    if (caller.cancel) {
      if (!caller.proof) throw new Refusal("confirmation_mismatch", "cancel needs the proof of the confirmation to cancel", { action: name });
      throw await this.cancelConfirmation(caller.proof, p, c, name);
    }

    // SPEC §4.2 step 7, §11.4: the offer, and how it was decided.
    if (caller.accept !== undefined && !caller.offer) throw new Refusal("offer_invalid", "accept needs an offer", { action: name });
    // SPEC §11.4: one way of deciding per call, so the site's record of who decided is never ambiguous.
    if (caller.accept !== undefined && caller.proof) {
      throw new Refusal("offer_invalid", "send accept: \"auto\" or a confirmation proof, not both; the proof was not used up", { action: name, offer_id: caller.offer });
    }
    // Starting a card (an offer, no proof, not automatic): the offer sent only names the event; its own hold
    // and limits are checked with the event's other offers when the card is drawn (SPEC §11.4).
    const startsCard = !!caller.offer && caller.accept === undefined && !caller.proof;
    const offer = caller.offer ? this.checkOffer(caller.offer, name, args, p, { holdLater: startsCard }) : undefined;
    const auto = offer && caller.accept !== undefined ? await this.checkAutoAccept(offer, caller.accept, p, c) : undefined;
    // By default every offer goes to the person: a person-approved acceptance needs a proof, whatever the
    // action's `confirm` or the member's tier. An automatic one needs none: the conditions were checked.
    const needsConfirm = offer ? !auto : eff.confirm === "principal";

    // SPEC §5.3: the proof is checked before limits: first that it is this call's, then that the person approved.
    let proved = needsConfirm && caller.proof ? await this.verifyProof(caller.proof, p.sub, c.jkt, name, hash, offer?.offer_id) : undefined;
    if (proved) proved = await this.approved(proved, c, p, name);
    // SPEC §5.4 (v9): a client that does not know this extension can't send the proof. Its retry of the
    // identical call (same person, key, action and arguments) stands for it.
    if (needsConfirm && !proved && !caller.proof && !offer && !caller.client?.knowsExtension) {
      const open = this.confirmations.get(this.openConfirmation.get(this.confirmKey(p, c.jkt, name, hash)) ?? "");
      if (open) {
        await this.refresh(open);
        if (open.status === "approved" && !open.used) proved = { jti: open.proofJti, confirmationId: open.id };
      }
    }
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
   * "As it is now" is the grant status (SPEC §7): the person may have changed or turned off the rule at
   * their AS since the token was issued. v9: an answer can only narrow the token, so the token's copy of
   * the rule must hold as well. If grant status can't be had, or names another person, agent or key, the
   * call is refused (fails closed: the agent puts the offer to the person). Returns the conditions that
   * held (recorded with the acceptance).
   */
  private async checkAutoAccept(o: Offer, accept: string, p: Principal, c: Signed): Promise<Record<string, unknown>> {
    const refuse = (why: string, stale = false) =>
      new Refusal("auto_accept_not_allowed", `offer ${o.offer_id}: ${why}`, {
        action: o.action,
        offer_id: o.offer_id,
        checked_against: p.current?.source ?? "grant_status",
        ...(stale ? { token_out_of_date: true } : {}),
      });
    if (accept !== "auto") throw refuse(`accept must be "auto", not "${accept}"`);
    const cur = p.current ?? (await this.currentGrant(p, c, true));
    const conditions = cur.events[o.eventType]?.auto_accept?.[o.action];
    const tokenRule = (p.tokenCopy ?? cur).events[o.eventType]?.auto_accept?.[o.action];
    if (!conditions) {
      const inToken = cur.source === "grant_status" && !!tokenRule;
      throw refuse(
        inToken
          ? `the person has turned off auto_accept for ${o.action} on ${o.eventType} (grant status; the token's copy is out of date); put the offer to the person`
          : `the person has no auto_accept for ${o.action} on ${o.eventType}; put the offer to the person`,
        inToken,
      );
    }
    if (!tokenRule) throw refuse(`the person now allows auto_accept for ${o.action} on ${o.eventType}, but this token's copy does not, and an answer can only narrow a token; put the offer to the person`, true);
    const differs = JSON.stringify(tokenRule) !== JSON.stringify(conditions);
    const why = [...autoAcceptFailures(conditions, o), ...(differs ? autoAcceptFailures(tokenRule, o).map((w) => `the token's copy of the rule: ${w}`) : [])];
    if (why.length) throw refuse(why.join("; "), cur.source === "grant_status" && differs);
    return conditions;
  }

  // --- SPEC §7 the person's permissions as they are now ---------------------------------------

  /**
   * SPEC §7: the grant decides; a token carries a copy of it as of its `iat`. A write or spend is checked
   * against the newest answer about the grant that is still fresh: the token's own copy, or a grant status
   * answer this site keeps. Fresh means: no older than the AS's `agent_policy_grant_max_age` (or its events
   * max-age while the site's grant-change feed is live, §7.3); not dated more than the 30 s clock skew in the future (v9); and
   * not older than the last change the AS pushed for the grant (v9, §7.3). If neither is fresh, the site asks
   * grant status now and keeps the answer. v9: an answer can only narrow the token's copy (actions both
   * allow, the lower limit, event types and auto_accept rules both have); what it adds needs a new token.
   * Grant status that can't be had is `grant_status_unavailable` (or, for an automatic acceptance,
   * `auto_accept_not_allowed`: the offer goes to the person); an inactive grant is `agent_revoked`.
   */
  private async currentGrant(p: Principal, c: Signed, auto: boolean): Promise<GrantAnswer> {
    if (p.current) return p.current;
    const iss = this.issuers.get(p.iss)!;
    const maxAgeMs = (await iss.grantMaxAgeS().catch(() => 0)) * 1000;
    const now = tokenClock.now();
    const changed = Math.max(this.grantChangedAt.get(p.grantId) ?? -Infinity, this.issuerGapAt.get(p.iss) ?? -Infinity);
    const fromToken: GrantAnswer = { source: "token", at: p.iat, actions: p.actions, limits: p.limits, events: p.events, confirmChannel: p.confirmChannel };
    const kept = this.grantAnswers.get(p.grantId);
    const fresh = (a: GrantAnswer | undefined): a is GrantAnswer =>
      !!a && now - a.at >= -CLOCK_SKEW_S * 1000 && now - a.at < maxAgeMs && a.at >= changed;
    let answer = [fromToken, kept].filter(fresh).sort((a, b) => b.at - a.at)[0];
    if (!answer) {
      const unavailable = (why: string) =>
        auto
          ? new Refusal("auto_accept_not_allowed", `${why}; put the offer to the person`, { checked_against: "grant_status" })
          : new Refusal("grant_status_unavailable", `${why}; try again shortly`, { checked_against: "grant_status", retry_after: 5 });
      let st: GrantStatusAnswer;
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
      // SPEC §7.2 (v11): the same agent and key. Not `sub`: with pairwise identifiers grant status names the
      // person as this site's client sees them, which is what the approval page needs (§5.1).
      if (st.act?.sub !== c.agent || st.cnf?.jkt !== c.jkt) throw new Refusal("agent_revoked", "grant status names a different agent or key", { grant_id: p.grantId });
      answer = this.keepAnswer(p.grantId, st);
    }
    p.tokenCopy = { actions: p.actions, limits: p.limits, events: p.events };
    if (answer.source === "grant_status") {
      p.actions = p.tokenCopy.actions.filter((a) => answer.actions.includes(a));
      p.widened = { actions: answer.actions.filter((a) => !p.tokenCopy!.actions.includes(a)) };
      p.limits = narrowLimits(p.tokenCopy.limits, answer.limits);
      p.events = narrowEvents(p.tokenCopy.events, answer.events);
    }
    p.confirmChannel = answer.confirmChannel; // SPEC §5.5 (v11): a preference, not a permission: not narrowed
    p.current = answer;
    return answer;
  }

  /** Keep a grant status answer as the newest this site has about the grant (SPEC §7). */
  private keepAnswer(grantId: string, st: GrantStatusAnswer): GrantAnswer {
    if (st.sub) this.personSubs.set(grantId, st.sub);
    const answer: GrantAnswer = {
      source: "grant_status",
      at: tokenClock.now(),
      ...detailsOf(st.authorization_details),
    };
    this.grantAnswers.set(grantId, answer);
    return answer;
  }

  /**
   * SPEC §7.3 (v9): the AS pushed `agent_policy.grant_changed` for this grant (through the MCP Events
   * extension). Every answer from before `at`, the token's copy included, stops being fresh.
   */
  grantChanged(grantId: string, at: number) {
    this.grantChangedAt.set(grantId, Math.max(at, this.grantChangedAt.get(grantId) ?? -Infinity));
    this.grantAnswers.delete(grantId);
  }

  /** SPEC §7.3 (v9): the site's grant-change subscription at an AS had a gap or ended: forget its answers. */
  dropAnswers(issuer: string) {
    this.issuerGapAt.set(issuer, tokenClock.now());
    this.grantAnswers.clear();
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
        // SPEC §7: the person changed this limit at their AS since the token was issued (lowered, or, v9,
        // raised: an answer only narrows the token, so a raised limit needs the agent's refreshed token).
        ...(p.current?.source === "grant_status" && JSON.stringify(p.tokenCopy?.limits[action]) !== JSON.stringify(p.current.limits[action]) ? { token_out_of_date: true } : {}),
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
   * v9 (§5.1): the person is asked on the site's own approval page, which the agent's client opens through
   * a URL-mode elicitation. Only when the client can't open a URL does the site push the card through the
   * person's AS (CIBA, §5.5) instead. The proof is issued now, with the ask, and honoured once the person
   * approves (§5.4).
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
          open.status === "approved" ? "the person approved; retry with the proof" : "waiting for the person to approve",
          { action, ...(offer ? { offer_id: offer.offer_id } : {}), confirmation: this.publicConfirmation(open), ...(open.status === "pending" ? { retry_after: this.retryAfterS } : {}) },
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
    // SPEC §5.1 (v11): grant status is the bridge between the token's `sub` and the person the site's own
    // client knows (pairwise identifiers differ), for the page's sign-in and CIBA's login_hint.
    const personSub = await this.personSub(p, caller);
    const request: ConfirmRequest = {
      client_id: this.opts.clientId ?? this.opts.policy.site.origin,
      login_hint: personSub,
      binding_message: display.summary, // SPEC §5.5: the summary only
      authorization_details: [{ type: "agent-policy-confirmation", agent: caller.agent, display }],
    };
    // SPEC §5.5 (v11): one channel per confirmation. URL elicitation where the client declared it, unless the
    // person set at their AS that approvals come to their phone (and the AS can push a card); CIBA otherwise.
    // Never both for one confirmation.
    const phone = p.confirmChannel === "ciba" && (await (iss.canPush?.() ?? Promise.resolve(true)));
    const started = caller.client?.canUrl && !phone ? undefined : await iss.startConfirmation(request);
    const id = `c_${randomUUID().slice(0, 8)}`;
    // SPEC §5.1: no later than the earliest hold_until of the offers on the card.
    const expires = Math.min(Date.now() + CONFIRMATION_TTL_MS, started ? Date.now() + started.expiresIn * 1000 : Infinity, holdUntil ?? Infinity);
    const proof = await this.mintProof({ id, sub: p.sub, jkt: caller.jkt, action, argsHash: hash, offerId: offer?.offer_id, holdUntil });
    let settle!: () => void;
    const settled = new Promise<void>((r) => (settle = r));
    const c: Confirmation = {
      id,
      sub: p.sub,
      personSub,
      jkt: caller.jkt,
      agent: caller.agent,
      iss: p.iss,
      action,
      argsHash: hash,
      authReqId: started?.authReqId,
      expires,
      status: "pending",
      proof,
      proofJti: String(decodeJwt(proof).jti),
      display,
      request,
      eventId: offer?.eventId,
      choices: offer ? offers.map((o) => o.offer_id) : undefined,
      holdUntil,
      settled,
      settle,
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
      retry_after: this.retryAfterS, // SPEC §5.3 (v10)
    });
  }

  /**
   * SPEC §5.1 (v11): the person as grant status names them to this site's client. Kept per grant from any
   * grant status answer; asked once if the site has none (a fresh token copy decided the call).
   */
  private async personSub(p: Principal, c: Signed): Promise<string> {
    const known = this.personSubs.get(p.grantId);
    if (known) return known;
    let st: GrantStatusAnswer;
    try {
      this.grantStatusAsks++;
      st = await this.issuers.get(p.iss)!.grantStatus(p.grantId, this.opts.policy.connect.mcp);
    } catch {
      throw new Refusal("grant_status_unavailable", "the person's authorization server did not answer grant status, so the site can't tell who must approve; try again shortly", { checked_against: "grant_status", retry_after: 5 });
    }
    if (!st.active || !st.sub || st.act?.sub !== c.agent || st.cnf?.jkt !== c.jkt) {
      p.revoked = "at the authorization server";
      throw new Refusal("agent_revoked", "the person's grant to this agent is not active (grant status)", { grant_id: p.grantId });
    }
    this.keepAnswer(p.grantId, st);
    return st.sub;
  }

  /** SPEC §5.1 (v9): what the agent is told. `proof` goes in MRTR `requestState`, or in the body for `_meta`. */
  private publicConfirmation(c: Confirmation): PublicConfirmation {
    return {
      id: c.id,
      url: `${this.opts.policy.site.origin}/approve/${c.id}`, // the site's approval page (URL-mode elicitation)
      expires: new Date(c.expires).toISOString(),
      display: c.display,
      ...(c.authReqId ? { pushed_to: c.iss } : {}),
      proof: c.proof,
    };
  }

  /** Bring a confirmation up to date: expiry, and the person's answer at their AS if it was pushed there. */
  private async refresh(c: Confirmation) {
    if (c.status !== "pending") return;
    if (Date.now() > c.expires) {
      c.status = "expired";
      this.reservations.delete(c.id);
      c.settle();
      return;
    }
    if (!c.authReqId) return; // asked on the site's own page: the answer is recorded when given
    const answer = await this.issuers.get(c.iss)!.confirmationStatus(c.authReqId);
    if (answer.status !== "pending") await this.record(c, answer.status === "approved", answer.choice);
  }

  /**
   * The person's answer, from the approval page or their AS. On a card with choices the pick is the
   * approval (SPEC §11.4); a pick that is not on the card, or already used, is a no.
   */
  private async record(c: Confirmation, approve: boolean, choice?: string) {
    if (c.status !== "pending") return;
    if (approve && c.choices) {
      const chosen = choice ? this.offers.get(choice) : c.choices.length === 1 ? this.offers.get(c.choices[0]) : undefined;
      if (!chosen || !c.choices.includes(chosen.offer_id) || chosen.used) approve = false;
      else {
        c.offerId = chosen.offer_id;
        if (chosen.offer_id !== String(decodeJwt(c.proof).offer_id)) {
          // v9: the person picked another offer than the agent sent: a proof for that one (`offer_chosen`).
          c.pickProof = await this.mintProof({ id: c.id, sub: c.sub, jkt: c.jkt, action: chosen.action, argsHash: argsHash(chosen.args), offerId: chosen.offer_id, holdUntil: Date.parse(chosen.hold_until) });
        }
      }
    }
    c.status = approve ? "approved" : "denied";
    if (approve) {
      // The hold lasts as long as the proof can be used; then it lapses on its own.
      const exp = Number(decodeJwt(c.pickProof ?? c.proof).exp) * 1000;
      for (const r of this.reservations.get(c.id) ?? []) r.until = exp;
    } else this.reservations.delete(c.id);
    c.settle();
  }

  /**
   * SPEC §5.3, §5.4 (v9): the proof is this call's; is it approved? Pending: the same needs_confirmation,
   * with `retry_after` (v10; v9's hold of the retry is gone). Denied: confirmation_denied. Expired unanswered:
   * undefined (the call asks again). On a card where the person picked another offer than the one this
   * call carries: `offer_chosen`, with the proof for the pick.
   */
  private async approved(proved: { jti: string; confirmationId: string }, caller: Signed, p: Principal, action: string): Promise<{ jti: string; confirmationId: string } | undefined> {
    const c = this.confirmations.get(proved.confirmationId);
    if (!c) throw new Refusal("confirmation_mismatch", "the proof is for a confirmation this site does not know", { action });
    await this.refresh(c);
    const shown = { action, confirmation: this.publicConfirmation(c) };
    if (c.status === "pending") throw new Refusal("needs_confirmation", "waiting for the person to approve", { ...shown, retry_after: this.retryAfterS });
    if (c.status === "denied") {
      for (const [k, id] of this.openConfirmation) if (id === c.id) this.openConfirmation.delete(k);
      throw new Refusal("confirmation_denied", "the person said no", shown);
    }
    if (c.status === "expired") {
      for (const [k, id] of this.openConfirmation) if (id === c.id) this.openConfirmation.delete(k);
      return undefined;
    }
    if (c.pickProof && proved.jti === c.proofJti) {
      const chosen = this.offers.get(c.offerId!)!;
      throw new Refusal("offer_chosen", `the person picked ${chosen.offer_id} (${chosen.display.summary}); call it with this proof`, {
        action: chosen.action,
        offer_id: chosen.offer_id,
        args: chosen.args,
        confirmation: { id: c.id, proof: c.pickProof },
      });
    }
    void caller;
    void p;
    return proved;
  }

  /** SPEC §5.5: the site's own record of a confirmation, for its approval page and tests. */
  confirmationState(id: string) {
    return this.confirmations.get(id)?.status;
  }

  /** Test hook: wait until the person has answered (the site's own record), then return the status. */
  async settled(id: string, timeoutMs = 10_000) {
    const c = this.confirmations.get(id);
    if (!c) return undefined;
    const deadline = Date.now() + timeoutMs;
    while (c.status === "pending" && Date.now() < deadline) {
      await Promise.race([c.settled, new Promise((r) => setTimeout(r, 20))]);
      await this.refresh(c);
    }
    return c.status;
  }

  /** Test hook: let a pending confirmation run out. */
  expireConfirmation(id: string) {
    const c = this.confirmations.get(id);
    if (c) c.expires = Date.now() - 1;
    for (const r of this.reservations.get(id) ?? []) r.until = Date.now() - 1;
  }

  /**
   * SPEC §5.4: a JWS bound to sub, cnf.jkt, the action, the hash of the exact arguments and, for an offer,
   * `offer_id`. `exp` is at most 5 minutes, and never after the hold of the offer it approves. v9: issued
   * with the ask, honoured once the person approves; single use.
   */
  private mintProof(c: { id: string; sub: string; jkt: string; action: string; argsHash: string; offerId?: string; holdUntil?: number }) {
    const exp = Math.floor(Math.min(Date.now() + PROOF_TTL_S * 1000, c.holdUntil ?? Infinity) / 1000);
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
    if (c) {
      c.used = true;
      this.usedProofs.add(c.proofJti); // the ask's proof too, when the pick had its own
    }
    this.openConfirmation.delete(reqKey);
    this.reservations.delete(confirmationId); // the held spend becomes real spend
  }

  /**
   * SPEC §5.2 (v9): the agent no longer needs this confirmation: an MRTR retry whose answer is `decline` or
   * `cancel`, or `_meta` `cancel: true`, with the proof. It ends as `cancelled`: its held spend is released at
   * once (§4.3), its proof stops working, the card is withdrawn from the person's AS app if it was pushed
   * there (§5.5), and the next matching call starts a new confirmation. Returns the answer, a refusal.
   */
  private async cancelConfirmation(proof: string, p: Principal, caller: Signed, action: string): Promise<Refusal> {
    let id: string;
    try {
      const { payload } = await jwtVerify(proof, this.proofKey.publicKey, { issuer: this.opts.policy.site.origin, audience: this.opts.policy.connect.mcp, typ: PROOF_TYP });
      if (payload.sub !== p.sub || (payload.cnf as { jkt?: string } | undefined)?.jkt !== caller.jkt) throw new Error("not this person's and key's");
      id = String(payload.confirmation_id);
    } catch (err) {
      return new Refusal("confirmation_mismatch", `cannot cancel: the proof is not valid (${(err as Error).message})`, { action });
    }
    const c = this.confirmations.get(id)!;
    await this.refresh(c);
    if (c.used || (c.status !== "pending" && c.status !== "approved" && c.status !== "cancelled")) {
      return new Refusal("confirmation_mismatch", `cannot cancel: the confirmation is ${c.used ? "used" : c.status}`, { action, confirmation: { id: c.id, status: c.used ? "used" : c.status } });
    }
    const wasPending = c.status === "pending";
    c.status = "cancelled";
    this.reservations.delete(c.id);
    for (const [k, cid] of this.openConfirmation) if (cid === c.id) this.openConfirmation.delete(k);
    c.settle();
    // SPEC §5.5: withdraw the card from the person's app. Whatever the AS says (or if it can't), the
    // confirmation stays cancelled here: an approval that arrives later is never honoured.
    const withdrawn = wasPending && c.authReqId ? await (this.issuers.get(c.iss)?.cancelConfirmation?.(c.authReqId) ?? Promise.resolve(false)).catch(() => false) : false;
    return new Refusal("confirmation_cancelled", "cancelled by the agent; nothing was done", { action, confirmation: { id: c.id, status: c.status, withdrawn } });
  }

  // --- SPEC §5.1 (v9) the site's approval page ------------------------------------------------------

  /**
   * GET /approve/{id}: the page the URL-mode elicitation opens. SPEC §5.1 (v10): the person signs in with
   * OpenID Connect at the grant's issuer (the site is already its OAuth client, §5.5), asking for an ID token
   * whose `sub` is the grant's (OIDC Core §5.5.1), and the site keeps that session. Nobody signed in, or
   * signed in at another issuer: sent to sign in there. Signed in as someone else: 403. A cancelled
   * confirmation answers 410 and says so. POST /approve/{id} `{ approve, offer_id? }` records the answer.
   * Either way the page shows the outcome the site decided. What the page looks like is the site's own.
   */
  approvalPage() {
    return async (req: Request, res: Response) => {
      const c = this.confirmations.get(String(req.params.id));
      if (!c) return void res.status(404).json({ error: "not_found" });
      const session = this.opts.approvalSession?.who(req);
      if (!session || session.iss !== c.iss) {
        if (this.opts.approvalSession) return void (await this.opts.approvalSession.signIn(req, res, { iss: c.iss, sub: c.personSub, returnTo: req.originalUrl }));
        return void res.status(401).json({ error: "sign_in", detail: `Sign in with ${this.opts.policy.site.name} (or your own account provider) to review this request.` });
      }
      if (session.sub !== c.personSub) return void res.status(403).json({ error: "wrong_person", detail: "This request is for someone else. Sign in as the person it is for." });
      await this.refresh(c);
      if (c.status === "cancelled") return void res.status(410).json({ id: c.id, status: c.status, outcome: "Cancelled by the agent. Nothing was done, and nothing here can approve it." });
      if (req.method === "POST") {
        if (c.status !== "pending") return void res.status(409).json({ id: c.id, status: c.status, outcome: `Already ${c.status}.` });
        const body = (req.body ?? {}) as { approve?: boolean; offer_id?: string };
        await this.record(c, body.approve === true || typeof body.offer_id === "string", body.offer_id);
        // SPEC §5.5: if the card was also pushed to their AS app, take it off.
        if (c.authReqId) await this.issuers.get(c.iss)?.cancelConfirmation?.(c.authReqId).catch(() => false);
        return void res.json({ id: c.id, status: c.status as string, ...(c.offerId ? { offer_id: c.offerId } : {}), outcome: (c.status as string) === "approved" ? "Approved. Go back to your agent: it continues on its own." : "Declined. Nothing will be done." });
      }
      res.json({ id: c.id, status: c.status, expires: new Date(c.expires).toISOString(), request: c.request, signed_in: session });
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
    const st: GrantStatusAnswer = iss ? await iss.grantStatus(g.grantId, this.opts.policy.connect.mcp) : { active: false };
    if (!st.active) return { active: false, why: "the authorization server says the grant is not active" };
    // SPEC §11.1 (v11): the same agent and key (not `sub`: with pairwise identifiers it is the site's own).
    if (st.act?.sub !== g.agent || st.cnf?.jkt !== g.jkt) return { active: false, why: "the grant status names a different agent or key" };
    // SPEC §7: what the grant allows now (the person may have changed it at their AS since the last token).
    // Deliveries always ask afresh (v8); the answer is the newest this site has, so calls may reuse it.
    const answer = this.keepAnswer(g.grantId, st);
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
        await this.opts.onRevoke?.(p.grantId); // SPEC §11.1: the grant's event subscriptions end too
        res.json({ revoked: { grant_id: p.grantId, sub: p.sub }, forwarded_to: p.iss });
      } catch (err) {
        if (err instanceof Refusal) err.send(res);
        else res.status(500).json({ error: String(err) });
      }
    };
  }
}

/** SPEC §5.1 (v9): a confirmation as the agent is told it. */
export interface PublicConfirmation {
  id: string;
  url: string;
  expires: string;
  display: DisplayCard;
  /** Set when the card was also pushed to the person's AS app (CIBA). */
  pushed_to?: string;
  proof: string;
}

/** SPEC §7 (v9): an answer narrows the token's limits: the lower of the two where they can be compared. */
function narrowLimits(token: Record<string, Limit>, answer: Record<string, Limit>): Record<string, Limit> {
  const out: Record<string, Limit> = { ...token };
  for (const [action, l] of Object.entries(answer)) {
    const t = token[action];
    out[action] = !t || (t.currency === l.currency && t.per === l.per && l.amount < t.amount) || t.currency !== l.currency || t.per !== l.per ? l : t;
  }
  return out;
}

/** SPEC §7 (v9): event types both allow; an auto_accept rule only where both have one (the answer's). */
function narrowEvents(token: Record<string, EventSubscription>, answer: Record<string, EventSubscription>): Record<string, EventSubscription> {
  const out: Record<string, EventSubscription> = {};
  for (const [type, e] of Object.entries(answer)) {
    const t = token[type];
    if (!t) continue;
    const rules = Object.fromEntries(Object.entries(e.auto_accept ?? {}).filter(([a]) => t.auto_accept?.[a]));
    out[type] = Object.keys(rules).length ? { auto_accept: rules } : {};
  }
  return out;
}

/** The `agent-policy` entries of `authorization_details`, merged. */
function detailsOf(details: AgentPolicyDetails[] | undefined) {
  const d = (details ?? []).filter((x) => x.type === "agent-policy");
  return {
    actions: d.flatMap((x) => x.actions ?? []),
    limits: Object.assign({}, ...d.map((x) => x.limits ?? {})) as Record<string, Limit>,
    events: Object.assign({}, ...d.map((x) => x.events ?? {})) as Record<string, EventSubscription>,
    confirmChannel: d.some((x) => x.confirm_channel === "ciba") ? ("ciba" as const) : undefined,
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
