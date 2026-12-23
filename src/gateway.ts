// The Agent Policy gateway: sits in front of the MCP endpoint and enforces agent-policy.json.
//
// Per HTTP request (`authenticate`; refusals are HTTP 401/429, SPEC §6):
//   (a) agent    §3.1/§3.2  verify the RFC 9421 signature. With a person's token: the strict agent-policy
//                           profile (method, URI, body digest, token, Signature-Agent, 60 s, nonce). Without:
//                           plain Web Bot Auth. Unsigned: `defaults.unsigned`.
//   (b) person   §3.3       verify the JWT (`aud` = MCP resource URI), introspect it at the AS (§7), and
//                           read the person's actions and limits from `authorization_details`.
//   (c) binding  §3.3       `act.sub` = Signature-Agent, `cnf.jkt` = signing keyid.
//   (d) rate     §4.2       per agent key; with a person per (person, key).
// Per JSON-RPC message (`guard`; refusals are MCP tool results or JSON-RPC errors, SPEC §6):
//   (e) permit   §4         tools/call against `actions`, resources/read against `resources`, the rest against
//                           `methods`; precedence §4.2; limits §4.3; confirmation §5; site revocation §7.
import type { Request, Response, NextFunction } from "express";
import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { SignJWT, calculateJwkThumbprint, jwtVerify, type JWK, type JWTVerifyGetKey } from "jose";
import { verify as verifyWebBotAuth, parseSignatureAgentHeader, HTTP_MESSAGE_SIGNATURES_DIRECTORY, type RequestDescriptor } from "web-bot-auth";
import { verifierFromJWK } from "web-bot-auth/crypto";
import { verifySignature } from "http-message-sig";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isLifecycle, matchResource, parseRate, type AgentPolicy, type Limit, type Rule } from "./policy.ts";
import { argsHash, contentDigest } from "./keys.ts";
import type { AgentPolicyDetails } from "./auth-server.ts";

/** SPEC §6. The first four go in HTTP responses; the rest in MCP tool results (or JSON-RPC errors). */
export type Reason =
  | "invalid_signature"
  | "invalid_token"
  | "binding_mismatch"
  | "rate_limited"
  | "missing_principal"
  | "action_not_allowed"
  | "unknown_action"
  | "over_limit"
  | "needs_confirmation"
  | "confirmation_denied"
  | "agent_revoked";

const HTTP_STATUS: Partial<Record<Reason, number>> = {
  invalid_signature: 401,
  invalid_token: 401,
  binding_mismatch: 401,
  rate_limited: 429,
};

/** JSON-RPC error code for refusals of non-tool methods. The spec does not name one (README, v2 feedback). */
export const REFUSAL_RPC_CODE = -32040;
/** SPEC §3.2 signature tag and §5 header. */
export const SIGNATURE_TAG = "agent-policy";
export const CONFIRMATION_HEADER = "agent-policy-confirmation";
/** SPEC §3.2: the components a request carrying a person's token must sign. */
export const STRICT_COMPONENTS = ["@method", "@target-uri", "content-digest", "authorization", "signature-agent"];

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

export interface ConfirmationStart {
  client_id: string;
  login_hint: string;
  agent: string;
  binding_message: string;
  display: DisplayCard;
}

export interface GatewayOptions {
  policy: AgentPolicy;
  issuer: string; // the authorization server we trust (from our own protected resource metadata)
  issuerKeys: JWTVerifyGetKey;
  /** RFC 7662 introspection at the AS: is the token still active? (SPEC §7) */
  introspect: (token: string) => Promise<boolean>;
  /** Ask the person (the site is a CIBA client of the person's AS, SPEC §5 step 2). */
  startConfirmation: (r: ConfirmationStart) => Promise<{ authReqId: string; expiresIn: number }>;
  confirmationStatus: (authReqId: string) => Promise<"pending" | "approved" | "denied">;
  /** `price: "server-quote"`: the site's own price for a spend action. */
  quote: (action: string, args: Record<string, unknown>) => { amount: number; currency: string } | undefined;
  /** The site's currency conversion (SPEC §4.3). */
  convert: (amount: number, from: string, to: string) => number | undefined;
  /** Fetch an operator's key directory (injectable: the demo maps the https operator host to localhost). */
  fetchDirectory?: (url: string) => Promise<{ keys: JWK[] }>;
}

