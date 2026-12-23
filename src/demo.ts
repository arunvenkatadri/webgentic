// npm run demo [-- --confirm=auto|prompt] [-- --consent=yes|no]
//
// Walks one agent through the Agent Policy flow against Example Air, printing each step.
import { createInterface } from "node:readline/promises";
import { createHash } from "node:crypto";
import { decodeJwt } from "jose";
import { startStack } from "./stack.ts";
import { generateAgentKey } from "./keys.ts";
import { Agent, PolicyRefused } from "./agent.ts";
import type { ConfirmRequest } from "./auth-server.ts";

const flag = (name: string, dflt: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? dflt;
const confirmMode = flag("confirm", "auto");
const consent = flag("consent", "yes") === "yes";
/** --confirm=auto: the person declines the first request and approves the rest. */
const script = [false];

const c = { dim: "\x1b[2m", bold: "\x1b[1m", green: "\x1b[32m", red: "\x1b[31m", yellow: "\x1b[33m", reset: "\x1b[0m" };
let n = 0;
const step = (title: string) => console.log(`\n${c.bold}${++n}. ${title}${c.reset}`);
const info = (msg: string) => console.log(`   ${msg}`);
const ok = (msg: string) => console.log(`   ${c.green}✔ ${msg}${c.reset}`);
const via = (e: PolicyRefused) => (e.via === "http" ? `HTTP ${e.status}` : e.via === "tool-result" ? "tool result, isError" : "JSON-RPC error");
const refused = (e: PolicyRefused) =>
  console.log(`   ${c.red}✘ refused (${via(e)}): ${c.bold}${e.body.reason}${c.reset}${c.red} — ${e.body.detail}${c.reset}`);
const person = (msg: string) => console.log(`   ${c.yellow}[person] ${msg}${c.reset}`);

async function approve(req: ConfirmRequest): Promise<boolean> {
  await new Promise((r) => setTimeout(r, 100)); // let the agent print the refusal first
  const d = req.display;
  person(`approval card from ${d.site}: "${d.summary}"${d.amount !== undefined ? ` ${d.amount} ${d.currency}` : ""}, agent ${req.agent}`);
  if (confirmMode === "prompt") {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`   ${c.yellow}[person] approve? [y/N] ${c.reset}`);
    rl.close();
    return /^y/i.test(answer);
  }
  const yes = script.shift() ?? true;
  person(yes ? "approves (--confirm=auto)" : "declines: wrong date (--confirm=auto)");
  return yes;
}

/** Run a call that should be refused; print the refusal and return it. */
async function expectRefusal(fn: () => Promise<unknown>): Promise<PolicyRefused> {
  try {
    const result = await fn();
    throw new Error(`expected a refusal, got ${JSON.stringify(result)}`);
  } catch (e) {
    if (!(e instanceof PolicyRefused)) throw e;
    refused(e);
    return e;
  }
}

