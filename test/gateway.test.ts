// Gateway checks against SPEC.md (agent-policy/0.3): signature profile, token, binding, permit, limits,
// confirmation, revocation, refusal delivery, and the well-known files.
import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { decodeJwt } from "jose";
import { jwkToKeyID } from "web-bot-auth";
import { startStack } from "../src/stack.ts";
import { argsHash, generateAgentKey } from "../src/keys.ts";
import { Agent, PolicyRefused, type RefusalBody } from "../src/agent.ts";
import { MEDIA_KINDS } from "../src/site.ts";
import type { AgentPolicyDetails, ConfirmRequest } from "../src/auth-server.ts";

type Stack = Awaited<ReturnType<typeof startStack>>;
let stack: Stack;
let approvals: ConfirmRequest[] = [];
let answer = true;
let gate: Promise<void> = Promise.resolve();

before(async () => {
  stack = await startStack({
    approve: async (r) => {
      approvals.push(r);
      await gate;
      return answer;
    },
  });
});
after(() => stack.close());

const BOOK: Omit<AgentPolicyDetails, "type"> = {
  actions: ["search_flights", "book_flight"],
  limits: { book_flight: { amount: 500, currency: "USD", per: "day" } },
};
let users = 0;
const newUser = () => `user:t${++users}`;

async function newAgent({ publish = true, connect = true, s = stack } = {}) {
  const key = await generateAgentKey();
  if (publish) s.publishKey(key.publicJwk);
  const agent = new Agent(s.operatorUrl, key);
  await agent.discover(s.siteUrl);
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
async function refusal(fn: () => Promise<unknown>): Promise<PolicyRefused> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof PolicyRefused) return e;
    throw e;
  }
  assert.fail("expected a refusal");
}

const rpc = (method: string, params: unknown, id = 1) => ({ jsonrpc: "2.0", id, method, params });
const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

/** JSON-RPC straight through the signing fetch (no MCP client). */
async function rawPost(agent: Agent, body: unknown) {
  const res = await agent.signedFetch(agent.policy!.connect.mcp, { method: "POST", headers: MCP_HEADERS, body: JSON.stringify(body) });
  return res.json() as Promise<any>;
}

