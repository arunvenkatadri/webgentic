// A demo agent. It reads agent-policy.json, finds the person's authorization server through the site's
// protected resource metadata (RFC 9728), signs every request, and talks to the site's MCP server with
// the official MCP client. Policy refusals, however they are delivered (HTTP 401/429, MCP tool result,
// JSON-RPC error), surface as `PolicyRefused`.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { generateNonce, sign as signWebBotAuth } from "web-bot-auth";
import { signerFromJWK } from "web-bot-auth/crypto";
import { createSignature } from "http-message-sig";
import type { AgentKey } from "./keys.ts";
import { contentDigest } from "./keys.ts";
import type { AgentPolicy } from "./policy.ts";
import type { AgentPolicyDetails } from "./auth-server.ts";
import { CONFIRMATION_HEADER, SIGNATURE_TAG, STRICT_COMPONENTS } from "./gateway.ts";

export interface RefusalBody {
  reason: string;
  detail: string;
  confirmation?: { id: string; status_url: string; expires: string; display?: Record<string, unknown> };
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

export class Agent {
  /** The person's key-bound token, once we have one. */
  token?: string;
  /** `Agent-Policy-Confirmation` proof to send on the next tool call. */
  confirmation?: string;
  policy?: AgentPolicy;
  /** The authorization server's RFC 8414 metadata, found via the site's RFC 9728 metadata. */
  authServer?: { issuer: string; token_endpoint: string; revocation_endpoint: string };
  /** Underlying fetch (tests swap it to capture or tamper with signed requests). */
  fetchImpl: typeof fetch = fetch;
  /** Signature lifetime in seconds (tests set it above 60 to check the §3.2 limit). */
  signatureLifetime = 60;
  /** Tests flip this to sign a token-carrying request with the plain Web Bot Auth profile. */
  forcePlainProfile = false;
  private client?: Client;

  constructor(
    readonly operator: string, // our Signature-Agent origin (hosts the key directory)
    readonly key: AgentKey,
  ) {}

  /**
   * fetch() that signs the request. With a person's token: the strict agent-policy profile (SPEC §3.2).
   * Without: plain Web Bot Auth.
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

    const signer = await signerFromJWK(this.key.privateJwk as any);
    const created = Math.floor(Date.now() / 1000);
    const toSign = new Request(url, { method, headers });
    const sig =
      this.token && !this.forcePlainProfile
        ? await createSignature(toSign, {
            label: "sig1",
            components: [...STRICT_COMPONENTS, ...(this.confirmation ? [CONFIRMATION_HEADER] : [])],
            parameters: {
              created,
              expires: created + this.signatureLifetime,
              nonce: generateNonce(),
              keyid: this.key.jkt,
              alg: "ed25519",
              tag: SIGNATURE_TAG,
            },
            signer,
          })
        : await signWebBotAuth(toSign, {
            signer,
            created: new Date(created * 1000),
            expires: new Date((created + this.signatureLifetime) * 1000),
            nonce: generateNonce(),
            additionalComponents: ["content-digest", ...(this.token ? ["authorization"] : [])],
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

  /** SPEC §2: the policy file, then RFC 9728 protected resource metadata, then the AS's RFC 8414 metadata. */
  async discover(origin: string): Promise<AgentPolicy> {
    this.policy = (await (await fetch(new URL("/.well-known/agent-policy.json", origin))).json()) as AgentPolicy;
    const prm = (await (await fetch(this.policy.connect.protected_resource_metadata)).json()) as { authorization_servers: string[] };
    const issuer = prm.authorization_servers[0];
    this.authServer = await (await fetch(new URL("/.well-known/oauth-authorization-server", issuer))).json();
    return this.policy;
  }

  async connect() {
    this.client = new Client({ name: "demo-agent", version: "0.2.0" });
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

  /** SPEC §5 step 3: poll status_url with signed GETs until the person has answered. */
  async waitForConfirmation(statusUrl: string, intervalMs = 50, timeoutMs = 120_000): Promise<ConfirmationStatus> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const status = (await (await this.signedFetch(statusUrl)).json()) as ConfirmationStatus;
      if (status.status !== "pending" || Date.now() > deadline) return status;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  /** Ask the person's authorization server for a token bound to this agent's key (SPEC §3.3). */
  async requestToken(user: string, details: Omit<AgentPolicyDetails, "type">) {
    const res = await fetch(this.authServer!.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        user,
        resource: this.policy!.connect.mcp, // RFC 8707: aud = the MCP resource URI
        authorization_details: [{ type: "agent-policy", ...details }],
        agent: { id: this.operator, jkt: this.key.jkt },
      }),
    });
    const body = (await res.json()) as { access_token?: string; error?: string; error_description?: string };
    if (!body.access_token) throw new Error(`authorization failed: ${body.error} ${body.error_description ?? ""}`);
    this.token = body.access_token;
    return this.token;
  }

  /** SPEC §7 site endpoint: POST revoke.endpoint with the bound token, signed under §3.2. */
  async revokeAtSite() {
    const res = await this.signedFetch(this.policy!.revoke.endpoint, { method: "POST" });
    return (await res.json()) as { revoked: { sub: string; jkt: string } };
  }

  async close() {
    await this.client?.close();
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
