// The Agent Policy gateway: sits in front of the MCP endpoint and enforces agent-policy.json.
//
// For every request:
//   (a) agent identity   SPEC §2  verify the RFC 9421 signature (Web Bot Auth profile, Ed25519); the key
//                                 comes from the directory named by the Signature-Agent header.
//   (b) person identity  SPEC §3  if there is a bearer token, verify the JWT and its `act` claim.
//   (c) binding          SPEC §3  the token's `cnf.jkt` must equal the signing key's thumbprint, and the
//                                 (person, key) binding must not be revoked.
//   (d) permit           SPEC §4  for tools/call: effect, principal, limit, confirm, anonymous default.
//
// Refusals are JSON: { "error": "agent_policy_refused", "reason": <reason>, ... }.
import type { Request, Response, NextFunction } from "express";
import { createHash, randomUUID } from "node:crypto";
import { calculateJwkThumbprint, jwtVerify, type JWK, type JWTVerifyGetKey } from "jose";
import { verify, HTTP_MESSAGE_SIGNATURES_DIRECTORY, type RequestDescriptor } from "web-bot-auth";
import { verifierFromJWK } from "web-bot-auth/crypto";
import { parseRate, type AgentPolicy } from "./policy.ts";
import { contentDigest } from "./keys.ts";

/** Reasons named in SPEC §4. */
export type SpecReason = "missing_principal" | "over_limit" | "needs_confirmation" | "agent_revoked";
/** Reasons the spec does not name but a gateway cannot avoid (see README "Spec feedback"). */
export type ExtraReason = "invalid_signature" | "invalid_token" | "binding_mismatch" | "unknown_action" | "rate_limited";
export type Reason = SpecReason | ExtraReason;

export class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly reason: Reason,
    readonly detail: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(`${reason}: ${detail}`);
  }
  toJSON() {
    return { error: "agent_policy_refused", reason: this.reason, detail: this.detail, ...this.extra };
  }
}

/** Header the agent uses to say "the person already confirmed this" (not in the spec; see README). */
export const CONFIRMATION_HEADER = "agent-policy-confirmation";

export interface GatewayOptions {
  policy: AgentPolicy;
  issuer: string; // the authorization server we trust
  issuerKeys: JWTVerifyGetKey;
  /** Ask the person to confirm (CIBA-shaped back channel). Returns an id to poll. */
  startConfirmation: (r: { sub: string; agent: string; binding_message: string; details: unknown }) => Promise<string>;
  confirmationStatus: (id: string) => Promise<"pending" | "approved" | "denied">;
  /** How much a spend action costs, so `limit` can be checked. */
  quote: (action: string, args: Record<string, unknown>) => { amount: number; currency: string } | undefined;
  /** Fetch an operator's key directory (injectable for tests). */
  fetchDirectory?: (url: string) => Promise<{ keys: JWK[] }>;
}

export interface Caller {
  agent: string; // Signature-Agent URI (the operator)
  jkt: string; // signing key thumbprint == keyid
  principal?: { sub: string; token: string };
}

interface PendingConfirmation {
  sub: string;
  jkt: string;
  action: string;
  argsHash: string;
  authReqId: string;
  used: boolean;
}

export class Gateway {
  readonly revoked = new Set<string>(); // `${sub} ${jkt}`
  private nonces = new Map<string, number>(); // nonce -> expiry (replay cache)
  private rate = new Map<string, number[]>(); // jkt -> request timestamps
  private spentToday = new Map<string, number>(); // `${sub} ${day}` -> amount
  private confirmations = new Map<string, PendingConfirmation>();
  private rateLimit: { count: number; windowMs: number };

  constructor(private opts: GatewayOptions) {
    this.rateLimit = parseRate(opts.policy.defaults.rate);
  }

  /** Express middleware for the MCP endpoint. Expects `req.rawBody` (see site.ts). */
  middleware() {
    return async (req: Request, res: Response, next: NextFunction) => {
      try {
        const caller = await this.check(req);
        // Hand the verified identities to the MCP server (it reads them from `extra.authInfo`).
        (req as any).auth = {
          token: caller.principal?.token ?? "",
          clientId: caller.agent,
          scopes: [],
          extra: { sub: caller.principal?.sub, agent: caller.agent, jkt: caller.jkt },
        };
        next();
      } catch (err) {
        if (err instanceof Refusal) res.status(err.status).json(err.toJSON());
        else next(err);
      }
    };
  }

  /** Runs checks (a)-(d). Throws a Refusal, or returns who is calling. */
  async check(req: Request): Promise<Caller> {
    const caller = await this.verifyAgent(req); // (a)
    this.checkRate(caller);
    const principal = await this.verifyPrincipal(req, caller); // (b) + (c)
    if (principal) caller.principal = principal;

    const messages = req.body === undefined ? [] : Array.isArray(req.body) ? req.body : [req.body];
    for (const msg of messages) {
      if (msg?.method === "tools/call") await this.permit(req, caller, msg.params?.name, msg.params?.arguments ?? {}); // (d)
    }
    return caller;
  }