/** Sign a request but capture it instead of sending it. */
async function captureSigned(agent: Agent, body: unknown) {
  let captured!: { url: string; init: RequestInit };
  agent.fetchImpl = (async (url: any, init: any) => {
    captured = { url: String(url), init };
    return new Response("{}", { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await rawPost(agent, body);
  } finally {
    agent.fetchImpl = fetch;
  }
  return captured;
}

/** Refused with needs_confirmation, wait for the person, return the status. */
async function askPerson(agent: Agent, name: string, args: Record<string, unknown>) {
  const e = await refusal(() => agent.call(name, args));
  assert.equal(e.body.reason, "needs_confirmation");
  return { refusal: e.body, status: await agent.waitForConfirmation(e.body.confirmation!.status_url, 10) };
}

/** Full confirmation flow: returns the booking. */
async function confirmAndCall(agent: Agent, name: string, args: Record<string, unknown>) {
  const { status } = await askPerson(agent, name, args);
  assert.equal(status.status, "approved");
  agent.confirmation = status.proof;
  return agent.call(name, args);
}

describe("well-known files (SPEC §1, §2, §8)", () => {
  test("agent-policy.json has exactly the shape of the SPEC §1 example", async () => {
    const spec = readFileSync(new URL("../SPEC.md", import.meta.url), "utf8");
    const example = JSON.parse(/```json\n([\s\S]*?)```/.exec(spec)![1]);
    const served = await (await fetch(`${stack.siteUrl}/.well-known/agent-policy.json`)).json();
    assert.deepEqual(served, JSON.parse(JSON.stringify(example).replaceAll("https://example-air.com", stack.siteUrl)));
  });

  test("protected resource metadata names the MCP resource and the AS (RFC 9728)", async () => {
    const agent = await newAgent({ connect: false });
    const prm = await (await fetch(agent.policy!.connect.protected_resource_metadata)).json();
    assert.equal(prm.resource, agent.policy!.connect.mcp);
    assert.deepEqual(prm.authorization_servers, [stack.authUrl]);
    assert.equal(agent.authServer!.issuer, stack.authUrl);
  });

  test("media index: container, relative URLs, sha256 of the bytes, kind and described_by vocabularies", async () => {
    const indexUrl = `${stack.siteUrl}/.well-known/media-index.json`;
    const index = await (await fetch(indexUrl)).json();
    assert.equal(index.spec, "agent-policy-media/0.1");
    assert.ok(index.items.length >= 2);
    for (const item of index.items) {
      const bytes = new Uint8Array(await (await fetch(new URL(item.url, indexUrl))).arrayBuffer());
      assert.equal(item.sha256, createHash("sha256").update(bytes).digest("hex"));
      assert.ok((MEDIA_KINDS as readonly string[]).includes(item.kind));
      for (const f of ["alt", "description"]) assert.equal(typeof item[f], "string");
      assert.ok(Array.isArray(item.tags));
      assert.match(item.described_by, /^(publisher|human|model:.+)$/);
      assert.equal(typeof item.ai_generated, "boolean");
      assert.equal(typeof item.c2pa, "boolean");
      assert.equal(item.video, null);
    }
  });

  test("media index is also an MCP resource whose URI is its https URL", async () => {
    const agent = await newAgent();
    const { resources } = await agent.mcp.listResources();
    assert.ok(resources.some((r) => r.uri === agent.policy!.media.index));
    const viaMcp = await agent.readResource(agent.policy!.media.index);
    assert.deepEqual(viaMcp, await (await fetch(agent.policy!.media.index)).json());
  });

  test("Web Bot Auth keyid and the token's cnf.jkt are the same RFC 7638 thumbprint", async () => {
    const key = await generateAgentKey();
    const keyid = await jwkToKeyID(key.publicJwk as any, async (b) => crypto.subtle.digest("SHA-256", b), (s) => Buffer.from(s).toString("base64url"));
    assert.equal(keyid, key.jkt);
  });

  test("argument hash is over the JCS form: key order does not matter, values do", () => {
    assert.equal(argsHash({ b: 1, a: { d: [1, "x"], c: null } }), argsHash({ a: { c: null, d: [1, "x"] }, b: 1 }));
    assert.notEqual(argsHash({ flight_id: "EA100" }), argsHash({ flight_id: "EA200" }));
  });
});

describe("signatures (SPEC §3.2, §4.2 defaults.unsigned)", () => {
  test("unsigned request: HTTP 401 invalid_signature (defaults.unsigned: deny)", async () => {
    const res = await fetch(`${stack.siteUrl}/mcp`, { method: "POST", headers: MCP_HEADERS, body: JSON.stringify(rpc("tools/list", {})) });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).agent_policy_refusal.reason, "invalid_signature");
  });

  test("plain Web Bot Auth is enough without a token", async () => {
    const agent = await newAgent();
    assert.equal((await agent.call("search_flights", { from: "SFO", to: "LHR" })).length, 2);
  });

  test("key not in the operator's directory: invalid_signature", async () => {
    const agent = await newAgent({ publish: false, connect: false });
    assert.equal(await attempt(() => rawPost(agent, rpc("tools/list", {}))), "invalid_signature");
  });

  test("a replayed request carrying a token: HTTP 401 invalid_signature (nonce cache)", async () => {
    const agent = await newAgent({ connect: false });
    await agent.requestToken(newUser(), BOOK);
    const { url, init } = await captureSigned(agent, rpc("tools/call", { name: "search_flights", arguments: { from: "SFO", to: "JFK" } }));
    assert.equal((await fetch(url, init)).status, 200);
    const again = await fetch(url, init);
    assert.equal(again.status, 401);
    const body = (await again.json()).agent_policy_refusal;
    assert.equal(body.reason, "invalid_signature");
    assert.match(body.detail, /replayed/);
  });

  test("body changed after signing: invalid_signature (content-digest)", async () => {
    const agent = await newAgent({ connect: false });
    await agent.requestToken(newUser(), BOOK);
    const { url, init } = await captureSigned(agent, rpc("tools/call", { name: "book_flight", arguments: { flight_id: "EA100" } }));
    const res = await fetch(url, { ...init, body: (init.body as string).replace("EA100", "EA200") });
    assert.equal((await res.json()).agent_policy_refusal.reason, "invalid_signature");
  });

  test("a token request signed with the plain Web Bot Auth profile: invalid_signature", async () => {
    const agent = await newAgent({ connect: false });
    await agent.requestToken(newUser(), BOOK);
    agent.forcePlainProfile = true;
    const e = await refusal(() => rawPost(agent, rpc("tools/list", {})));
    assert.equal(e.body.reason, "invalid_signature");
    assert.equal(e.status, 401);
  });

  test("a token added to a request that was signed without it: invalid_signature", async () => {
    const agent = await newAgent({ connect: false });
    const token = await agent.requestToken(newUser(), BOOK);
    agent.token = undefined;
    const { url, init } = await captureSigned(agent, rpc("tools/list", {}));
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);
    const res = await fetch(url, { ...init, headers });
    assert.equal((await res.json()).agent_policy_refusal.reason, "invalid_signature");
  });

  test("a signature valid for more than 60 s: invalid_signature", async () => {
    const agent = await newAgent({ connect: false });
    await agent.requestToken(newUser(), BOOK);
    agent.signatureLifetime = 300;
    assert.equal(await attempt(() => rawPost(agent, rpc("tools/list", {}))), "invalid_signature");
  });

  test("defaults.unsigned: read-only lets unsigned clients read, but not book, and never with a token", async () => {
    const s = await startStack({ unsigned: "read-only" });
    try {
      const post = (body: unknown, headers: Record<string, string> = {}) =>
        fetch(`${s.siteUrl}/mcp`, { method: "POST", headers: { ...MCP_HEADERS, ...headers }, body: JSON.stringify(body) });
      const list = await (await post(rpc("tools/list", {}))).json();
      assert.ok(list.result.tools.length >= 3);
      const search = await (await post(rpc("tools/call", { name: "search_flights", arguments: { from: "SFO", to: "LHR" } }))).json();
      assert.equal(search.result.isError, undefined);
      const book = await (await post(rpc("tools/call", { name: "book_flight", arguments: { flight_id: "EA100" } }))).json();
      assert.equal(book.result.structuredContent.agent_policy_refusal.reason, "missing_principal");
      const withToken = await post(rpc("tools/list", {}), { authorization: "Bearer x" });
      assert.equal(withToken.status, 401);
    } finally {
      await s.close();
    }
  });
});