export interface Principal {
  sub: string;
  token: string;
  actions: string[];
  limits: Record<string, Limit>;
  /** The site's own revocation of this (person, key) pair (SPEC §7, site endpoint). */
  revoked: boolean;
}

export interface Caller {
  signed: boolean;
  agent?: string; // Signature-Agent URI (the operator)
  jkt?: string; // signing key thumbprint == keyid
  ip: string;
  principal?: Principal;
  /** `Agent-Policy-Confirmation` header, if any. */
  proof?: string;
}

interface Confirmation {
  id: string;
  sub: string;
  jkt: string;
  agent: string;
  action: string;
  argsHash: string;
  amount?: { amount: number; currency: string };
  authReqId: string;
  expires: number;
  status: "pending" | "approved" | "denied" | "expired";
  proof?: string;
  display: DisplayCard;
}

/** SPEC §5.1 (proposed): what the person's app draws, so sites build no approval UI. */
export interface DisplayCard {
  site: string;
  action: string;
  summary: string;
  amount?: number;
  currency?: string;
  items: { name: string; value: unknown }[];
  expires?: string;
}

type Decision = { kind: "forward" } | { kind: "respond"; message: JSONRPCMessage } | { kind: "drop" };

const DAY_MS = 86_400_000;
const PROOF_TTL_S = 300;
const CONFIRMATION_TTL_MS = 120_000;
const PROOF_TYP = "agent-policy-confirmation+jwt";

export class Gateway {
  /** Site-side revocations: `${sub} ${jkt}`. */
  readonly revoked = new Set<string>();
  private nonces = new Map<string, number>(); // nonce -> expiry (replay cache, SPEC §3.2)
  private rate = new Map<string, number[]>();
  private spend = new Map<string, { t: number; amount: number }[]>(); // `${sub} ${jkt} ${action}` -> rolling 24 h
  private confirmations = new Map<string, Confirmation>(); // id -> confirmation
  private openConfirmation = new Map<string, string>(); // `${sub} ${jkt} ${action} ${argsHash}` -> id
  private usedProofs = new Set<string>(); // proof jti
  private rates;
  private proofKey: { privateKey: KeyObject; publicKey: KeyObject };

  constructor(private opts: GatewayOptions) {
    this.rates = {
      anonymous: parseRate(opts.policy.defaults.rate.anonymous),
      with_principal: parseRate(opts.policy.defaults.rate.with_principal),
    };
    this.proofKey = generateKeyPairSync("ed25519");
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
        // The MCP server reads the verified identities from `extra.authInfo`.
        (req as any).auth = {
          token: caller.principal?.token ?? "",
          clientId: caller.agent ?? "unsigned",
          scopes: [],
          extra: { sub: caller.principal?.sub, agent: caller.agent, jkt: caller.jkt },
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
      caller = { signed: true, ip, ...(hasToken ? await this.verifyStrict(req) : await this.verifyWebBotAuth(req)) };
      if (hasToken) caller.principal = await this.verifyPrincipal(req, caller);
    }
    caller.proof = req.get(CONFIRMATION_HEADER);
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
    if (!agentUri.startsWith("https://")) throw new Error("Signature-Agent must be an https origin");
    const dirUrl = new URL(HTTP_MESSAGE_SIGNATURES_DIRECTORY, agentUri).href;
    const dir = await (this.opts.fetchDirectory ?? defaultFetchDirectory)(dirUrl);
    for (const key of dir.keys) {
      if ((await calculateJwkThumbprint(key, "sha256")) === keyid) return verifierFromJWK(key as any);
    }
    throw new Error(`key ${keyid} is not in ${agentUri}'s key directory`);
  }

