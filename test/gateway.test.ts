// Gateway checks (a)-(d), revocation, and the two well-known files.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { jwkToKeyID } from "web-bot-auth";
import { startStack } from "../src/stack.ts";
import { generateAgentKey } from "../src/keys.ts";
import { Agent, PolicyRefused } from "../src/agent.ts";

type Stack = Awaited<ReturnType<typeof startStack>>;
let stack: Stack;
let approvals: string[] = [];
let answer = true;

before(async () => {
  stack = await startStack({
    approve: async (r) => {
      approvals.push(r.binding_message);
      return answer;
    },
  });
});
after(() => stack.close());

async function newAgent({ publish = true, connect = true } = {}) {
  const key = await generateAgentKey();
  if (publish) stack.publishKey(key.publicJwk);
  const agent = new Agent(stack.operatorUrl, key);
  await agent.discover(stack.siteUrl);
  if (connect) await agent.connect();
  return agent;
}

/** Returns "ok" or the refusal reason. */
async function attempt(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return "ok";
  } catch (e) {
    if (e instanceof PolicyRefused) return e.body.reason;
    throw e;
  }
}

/** A JSON-RPC tools/call sent straight through the signing fetch (no MCP client). */
function rawCall(agent: Agent, name: string, args: Record<string, unknown>) {
  return agent.signedFetch(agent.policy!.connect.mcp, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
}

/** Sign a request but capture it instead of sending it. */
async function captureSigned(agent: Agent, name: string, args: Record<string, unknown>) {
  let captured!: { url: string; init: RequestInit };
  agent.fetchImpl = (async (url: any, init: any) => {
    captured = { url: String(url), init };
    return new Response("{}", { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  await rawCall(agent, name, args);
  agent.fetchImpl = fetch;
  return captured;
}

let lastConfirmation = "";
async function confirmAndCall(agent: Agent, name: string, args: Record<string, unknown>) {
  try {
    return await agent.call(name, args);
  } catch (e) {
    if (!(e instanceof PolicyRefused) || e.body.reason !== "needs_confirmation") throw e;
    agent.confirmation = lastConfirmation = (e.body.confirmation as { id: string }).id;
    await new Promise((r) => setTimeout(r, 20));
    return agent.call(name, args);
  }
}

describe("well-known files", () => {
  test("agent-policy.json has exactly the spec's shape", async () => {
    const spec = readFileSync(new URL("../SPEC.md", import.meta.url), "utf8");
    const example = JSON.parse(/```json\n([\s\S]*?)```/.exec(spec)![1]);
    const served = await (await fetch(`${stack.siteUrl}/.well-known/agent-policy.json`)).json();
    const expected = JSON.parse(
      JSON.stringify(example)
        .replace("https://example-air.com/oauth/authorize", `${stack.authUrl}/oauth/authorize`)
        .replaceAll("https://example-air.com", stack.siteUrl),
    );
    assert.deepEqual(served, expected);
  });

  test("media-index.json entries carry sha256 of the bytes, alt, description, tags, described_by", async () => {
    const index = await (await fetch(`${stack.siteUrl}/.well-known/media-index.json`)).json();
    assert.ok(index.items.length >= 2);
    for (const item of index.items) {
      const bytes = new Uint8Array(await (await fetch(new URL(item.url, stack.siteUrl))).arrayBuffer());
      assert.equal(item.sha256, createHash("sha256").update(bytes).digest("hex"));
      assert.equal(typeof item.alt, "string");
      assert.equal(typeof item.description, "string");
      assert.ok(Array.isArray(item.tags));
      assert.match(item.described_by, /^(publisher|human|model:.+)$/);
    }
  });

  test("Web Bot Auth keyid and the token's cnf.jkt are the same RFC 7638 thumbprint", async () => {
    const key = await generateAgentKey();
    const keyid = await jwkToKeyID(key.publicJwk as any, async (b) => crypto.subtle.digest("SHA-256", b), (s) => Buffer.from(s).toString("base64url"));
    assert.equal(keyid, key.jkt);
  });
});

describe("(a) agent signature", () => {
  test("unsigned request is refused", async () => {
    const res = await fetch(`${stack.siteUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).reason, "invalid_signature");
  });

  test("key not in the operator's directory is refused", async () => {
    const agent = await newAgent({ publish: false, connect: false });
    assert.equal(await attempt(() => rawCall(agent, "search_flights", { from: "SFO", to: "JFK" })), "invalid_signature");
  });

  test("body changed after signing is refused (Content-Digest)", async () => {
    const agent = await newAgent({ connect: false });
    const { url, init } = await captureSigned(agent, "search_flights", { from: "SFO", to: "JFK" });
    const res = await fetch(url, { ...init, body: (init.body as string).replace("JFK", "LHR") });
    assert.equal((await res.json()).reason, "invalid_signature");
  });

  test("replayed signature is refused (nonce)", async () => {
    const agent = await newAgent({ connect: false });
    const { url, init } = await captureSigned(agent, "search_flights", { from: "SFO", to: "JFK" });
    assert.equal((await fetch(url, init)).status, 200);
    const again = await fetch(url, init);
    assert.equal(again.status, 401);
    assert.match((await again.json()).detail, /replayed/);
  });

  test("a token added to a request that was signed without it is refused", async () => {
    const agent = await newAgent({ connect: false });
    await agent.requestToken("user:alice");
    const token = agent.token!;
    agent.token = undefined;
    const { url, init } = await captureSigned(agent, "search_flights", { from: "SFO", to: "JFK" });
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    const res = await fetch(url, { ...init, headers });
    assert.equal((await res.json()).reason, "invalid_signature");
  });
});

describe("(b)+(c) person's token bound to the agent key", () => {
  test("token stolen by another agent (different key) is refused", async () => {
    const owner = await newAgent();
    const thief = await newAgent();
    await owner.requestToken("user:alice");
    thief.token = owner.token;
    assert.equal(await attempt(() => thief.call("cancel_booking", { booking_id: "BK9999" })), "binding_mismatch");
  });

  test("garbage token is refused", async () => {
    const agent = await newAgent();
    agent.token = "not-a-jwt";
    assert.equal(await attempt(() => agent.call("search_flights", { from: "SFO", to: "JFK" })), "invalid_token");
  });
});

describe("(d) policy", () => {
  test("anonymous agent may read", async () => {
    const agent = await newAgent();
    const flights = await agent.call("search_flights", { from: "SFO", to: "LHR" });
    assert.equal(flights.length, 2);
  });

  test("anonymous agent may not spend or write: missing_principal", async () => {
    const agent = await newAgent();
    assert.equal(await attempt(() => agent.call("book_flight", { flight_id: "EA100" })), "missing_principal");
    assert.equal(await attempt(() => agent.call("cancel_booking", { booking_id: "BK0001" })), "missing_principal");
  });

  test("over the limit is refused before the person is bothered", async () => {
    const agent = await newAgent();
    await agent.requestToken("user:alice");
    approvals = [];
    assert.equal(await attempt(() => agent.call("book_flight", { flight_id: "EA300" })), "over_limit");
    assert.deepEqual(approvals, []);
  });

  test("under the limit: needs_confirmation, then succeeds once approved; the confirmation is single-use", async () => {
    const agent = await newAgent();
    await agent.requestToken("user:bob");
    approvals = [];
    answer = true;
    const booking = await confirmAndCall(agent, "book_flight", { flight_id: "EA200" });
    assert.equal(booking.passenger, "user:bob");
    assert.equal(approvals.length, 1);
    assert.match(approvals[0], /EA200.*1250 USD/);
    // a confirmation is single-use
    agent.confirmation = lastConfirmation;
    assert.equal(await attempt(() => agent.call("book_flight", { flight_id: "EA200" })), "needs_confirmation");
  });

  test("a confirmation is tied to the exact arguments", async () => {
    const agent = await newAgent();
    await agent.requestToken("user:carol");
    let id = "";
    try {
      await agent.call("book_flight", { flight_id: "EA100" });
    } catch (e) {
      id = ((e as PolicyRefused).body.confirmation as { id: string }).id;
    }
    await new Promise((r) => setTimeout(r, 20));
    agent.confirmation = id;
    assert.equal(await attempt(() => agent.call("book_flight", { flight_id: "EA200" })), "needs_confirmation");
  });

  test("the person declining leaves the action refused", async () => {
    const agent = await newAgent();
    await agent.requestToken("user:dave");
    answer = false;
    try {
      await confirmAndCall(agent, "book_flight", { flight_id: "EA100" });
      assert.fail("should have been refused");
    } catch (e) {
      assert.equal((e as PolicyRefused).body.reason, "needs_confirmation");
      assert.equal(((e as PolicyRefused).body.confirmation as { status: string }).status, "denied");
    } finally {
      answer = true;
    }
  });

  test("write action with a person behind it is allowed without confirmation", async () => {
    const agent = await newAgent();
    await agent.requestToken("user:erin");
    const booking = await confirmAndCall(agent, "book_flight", { flight_id: "EA100" });
    const cancelled = await agent.call("cancel_booking", { booking_id: booking.id });
    assert.equal(cancelled.status, "cancelled");
  });
});

describe("revocation", () => {
  test("revoking one agent's binding refuses that agent and leaves the person's other agent working", async () => {
    const a = await newAgent();
    const b = await newAgent();
    await a.requestToken("user:frank");
    await b.requestToken("user:frank");
    const res = await fetch(a.policy!.revoke.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: a.token }),
    });
    assert.equal(res.status, 200);
    assert.equal(await attempt(() => a.call("cancel_booking", { booking_id: "BK9999" })), "agent_revoked");
    // a fresh token for the same key is still revoked: the binding, not the token, was revoked
    await a.requestToken("user:frank");
    assert.equal(await attempt(() => a.call("cancel_booking", { booking_id: "BK9999" })), "agent_revoked");
    // agent b (different key, same person) is unaffected
    assert.equal(await attempt(() => b.call("cancel_booking", { booking_id: "BK9999" })), "ok");
  });
});