describe("the person's token (SPEC §3.3)", () => {
  test("token stolen by another agent (different key): HTTP 401 binding_mismatch", async () => {
    const owner = await newAgent({ connect: false });
    const thief = await newAgent();
    thief.token = await owner.requestToken(newUser(), BOOK);
    const e = await refusal(() => thief.call("search_flights", { from: "SFO", to: "JFK" }));
    assert.equal(e.body.reason, "binding_mismatch");
    assert.equal(e.status, 401);
  });

  test("aud must be the MCP resource URI: a token for the site origin is invalid_token + WWW-Authenticate", async () => {
    const agent = await newAgent({ connect: false });
    const res = await fetch(agent.authServer!.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user: newUser(), resource: stack.siteUrl, authorization_details: [{ type: "agent-policy", ...BOOK }], agent: { id: agent.operator, jkt: agent.key.jkt } }),
    });
    agent.token = (await res.json()).access_token;
    const { url, init } = await captureSigned(agent, rpc("tools/list", {}));
    const out = await fetch(url, init);
    assert.equal(out.status, 401);
    assert.equal((await out.json()).agent_policy_refusal.reason, "invalid_token");
    assert.match(out.headers.get("www-authenticate")!, new RegExp(`resource_metadata="${agent.policy!.connect.protected_resource_metadata}"`));
  });

  test("garbage token: invalid_token", async () => {
    const agent = await newAgent();
    agent.token = "not-a-jwt";
    assert.equal(await attempt(() => agent.call("search_flights", { from: "SFO", to: "JFK" })), "invalid_token");
  });
});

