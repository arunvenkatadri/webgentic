// A demo agent. It reads agent-policy.json, signs every request with its Web Bot Auth key, and talks
// to the site's MCP server with the official MCP client. Policy refusals surface as `PolicyRefused`.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { generateNonce, sign } from "web-bot-auth";
import { signerFromJWK } from "web-bot-auth/crypto";
import type { AgentKey } from "./keys.ts";
import { contentDigest } from "./keys.ts";
import type { AgentPolicy } from "./policy.ts";
import { CONFIRMATION_HEADER } from "./gateway.ts";

export class PolicyRefused extends Error {
  constructor(readonly body: { reason: string; detail: string; [k: string]: unknown }) {
    super(`${body.reason}: ${body.detail}`);
  }
}

export class Agent {
  /** The person's key-bound token, once we have one. */
  token?: string;
  /** Set for exactly one request after the person confirmed. */
  confirmation?: string;
  policy?: AgentPolicy;
  /** Underlying fetch (tests swap it to capture or tamper with signed requests). */
  fetchImpl: typeof fetch = fetch;
  private client?: Client;

  constructor(
    readonly operator: string, // our Signature-Agent origin (hosts the key directory)
    readonly key: AgentKey,
  ) {}

  /** fetch() that signs the request (RFC 9421, Web Bot Auth profile). */
  signedFetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    headers.set("signature-agent", `sig1="${this.operator}"`);
    const components = ["@method"];
    if (typeof init.body === "string") {
      headers.set("content-digest", contentDigest(init.body));
      components.push("content-digest");
    }
    if (this.token) {
      headers.set("authorization", `Bearer ${this.token}`);
      components.push("authorization");
    }
    if (this.confirmation) {
      headers.set(CONFIRMATION_HEADER, this.confirmation);
      components.push(CONFIRMATION_HEADER);
    }
    const now = new Date();
    const sig = await sign(new Request(url, { method, headers }), {
      signer: await signerFromJWK(this.key.privateJwk as any),
      created: now,
      expires: new Date(now.getTime() + 60_000),
      nonce: generateNonce(),
      target: "@target-uri", // cover the full URL, not just @authority
      additionalComponents: components,
    });
    headers.set("signature", sig.signature);
    headers.set("signature-input", sig.signatureInput);

    const res = await this.fetchImpl(url, { ...init, method, headers });
    if (res.status >= 400 && res.headers.get("content-type")?.includes("json")) {
      const body = await res.clone().json().catch(() => undefined);
      if (body?.error === "agent_policy_refused") throw new PolicyRefused(body);
    }
    return res;
  };

  async discover(origin: string): Promise<AgentPolicy> {
    const res = await fetch(new URL("/.well-known/agent-policy.json", origin));
    this.policy = (await res.json()) as AgentPolicy;
    return this.policy;
  }

  async connect() {
    this.client = new Client({ name: "demo-agent", version: "0.1.0" });
    await this.client.connect(new StreamableHTTPClientTransport(new URL(this.policy!.connect.mcp), { fetch: this.signedFetch }));
    return this.client;
  }

  async listTools() {
    return (await this.client!.listTools()).tools;
  }

  /** Call a tool; returns the parsed JSON result, or throws PolicyRefused. */
  async call(name: string, args: Record<string, unknown>) {
    try {
      const result = await this.client!.callTool({ name, arguments: args });
      const text = (result.content as { type: string; text: string }[])[0]?.text;
      return JSON.parse(text);
    } catch (err) {
      // The MCP SDK may wrap errors thrown by our fetch; unwrap ours.
      let e: any = err;
      while (e && !(e instanceof PolicyRefused)) e = e.cause;
      throw e ?? err;
    } finally {
      this.confirmation = undefined;
    }
  }

  /** Ask the person's authorization server for a token bound to this agent's key. */
  async requestToken(user: string) {
    const res = await fetch(this.policy!.identity.principal.authorize, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user, audience: this.policy!.site.origin, agent: { id: this.operator, jkt: this.key.jkt } }),
    });
    const body = (await res.json()) as { access_token?: string; error?: string; error_description?: string };
    if (!body.access_token) throw new Error(`authorization failed: ${body.error} ${body.error_description ?? ""}`);
    this.token = body.access_token;
    return this.token;
  }

  async close() {
    await this.client?.close();
  }
}
