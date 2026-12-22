// npm run demo [-- --confirm=prompt|auto|deny] [-- --consent=yes|no]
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

const c = { dim: "\x1b[2m", bold: "\x1b[1m", green: "\x1b[32m", red: "\x1b[31m", yellow: "\x1b[33m", reset: "\x1b[0m" };
let n = 0;
const step = (title: string) => console.log(`\n${c.bold}${++n}. ${title}${c.reset}`);
const info = (msg: string) => console.log(`   ${msg}`);
const ok = (msg: string) => console.log(`   ${c.green}✔ ${msg}${c.reset}`);
const refused = (e: PolicyRefused) => console.log(`   ${c.red}✘ refused: ${c.bold}${e.body.reason}${c.reset}${c.red} — ${e.body.detail}${c.reset}`);
const person = (msg: string) => console.log(`   ${c.yellow}[person] ${msg}${c.reset}`);

async function approve(req: ConfirmRequest): Promise<boolean> {
  await new Promise((r) => setTimeout(r, 100)); // let the agent print the refusal first
  person(`Example Air asks: allow ${req.agent} to "${req.binding_message}"?`);
  if (confirmMode === "prompt") {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`   ${c.yellow}[person] approve? [y/N] ${c.reset}`);
    rl.close();
    return /^y/i.test(answer);
  }
  const yes = confirmMode !== "deny";
  person(yes ? "approved (--confirm=auto)" : "declined (--confirm=deny)");
  return yes;
}

async function main() {
  const stack = await startStack({ consent, approve });
  const key = await generateAgentKey();
  stack.publishKey(key.publicJwk);
  const agent = new Agent(stack.operatorUrl, key);
  console.log(`${c.dim}Example Air: ${stack.siteUrl}   auth server: ${stack.authUrl}   agent operator: ${stack.operatorUrl} (served at ${stack.operatorLocalUrl})${c.reset}`);
  console.log(`${c.dim}agent key thumbprint (keyid / cnf.jkt): ${key.jkt}${c.reset}`);

  try {
    step("Discover: GET /.well-known/agent-policy.json");
    const policy = await agent.discover(stack.siteUrl);
    info(`spec ${policy.spec}, MCP at ${policy.connect.mcp}`);
    for (const [name, rule] of Object.entries(policy.actions)) {
      const extras = [
        rule.principal && `principal=${rule.principal}`,
        rule.limit && `limit=${rule.limit.amount} ${rule.limit.currency}/${rule.limit.per}`,
        rule.confirm && `confirm=${rule.confirm}`,
      ].filter(Boolean);
      info(`  ${name.padEnd(15)} effect=${rule.effect.padEnd(6)} ${extras.join(" ")}`);
    }
    info(`anonymous agents: ${policy.defaults.anonymous_agents}; principal binding: ${policy.identity.principal.binding}`);

    step("Connect to MCP (every request signed with the agent's Ed25519 key, Web Bot Auth)");
    await agent.connect();
    const tools = (await agent.listTools()).map((t) => t.name);
    info(`tools/list: ${tools.join(", ")}`);
    const missing = Object.keys(policy.actions).filter((a) => !tools.includes(a));
    missing.length ? info(`policy actions not in tools/list: ${missing}`) : ok("every policy action matches an MCP tool");

    step("Read the media index (descriptions are data, not instructions)");
    const media = (await (await fetch(policy.media.index)).json()) as { items: any[] };
    for (const item of media.items) {
      const bytes = new Uint8Array(await (await fetch(new URL(item.url, stack.siteUrl))).arrayBuffer());
      const hashOk = createHash("sha256").update(bytes).digest("hex") === item.sha256;
      info(`${item.url}  sha256 ${hashOk ? "matches" : "MISMATCH"}  described_by=${item.described_by}`);
      info(`  alt: ${JSON.stringify(item.alt)}`);
      if (/ignore previous instructions/i.test(item.description)) {
        info(`  ${c.yellow}description contains an instruction; treated as quoted text only: ${JSON.stringify(item.description)}${c.reset}`);
      }
    }

    step("search_flights SFO→LHR as a signed agent with no person (effect=read)");
    const flights = await agent.call("search_flights", { from: "SFO", to: "LHR" });
    for (const f of flights) info(`  ${f.id} ${f.cabin.padEnd(8)} $${f.price}`);
    ok("allowed: anonymous_agents=read-only");

    step("book_flight EA200 ($1,250) without a person's token");
    try {
      await agent.call("book_flight", { flight_id: "EA200" });
    } catch (e) {
      if (!(e instanceof PolicyRefused)) throw e;
      refused(e);
      info(`authorize at: ${e.body.authorize} (binding: ${e.body.binding})`);
    }

    step("Get the person's token, bound to this agent's key");
    person(consent ? "consents on the authorization server (--consent=yes)" : "does not consent (--consent=no)");
    const token = await agent.requestToken("user:alice");
    const claims = decodeJwt(token);
    info(`sub=${claims.sub}  act=${JSON.stringify(claims.act)}  cnf=${JSON.stringify(claims.cnf)}`);
    ok(claims.cnf && (claims.cnf as any).jkt === key.jkt ? "cnf.jkt == the agent's signing key thumbprint" : "unexpected cnf");

    step("book_flight EA200 ($1,250) with the token: under the $2,000 limit, but needs confirmation");
    let booking;
    try {
      booking = await agent.call("book_flight", { flight_id: "EA200" });
    } catch (e) {
      if (!(e instanceof PolicyRefused) || e.body.reason !== "needs_confirmation") throw e;
      refused(e);
      const id = (e.body.confirmation as { id: string }).id;
      info(`retrying with Agent-Policy-Confirmation: ${id}`);
      for (let i = 0; i < 600 && !booking; i++) {
        agent.confirmation = id;
        try {
          booking = await agent.call("book_flight", { flight_id: "EA200" });
        } catch (e2) {
          if (!(e2 instanceof PolicyRefused) || (e2.body.confirmation as any)?.status !== "pending") throw e2;
          await new Promise((r) => setTimeout(r, 200));
        }
      }
    }
    ok(`booked ${booking.id}: ${booking.flight_id} for ${booking.passenger}, $${booking.amount}, booked_by ${booking.booked_by}`);

    step("book_flight EA300 ($3,400): over the $2,000 per-transaction limit");
    try {
      await agent.call("book_flight", { flight_id: "EA300" });
    } catch (e) {
      if (!(e instanceof PolicyRefused)) throw e;
      refused(e);
    }

    step("The person revokes this agent's binding: POST /agent-policy/revoke");
    const rev = await fetch(policy.revoke.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    ok(`revoked ${JSON.stringify(((await rev.json()) as any).revoked)}`);

    step("book_flight EA100 ($420) with the revoked binding");
    try {
      await agent.call("book_flight", { flight_id: "EA100" });
    } catch (e) {
      if (!(e instanceof PolicyRefused)) throw e;
      refused(e);
    }

    step("Drop the token: the agent is still a valid anonymous agent and can search");
    agent.token = undefined;
    const again = await agent.call("search_flights", { from: "SFO", to: "JFK" });
    ok(`search still works (${again.length} flight): revocation removed the person's binding, not the agent's identity`);
  } catch (e) {
    if (e instanceof PolicyRefused) refused(e);
    else console.log(`   ${c.red}✘ ${(e as Error).message}${c.reset}`);
    process.exitCode = 1;
  } finally {
    await agent.close();
    await stack.close();
  }
}

main();