describe("permit (SPEC §4.2, §4.4) and refusal delivery (§6)", () => {
  test("refusals about the action are MCP tool results: isError, structuredContent, same text in content", async () => {
    const agent = await newAgent({ connect: false });
    const out = await rawPost(agent, rpc("tools/call", { name: "book_flight", arguments: { flight_id: "EA100" } }));
    assert.equal(out.result.isError, true);
    const body = out.result.structuredContent as { agent_policy_refusal: RefusalBody };
    assert.equal(body.agent_policy_refusal.reason, "missing_principal");
    assert.equal(body.agent_policy_refusal.authorization, agent.policy!.connect.protected_resource_metadata);
    assert.equal(out.result.content[0].text, JSON.stringify(body));
  });

  test("anonymous agent may not spend or write: missing_principal", async () => {
    const agent = await newAgent();
    assert.equal(await attempt(() => agent.call("book_flight", { flight_id: "EA100" })), "missing_principal");
    assert.equal(await attempt(() => agent.call("cancel_booking", { booking_id: "BK0001" })), "missing_principal");
  });

  test("an action the person's token does not list: action_not_allowed", async () => {
    const agent = await newAgent();
    await agent.requestToken(newUser(), BOOK);
    const e = await refusal(() => agent.call("cancel_booking", { booking_id: "BK0001" }));
    assert.equal(e.body.reason, "action_not_allowed");
    assert.equal(e.via, "tool-result");
    // and with a person, even a read must be listed (§4.2 step 3)
    await agent.requestToken(newUser(), { actions: ["book_flight"] });
    assert.equal(await attempt(() => agent.call("search_flights", { from: "SFO", to: "JFK" })), "action_not_allowed");
  });

  test("a tool the policy does not list: unknown_action tool result", async () => {
    const agent = await newAgent({ connect: false });
    const out = await rawPost(agent, rpc("tools/call", { name: "delete_everything", arguments: {} }));
    assert.equal(out.result.structuredContent.agent_policy_refusal.reason, "unknown_action");
  });

  test("a method the policy does not list: JSON-RPC error with the same body", async () => {
    const agent = await newAgent({ connect: false });
    const out = await rawPost(agent, rpc("resources/templates/list", {}));
    assert.equal(out.error.data.agent_policy_refusal.reason, "unknown_action");
  });

  test("resources/read is checked against `resources`: bookings://{id} needs a person", async () => {
    const owner = await newAgent();
    await owner.requestToken(newUser(), BOOK);
    const booking = await confirmAndCall(owner, "book_flight", { flight_id: "EA100" });
    const uri = `bookings://${booking.id}`;
    assert.equal((await owner.readResource(uri)).id, booking.id);
    const anon = await newAgent();
    const e = await refusal(() => anon.readResource(uri));
    assert.equal(e.body.reason, "missing_principal");
    assert.equal(e.via, "jsonrpc-error");
    const other = await newAgent();
    await other.requestToken(newUser(), BOOK);
    await assert.rejects(() => other.readResource(uri), /no such booking/);
  });

  test("each request in a JSON-RPC batch is checked separately", async () => {
    const agent = await newAgent({ connect: false });
    const out = await rawPost(agent, [
      rpc("tools/call", { name: "search_flights", arguments: { from: "SFO", to: "LHR" } }, 1),
      rpc("tools/call", { name: "book_flight", arguments: { flight_id: "EA100" } }, 2),
    ]);
    const byId = Object.fromEntries((out as any[]).map((m) => [m.id, m]));
    assert.equal(byId[1].result.isError, undefined);
    assert.equal(byId[2].result.structuredContent.agent_policy_refusal.reason, "missing_principal");
  });

  test("over the anonymous rate: HTTP 429 rate_limited with Retry-After", async () => {
    const agent = await newAgent({ connect: false });
    let e: PolicyRefused | undefined;
    for (let i = 0; i < 40 && !e; i++) {
      try {
        await rawPost(agent, rpc("tools/list", {}, i));
      } catch (err) {
        if (err instanceof PolicyRefused) e = err;
        else throw err;
      }
    }
    assert.equal(e?.body.reason, "rate_limited");
    assert.equal(e?.status, 429);
    assert.ok(Number(e?.body.retry_after) > 0);
  });
});