  /** Plain Web Bot Auth (requests with no person's token). */
  private async verifyWebBotAuth(req: Request): Promise<{ agent: string; jkt: string }> {
    this.checkDigest(req, false);
    try {
      const v = await verifyWebBotAuth(this.descriptor(req), {
        algorithms: ["ed25519"],
        resolver: (c) => this.resolveKey(c.signatureAgent?.uri, c.keyid),
      });
      if (!v.signatureAgent) throw new Error("Signature-Agent must be signed");
      if (v.nonce) this.checkNonce(v.nonce, v.expires.getTime());
      return { agent: v.signatureAgent.uri, jkt: v.keyid };
    } catch (err) {
      throw asSignatureRefusal(err);
    }
  }

  /** SPEC §3.2: the strict profile for any request that carries a person's token. */
  private async verifyStrict(req: Request): Promise<{ agent: string; jkt: string }> {
    this.checkDigest(req, true);
    const required = [...STRICT_COMPONENTS];
    // Not in the §3.2 list, but a confirmation proof should be covered too (README, v2 feedback).
    if (req.get(CONFIRMATION_HEADER)) required.push(CONFIRMATION_HEADER);
    let agent: string | undefined;
    try {
      const header = parseSignatureAgentHeader(req.get("signature-agent") ?? "");
      const v = await verifySignature(this.descriptor(req), {
        policy: {
          algorithms: ["ed25519"],
          requiredComponents: required,
          requiredParameters: ["created", "expires", "nonce", "keyid", "tag"],
        },
        resolveVerifier: async (c) => {
          agent = (header.entries.find((e) => e.label === c.label) ?? header.entries[0])?.uri;
          return this.resolveKey(agent, c.parameters.keyid);
        },
      });
      const { tag, created, expires, nonce, keyid } = v.parameters;
      if (tag !== SIGNATURE_TAG) throw new Error(`a request carrying a person's token must use tag="${SIGNATURE_TAG}" (§3.2)`);
      if (Number(expires) - Number(created) > 60) throw new Error("expires must be at most 60 s after created (§3.2)");
      this.checkNonce(String(nonce), Number(expires) * 1000);
      return { agent: agent!, jkt: String(keyid) };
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

  private async verifyPrincipal(req: Request, caller: Caller): Promise<Principal> {
    const token = (req.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const invalid = (detail: string) =>
      new Refusal("invalid_token", detail, { authorization: this.prm }, {
        "WWW-Authenticate": `Bearer error="invalid_token", error_description="${detail.replace(/"/g, "'")}", resource_metadata="${this.prm}"`,
      });
    let claims;
    try {
      ({ payload: claims } = await jwtVerify(token, this.opts.issuerKeys, {
        issuer: this.opts.issuer,
        audience: this.opts.policy.connect.mcp, // SPEC §3.3: aud = the MCP resource URI
      }));
    } catch (err) {
      throw invalid((err as Error).message);
    }
    const act = claims.act as { sub?: string } | undefined;
    const cnf = claims.cnf as { jkt?: string } | undefined;
    if (!claims.sub || !act?.sub || !cnf?.jkt) throw invalid("token needs `sub`, `act.sub` and `cnf.jkt`");
    if (act.sub !== caller.agent) {
      throw new Refusal("binding_mismatch", `token was issued to agent ${act.sub}, but the request is signed by ${caller.agent}`);
    }
    if (cnf.jkt !== caller.jkt) throw new Refusal("binding_mismatch", "token's cnf.jkt does not match the key that signed this request");
    if (!(await this.opts.introspect(token))) throw invalid("token is not active (revoked at the authorization server)");

    const details = ((claims.authorization_details as AgentPolicyDetails[] | undefined) ?? []).filter((d) => d.type === "agent-policy");
    return {
      sub: claims.sub,
      token,
      actions: details.flatMap((d) => d.actions ?? []),
      limits: Object.assign({}, ...details.map((d) => d.limits ?? {})),
      revoked: this.revoked.has(`${claims.sub} ${cnf.jkt}`),
    };
  }

  private checkRate(caller: Caller) {
    const [key, limit, name] = caller.principal
      ? [`p ${caller.principal.sub} ${caller.jkt}`, this.rates.with_principal, "with_principal"]
      : caller.signed
        ? [`k ${caller.jkt}`, this.rates.anonymous, "anonymous"]
        : [`ip ${caller.ip}`, this.rates.anonymous, "anonymous"];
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
   * batch, too) is checked; refused requests are answered here and never reach the server.
   * Call after `server.connect(transport)`.
   */
  guard(transport: Transport, caller: Caller) {
    const forward = transport.onmessage!;
    transport.onmessage = (message, extra) => {
      this.decide(caller, message).then(
        (d) => {
          if (d.kind === "forward") forward(message, extra);
          else if (d.kind === "respond") void transport.send(d.message);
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
    if (!msg.method || isLifecycle(msg.method)) return { kind: "forward" }; // responses, initialize, ping, notifications
    const isTool = msg.method === "tools/call";
    try {
      await this.permit(caller, msg.method, msg.params ?? {});
      return { kind: "forward" };
    } catch (err) {
      if (!(err instanceof Refusal)) throw err;
      if (msg.id === undefined) return { kind: "drop" };
      const body = err.body();
      if (isTool) {
        // SPEC §6: refusals about the action go in a tool result, so stock MCP clients show them to the model.
        return {
          kind: "respond",
          message: {
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: true },
          },
        };
      }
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
      // A URI no `resources` pattern covers falls back to `methods["resources/read"]` (README, v2 feedback).
      if (pattern) return { rule: policy.resources[pattern], kind: "resource", name: pattern };
      return { rule: policy.methods[method], kind: "method", name: uri };
    }
    return { rule: policy.methods[method], kind: "method", name: method };
  }

  private async permit(caller: Caller, method: string, params: any) {
    const { policy } = this.opts;
    const { rule, kind, name } = this.ruleFor(method, params);
    if (!rule) throw new Refusal("unknown_action", `${kind === "tool" ? name : method} is not covered by agent-policy.json`);

    const p = caller.principal;
    // SPEC §7: a revoked (person, key) binding refuses anything done for the person.
    if (p?.revoked && kind !== "method") {
      throw new Refusal("agent_revoked", "this agent's binding to the person was revoked at this site", { action: name });
    }

    // SPEC §4.2 precedence: the strictest rule wins.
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
      return;
    }
    if (kind === "tool" && !p.actions.includes(name)) {
      throw new Refusal("action_not_allowed", `the person's token does not allow ${name}`, { action: name, allowed: p.actions });
    }

    if (kind !== "tool") return;
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    if (rule.effect === "spend" || rule.ceiling || p.limits[name]) {
      await this.spendAndConfirm(caller as Caller & { jkt: string; agent: string }, p, name, rule, args);
    } else if (rule.confirm === "principal") {
      await this.confirm(caller as Caller & { jkt: string; agent: string }, p, name, args);
    }
  }

  // --- SPEC §4.3 limits -------------------------------------------------------------------------

  private spentKey = (p: Principal, jkt: string, action: string) => `${p.sub} ${jkt} ${action}`;

  private spentToday(key: string) {
    const now = Date.now();
    const recent = (this.spend.get(key) ?? []).filter((s) => s.t > now - DAY_MS);
    this.spend.set(key, recent);
    return recent.reduce((sum, s) => sum + s.amount, 0);
  }

  private async spendAndConfirm(caller: Caller & { jkt: string; agent: string }, p: Principal, action: string, rule: Rule, args: Record<string, unknown>) {
    // A proof is checked first, so a proof replayed with altered arguments is refused as such (SPEC §5).
    const hash = argsHash(args);
    const proofJti = rule.confirm === "principal" && caller.proof ? await this.verifyProof(caller.proof, p.sub, caller.jkt, action, hash) : undefined;

    const q = this.opts.quote(action, args);
    if (!q) throw new Refusal("over_limit", `the site cannot price this ${action} request, so it cannot check the limit`, { action });
    const currency = rule.ceiling?.currency ?? q.currency;
    const amount = this.opts.convert(q.amount, q.currency, currency);
    if (amount === undefined) throw new Refusal("over_limit", `cannot convert ${q.currency} to ${currency}`, { action });

    // The effective limit is the lower of the site's ceiling and the person's limit (each in its own period).
    const key = this.spentKey(p, caller.jkt, action);
    const candidates: { limit: Limit; source: string }[] = [];
    if (rule.ceiling) candidates.push({ limit: rule.ceiling, source: "site ceiling" });
    const own = p.limits[action];
    if (own) {
      const converted = this.opts.convert(own.amount, own.currency, currency);
      if (converted === undefined) throw new Refusal("over_limit", `cannot convert the person's limit from ${own.currency} to ${currency}`, { action });
      candidates.push({ limit: { ...own, amount: converted, currency }, source: "person's limit" });
    }
    let tightest: { limit: Limit; source: string; remaining: number } | undefined;
    for (const c of candidates) {
      const remaining = Math.max(0, c.limit.amount - (c.limit.per === "day" ? this.spentToday(key) : 0));
      if (!tightest || remaining < tightest.remaining) tightest = { ...c, remaining };
    }
    if (tightest && amount > tightest.remaining) {
      const t = tightest;
      throw new Refusal(
        "over_limit",
        `${amount} ${currency} is over the ${t.source} of ${t.limit.amount} ${currency} per ${t.limit.per}` +
          (t.limit.per === "day" ? ` (${t.remaining} left today)` : ""),
        { action, amount, limit: { amount: t.limit.amount, currency, per: t.limit.per, remaining: t.remaining } },
      );
    }

    if (proofJti) this.consumeProof(proofJti, `${p.sub} ${caller.jkt} ${action} ${hash}`);
    else if (rule.confirm === "principal") await this.confirm(caller, p, action, args, { amount, currency });
    this.spend.set(key, [...(this.spend.get(key) ?? []), { t: Date.now(), amount }]);
  }

  // --- SPEC §5 confirmation -----------------------------------------------------------------------

  private async confirm(caller: Caller & { jkt: string; agent: string }, p: Principal, action: string, args: Record<string, unknown>, price?: { amount: number; currency: string }) {
    const hash = argsHash(args);
    const reqKey = `${p.sub} ${caller.jkt} ${action} ${hash}`;

    if (caller.proof) {
      this.consumeProof(await this.verifyProof(caller.proof, p.sub, caller.jkt, action, hash), reqKey);
      return;
    }

    const openId = this.openConfirmation.get(reqKey);
    const open = openId ? this.confirmations.get(openId) : undefined;
    if (open) {
      await this.refresh(open);
      if (open.status === "denied" || open.status === "expired") {
        this.openConfirmation.delete(reqKey); // the next attempt asks the person again
        throw new Refusal("confirmation_denied", open.status === "denied" ? "the person said no" : "the confirmation expired", {
          action,
          confirmation: this.publicConfirmation(open),
        });
      }
      throw new Refusal(
        "needs_confirmation",
        open.status === "approved" ? "the person approved; fetch the proof from status_url and retry with it" : "waiting for the person to approve",
        { action, confirmation: this.publicConfirmation(open) },
      );
    }

    const what = `${action} ${JSON.stringify(args)}${price ? ` for ${price.amount} ${price.currency}` : ""}`;
    const display = this.displayCard(action, args, price);
    const siteExpiry = Date.now() + CONFIRMATION_TTL_MS;
    display.expires = new Date(siteExpiry).toISOString();
    const started = await this.opts.startConfirmation({
      client_id: this.opts.policy.site.origin,
      login_hint: p.sub,
      agent: caller.agent,
      binding_message: what,
      display,
    });
    const c: Confirmation = {
      id: `c_${randomUUID().slice(0, 8)}`,
      sub: p.sub,
      jkt: caller.jkt,
      agent: caller.agent,
      action,
      argsHash: hash,
      amount: price,
      authReqId: started.authReqId,
      expires: Math.min(siteExpiry, Date.now() + started.expiresIn * 1000),
      status: "pending",
      display,
    };
    display.expires = new Date(c.expires).toISOString(); // the AS may allow less time than we asked for
    this.confirmations.set(c.id, c);
    this.openConfirmation.set(reqKey, c.id);
    throw new Refusal("needs_confirmation", `${what} needs the person to approve`, { action, confirmation: this.publicConfirmation(c) });
  }

  private displayCard(action: string, args: Record<string, unknown>, price?: { amount: number; currency: string }): DisplayCard {
    const summary = `${action.replace(/_/g, " ")} ${Object.values(args).map(String).join(" ")}`.trim();
    return {
      site: this.opts.policy.site.name,
      action,
      summary: summary.charAt(0).toUpperCase() + summary.slice(1),
      ...(price ? { amount: price.amount, currency: price.currency } : {}),
      items: Object.entries(args).map(([name, value]) => ({ name, value })),
    };
  }

  private publicConfirmation(c: Confirmation) {
    return {
      id: c.id,
      status_url: this.opts.policy.confirmation.status.replace("{id}", c.id),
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
    c.status = await this.opts.confirmationStatus(c.authReqId);
    if (c.status === "approved") c.proof = await this.mintProof(c);
  }

  /** SPEC §5 step 4: a JWS bound to sub, cnf.jkt, the action and the hash of the exact arguments. */
  private mintProof(c: Confirmation) {
    return new SignJWT({ cnf: { jkt: c.jkt }, action: c.action, args_sha256: c.argsHash, confirmation_id: c.id })
      .setProtectedHeader({ alg: "EdDSA", typ: PROOF_TYP })
      .setIssuer(this.opts.policy.site.origin)
      .setAudience(this.opts.policy.connect.mcp)
      .setSubject(c.sub)
      .setIssuedAt()
      .setExpirationTime(`${PROOF_TTL_S}s`)
      .setJti(randomUUID())
      .sign(this.proofKey.privateKey);
  }

  /** Returns the proof's jti if it matches this exact request; does not consume it. */
  private async verifyProof(proof: string, sub: string, jkt: string, action: string, hash: string): Promise<string> {
    const refuse = (why: string) =>
      new Refusal("needs_confirmation", `the confirmation proof ${why}; a new confirmation is needed (retry without the proof)`, { action });
    let claims;
    try {
      ({ payload: claims } = await jwtVerify(proof, this.proofKey.publicKey, {
        issuer: this.opts.policy.site.origin,
        audience: this.opts.policy.connect.mcp,
        typ: PROOF_TYP,
      }));
    } catch (err) {
      throw refuse(`is not valid (${(err as Error).message})`);
    }
    if (claims.sub !== sub) throw refuse("was issued for a different person");
    if ((claims.cnf as { jkt?: string } | undefined)?.jkt !== jkt) throw refuse("was issued to a different agent key");
    if (claims.action !== action) throw refuse(`was issued for ${claims.action}, not ${action}`);
    if (claims.args_sha256 !== hash) throw refuse("does not match these arguments");
    if (this.usedProofs.has(String(claims.jti))) throw refuse("has already been used");
    return String(claims.jti);
  }

  private consumeProof(jti: string, reqKey: string) {
    this.usedProofs.add(jti); // single use
    this.openConfirmation.delete(reqKey);
  }

  /** GET confirmation.status (`/agent-policy/confirmations/{id}`), polled by the agent with signed requests. */
  statusHandler() {
    return async (req: Request, res: Response) => {
      try {
        const caller = await this.authenticate(req);
        const c = this.confirmations.get(String(req.params.id));
        if (!caller.signed || !c || c.jkt !== caller.jkt || (caller.principal && caller.principal.sub !== c.sub)) {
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

  // --- SPEC §7 site revocation endpoint ---------------------------------------------------------------

  /**
   * POST revoke.endpoint with the bound token in Authorization, signed under §3.2. Revokes the
   * (person, key) pair, so every token for that pair is refused here; the person's other agents, and this
   * key acting anonymously, are untouched. Presenting the token can only remove access.
   */
  revokeHandler() {
    return async (req: Request, res: Response) => {
      try {
        const caller = await this.authenticate(req);
        if (!caller.principal) {
          throw new Refusal("invalid_token", "send the bound token to revoke in Authorization", { authorization: this.prm }, {
            "WWW-Authenticate": `Bearer resource_metadata="${this.prm}"`,
          });
        }
        this.revoked.add(`${caller.principal.sub} ${caller.jkt}`);
        res.json({ revoked: { sub: caller.principal.sub, jkt: caller.jkt } });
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