  // (a) Web Bot Auth -----------------------------------------------------------------------------
  private async verifyAgent(req: Request): Promise<Caller> {
    if (!req.get("signature") || !req.get("signature-input") || !req.get("signature-agent")) {
      throw new Refusal(401, "invalid_signature", "request is not signed (Web Bot Auth / RFC 9421)");
    }
    const raw: Buffer | undefined = (req as any).rawBody;
    const hasBody = raw !== undefined && raw.length > 0;
    if (hasBody && req.get("content-digest") !== contentDigest(raw)) {
      throw new Refusal(401, "invalid_signature", "Content-Digest does not match the body");
    }

    // Web Bot Auth only requires @authority. That is enough to say *who* is crawling, but not to
    // authorize an action, so we also require the method, full URI, body digest, and any token.
    const required = ["@method", "@target-uri", "signature-agent"];
    if (hasBody) required.push("content-digest");
    if (req.get("authorization")) required.push("authorization");
    if (req.get(CONFIRMATION_HEADER)) required.push(CONFIRMATION_HEADER);

    const fields: { name: string; value: string }[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) fields.push({ name: req.rawHeaders[i], value: req.rawHeaders[i + 1] });
    const descriptor: RequestDescriptor = {
      kind: "request",
      method: req.method,
      targetUri: `${req.protocol}://${req.get("host")}${req.originalUrl}`,
      fields,
    };

    try {
      const verified = await verify(descriptor, {
        algorithms: ["ed25519"],
        requiredComponents: required.map((name) => (name === "signature-agent" ? { name, parameters: { key: "sig1" } } : name)) as any,
        resolver: async (candidate) => {
          const uri = candidate.signatureAgent?.uri;
          if (!uri) return undefined;
          const dirUrl = new URL(HTTP_MESSAGE_SIGNATURES_DIRECTORY, uri).href;
          const dir = await (this.opts.fetchDirectory ?? defaultFetchDirectory)(dirUrl);
          for (const key of dir.keys) {
            if ((await calculateJwkThumbprint(key, "sha256")) === candidate.keyid) {
              return verifierFromJWK(key as any);
            }
          }
          return undefined;
        },
        validate: ({ nonce, expires }) => this.checkNonce(nonce, expires),
      });
      return { agent: verified.signatureAgent!.uri, jkt: verified.keyid };
    } catch (err) {
      if (err instanceof Refusal) throw err;
      throw new Refusal(401, "invalid_signature", (err as Error).message);
    }
  }

  private checkNonce(nonce: string | undefined, expires: Date) {
    if (!nonce) throw new Refusal(401, "invalid_signature", "signature must carry a nonce");
    const now = Date.now();
    for (const [n, exp] of this.nonces) if (exp < now) this.nonces.delete(n);
    if (this.nonces.has(nonce)) throw new Refusal(401, "invalid_signature", "replayed signature (nonce already seen)");
    this.nonces.set(nonce, expires.getTime());
  }

  private checkRate(caller: Caller) {
    const now = Date.now();
    const recent = (this.rate.get(caller.jkt) ?? []).filter((t) => t > now - this.rateLimit.windowMs);
    if (recent.length >= this.rateLimit.count) {
      throw new Refusal(429, "rate_limited", `more than ${this.opts.policy.defaults.rate}`);
    }
    recent.push(now);
    this.rate.set(caller.jkt, recent);
  }

  // (b) + (c) person's token, bound to the agent key -----------------------------------------------
  private async verifyPrincipal(req: Request, caller: Caller) {
    const auth = req.get("authorization");
    if (!auth) return undefined;
    const token = auth.replace(/^Bearer\s+/i, "");
    let claims;
    try {
      ({ payload: claims } = await jwtVerify(token, this.opts.issuerKeys, {
        issuer: this.opts.issuer,
        audience: this.opts.policy.site.origin,
      }));
    } catch (err) {
      throw new Refusal(401, "invalid_token", (err as Error).message);
    }
    const act = claims.act as { sub?: string } | undefined;
    const cnf = claims.cnf as { jkt?: string } | undefined;
    if (!claims.sub || !act?.sub) throw new Refusal(401, "invalid_token", "token needs `sub` and an `act` claim");
    if (act.sub !== caller.agent) {
      throw new Refusal(401, "binding_mismatch", `token was issued to agent ${act.sub}, request is signed by ${caller.agent}`);
    }
    if (cnf?.jkt !== caller.jkt) {
      throw new Refusal(401, "binding_mismatch", "token's cnf.jkt does not match the key that signed this request");
    }
    if (this.revoked.has(`${claims.sub} ${cnf.jkt}`)) {
      throw new Refusal(403, "agent_revoked", "this agent's binding to the person has been revoked");
    }
    return { sub: claims.sub, token };
  }