describe("spending limits (SPEC §4.3)", () => {
  test("over the person's limit but under the site ceiling: over_limit, and the person is not asked", async () => {
    const agent = await newAgent();
    await agent.requestToken(newUser(), BOOK);
    approvals = [];
    const e = await refusal(() => agent.call("book_flight", { flight_id: "EA200" })); // $1,250 > $500, < $5,000
    assert.equal(e.body.reason, "over_limit");
    assert.deepEqual(e.body.limit, { amount: 500, currency: "USD", per: "day", remaining: 500 });
    assert.deepEqual(approvals, []);
  });

  test("the effective limit is the lower one: a person allowing $10,000 is still held to the $5,000 ceiling", async () => {
    const agent = await newAgent();
    await agent.requestToken(newUser(), { actions: ["book_flight"], limits: { book_flight: { amount: 10000, currency: "USD", per: "transaction" } } });
    const e = await refusal(() => agent.call("book_flight", { flight_id: "EA400" })); // $6,200
    assert.equal(e.body.reason, "over_limit");
    assert.equal(e.body.limit!.amount, 5000);
    assert.match(e.body.detail, /site ceiling/);
  });

  test("priced by the server: an amount in the arguments is ignored", async () => {
    const agent = await newAgent();
    await agent.requestToken(newUser(), BOOK);
    const e = await refusal(() => agent.call("book_flight", { flight_id: "EA200", amount: 1, price: 1 }));
    assert.equal(e.body.reason, "over_limit");
    assert.equal(e.body.amount, 1250);
  });

  test("a person's limit in another currency is converted at the site's rate", async () => {
    const agent = await newAgent();
    await agent.requestToken(newUser(), { actions: ["book_flight"], limits: { book_flight: { amount: 399, currency: "EUR", per: "day" } } });
    assert.equal(await attempt(() => agent.call("book_flight", { flight_id: "EA100" })), "over_limit"); // 399 EUR = 418.95 USD < 420
    await agent.requestToken(newUser(), { actions: ["book_flight"], limits: { book_flight: { amount: 400, currency: "EUR", per: "day" } } });
    assert.equal(await attempt(() => agent.call("book_flight", { flight_id: "EA100" })), "needs_confirmation"); // 420 USD
  });

  test("per: day counts per (person, agent key)", async () => {
    const user = newUser();
    const a = await newAgent();
    await a.requestToken(user, BOOK);
    await confirmAndCall(a, "book_flight", { flight_id: "EA100" }); // $420 of $500
    const e = await refusal(() => a.call("book_flight", { flight_id: "EA100" }));
    assert.equal(e.body.reason, "over_limit");
    assert.equal(e.body.limit!.remaining, 80);
    // the same person's other agent has its own count
    const b = await newAgent();
    await b.requestToken(user, BOOK);
    assert.equal(await attempt(() => b.call("book_flight", { flight_id: "EA100" })), "needs_confirmation");
  });
});