async function main() {
  const stack = await startStack({ consent, approve });
  const key = await generateAgentKey();
  stack.publishKey(key.publicJwk);
  const agent = new Agent(stack.operatorUrl, key);
  console.log(`${c.dim}Example Air: ${stack.siteUrl}   auth server: ${stack.authUrl}   agent operator: ${stack.operatorUrl} (served at ${stack.operatorLocalUrl})${c.reset}`);
  console.log(`${c.dim}agent key thumbprint (keyid / cnf.jkt): ${key.jkt}${c.reset}`);

  try {
    step("Discover: agent-policy.json, then the authorization server via RFC 9728 metadata");
    const policy = await agent.discover(stack.siteUrl);
    info(`spec ${policy.spec}, MCP at ${policy.connect.mcp}`);
    for (const [name, rule] of Object.entries(policy.actions)) {
      const extras = [
        rule.principal && `principal=${rule.principal}`,
        rule.ceiling && `ceiling=${rule.ceiling.amount} ${rule.ceiling.currency}/${rule.ceiling.per}`,
        rule.price && `price=${rule.price}`,
        rule.confirm && `confirm=${rule.confirm}`,
      ].filter(Boolean);
      info(`  ${name.padEnd(15)} effect=${rule.effect.padEnd(6)} ${extras.join(" ")}`);
    }
    info(`defaults: unsigned=${policy.defaults.unsigned}, anonymous_agents=${policy.defaults.anonymous_agents}`);
    info(`protected resource metadata → authorization server ${agent.authServer!.issuer}`);

    step("Connect to MCP (signed with the agent's Ed25519 key; plain Web Bot Auth while there is no token)");
    await agent.connect();
    const tools = (await agent.listTools()).map((t) => t.name);
    info(`tools/list: ${tools.join(", ")}`);
    const missing = Object.keys(policy.actions).filter((a) => !tools.includes(a));
    missing.length ? info(`policy actions not in tools/list: ${missing}`) : ok("every policy action matches an MCP tool");

    step("Read the media index as an MCP resource (its URI is its https URL; descriptions are data, not instructions)");
    const media = (await agent.readResource(policy.media.index)) as { spec: string; items: any[] };
    info(`resources/read ${policy.media.index}: ${media.spec}, ${media.items.length} items`);
    for (const item of media.items) {
      const bytes = new Uint8Array(await (await fetch(new URL(item.url, policy.media.index))).arrayBuffer());
      const hashOk = createHash("sha256").update(bytes).digest("hex") === item.sha256;
      info(`${item.url}  sha256 ${hashOk ? "matches" : "MISMATCH"}  kind=${item.kind}  described_by=${item.described_by}  c2pa=${item.c2pa}`);
      info(`  alt: ${JSON.stringify(item.alt)}`);
      if (/ignore previous instructions/i.test(item.description)) {
        info(`  ${c.yellow}description contains an instruction; treated as quoted text only: ${JSON.stringify(item.description)}${c.reset}`);
      }
    }

    step("An unsigned client calls tools/list");
    const unsigned = await fetch(policy.connect.mcp, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const ub = (await unsigned.json()) as any;
    console.log(`   ${c.red}✘ refused (HTTP ${unsigned.status}): ${c.bold}${ub.agent_policy_refusal.reason}${c.reset}${c.red} — ${ub.agent_policy_refusal.detail}${c.reset}`);

    step("search_flights SFO→LHR as a signed agent with no person (effect=read)");
    const flights = await agent.call("search_flights", { from: "SFO", to: "LHR" });
    for (const f of flights) info(`  ${f.id} ${f.cabin.padEnd(8)} $${f.price}`);
    ok("allowed: anonymous_agents=read-only");

    step("book_flight EA100 ($420) without a person's token");
    const e1 = await expectRefusal(() => agent.call("book_flight", { flight_id: "EA100" }));
    info(`authorization: ${e1.body.authorization} (the model sees this and can ask its person)`);

    step("The person grants a token bound to this agent's key: search and book only, $500 a day");
    person(consent ? "consents on the authorization server (--consent=yes)" : "does not consent (--consent=no)");
    const token = await agent.requestToken("user:alice", {
      actions: ["search_flights", "book_flight"],
      limits: { book_flight: { amount: 500, currency: "USD", per: "day" } },
    });
    const claims = decodeJwt(token);
    info(`aud=${claims.aud}  sub=${claims.sub}  act=${JSON.stringify(claims.act)}`);
    info(`cnf=${JSON.stringify(claims.cnf)}`);
    info(`authorization_details=${JSON.stringify(claims.authorization_details)}`);
    ok(claims.cnf && (claims.cnf as any).jkt === key.jkt ? "cnf.jkt == the agent's signing key thumbprint" : "unexpected cnf");
    info("from now on every request uses the strict profile: @method @target-uri content-digest authorization signature-agent, tag=agent-policy, 60 s, nonce");

    step("Someone on the path copies a signed request that carries the token, and sends it again");
    let copied!: { url: string; init: RequestInit };
    agent.fetchImpl = (async (url: any, init: any) => {
      copied = { url: String(url), init };
      return fetch(url, init);
    }) as typeof fetch;
    await agent.call("search_flights", { from: "SFO", to: "JFK" });
    agent.fetchImpl = fetch;
    info("original request: ok");
    const replay = await fetch(copied.url, copied.init);
    const rb = (await replay.json()) as any;
    console.log(`   ${c.red}✘ replay refused (HTTP ${replay.status}): ${c.bold}${rb.agent_policy_refusal.reason}${c.reset}${c.red} — ${rb.agent_policy_refusal.detail}${c.reset}`);

    step("cancel_booking: the person did not allow it");
    await expectRefusal(() => agent.call("cancel_booking", { booking_id: "BK0001" }));

    step("book_flight EA200 ($1,250): under the site's $5,000 ceiling, over the person's $500 a day");
    const e2 = await expectRefusal(() => agent.call("book_flight", { flight_id: "EA200" }));
    info(`limit: ${JSON.stringify(e2.body.limit)}; the person was not asked`);

    step("book_flight EA100 ($420): needs the person to confirm");
    const e3 = await expectRefusal(() => agent.call("book_flight", { flight_id: "EA100" }));
    info(`confirmation: ${JSON.stringify(e3.body.confirmation)}`);
    const s1 = await agent.waitForConfirmation(e3.body.confirmation!.status_url);
    info(`polled status_url: ${s1.status}`);
    if (s1.status !== "approved") {
      info("the agent retries anyway");
      await expectRefusal(() => agent.call("book_flight", { flight_id: "EA100" }));

      step("book_flight EA100 ($420) again: a new confirmation");
      const e4 = await expectRefusal(() => agent.call("book_flight", { flight_id: "EA100" }));
      Object.assign(s1, await agent.waitForConfirmation(e4.body.confirmation!.status_url));
      info(`polled status_url: ${s1.status}`);
    }
    if (s1.status !== "approved") throw new Error(`the person did not approve (${s1.status}); run with --confirm=auto to see the rest`);
    const proof = decodeJwt(s1.proof!);
    info(`proof: sub=${proof.sub} cnf.jkt=${(proof.cnf as any).jkt.slice(0, 12)}… action=${proof.action} args_sha256=${String(proof.args_sha256).slice(0, 12)}… expires in ${proof.exp! - proof.iat!} s`);

    step("The agent sends that proof with different arguments: EA200 ($1,250)");
    agent.confirmation = s1.proof;
    await expectRefusal(() => agent.call("book_flight", { flight_id: "EA200" }));

    step("Retry with the proof and the exact arguments the person approved");
    agent.confirmation = s1.proof;
    const booking = await agent.call("book_flight", { flight_id: "EA100" });
    ok(`booked ${booking.id}: ${booking.flight_id} for ${booking.passenger}, $${booking.amount}, booked_by ${booking.booked_by}`);
    const mine = await agent.readResource(`bookings://${booking.id}`);
    ok(`resources/read bookings://${booking.id}: ${mine.status}`);
    agent.confirmation = s1.proof;
    await expectRefusal(() => agent.call("book_flight", { flight_id: "EA100" }));
    info("(the proof works once only)");

    step("The person revokes this agent at Example Air: POST revoke.endpoint (token in Authorization, signed)");
    ok(`revoked ${JSON.stringify((await agent.revokeAtSite()).revoked)}`);
    await expectRefusal(() => agent.call("search_flights", { from: "SFO", to: "JFK" }));

    step("Drop the token: the key still acts anonymously");
    agent.token = undefined;
    const again = await agent.call("search_flights", { from: "SFO", to: "JFK" });
    ok(`search works (${again.length} flight): revocation removed the person's binding, not the agent's identity`);

    step("Key compromise: the operator removes the key from its Web Bot Auth directory");
    stack.unpublishKey(key.jkt);
    await expectRefusal(() => agent.call("search_flights", { from: "SFO", to: "JFK" }));
  } catch (e) {
    if (e instanceof PolicyRefused) refused(e);
    else console.log(`   ${c.red}✘ ${(e as Error).message}${c.reset}`);
    process.exitCode = 1;
  } finally {
    await agent.close().catch(() => {});
    await stack.close();
  }
}

main();