  // (d) the policy ---------------------------------------------------------------------------------
  private async permit(req: Request, caller: Caller, action: string, args: Record<string, unknown>) {
    const { policy } = this.opts;
    const rule = policy.actions[action];
    if (!rule) throw new Refusal(403, "unknown_action", `${action} is not listed in agent-policy.json`);

    const needsPrincipal =
      rule.principal === "required" || (rule.effect !== "read" && policy.defaults.anonymous_agents === "read-only");
    if (needsPrincipal && !caller.principal) {
      throw new Refusal(403, "missing_principal", `${action} (effect: ${rule.effect}) needs a person behind the agent`, {
        action,
        authorize: policy.identity.principal.authorize,
        binding: policy.identity.principal.binding,
      });
    }

    let amount = 0;
    if (rule.limit) {
      const q = this.opts.quote(action, args);
      if (!q) throw new Refusal(403, "over_limit", "cannot price this request, so cannot check the limit", { action });
      amount = q.amount;
      const spent = rule.limit.per === "day" ? this.spentToday.get(this.dayKey(caller)) ?? 0 : 0;
      if (q.currency !== rule.limit.currency || spent + q.amount > rule.limit.amount) {
        throw new Refusal(403, "over_limit", `${q.amount} ${q.currency} exceeds the limit of ${rule.limit.amount} ${rule.limit.currency} per ${rule.limit.per}`, {
          action,
          amount: q.amount,
          limit: rule.limit,
        });
      }
    }

    if (rule.confirm === "principal") await this.confirm(req, caller, action, args, amount);

    if (rule.limit?.per === "day") this.spentToday.set(this.dayKey(caller), (this.spentToday.get(this.dayKey(caller)) ?? 0) + amount);
  }

  private async confirm(req: Request, caller: Caller, action: string, args: Record<string, unknown>, amount: number) {
    const sub = caller.principal!.sub;
    const argsHash = createHash("sha256").update(JSON.stringify(args)).digest("hex");
    const id = req.get(CONFIRMATION_HEADER);
    if (id) {
      const pending = this.confirmations.get(id);
      if (!pending || pending.used || pending.sub !== sub || pending.jkt !== caller.jkt || pending.action !== action || pending.argsHash !== argsHash) {
        throw new Refusal(403, "needs_confirmation", "confirmation id does not match this request", { action });
      }
      const status = await this.opts.confirmationStatus(pending.authReqId);
      if (status === "approved") {
        pending.used = true; // one confirmation, one call
        return;
      }
      throw new Refusal(403, "needs_confirmation", status === "denied" ? "the person declined" : "waiting for the person", {
        action,
        confirmation: { id, status },
      });
    }
    const authReqId = await this.opts.startConfirmation({
      sub,
      agent: caller.agent,
      binding_message: `${action} ${JSON.stringify(args)}${amount ? ` for ${amount} USD` : ""}`,
      details: { action, args, amount },
    });
    const newId = randomUUID();
    this.confirmations.set(newId, { sub, jkt: caller.jkt, action, argsHash, authReqId, used: false });
    throw new Refusal(403, "needs_confirmation", "the site has asked the person to confirm; retry with the confirmation id", {
      action,
      confirmation: { id: newId, status: "pending", header: "Agent-Policy-Confirmation" },
    });
  }

  private dayKey(caller: Caller) {
    return `${caller.principal?.sub} ${new Date().toISOString().slice(0, 10)}`;
  }

  // Revocation (SPEC top-level `revoke`) -------------------------------------------------------------
  /**
   * Body: { "token": "<a key-bound token>" }. Revokes the (person, agent key) binding the token names,
   * so every token for that pair stops working; the person's other agents are untouched. Like RFC 7009,
   * presenting the token is the proof, since revoking can only remove access.
   */
  revokeHandler() {
    return async (req: Request, res: Response) => {
      try {
        const { payload } = await jwtVerify(String(req.body?.token ?? ""), this.opts.issuerKeys, {
          issuer: this.opts.issuer,
          audience: this.opts.policy.site.origin,
        });
        const jkt = (payload.cnf as { jkt?: string } | undefined)?.jkt;
        if (!payload.sub || !jkt) throw new Error("token is not key-bound");
        this.revoked.add(`${payload.sub} ${jkt}`);
        res.json({ revoked: { sub: payload.sub, jkt } });
      } catch (err) {
        res.status(400).json({ error: "invalid_token", detail: (err as Error).message });
      }
    };
  }
}

async function defaultFetchDirectory(url: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`key directory ${url} returned ${res.status}`);
  return (await res.json()) as { keys: JWK[] };
}