describe("confirmation flow (SPEC §5)", () => {
  test("needs_confirmation → poll status_url → approved + proof → retry succeeds; the proof works once", async () => {
    const agent = await newAgent();
    const user = newUser();
    await agent.requestToken(user, BOOK);
    approvals = [];
    const args = { flight_id: "EA100" };
    const { refusal: r, status } = await askPerson(agent, "book_flight", args);
    assert.match(r.confirmation!.status_url, /\/agent-policy\/confirmations\/c_/);
    assert.ok(Date.parse(r.confirmation!.expires) > Date.now());
    assert.equal(status.status, "approved");
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].login_hint, user);
    assert.match(approvals[0].binding_message, /EA100.*420 USD/);

    const proof = decodeJwt(status.proof!);
    assert.equal(proof.sub, user);
    assert.equal((proof.cnf as { jkt: string }).jkt, agent.key.jkt);
    assert.equal(proof.action, "book_flight");
    assert.equal(proof.args_sha256, argsHash(args));
    assert.ok(proof.exp! - proof.iat! <= 300);

    agent.confirmation = status.proof;
    const booking = await agent.call("book_flight", args);
    assert.equal(booking.passenger, user);
    agent.confirmation = status.proof;
    const again = await refusal(() => agent.call("book_flight", args));
    assert.equal(again.body.reason, "needs_confirmation");
    assert.match(again.body.detail, /already been used/);
  });

  test("while pending, calling again reports the same confirmation and does not ask the person twice", async () => {
    const agent = await newAgent();
    await agent.requestToken(newUser(), BOOK);
    approvals = [];
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    try {
      const first = await refusal(() => agent.call("book_flight", { flight_id: "EA100" }));
      const second = await refusal(() => agent.call("book_flight", { flight_id: "EA100" }));
      assert.equal(second.body.reason, "needs_confirmation");
      assert.equal(second.body.confirmation!.id, first.body.confirmation!.id);
      assert.equal(approvals.length, 1);
    } finally {
      open();
      gate = Promise.resolve();
    }
  });

  test("the person says no: status denied, then the call is refused with confirmation_denied", async () => {
    const agent = await newAgent();
    await agent.requestToken(newUser(), BOOK);
    answer = false;
    try {
      const { status } = await askPerson(agent, "book_flight", { flight_id: "EA100" });
      assert.equal(status.status, "denied");
      assert.equal(status.proof, undefined);
      const e = await refusal(() => agent.call("book_flight", { flight_id: "EA100" }));
      assert.equal(e.body.reason, "confirmation_denied");
      assert.equal(e.via, "tool-result");
    } finally {
      answer = true;
    }
    // asking again starts a new confirmation
    assert.equal(await attempt(() => agent.call("book_flight", { flight_id: "EA100" })), "needs_confirmation");
  });

  test("a retry with altered arguments is refused: the proof is bound to the exact arguments", async () => {
    const agent = await newAgent();
    await agent.requestToken(newUser(), { actions: ["book_flight"], limits: { book_flight: { amount: 5000, currency: "USD", per: "day" } } });
    const { status } = await askPerson(agent, "book_flight", { flight_id: "EA100" });
    agent.confirmation = status.proof;
    const e = await refusal(() => agent.call("book_flight", { flight_id: "EA200" })); // a yes for $420 reused for $1,250
    assert.equal(e.body.reason, "needs_confirmation");
    assert.match(e.body.detail, /does not match these arguments/);
    // the unused proof still works for the approved arguments
    agent.confirmation = status.proof;
    assert.equal((await agent.call("book_flight", { flight_id: "EA100" })).flight_id, "EA100");
  });

  test("the proof is bound to the agent key: the person's other agent cannot use it", async () => {
    const user = newUser();
    const a = await newAgent();
    const b = await newAgent();
    await a.requestToken(user, BOOK);
    await b.requestToken(user, BOOK);
    const { status } = await askPerson(a, "book_flight", { flight_id: "EA100" });
    b.confirmation = status.proof;
    const e = await refusal(() => b.call("book_flight", { flight_id: "EA100" }));
    assert.match(e.body.detail, /different agent key/);
  });

  test("status_url is only visible to the key that asked", async () => {
    const a = await newAgent();
    await a.requestToken(newUser(), BOOK);
    const e = await refusal(() => a.call("book_flight", { flight_id: "EA100" }));
    const other = await newAgent({ connect: false });
    assert.equal((await other.signedFetch(e.body.confirmation!.status_url)).status, 404);
    assert.equal((await fetch(e.body.confirmation!.status_url)).status, 401);
  });
});

describe("revocation (SPEC §7)", () => {
  test("site endpoint: revokes the (person, key) pair; other agents and anonymous use are unaffected", async () => {
    const user = newUser();
    const a = await newAgent();
    const b = await newAgent();
    await a.requestToken(user, BOOK);
    await b.requestToken(user, BOOK);
    assert.deepEqual((await a.revokeAtSite()).revoked, { sub: user, jkt: a.key.jkt });
    const e = await refusal(() => a.call("search_flights", { from: "SFO", to: "JFK" }));
    assert.equal(e.body.reason, "agent_revoked");
    assert.equal(e.via, "tool-result");
    // a fresh token for the same pair is refused too
    await a.requestToken(user, BOOK);
    assert.equal(await attempt(() => a.call("search_flights", { from: "SFO", to: "JFK" })), "agent_revoked");
    // agent b (same person, different key) is unaffected
    assert.equal(await attempt(() => b.call("search_flights", { from: "SFO", to: "JFK" })), "ok");
    // the key can still act anonymously
    a.token = undefined;
    assert.equal(await attempt(() => a.call("search_flights", { from: "SFO", to: "JFK" })), "ok");
  });

  test("site endpoint needs a signed request carrying the bound token", async () => {
    const agent = await newAgent({ connect: false });
    assert.equal((await fetch(agent.policy!.revoke.endpoint, { method: "POST" })).status, 401);
    assert.equal(await attempt(() => agent.revokeAtSite()), "invalid_token");
  });

  test("at the authorization server (RFC 7009): introspection makes the token invalid_token; consenting again rebinds", async () => {
    const user = newUser();
    const agent = await newAgent();
    const token = await agent.requestToken(user, BOOK);
    assert.equal(await attempt(() => agent.call("search_flights", { from: "SFO", to: "JFK" })), "ok");
    await fetch(agent.authServer!.revocation_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
    });
    const e = await refusal(() => agent.call("search_flights", { from: "SFO", to: "JFK" }));
    assert.equal(e.body.reason, "invalid_token");
    assert.equal(e.status, 401);
    await agent.requestToken(user, BOOK);
    assert.equal(await attempt(() => agent.call("search_flights", { from: "SFO", to: "JFK" })), "ok");
  });

  test("key compromise: the operator removes the key, and every request fails the signature", async () => {
    const agent = await newAgent();
    await agent.requestToken(newUser(), BOOK);
    stack.unpublishKey(agent.key.jkt);
    assert.equal(await attempt(() => agent.call("search_flights", { from: "SFO", to: "JFK" })), "invalid_signature");
    agent.token = undefined;
    assert.equal(await attempt(() => agent.call("search_flights", { from: "SFO", to: "JFK" })), "invalid_signature");
  });
});

describe("approval card (SPEC §5.1, proposed)", () => {
  test("the confirmation and the CIBA request carry a display card with the site's price", async () => {
    const agent = await newAgent();
    await agent.requestToken(newUser(), BOOK);
    approvals = [];
    const e = await refusal(() => agent.call("book_flight", { flight_id: "EA100" }));
    const card = e.body.confirmation!.display as any;
    assert.deepEqual(
      { site: card.site, action: card.action, amount: card.amount, currency: card.currency, items: card.items },
      { site: "Example Air", action: "book_flight", amount: 420, currency: "USD", items: [{ name: "flight_id", value: "EA100" }] },
    );
    assert.equal(typeof card.summary, "string");
    assert.ok(Date.parse(card.expires) > Date.now());
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(approvals[0].display.amount, 420);
  });
});
