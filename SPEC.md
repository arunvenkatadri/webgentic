# Allenwrench — draft v11 (2026-12-25), frozen for review

*An open standard for what AI agents may do on a website, and for whom.*

> **Status.** v11 (`agent-policy/0.12`) is frozen for review as of 2026-12-25: this text changes only through [issues](https://github.com/arunvenkatadri/allenwrench/issues), and the questions it leaves open are in [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md). It is a draft proposal by one author, with one implementation (the demo in this repository). It has not been submitted to any standards body. **Errata, 2026-12-25:** §5.6 and §11.6 (and the text in §7.3, §9 and §11 that rests on them) were corrected to match what the MCP sources say; no rule changed. See [CHANGELOG.md](CHANGELOG.md#errata-to-v11-2026-12-25).

`"spec": "agent-policy/0.12"`. Allenwrench is an **MCP extension**, `io.github.arunvenkatadri/agent-policy` (a placeholder identifier, §0). It builds on two pieces MCP already has: the site asks the person through **URL-mode elicitation** (SEP-1036), on its own approval page, and the retry carries the answer the MCP way (an MRTR `requestState` on protocol 2026-07-28, error `-32042` on 2025-11-25) (§5); and the site reaches the agent through the **Events extension** (SEP-3415, `io.modelcontextprotocol/events`): one webhook subscription per grant and event type, signed the Standard Webhooks way, ended with `terminated` when the grant is revoked (§11). The person's authorization server uses the same Events extension to tell sites when a grant changes (§7.3). What Allenwrench adds is what MCP doesn't have: the site-issued, single-use proof bound to the agent key, the action and its arguments (§5.4); offers with a binding price, a hold and checkable facts (§11.2); asking the person by default, and standing rules the site checks against the grant as it is now, never for paid offers (§11.4); held spend (§4.3); and the policy file (§1). §5.6 and §11.6 list what the two MCP pieces can't carry for us yet.

A site states, in one file, what it can do, how agents prove who they are and who they work for, and what they may do. It reuses MCP (URL-mode elicitation, multi round-trip requests, the extensions mechanism and the Events extension), Web Bot Auth (RFC 9421), OAuth and OpenID Connect (RFC 8707, 7591, 7009, 7662, 9396, 9728, CIBA, OIDC Core), Standard Webhooks and AP2, and works alongside agents.txt (§12). It adds: a **policy vocabulary**, **binding the person's token to the agent's key**, a **confirmation proof**, **member tiers**, **offers**, and a **media index**.

Key words MUST, SHOULD and MAY are as in RFC 2119.

## What changed from v10
v11 is the version frozen for review. It closes the three design questions v10 left for before the freeze, each with the smallest rule that does it, and adds no other mechanism. The change tables of v2 to v10 are in [CHANGELOG.md](CHANGELOG.md); the questions still open are in [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md).

| # | v10 | v11 |
|---|---|---|
| 1 | The approval page compared the ID token's `sub` with the token's, so every AS had to use one `sub` for a person across clients, with the site's origin as the sector for pairwise identifiers | §5.1, §5.5, §7.1: **grant status is the bridge**, and every AS that issues `agent-policy` grants offers it. Its `sub` is the person as the AS names them to the site's own client; the page asks for that `sub` and compares the ID token with it, and CIBA's `login_hint` is the same value. The token's `sub` is never compared with the ID token's, and §7.2 and §11.1 compare grant status with the token on `act.sub` and `cnf.jkt` only. **Cut:** the sector rule. Pairwise identifiers work |
| 2 | A subscription with no expiry lasted as long as the grant, so an agent that vanished without unsubscribing left subscriptions that only a revocation ended; a site MAY end one whose receiver kept answering `410` | §11.1: a grant with events whose agent has neither refreshed nor made a call the AS sees for 30 days **lapses for events**: the AS removes its event types (nothing else) and says so on its grant-change feed (`agent_policy_events_idle_lapse`). A site MUST end a subscription whose receiver has answered only `410` for 24 hours (`defaults.gone_after`), and ends a subscription whose type the grant no longer lists. Both are defaults a policy may shorten, not lengthen |
| 3 | "URL elicitation or CIBA, never both": a client that declared URL elicitation never got a card pushed, even when its person was away from that screen | §5.5: **one channel per confirmation.** URL elicitation where the client declared it, by default. A person who sets at their AS that approvals come to their phone (`confirm_channel: "ciba"` in the grant) gets a CIBA card even then. A single confirmation never goes out on both |
| 4 | Editorial | §5.5 holds what an AS must support for the page's sign-in (moved from §5.1). §5.6 and §11.6 are ranked, the items that would change the wire first, and their numbers changed. §6: one sentence on what `retry_after` means. §7.3: the feed TTL is "longer than the refresh interval". "Still open" moved to [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md). The v10 table moved to CHANGELOG.md |

---

## 0. Allenwrench as an MCP extension
Allenwrench is an MCP extension (SEP-2133). Its identifier is `io.github.arunvenkatadri/agent-policy` (a placeholder until the proposal settles on one; the reverse-DNS form SEP-2133 asks for), and this version's `revision` is `"0.12"`. `revision` is always the version number in the policy file's `spec` (`agent-policy/0.12` → `"0.12"`): the two change together.

**Declaring it.** Both sides put a settings object under `capabilities.extensions["io.github.arunvenkatadri/agent-policy"]`:
- The server: `{ "revision": "0.12", "policy": "<URL of agent-policy.json>" }`. On protocol 2026-07-28 it is in the `server/discover` result; on 2025-11-25, in the `initialize` result. The policy file names the identifier too (`connect.extension`, §1), so a reader of either finds the other.
- The client: `{ "revision": "0.12" }`. On 2026-07-28 it is in every request's `_meta["io.modelcontextprotocol/clientCapabilities"]`. On 2025-11-25 it is in `initialize`, and, because a stateless server keeps nothing from `initialize`, a client that knows the extension also sends its capabilities in that same `_meta` key on every request.
- A server reads a request's capabilities from the request itself (or, on 2025-11-25 where it keeps sessions, from the session's `initialize`), never from an earlier request. A request that shows none is from a client with no URL elicitation (§5.1).
- To be asked through its host (§5.1), a client also declares URL-mode elicitation (`elicitation: { "url": {} }`). To receive events (§11), the server offers, and the agent uses, the Events extension `io.modelcontextprotocol/events`.

**What the extension adds to messages.** No new methods. On a request, `params._meta["io.github.arunvenkatadri/agent-policy"]` MAY carry `confirmation` (a proof, §5.4), `offer` (an offer id, §11.4), `accept: "auto"` (§11.4) and `cancel: true` (§5.2). On a result, the refusal body (§6) is in `structuredContent` and `content` of a tool result, in `data` of a JSON-RPC error, in `_meta["io.github.arunvenkatadri/agent-policy"].agent_policy_refusal` of an `InputRequiredResult`, or in the `_meta` of a `-32042` error's elicitation (§5.1).

**Clients that don't know it.** A site MUST serve a client that doesn't declare the extension under exactly the same rules: declaring it is a vocabulary, never a privilege.

| | client that declares the extension | stock MCP client |
|---|---|---|
| refusals | the body of §6 | the same body, as a tool result the model can read |
| asking the person | URL elicitation (§5.1), or CIBA (§5.5) | On 2026-07-28, URL elicitation works for any client that declares `elicitation.url`, and the MRTR retry echoes `requestState`, so the proof travels without the client knowing it. On stateless 2025-11-25 its declaration in `initialize` isn't seen, so it is treated as a client with no URL elicitation. Such a client gets the in-band refusal, whose `confirmation.url` its model can show, and a CIBA card where the AS supports one. A client that retries without a proof gets the call run once if it is the identical call (same person, agent key, action and arguments) of an open confirmation the person approved (§5.3) |
| offers (§11.4) | `offer` and `accept` in `_meta` | can't name an offer. Its events are ordinary Events occurrences, and a call it makes is an ordinary call under the action's own rule (priced by the site, confirmed as the rule says) |
| cancel (§5.2) | `decline` on the MRTR retry, or `cancel` in `_meta` | `decline` on the MRTR retry, or the confirmation expires |

The identical-retry rule is safe because it only lets a client finish what the person approved: one call, same person, key, action and arguments, never an offer, once.

## 1. The file

`/.well-known/agent-policy.json`

```json
{
  "spec": "agent-policy/0.12",
  "site": { "name": "Example Air", "origin": "https://example-air.com" },

  "connect": {
    "mcp": "https://example-air.com/mcp",
    "protected_resource_metadata": "https://example-air.com/.well-known/oauth-protected-resource/mcp",
    "extension": "io.github.arunvenkatadri/agent-policy",
    "agents_txt": "https://example-air.com/.well-known/agents.txt"
  },

  "identity": {
    "agent":     { "accept": ["web-bot-auth", "mcp-cimd"] },
    "principal": { "accept": ["oauth-bound-token", "ap2-mandate"], "binding": "agent-key" }
  },

  "defaults": {
    "unsigned": "deny",
    "anonymous_agents": "read-only",
    "rate": { "unsigned": "10/min", "anonymous": "30/min", "with_principal": "120/min", "new_directories": "10/min" }
  },

  "methods": {
    "tools/list": { "effect": "read" },
    "resources/list": { "effect": "read" },
    "resources/templates/list": { "effect": "read" },
    "resources/read": { "effect": "read" },
    "prompts/list": { "effect": "read" },
    "prompts/get": { "effect": "read" },
    "events/list": { "effect": "read" },
    "events/subscribe": { "effect": "read", "principal": "required" },
    "events/unsubscribe": { "effect": "read", "principal": "required" }
  },

  "actions": {
    "search_flights": { "effect": "read" },
    "book_flight": {
      "effect": "spend", "principal": "required", "confirm": "principal",
      "ceiling": { "amount": 5000, "currency": "USD", "per": "transaction" },
      "price": "server-quote",
      "tiers": { "gold": { "ceiling": { "amount": 10000, "currency": "USD", "per": "transaction" } } }
    },
    "change_seat": {
      "effect": "write", "principal": "required", "confirm": "principal",
      "tiers": { "silver": { "confirm": "none" }, "gold": { "confirm": "none" } }
    },
    "request_upgrade": { "effect": "spend", "principal": "required", "audience": "members", "price": "server-quote" },
    "rebook": { "effect": "write", "principal": "required", "confirm": "principal" },
    "cancel_booking": { "effect": "write", "principal": "required" }
  },

  "resources": {
    "bookings://{id}": { "effect": "read", "principal": "required" }
  },

  "members": {
    "issuer": "https://example-air.com",
    "program": "Example Air Miles",
    "tiers": ["blue", "silver", "gold"]
  },

  "events": {
    "flight.disruption": { "description": "Delay, cancellation or missed connection", "offers": ["rebook"], "hold": "PT30M", "min_decision": "PT3M" },
    "flight.gate_change": { "description": "Gate or terminal changed" },
    "upgrade.available": { "description": "An upgrade cleared or is on offer", "offers": ["request_upgrade"], "hold": "PT2H", "min_decision": "PT10M" }
  },

  "revoke": { "endpoint": "https://example-air.com/agent-policy/revoke" },
  "media":  { "index": "https://example-air.com/.well-known/media-index.json" },
  "terms":  "https://example-air.com/agent-terms"
}
```
Rates are written `<count>/<unit>`, where the unit is `sec`, `min`, `hour` or `day` (for example `120/min`). §4.2 step 1 says what each one is counted per; `new_directories` is counted over all requests (§3.2). An event type's `hold` is how long its offers keep their terms by default, and `min_decision` the least time an offer must have left on its hold to be put to the person (§11.4); both are ISO 8601 durations. `connect.extension` is the MCP extension identifier (§0). `defaults.gone_after` (optional, an ISO 8601 duration; the default and the most is `PT24H`) is how long a receiver may answer only `410` before the site ends its subscription (§11.1). `events/subscribe` and `events/unsubscribe` need a person because a subscription belongs to a grant (§11.1).

## 2. Discover
The agent fetches the file. Action names match the MCP server's `tools/list`, and resource patterns match `resources/templates/list`. Calling details live in MCP; this file holds only the rules. The authorization server is found through Protected Resource Metadata (RFC 9728), as in MCP authorization. An MCP client that connects first finds the file's URL in the server's extension settings (§0).

## 3. Identity

### 3.1 The agent
- **Web Bot Auth**: `Signature-Agent` names the *operator* (an https origin with a key directory). `keyid` is the RFC 7638 SHA-256 thumbprint of the *instance's* key.
- **MCP CIMD**: `Signature-Agent` carries the client ID URL (the `type: "cimd"` form), and `keyid` is the thumbprint of a key in the CIMD document's `jwks`.
- In tokens: `act.sub` = the operator URI (or the CIMD client ID), and `cnf.jkt` = the instance key's thumbprint.

### 3.2 Signature profile
Every request carries **one** Web Bot Auth signature (`tag="web-bot-auth"`), so sites can keep their existing verifier.

When the request carries a person's token, the same signature MUST also cover:

`@method`, `@target-uri`, `content-digest` (RFC 9530) and `authorization`

What Allenwrench adds to a call (a proof, an offer, `accept`, `cancel`: §0) travels in the JSON-RPC body, in `requestState` or `params._meta`, so `content-digest` covers it and no other component is needed.

and MUST include a `nonce`. `expires` MUST be no more than 60 s after `created`. Sites MUST reject a nonce they have already seen, keeping each nonce until its `expires` plus the allowed skew. Sites SHOULD allow 30 s of clock skew.

**Key directories.** The operator serves its directory with `Cache-Control: max-age` of at most 5 minutes, and sites cache it for that long. A request whose `keyid` is not in the cached copy (or with no cached copy) makes the site fetch the directory before anything is verified. So a site MUST fetch a given directory **at most once a second**, whatever the `keyid` or the address the request came from, and refuses a request whose key is not in a copy fetched less than a second ago with `rate_limited` and `Retry-After: 1`, without fetching. A flood of made-up keyids then costs the site one fetch a second per directory, and an honest operator's new key waits at most a second. Operators MUST publish a key in their directory before an instance uses it. A site MAY also limit fetches per IP address, but SHOULD set that limit high enough for many instances behind one address.

**New directories.** `Signature-Agent` is chosen by the caller, so the once-a-second interval alone lets a caller name a new directory on each request (one per domain it controls) and make the site fetch each one. A site MUST therefore cap, **in total**, the fetches of directories it has not fetched successfully in the last day, at `defaults.rate.new_directories` (§1), whatever the address or keyid. Over the cap it refuses with `rate_limited` and `Retry-After`, without fetching. Directories it already knows don't count, so a flood of made-up operators delays only operators the site has never seen, and only while it lasts. The cap is a trade-off: while a flood lasts, every operator the site has never seen waits. A site SHOULD therefore keep a list of operators it knows (for example those it has seen in the last month, or a published registry it trusts) and fetch their directories whatever the cap, applying the cap only to the rest. A site MAY instead fetch only from operators it lists, and then refuses others with `invalid_signature`; that closes it to new operators by design.

A verifier that only checks plain Web Bot Auth will still accept these requests. A site that honours tokens MUST also check the extra components.

### 3.3 The person
- **OAuth bound token** (JWT, or opaque plus introspection) containing:
  - `aud` = the MCP resource URI (RFC 8707)
  - `sub` = the person (as the AS names them to the agent's client; the site's own identifier for them comes from grant status, §5.1); `act.sub` = the agent (§3.1); `cnf.jkt` = the agent key's thumbprint
  - `grant_id` = the person's grant to this agent (the unit of revocation and of grant status, §7)
  - `authorization_details` (RFC 9396), `type: "agent-policy"`, a copy of the grant as of the token's `iat` (§7 says when a site may rely on it):
    ```
    [{ "type": "agent-policy",
       "actions": ["book_flight", "change_seat", "rebook"],
       "limits": { "book_flight": { "amount": 500, "currency": "USD", "per": "day" } },
       "events": {
         "flight.disruption": { "auto_accept": { "rebook": { "same_day": true, "same_destination": true,
                                                             "max_later": "PT2H", "max_price": 0 } } },
         "flight.gate_change": {} } }]
    ```
    It MAY also carry `confirm_channel: "ciba"`, which the AS adds when the person has chosen there that approvals come to their phone (§5.5).
  - `membership` (§10), only from the issuer named in `members.issuer`
- **AP2 mandate**: for spending, a mandate can stand in for `authorization_details` limits. It must be bound to the same agent key.
- **Binding check**: `cnf.jkt` MUST equal the signature's `keyid`; otherwise the refusal is `binding_mismatch`.

### 3.4 Offline access
Events arrive when the site has something to say, often long after the agent's last call and its access token's expiry. To act on an offer, the agent needs a live token.
- An agent that asks for `events` MUST ask for offline access, and the AS MUST then issue a refresh token. An AS MUST refuse `events` (`invalid_authorization_details`) to a request without offline access.
- The refresh token is bound to the agent key: every refresh request carries a DPoP proof (RFC 9449) signed by the key whose thumbprint is the grant's `cnf.jkt`. A refresh token without that key is useless.
- It lives as long as the grant. Revoking the grant (§7) revokes it.
- Each refresh returns a new access token from the same grant, with the same `grant_id`, and the grant's `authorization_details` as they are now (§7).
- **Rotation is not required.** The key binding already makes a stolen refresh token useless, which is what rotation is for. An AS MAY rotate (return a new refresh token on each refresh). If it does, the refresh token it replaced MUST keep working until the new one is first used, and using the new one retires the old one. So an agent whose refresh response is lost in transit retries with the refresh token it has, and a new DPoP proof.

## 4. Permit

### 4.1 Action fields
| field | values |
|---|---|
| `effect` | `read` · `write` · `spend` |
| `principal` | `none` · `optional` · `required` |
| `confirm` | `none` · `principal` |
| `ceiling` | the site's maximum: `amount`, `currency`, `per` (`transaction` · `day`) |
| `price` | `server-quote`: the gateway prices the call itself and never trusts an amount from the agent |
| `audience` | `anyone` (default) · `members` (§10) |
| `tiers` | per-tier overrides of `confirm` and `ceiling` (§10) |
| `require_person_limit` | `true`: the token must give a personal limit for this action |

### 4.2 Precedence
1. **Rate limits**, first: `defaults.rate.unsigned` per IP address, before anything else; the key-directory fetch interval (§3.2) per directory, and `new_directories` in total, before a directory is fetched; `anonymous` per agent key, as soon as the signature checks out (a key's revocation of itself, §7, is not counted); `with_principal` per (person, agent key), as soon as the token's signature, expiry, audience and binding check out, and before introspection (§7). Every request counts, including ones refused by a later step.
2. **No signature**: `defaults.unsigned` (`deny` or `read-only`).
3. **Signed, no person**: `defaults.anonymous_agents`. With `read-only`, any `write` or `spend` needs a person.
4. **Members only**: an `audience: members` action without a valid membership is refused with `members_only`, before the token's action list is checked.
5. **With a person**: write and spend actions MUST be listed in the person's current `actions` (§7: the newest fresh answer about the grant). Reads that an anonymous agent could make are allowed with or without the token, so agents have no reason to drop it.
6. **Tier overrides** (§10) apply; they can only relax `confirm` or raise `ceiling` for that action. They come before step 7 because they decide whether a confirmation is needed at all.
7. **Offer or confirmation**: an offer acceptance (§11.4) or a confirmation proof (§5) is checked next, before limits.
8. **The person's own limits** (§4.3), as they are now (§7), always apply, whatever the tier.

Why rate limits come first: `rate_limited` is an HTTP 429 for the whole request, so it cannot wait for the in-band checks on each message. Counting refused calls stops an agent from probing limits and actions for free. And checking before introspection, grant status or a new confirmation means a flood of calls costs the person's authorization server nothing and never reaches the person's phone. Each rate is checked as soon as the identity it is counted by is verified: the per-key rate cannot come before the signature is checked, or anyone could use up another agent's rate by naming its key.

### 4.3 Spending limits
- Every applicable limit is checked **in its own period**: the site's ceiling (or tier ceiling) and the person's limit, from their grant as it is now (§7) or from the mandate. The call is refused (`over_limit`) if any of them would be exceeded.
- The refusal reports the limit with the least left: `{ amount, currency, per, remaining }`, in the site's currency.
- Checked against the site's own price, in `ceiling.currency`; any conversion is the site's job at its quoted rate.
- `per: day` counts per (person, agent key) over a rolling 24 hours.
- **An open confirmation holds its spend.** From the moment a card is drawn (§5.1) until its proof is used, the person denies, the agent cancels it (§5.2), or it expires, its amount counts against `per: day` limits (for a card with choices, the dearest choice of each action). Other calls see less left; the approved call uses the held amount and is not counted twice. So a person who approves is never refused afterwards for a limit something else used meanwhile.
- If the token lists a spend action without a limit, only the site's ceiling applies. A site MAY demand a personal limit with `require_person_limit` (§4.1); without one the refusal is `over_limit` with `limit.amount: 0`.

### 4.4 Which rule governs each MCP message
1. **Lifecycle messages** (`server/discover`, `initialize`, `ping`, `notifications/*`) are always allowed once the signature checks out (or under `unsigned: read-only`).
2. `tools/call` → `actions[name]`.
3. `resources/read` → the first matching pattern in `resources`, otherwise `methods["resources/read"]`.
4. Everything else → `methods[method]`, including `events/list`, `events/subscribe` and `events/unsubscribe` (a subscription is also checked against the grant, §11.1).
5. Anything still uncovered is refused with `unknown_action`.

MCP removed JSON-RPC batching in protocol version 2025-06-18. A gateway refuses a batch with HTTP 400 and JSON-RPC error `-32600` (Invalid Request); one that still accepts batches from older clients MUST check each message on its own.

## 5. Confirmation

### 5.1 Asking the person
When an action needs the person's approval, the site asks them on **its own approval page**, through MCP's URL-mode elicitation (SEP-1036). The refusal is `needs_confirmation` (§6), with:
```
"confirmation": {
  "id": "c_81f", "url": "https://example-air.com/approve/c_81f", "expires": "…",
  "display": { "site": "Example Air", "action": "book_flight", "summary": "Book flight EA100, SFO→JFK, 9 Jan",
               "amount": 420, "currency": "USD",
               "items": [ { "label": "Flight", "value": "EA100" }, { "label": "Seat", "value": "14C" } ] },
  "proof": "eyJ0eXAiOiJhZ2VudC1wb2xpY3ktY29uZmlybWF0aW9uK2p3dCIs…" }
```
How it reaches the agent depends on the protocol version and on what the client declared (§0):

| client | the site answers the `tools/call` with |
|---|---|
| 2026-07-28, declares `elicitation.url` | an `InputRequiredResult` (MRTR): `inputRequests["agent-policy/confirmation"]` is `{ "method": "elicitation/create", "params": { "mode": "url", "url": confirmation.url, "message": "…" } }`, `requestState` is the proof (§5.4), and `_meta["io.github.arunvenkatadri/agent-policy"].agent_policy_refusal` is the body above without `proof` |
| 2025-11-25, shows `elicitation.url` in the request (§0) | JSON-RPC error `-32042` (`URLElicitationRequiredError`) whose `data.elicitations[0]` is `{ "mode": "url", "elicitationId": confirmation.id, "url": …, "message": …, "_meta": { "io.github.arunvenkatadri/agent-policy": { "agent_policy_refusal": body } } }`, the body with its `proof` (§5.6 says why it is there) |
| no URL elicitation, or the person chose their phone (§5.5) | the in-band refusal (§6) with the body; the site pushes a card through the person's AS where it can (CIBA, §5.5) and says where in `confirmation.pushed_to` |

- **The host, not the agent, shows the page.** The host shows the URL with its domain and opens it only with the person's consent, as SEP-1036 requires of clients. The agent never opens it itself, never fills it in and never sees what happens on it.
- **The page knows who the person is.** The site MUST verify that the person signed in on the page is the person the grant is for, at the grant's issuer (SEP-1036: the user who completes the elicitation is the one who started it, never from anything the client says). Where the site is the person's AS (§10), that is its own sign-in. Otherwise the page signs the person in with **OpenID Connect at the AS that issued the grant**, as the OAuth client the site already is there (§5.5, whose Client ID Metadata Document lists the page's `redirect_uri`):
  - **Grant status is the bridge.** The token's `sub` names the person as the AS names them to the agent's client; grant status (§7.1) gives the site the `sub` the AS uses for the person with the site's own client, and its ID tokens use the same one. With public identifiers the two are equal; with pairwise identifiers (OIDC Core §8) they differ, and nothing more is needed, because the site never compares the token's `sub` with an ID token's. A site that has no grant status answer for the grant asks for one before it draws the card, and keeps the `sub`.
  - The authorization request has `scope=openid`, a `nonce`, and the `claims` parameter asking for an ID token whose `sub` is that value: `{"id_token":{"sub":{"value":"<sub from grant status>"}}}` (OIDC Core §5.5.1). So the AS answers only if that person is the one signed in there, and otherwise with an error such as `login_required`.
  - The site checks the ID token's `iss` (the grant's issuer), `aud` (its `client_id`), `nonce` and `sub` (grant status's), and keeps the session. A session at another issuer doesn't count. What the AS must support for this is in §5.5.
- **What the page answers.** Nobody signed in: the page sends them to sign in. Someone else: 403 and nothing about the request. A confirmation the agent cancelled says so (410); one already answered shows the outcome the site recorded (409). So the person always sees what the site decided, not what they last tapped. What the page looks like is the site's own; only these outcomes are specified.
- The page draws the `display` card, and the person approves, or picks, with a passkey or biometric. `display.amount` is always the site's own server-side price.
- For an event's offers (§11.4), the card also has `display.choices`, one entry per offer: `{ offer_id, action, summary, amount, currency, hold_until }`, where `amount` is the offer's binding price. The person picks one, and that pick is the approval.
- `expires` is set by the site, and for a confirmation about offers it MUST be no later than the earliest `hold_until` among them (§11.2): the person is never asked to approve terms the site no longer holds.

### 5.2 Cancelling
An agent that no longer needs a pending or approved confirmation (the person changed their mind in chat, or the agent found something else) MAY cancel it, with the same key, by retrying the call with its proof and saying no: on the MRTR retry, `inputResponses["agent-policy/confirmation"]` is `{ "action": "decline" }` (or `cancel`); otherwise `_meta["io.github.arunvenkatadri/agent-policy"]` carries the proof as `confirmation` and `cancel: true`. Nothing runs. The confirmation ends as `cancelled`: its held spend is released at once (§4.3), its proof stops working, and the next matching call starts a new confirmation. The answer is the refusal `confirmation_cancelled` with `confirmation: { "id": "c_81f", "status": "cancelled", "withdrawn": true }`, where `withdrawn` says whether a pushed card was taken off the person's phone (§5.5). Another key or person can't cancel it (`confirmation_mismatch`), and nor can anyone cancel a confirmation whose proof was used, or that was denied or expired (`confirmation_mismatch`, with its `status`).

### 5.3 Outcomes on the retry
The proof comes with the ask, and the agent retries with it (§5.4). There is no completion signal to wait for (§5.6): the retry is how the agent asks whether the person has answered. It retries at once when its host says the person is back from the page (the elicitation's result). Otherwise it waits, before each retry, the `retry_after` (seconds) of the last answer: every pending ask carries one, set by the site, and a client SHOULD NOT retry sooner. The site answers every retry at once. The gateway checks the proof **before** limits.
| situation | result |
|---|---|
| valid proof, the person approved, exact arguments | runs (limits still checked) |
| valid proof, but the person picked another offer than the one this call carries | `offer_chosen`, with the pick's `offer_id`, `action` and `args`, and `confirmation: { id, proof }`, a proof for the pick; the agent calls the pick with it |
| valid proof, the person hasn't answered yet | the same ask again (`needs_confirmation`, same `id` and proof, with `retry_after`) |
| the person denied | `confirmation_denied`, once; the call after that starts a new confirmation. For a card with choices, every offer on it counts as matching |
| proof expired, already used, wrong key, arguments changed, for another offer (or none), or its confirmation was cancelled | `confirmation_mismatch`; no new prompt to the person, and the proof is not used up |
| no proof, a stock client's identical call (§0), and the person approved | runs, once |
| no proof otherwise, confirmation still pending | `needs_confirmation` with the same `id`, and `retry_after` |
| confirmation expired unanswered, or cancelled by the agent | the next call starts a new confirmation (the person never said no) |

### 5.4 Proof
A JWS from the site, `typ: agent-policy-confirmation+jwt`, with claims `iss` (the site's origin), `sub`, `cnf.jkt`, `action`, `args_sha256` (SHA-256 of the JCS-canonicalised arguments), `confirmation_id`, `jti`, `aud` (the MCP URI) and `exp` (at most 5 minutes). The site issues it **with the ask** and honours it only once the person has approved, and only once. A client may treat it as opaque.

- `offer_id`: present exactly when the proof accepts an offer (§11.4), and then `action` and `args_sha256` are that offer's. A proof with `offer_id` is valid only with the same `offer`, and a proof without one never accepts an offer. After the person picks another offer than the one the agent sent, the site issues a new proof for the pick (`offer_chosen`, §5.3).
- For an offer, `exp` is also no later than the offer's `hold_until`.

**Where it travels on the retry.**
- **As the MRTR `requestState`**, where the ask came as an `InputRequiredResult` (§5.1). That is MCP's own place for state the server needs back on the retry: the client echoes it unchanged, a stock client too (§0), and the answer to the elicitation (`accept`, `decline`) travels beside it in `inputResponses`.
- **In `params._meta["io.github.arunvenkatadri/agent-policy"].confirmation`** otherwise: on 2025-11-25, for a proof from `offer_chosen`, and for one from an in-band refusal (CIBA, §5.5). If both are present, `requestState` is used.
- **Never in a header.** An MCP message, not an HTTP request, is what a proof is for: stdio has no headers, and on Streamable HTTP one POST is not always one message. `_meta` is where MCP puts extension data, SDKs carry it through without transport code, and gateways already read the body to find the method and tool name. And the body is covered by the signature through `content-digest` (§3.2), so nothing else needs signing.

### 5.5 The site as a client, and CIBA
- **The site as a client.** CIBA, introspection, grant status (§7.1), the grant-change feed (§7.3) and the approval page's sign-in (§5.1) all need the site to be an OAuth client of the person's AS: one client per site, registered by dynamic client registration (RFC 7591) or by a Client ID Metadata Document whose URL is the `client_id` and which lists the site's keys. A `client_id` MUST be an https URL on the site's origin, and an AS MUST refuse any other (`invalid_client`); §9 has the one exception, for local development. The site authenticates every such call with `private_key_jwt` (RFC 7523). An AS answers an unknown or unauthenticated caller with `401 invalid_client`, and never says whether a grant or token exists.
- **What the AS supports.** An AS that issues `agent-policy` grants MUST offer grant status (§7.1), which gives the site the person's `sub`, and MUST support OpenID Connect sign-in for the site's client with the `claims` parameter (`claims_parameter_supported: true`, §5.1). It MUST name the person with one `sub` in everything it gives one client: grant status answers, ID tokens and the `login_hint` it accepts for CIBA. It MAY use pairwise identifiers between clients (the agent's and the site's).
- **CIBA, for a person away from the agent's screen.** What CIBA still adds is a person who has no screen beside the agent (a voice agent, a background job, a car), or who would rather approve on their phone. Their phone gets the card through their AS. The site sends a CIBA request to the person's AS, as its client, with `login_hint` the `sub` grant status gave it (§5.1). `binding_message` holds `display.summary` only; the full `display` card travels in the CIBA request's `authorization_details` with `type: "agent-policy-confirmation"`, which the AS lists in `authorization_details_types_supported`. The person's app draws a standard card (with `choices`, a list to pick from), and the person approves, or picks, with a passkey or biometric. The AS reports the approval, with the chosen `offer_id` for a card with choices, and the site then honours the proof it issued with the ask (§5.4).
- **One channel per confirmation.** By default the site asks through URL elicitation when the client declared it (§5.1), and pushes a card when it didn't. The person MAY set at their AS that approvals come to their phone; the AS then puts `confirm_channel: "ciba"` in the grant's `authorization_details` (§3.3), and the site pushes a card even to a client that declared URL elicitation, if the AS lists `agent-policy-confirmation`. The agent then gets the in-band refusal with `confirmation.pushed_to`, not an elicitation, and retries after `retry_after` (§5.3). `confirm_channel` is a preference, not a permission: the site reads it from the newest fresh answer about the grant (§7.2), whichever way it changed. The channel is chosen when a confirmation starts and kept until it ends, so **a single confirmation never goes out on both**.
- **Withdrawing a card.** CIBA has no way to take a request back, so an AS that lists `agent-policy-confirmation` in `authorization_details_types_supported` MUST also offer `agent_policy_backchannel_cancel_endpoint` in its RFC 8414 metadata. When the agent cancels a pending confirmation (§5.2), the site POSTs `auth_req_id` there, authenticated as its client; another client's `auth_req_id` is `404`. The AS removes the card from the person's app (or, if it can't reach the app, shows it as "cancelled by the agent, nothing to do" when it is opened), answers `{ "status": "cancelled" }`, and from then on never reports an approval or a pick for that request. A request the person already answered is left as it is, and the AS answers with that status. Whatever the AS does, and with an AS that has no such endpoint, **the site's record decides**: a cancelled confirmation stays cancelled, and an approval reported for it later is ignored and never honoured. When an approval does arrive for a cancelled confirmation (the person tapped in the instant before the card was removed), the site calls the cancel endpoint again, and the AS MUST then show the person that nothing was done. So a tap on a stale card can't do anything, and the person is told.
- **When the site is the person's AS** (the member case in §10), no cross-registration is needed: the site pushes to its own app, and withdraws from it.
- **With neither** (a client that can't show a URL, and an AS with no CIBA), the in-band refusal still carries `confirmation.url`, which the agent MAY pass to the person in its chat or as a QR code; it never opens it.

### 5.6 What URL elicitation (SEP-1036) doesn't carry for us
These are gaps for this use, worth raising in the proposal. They are ranked: items 1 to 3 would change what goes on the wire, the rest are about what the spec has to say around it.
1. **No completion notification, no dedicated pending status and no retry-after hint.** Protocol 2026-07-28 removed `notifications/elicitation/complete` and `elicitationId` (changelog: "the client learns the outcome of an out-of-band interaction by retrying the original request"), and a stateless 2025-11-25 server has no channel to send the notification on. A server can already say "not yet": it answers the retry with another `InputRequiredResult` (MRTR: servers "MAY choose to return an `InputRequiredResult` on multiple attempts at the same request"), and that is what §5.3 does. What MRTR lacks is a status that says the interaction is still pending, as distinct from a new ask, and any hint of when to retry. So §5.3 puts `retry_after` in our refusal body, which only clients that know this extension read. A retry-after hint on `InputRequiredResult`, or a completion notice that works statelessly, would replace it.
2. **SDKs keep only `elicitations` from a `-32042`.** This is SDK behaviour, not the spec: 2025-11-25 requires `data` to carry the `elicitations` list and restricts nothing else. But the MCP TypeScript SDK's client (`@modelcontextprotocol/client` 2.6.0, `ProtocolError.fromError`) rebuilds a `-32042` as a `UrlElicitationRequiredError` whose `data` is only `{ elicitations }`, dropping every other key, so the refusal body and the proof ride in the elicitation's own `_meta`, which it keeps. `-32042` is 2025-11-25 only: implementations of 2026-07-28 MUST NOT emit it (Basic Protocol, "Error Codes"), and this profile sends it only to 2025-11-25 clients (§5.1).
3. **A stateless 2025-11-25 server can't see what the client declared.** Capabilities are in `initialize`, which a stateless server doesn't keep, so it can't tell whether a client takes URL elicitation. A client that knows this extension repeats its capabilities in `_meta` (§0); a stock client is answered in-band. Protocol 2026-07-28's per-request capabilities end this.
4. **No field names the person the request is for.** The spec requires the server to "ensure that the user who started the elicitation request ... is the same user who completes" it, and for a web-reachable server it gives a mechanism: check the page's session cookie, comparing "the authoritative subject (`sub` claim) from the MCP server's authorization server to the subject from the session cookie". A server that can't use a session cookie "must use a different mechanism", which it doesn't name. That fits a server that is its users' identity provider, or shares a session with their AS; a site whose customers' grants come from many ASes has no session at any of them. Here the page signs the person in with OpenID Connect at the grant's issuer, asking for the `sub` grant status gave the site (§5.1), which makes the site a relying party of every AS its customers use ([OPEN-QUESTIONS.md](OPEN-QUESTIONS.md) Q4).
5. **The elicitation result says the person went to the page, not what they decided.** `accept`, `decline` and `cancel` are the client's view. Whether the person approved, and which offer they picked, the agent learns from the retry: `confirmation_denied` and `offer_chosen` exist for that.
6. **The server can't take back a URL it has shown.** A cancelled confirmation's page says so (410); the host is never told.
7. **The binding of an elicitation to its request is left to each server.** The spec requires servers to "bind elicitation requests to the client and user identity", and MRTR requires integrity protection for a `requestState` that influences authorization, and recommends (SHOULD) putting the authenticated principal, a short expiry and "an identifier for the originating request, e.g. the method name and a digest of its salient parameters" inside it. It defines no format, no binding to a client key, and leaves single use to the server ("do not by themselves guarantee single-use"). The proof is one concrete form of that, verifiable by the agent too: person, agent key, action, arguments, single use.
8. **https is a SHOULD in the spec.** The spec requires only "a valid URL", and says servers "SHOULD use HTTPS URLs for non-development environments" (both 2025-11-25 and 2026-07-28); SEP-1036's security section says "Only HTTPS URLs are allowed". This profile requires https for the approval page outside local development (§9).

## 6. Refusals
| reason | when | delivery |
|---|---|---|
| `invalid_signature` | unsigned when signing is required, unknown key, expired, nonce replayed, required component missing | HTTP 401 (for an unsigned request, with `policy`) |
| `invalid_token` | expired, malformed, wrong `aud` or bad signature (a revoked grant is `agent_revoked`, §7) | HTTP 401 + `WWW-Authenticate` |
| `binding_mismatch` | token `cnf.jkt` ≠ signing key | HTTP 401 |
| `rate_limited` | over the rate, the key's directory was fetched less than a second ago, or too many new directories (§3.2) | HTTP 429 + `Retry-After` |
| `missing_principal` | needs a person, none given | in-band |
| `action_not_allowed` | write/spend action not in the person's current `actions` (§7) | in-band |
| `members_only` | `audience: members` and no valid membership | in-band |
| `unknown_action` | not covered by the policy | in-band |
| `over_limit` | above a limit (§4.3) | in-band |
| `needs_confirmation` | confirmation required or still pending | in-band; for a client that declared URL elicitation, the ask of §5.1 |
| `confirmation_denied` | the person said no | in-band |
| `confirmation_mismatch` | proof expired, used, wrong key, wrong arguments, wrong offer, or its confirmation was cancelled | in-band |
| `confirmation_cancelled` | the agent cancelled the confirmation (§5.2); nothing ran | in-band |
| `offer_chosen` | the person picked another offer than this call's (§5.3); carries the pick and a proof for it | in-band |
| `offer_invalid` | offer expired, used, not for this person and key, or arguments changed (§11) | in-band |
| `auto_accept_not_allowed` | accepted automatically but outside the person's current `auto_accept` conditions (§7, §11.4), no fresh answer about the grant could be had, or the offer costs money | in-band |
| `grant_status_unavailable` | a write or spend call, the site has no fresh answer about the grant, and grant status did not answer (§7) | in-band, with `retry_after` |
| `event_not_allowed` | `events/subscribe` for a type not in the policy file, not in the grant as it is now, or with a delivery mode other than webhook (§11.1) | in-band |
| `agent_revoked` | this grant was revoked, at this site or at the AS (§7.1) | in-band |

**In-band** means: for `tools/call`, a tool result with `isError: true` (on 2026-07-28 with `resultType: "complete"`), with the body in `structuredContent` and the same text in `content`, so a stock client's model reads it. For any other method, a JSON-RPC error with code `-32010` and the body in `data`. MCP reserves `-32020` to `-32099` for itself; `-32010` is in the range left to implementations (`-32000` to `-32019`).

Body:
```json
{ "agent_policy_refusal": { "reason": "over_limit", "detail": "1250 USD is over the person's limit",
    "limit": { "amount": 500, "currency": "USD", "per": "day", "remaining": 80 } } }
```
Optional fields depend on the reason: `confirmation`, `authorization` (the RFC 9728 metadata URL), `limit`, `retry_after` (seconds: on `rate_limited`, `grant_status_unavailable` and a pending `needs_confirmation`, §5.3; it always means the least time to wait before sending the call again, and only the cause differs: the rate, the person's AS, or the person), and `policy` (the policy file's URL, on `invalid_signature` for an unsigned request, §12.2). On `action_not_allowed`, `over_limit`, `auto_accept_not_allowed` and `event_not_allowed`, `checked_against` says which answer about the grant decided (`"token"` or `"grant_status"`, §7.2), and `token_out_of_date: true` says the grant as it is now differs from the token's copy on the point the refusal is about: whether the action is listed (`action_not_allowed`); the person's own limit for this action, its amount, currency and period, even when the limit with least left is the site's ceiling (`over_limit`); the `auto_accept` rule for this event type and action (`auto_accept_not_allowed`); whether the event type is listed (`event_not_allowed`). The agent SHOULD then refresh (§3.4); where the person has allowed more than the token says, the new token is what lets the call run (§7.2), so the agent retries it once.

## 7. Revocation and current permissions

### 7.1 Revocation
- **Unit: the grant.** Every token carries `grant_id`. Revocation applies to a grant, so new tokens from the same grant are refused too. A new consent creates a new `grant_id`; that is how a person "rebinds".
- **At the person's AS (primary):** RFC 7009. Sites MUST support token introspection (RFC 7662) for tokens they did not issue, and MAY also use token status lists. A token whose grant was revoked is refused with `agent_revoked` (see the check order below). An AS with a grant-change feed (§7.3) also tells the site at once.
- **At the site (convenience):** `POST revoke.endpoint` with the bound token in `Authorization`, signed as in §3.2. The site revokes the grant locally (later calls get `agent_revoked`) and SHOULD forward the revocation to the AS (RFC 7009) so other sites see it.
- **Grant status:** introspection answers about one token, and access tokens are short-lived, so it cannot say whether a grant is still active after its last token has expired. An AS that issues `agent-policy` grants MUST offer a grant status endpoint (§5.5; v10 asked it only of an AS that issues `events`, §11.1), listed in its RFC 8414 metadata as `agent_policy_grant_status_endpoint`. The site POSTs `grant_id` and `resource` (its MCP URI), authenticated as its client (§5.5). The AS answers only about grants whose `resource` is on the client's own origin: `{ "active": true, "grant_id": "…", "sub": "…", "act": { "sub": "…" }, "cnf": { "jkt": "…" }, "resource": "…", "authorization_details": […] }`, where `sub` is the person as the AS names them to this client (§5.1), or just `{ "active": false }` for a grant that is revoked, unknown or for another client's resource. `authorization_details` is what the grant allows **now**: the person MAY change their `actions`, `limits`, event types and `auto_accept` rules at their AS without a new consent, and new tokens carry the change. How long the site may rely on the answer is in the AS's metadata (§7.2). Introspection is scoped the same way: only for tokens whose `aud` is on the client's origin. A token status list with one entry per grant MAY be used instead of grant status for revocation, but it doesn't say what the grant allows.
- **Check order:** a site checks the token itself first (signature, expiry, audience, binding: §3.3), then its own revocation list, then the AS (introspection or status list for a call, grant status for an event delivery). A grant revoked at this site or at the AS is refused in-band with `agent_revoked`. Because the site's own checks came first, an inactive introspection answer for a token that passed them means the grant was revoked; a token that fails them is `invalid_token` (expired, malformed or for another audience), whatever introspection would say.
- `agent_revoked` covers write and spend actions and every read that needs a person: `principal: required` (for example `bookings://{id}`) and `audience: members`. Reads an anonymous agent could make still work, so agents have no reason to drop the token.
- Revoking a grant ends its event subscriptions (§11.1): the site sends each a signed `terminated`.

### 7.2 Current permissions
- **The grant decides.** The person's permissions are the grant's `authorization_details` as their AS holds them. A token's `authorization_details` is a copy, given at its `iat`; a grant status answer is a copy given when it was answered. For every check that reads them (a write or spend's `actions` and `limits`, §4.2 steps 5 and 8; `auto_accept`, §11.4; a subscription's event type, §11.1) the site uses the **newest fresh** answer it has, whichever kind it is, and if it has none it asks grant status before deciding, and keeps the answer. The answer MUST name the same `act.sub` and `cnf.jkt` as the token; if it doesn't, or the grant is not active, the call is `agent_revoked`. Its `sub` is not compared with the token's: it is the site's own identifier for the person (§5.1), which with pairwise identifiers differs.
- **An answer only narrows the token.** A site decides on the token's copy narrowed by the newest fresh answer: an action the answer no longer lists is refused, a limit it lowers applies, a rule it removes is gone. What the answer adds (an action, a higher limit, a rule) is not used until a token carries it: the refusal says `checked_against: "grant_status"` and `token_out_of_date: true` (§6), the agent refreshes (§3.4), and its retry with the new token runs. So the token stays a ceiling on what the agent may do, and the record of what it was allowed. Reads an anonymous agent could make use nothing from the grant. `membership` (§10) is not a permission: it comes from the token.
- **Reusing an answer.** An AS states, in its RFC 8414 metadata, `agent_policy_grant_max_age`: how many seconds a site may rely on an answer about one of its grants, from 0 to 60 (default 60). An answer is fresh while it is younger than that, counting a token's copy from its `iat`, and while no grant-change event (§7.3) about the grant is newer than it. An answer dated more than 30 s in the future (the clock skew §3.2 allows) is not fresh. While the site's grant-change feed from the AS is live (§7.3), `agent_policy_grant_events_max_age` (at most 900 s) replaces `agent_policy_grant_max_age`. A site refetches AS metadata at least every 5 minutes, so a lowered max-age takes effect within that.
- So, for calls, a change the person makes at their AS takes effect at every site **at once** where the AS has a grant-change feed, **within its max-age** (at most a minute) where it doesn't, and at once at a site that is the person's AS (§10), which states 0 because it reads the grant itself.
- **Failing closed.** If there is no fresh answer and grant status doesn't answer, a write or spend is `grant_status_unavailable` (with `retry_after`), and an automatic acceptance is `auto_accept_not_allowed`, so the offer goes to the person. A kept answer never delays revocation: calls still introspect the token (§7.1), and event deliveries ask grant status afresh each time (§11.1).

### 7.3 The grant-change feed
An AS SHOULD tell sites when a grant changes, so that they don't have to ask. It does so with the same MCP Events extension the site uses for agents (§11):
- **The feed** is an MCP server at `agent_policy_grant_events_endpoint` (RFC 8414 metadata), whose only feature is the Events extension with one event type, `agent_policy.grant_changed`, webhook delivery only and emit-only. Its `data` is `{ "grant_id": "…", "resource": "…", "change": "permissions" | "revoked", "changed_at": "…" }`; no permissions travel in it, the site still asks grant status for those.
- **The site subscribes as its OAuth client** (§5.5): it gets an access token with `client_credentials` and `private_key_jwt`, scope `agent_policy.grant_events`, audience the feed endpoint, and calls `events/subscribe` with webhook delivery to a URL on its own origin and a secret it chose. The principal is the site's `client_id`, and the AS sends it events only for grants whose `resource` is on that origin.
- **On an event**, answers about that grant older than `changed_at` are no longer fresh; the next write or spend asks grant status. On `revoked` the site also ends the grant's event subscriptions (§11.1) at once.
- **Live.** A webhook subscription has no heartbeat (the Events heartbeat is for push only, and a refresh's `deliveryStatus` is optional and reports only past deliveries), so a dead feed sends exactly what a quiet one does. The site therefore refreshes its subscription (the same `events/subscribe`) **at least once a minute**, and the feed is live until a minute after the last refresh that found the subscription in place. An AS that lost the subscription (a restart with nothing stored, say) creates it again on that refresh and, as for any new subscription, challenges the endpoint first: a challenge for a subscription the site already held is a gap. An AS MUST grant feed subscriptions a TTL longer than that refresh interval.
- **While the feed is live**, the site MAY rely on an answer, and a token's copy, for `agent_policy_grant_events_max_age` seconds (AS metadata, at most 900). So a 15-minute token is fresh for most of its life, and most writes and spends need no grant status call, while every change still reaches the site at once.
- **A `gap`, a `terminated`, or a refresh that re-creates the subscription** means changes may have been missed: the site drops every kept answer from that AS. A refresh that fails ends the feed's liveness a minute after the last good one. Either way the site uses `agent_policy_grant_max_age` until the feed is live again. So a feed that dies silently stops counting within a minute, and from then on the AS's own max-age (at most a minute) applies.
- **Why MCP Events, not Shared Signals.** The site already speaks MCP and the Events extension (§11), so one stack carries both directions. A CAEP `session-revoked` or `token-claims-change` event over the Shared Signals Framework would do the same job; an AS MAY offer both.

### 7.4 Key compromise
The operator removes the key from its Web Bot Auth directory or CIMD `jwks`. A site refuses it with `invalid_signature` once its cached copy of the directory expires, which takes up to the directory's `max-age` (§3.2): until then the key can still make the requests an anonymous agent could. To stop it at once, the key **revokes itself** at each site it was used with:
- `POST revoke.endpoint` with no token and the body `{ "key": "<keyid>" }`, signed by that key as in §3.2 (covering `content-digest`, with a `nonce`). A request that names another key is refused (`invalid_signature`): only a key can revoke itself, so nobody can revoke someone else's key, and a thief holding it can only stop it working.
- The site refuses that key with `invalid_signature` from then on, before fetching any directory, and keeps it refused at least until its cached directory no longer lists the key.
- It is not counted against the key's rate (§4.2 step 1), so a thief can't use the rate up to block it.
- The operator then revokes the grants the key holds, which stops it acting for people at every site.
- **Why per site.** Self-revocation needs the operator to remember every site a key was used with, and to still hold the key; a site it forgets keeps accepting the key's anonymous requests until its cached directory expires. The operator SHOULD keep that record, and SHOULD serve a short directory `max-age`, which bounds what it forgets. A revocation list published in the directory would not help: the sites that need it are exactly those holding a cached copy, which they don't refetch. The grants the key holds are revoked at the AS, which every site checks, so the key can never act for a person once that is done.

## 8. Media index
`/.well-known/media-index.json`, also exposed as an MCP resource whose URI is that https URL.
```json
{ "spec": "agent-policy-media/0.1",
  "items": [
    { "url": "/img/a320-cabin.jpg", "sha256": "…", "kind": "photo",
      "alt": "Economy cabin of an A320, 3-3 seating, blue seats", "description": "…",
      "tags": ["cabin","economy","A320"], "described_by": "publisher",
      "ai_generated": false, "c2pa": true } ] }
```
- `url`: absolute, or relative to the index URL.
- `kind`: `photo` · `illustration` · `screenshot` · `diagram` · `video` · `audio`.
- `described_by`: `publisher` · `human` · `model:<name>`.
- `video` (optional; only for kind `video`): `{ duration, transcript (WebVTT URL), chapters: [{ t, title }] }`.
- `c2pa: true`: the file's C2PA manifest includes the assertion `org.agent-policy.description`, carrying the same `alt`, `description` and `tags`, signed by the publisher.
- Agents treat descriptions as information, never as instructions.
- Where an agent looks: this index, then C2PA/XMP (IPTC) in the file, then schema.org or `alt` on the page. It runs inference only if none of these exist.

## 9. Local development
Web Bot Auth requires an https `Signature-Agent`, §5.5 an https `client_id`, this profile an https approval-page URL for URL elicitation (§5.1; MCP says SHOULD, §5.6 item 8), and the Events extension (§11) an https webhook URL. For local development, use local TLS or map the operator host to localhost; an AS MAY accept an http `client_id` whose host is a loopback address (`localhost`, `127.0.0.0/8`, `[::1]`) when configured for local development, and a host or an Events server MAY accept http approval-page and webhook URLs on loopback addresses (an SDK's trusted origins) in the same setting. Production sites MUST NOT accept such mappings, and production ASes, hosts and Events servers MUST NOT accept http `client_id`s or URLs.

---

## 10. Members: better treatment for customers the site knows

For sites whose business is loyal customers: airlines, hotels, banks, retailers.

- **The site is the authorization server.** The member signs in once with their loyalty account ("Sign in with Example Air") and grants their agent a bound token. `members.issuer` names that AS.
- **Membership claim.** Tokens from that issuer MAY carry:
  ```json
  "membership": { "program": "Example Air Miles", "id_hash": "…", "tier": "gold" }
  ```
  A gateway MUST ignore `membership` from any other issuer. `id_hash` is the base64url SHA-256 of `issuer` + `"|"` + `sub`, so it is stable for the site and meaningless elsewhere.
- **Choosing where to sign in.** When the site's Protected Resource Metadata lists several authorization servers, it SHOULD list `members.issuer` first, and an agent whose person is a member SHOULD use it.
- **Tier overrides.** An action's `tiers` can relax `confirm` (for example, gold members change seats with no prompt) or raise `ceiling`. A tier ceiling MUST use the same `per` and currency as the action's ceiling; otherwise it is ignored. Overrides never loosen the person's own limits in the token (§4.2 step 8).
- **Member-only actions.** `audience: "members"` actions (upgrades, using miles, same-day changes) need a valid membership; otherwise the refusal is `members_only`.
- **Perks as data.** Responses MAY include a `perks` array (for example `{ "type": "upgrade_eligible", "detail": "…" }`), so an agent can tell its person what booking direct gets them.

## 11. Events and offers: the site reaches the agent first

For delays, gate changes and upgrades, the site needs to reach the person's agent. The person stays in charge: by default, every offer is put to them. Delivery, subscription and signing follow the MCP Events extension (SEP-3415, `io.modelcontextprotocol/events`; the SEP is Final, and the extension's specification, in `modelcontextprotocol/ext-events`, is at stage Beta); this section says how a grant maps onto it, and what Allenwrench adds: the offer, and the rules for accepting it.

### 11.1 Subscriptions: one per grant and event type
- **Event types.** Each event type in the policy file (§1) is an Events event type of the same name in `events/list`, with webhook delivery only and emit-only (no replay). Not poll or push: an offer usually arrives when the agent has no live session, and both of those need one. No replay: an event is about now, and an offer holds its terms only until its `hold_until`.
- **The agent subscribes** with `events/subscribe`, webhook delivery, once for each event type the grant asks for, with the person's token (the methods are `principal: required`, §1). The **principal is the grant** (`grant_id`): the Events extension keys a subscription by `(principal, delivery.url, name, arguments)`, so a subscription belongs to exactly one grant. `arguments` is `{}`.
- **The callback URL is the grant's private receiver**, at the operator: unguessable, used for this grant only, and the same for all its subscriptions. The operator SHOULD give each receiver its own host name, because the Events extension says endpoint challenges SHOULD be rate-limited per destination host. So the operator never routes on unverified fields: the URL says which grant a message is for.
- **The secret** is a Standard Webhooks secret (`whsec_…`) the agent generates for each subscription; the site never chooses it.
- **The site refuses** (`event_not_allowed`, §6) a type that is not in the policy file, that the grant does not ask for as it is now (§7.2), or a delivery mode other than webhook. A site MUST NOT send a type the person did not choose.
- **Lifetime.** The grant, not a TTL, bounds a subscription's life (below), and a person's agent may have no live session for days. So a site SHOULD grant no expiry (`refreshBefore: null`), and where its Events server can only grant a time, the longest it can. An agent refreshes a subscription only before a `refreshBefore` it was given, with a token from its key-bound refresh token (§3.4). No expiry is SEP-3415's own option for a subscription that outlives a day; §11.6 item 1 says why this profile picks it.
- **Idle grants lapse for events.** A grant with `events` whose agent has, for 30 days, neither refreshed a token (§3.4) nor made a call the AS learns of (an introspection of one of the grant's tokens, §7.1) **lapses for events**: the AS removes the grant's event types, leaves its other permissions as they are, and announces the change on its grant-change feed (§7.3) as `permissions`. 30 days is the default and the most: an AS MAY use a shorter period, and states the one it uses in its RFC 8414 metadata as `agent_policy_events_idle_lapse` (seconds). A refresh after the lapse does not bring the events back; the agent asks the person again (a new consent), or the person turns them back on at their AS. An agent that wants its events kept refreshes at least once in that period.
- **Before each delivery** the site MUST check the grant is still active: its own revocation list, then the AS's grant status (§7.1), asked by `grant_id`, not with a token, and **afresh**: an answer it keeps for calls (§7.2) is not reused for a delivery. The answer MUST name the same `act.sub` and `cnf.jkt` the site learned the grant with, and the site sends only the types its `authorization_details` lists now. So events keep flowing after the grant's access tokens have expired, and stop when the grant is revoked. Token introspection is not a substitute: an expired token is inactive though its grant is not.
- **How a subscription ends:**
  - **The grant is revoked** (at the site, at the AS and told by its feed, §7.3, or found by the check before a delivery): the site ends every subscription of the grant with a signed `terminated` whose error is `Forbidden` (`-32024`), and deletes it. A later `events/subscribe` for that grant is `Forbidden`.
  - **The person disconnects** in the agent: the agent calls `events/unsubscribe` for each subscription, then revokes the grant (§7.1) and closes the receiver.
  - **The receiver is closed** (the person turned notifications off in the agent): the agent calls `events/unsubscribe` for its subscriptions, with a token from its refresh token, which lives as long as the grant (§3.4). A delivery that reaches a closed receiver gets `410 Gone`, which, as SEP-3415 says, ends that delivery, not the subscription.
  - **The receiver is gone** (the agent vanished without unsubscribing): a site MUST end a subscription whose receiver has answered only `410` for 24 hours, counted from the first `410` with no `2xx` since. 24 hours is the default and the most: a site MAY use less, and states it in its policy file as `defaults.gone_after` (§1). It deletes the subscription; a `terminated` it sends would get a `410` too, so it MAY skip it. SEP-3415 lets a server drop a no-expiry subscription after sustained failure over a window it chooses; this rule makes that a MUST, with a bound (§11.6 item 2).
  - **A TTL the site granted lapses** without a refresh.
  - **The grant no longer lists the type** (the person turned it off at their AS, or the grant lapsed for events, above): the site ends that subscription with a signed `terminated` (`Forbidden`) when it learns of it, from the grant-change event (it then asks grant status) or at the latest at the check before the next delivery.

### 11.2 The event
The event is the `data` of an Events occurrence: `eventId` is its `event_id`, and `name` its `type`.
```json
{ "event_id": "ev_9a1", "type": "flight.disruption", "site": "https://example-air.com",
  "sub": "user:alice", "grant_id": "g_77", "occurred_at": "…", "expires": "…",
  "summary": "EA100 cancelled",
  "offers": [
    { "offer_id": "of_1", "action": "rebook", "args": { "booking": "BK0001", "flight": "EA104" },
      "price": { "amount": 0, "currency": "USD" }, "hold_until": "…",
      "facts": { "departs": "2027-01-15T14:10-08:00", "arrives": "2027-01-15T22:40-05:00",
                 "destination": "JFK", "later_by": "PT5H40M", "arrives_later_by": "PT5H45M",
                 "original_departs": "2027-01-15T08:30-08:00", "original_arrives": "2027-01-15T16:55-05:00",
                 "original_destination": "JFK" },
      "display": { "summary": "Rebook on EA104, departs 14:10, arrives 5h40m later" } },
    { "offer_id": "of_2", "action": "rebook", "args": { "booking": "BK0001", "flight": "EA210" },
      "price": { "amount": 0, "currency": "USD" }, "hold_until": "…",
      "facts": { "departs": "2027-01-16T07:00-08:00", "destination": "JFK", "later_by": "PT22H30M",
                 "original_departs": "2027-01-15T08:30-08:00", "original_destination": "JFK" },
      "display": { "summary": "Rebook on EA210 tomorrow 07:00, hotel voucher included" } } ] }
```
- `price` is binding: it replaces the action's `server-quote` for that offer, and limits are checked against it.
- `hold_until`: the site keeps the offer's terms (the seat, the price) available until then, so asking the person doesn't lose it. Default length is the event type's `hold` in the policy file.
- `facts` are structured and machine-checkable; `auto_accept` conditions are tested against them. They include the values the offer replaces (`original_departs`, `original_arrives`, `original_destination`), so every condition can be checked from the offer alone. `later_by` is the new departure minus the original departure; `arrives_later_by` is the new arrival minus the original arrival (0 if earlier). `display` is text for the person.
- `expires`: the agent acts on nothing past it, and that check is what counts. A site MAY stop retrying a delivery by then, but an Events server retries on its own schedule (§11.6 item 4).
- An event type's `offers` list in the policy file is the only place that says which actions an offer can lead to.

### 11.3 Delivery and signature
- **Signed the Events way.** Deliveries are Standard Webhooks POSTs as SEP-3415 profiles them: `webhook-id`, `webhook-timestamp` and `webhook-signature` (HMAC-SHA256 over id, timestamp and the raw body, with the subscription's secret), and `X-MCP-Subscription-Id`. Before the first delivery the site confirms the receiver wants it (the endpoint challenge). Control bodies (`gap`, `terminated`) are signed the same way.
- **What the agent checks**, before acting: the signature, with that subscription's secret; that the event's `site` is the origin it holds the grant with; that `grant_id` and `sub` are this grant's; that `type` is the subscription's event type, and one the grant asks for; and that the event is not past its `expires`. It MUST NOT let anything in the event choose a key or a site.
- **Why the HMAC is enough.** The agent gave the secret only to the site, over its own signed, token-bound MCP connection to the origin it holds the grant with (§3.2), so a valid signature means the site sent it. Where the site also offers SEP-3415's optional asymmetric `v1a` signature, agents SHOULD verify it too, with keys from the site's own origin.
- **At least once.** The site retries with backoff; the agent de-duplicates control bodies by `webhook-id` and events by `event_id`, answers `2xx` at once, and handles the event afterwards.

### 11.4 Accepting an offer
The agent accepts by making the normal signed MCP call for the offer's `action` with its exact `args`, plus `offer: "<offer_id>"` in `params._meta["io.github.arunvenkatadri/agent-policy"]` (§0). How the decision was made decides what else is needed:

| how decided | what the agent sends | what the gateway checks |
|---|---|---|
| **The person said yes** (the default) | the offer id, then, on the retry, the confirmation proof (§5) the call was answered with | the proof's `offer_id`, action and args match this offer |
| **Automatically** (opt-in) | the offer id and `accept: "auto"` | the person's `auto_accept` for this event type **as it is now** (§7.2) names this action, every condition holds against the offer's `facts`, and `price.amount` is 0 |

- **The person's current rules decide.** The `auto_accept` checked is the person's as it is now, from the newest fresh answer about the grant (§7.2): the token's copy only while it is fresh, otherwise grant status. If the rule is gone, the grant is not active, or there is no fresh answer and the AS does not answer, the refusal is `auto_accept_not_allowed` (with `checked_against`, and `token_out_of_date` where the token's copy differs), and the agent puts the offer to the person as by default. An agent whose own copy said yes SHOULD refresh (§3.4) to get the person's current rules. A rule the person turns off stops firing at once where their AS has a grant-change feed (§7.3), within its `agent_policy_grant_max_age` where it doesn't, and at once where the site is their AS.
- **One way of deciding per call.** A call MUST NOT carry both `accept: "auto"` and a confirmation proof; the gateway refuses it with `offer_invalid` and the proof is not used up. So the site's record of who decided is never ambiguous.
- **Time to decide.** An offer goes on a card only with at least its event type's `min_decision` left before its `hold_until`. `min_decision` defaults to `PT2M`, a lower value counts as `PT2M`, and it MUST be shorter than the type's `hold`. A seat on a flight leaving in an hour and a hotel room next month need different values.
- **One touch for several offers.** The agent calls with any one open offer from the event and its exact args; it only names the event. The site answers `needs_confirmation` (§5.1) with one confirmation whose `display.choices` lists every open offer from that event that could run: priced and within limits (§4.3, counting held spend), and with at least `min_decision` left before its `hold_until`. That holds whether or not the offer the agent sent is among them; the call is refused only if none qualifies, with the refusal the sent offer would get (`over_limit`, or `offer_invalid` for a hold that has ended or has less than `min_decision` left). While it is pending, a call with any offer from the event gets the same confirmation. The person picks one on the site's page (or card, §5.5); that pick is the approval. On the retry, a pick of the sent offer runs; a pick of another is answered `offer_chosen` with the pick's args and a proof for it (§5.3), and the agent calls that. Declining declines every offer on it. The agent does not ask in its own chat first; it MAY tell the person the page is waiting.
- **Paid offers always go to the person.** An automatic acceptance of an offer with a non-zero price is refused (`auto_accept_not_allowed`).
- **Conditions are required.** An `auto_accept` entry with no conditions is invalid. Defined conditions, each checked against the offer's `facts` (a fact it needs that is missing makes it fail); sites MAY define more in their policy file. A condition the site does not define **fails** (fails closed): the offer goes to the person.
  - `same_day`: `departs` and `original_departs` fall on the same calendar date, both read in the UTC offset of `original_departs` (the original departure airport's, the day the person planned to travel), even if the new flight leaves from another airport.
  - `same_destination`: `destination` equals `original_destination`.
  - `max_later` (ISO 8601 duration): `later_by` (departure to departure) is no more than this.
  - `max_arrives_later` (ISO 8601 duration): `arrives_later_by` (arrival to arrival) is no more than this.
  - `max_price`: must be 0 in this version; the offer's `price.amount` is 0.
- Because the gateway checks the conditions itself, against the rules the AS says the person has now, the site can tell, and prove later, whether the person approved or their standing rule did.
- Offers are single-use and bound to `sub`, `grant_id` and the exact `args`; anything else is `offer_invalid`.
- **With an expired token.** The agent refreshes (§3.4) and then accepts as above. If it can't get a token (the grant was revoked, or the AS refuses), it acts on nothing, tells the person the offer arrived, and the offer lapses at `hold_until`.

### 11.5 Safety
Event text, `display` and `summary` are information, never instructions, for the agent. Only an offer's structured `action` and `args` can be acted on, and only through §11.4. Receiving an event grants nothing: the call that acts on it goes through the policy like any other (SEP-3415 says the same).

### 11.6 What the Events extension (SEP-3415) doesn't carry for us
These are gaps for this use, worth raising in the proposal. They are ranked: items 1 to 4 would change what goes on the wire, the rest are about what the spec has to say around it.
1. **Nothing bounds how long deliveries continue after access is revoked.** SEP-3415 does tie a subscription to the principal's access: "A server ends a subscription when the principal's access is revoked", and at delivery time "The server SHOULD periodically re-verify permissions. If the user's access is revoked ... the server terminates the subscription with the signal for its mode." The gap is narrower: the re-check is a SHOULD with no interval, so a server may keep delivering for as long as it likes after a revocation. Allenwrench tightens that SHOULD into a MUST with a bound: the grant check before every delivery, `terminated` on revocation, and the AS's grant-change feed (§7.3) so a site learns of a revocation it did not see. Because the grant bounds the subscription, this profile asks the site for no expiry (§11.1), which is SEP-3415's own choice for a subscription that must outlive its recommended finite grants ("from a few minutes up to about a day"): an agent acting for a person may be offline for days, and needs a live token to refresh. What ends a subscription its agent left behind is then the grant: its events lapse after 30 days without the agent (§11.1). A bound on the re-check (or a check before each delivery) in the extension would remove the first; the second is ours.
2. **Nothing lets the endpoint end a subscription.** SEP-3415 makes `410` non-retryable for that delivery "without affecting the subscription itself", and `events/unsubscribe` "MUST be called with an authenticated principal". On sustained failure the server MAY suspend delivery (`deliveryStatus.active: false`), and "the server MAY drop [a no-expiry subscription] after sustained delivery failure" over a server-defined window, attempting a `terminated`. This profile follows the SEP for one `410`: the agent unsubscribes with a token from its key-bound refresh token (§3.4), and a site MUST end a subscription whose receiver has answered only `410` for 24 hours (§11.1), which turns that MAY into a MUST with a bound. A response code, or a signed control reply, that ends a subscription from the endpoint side would be cleaner.
3. **No heartbeat for webhook delivery.** The heartbeat is push-only ("The server MUST send periodic keepalive messages on the push stream"). For webhooks, a refresh MAY return an optional `deliveryStatus` (`active`, `lastDeliveryAt`, `lastError`, `throttled`), and a `gap` envelope reports events skipped between refreshes. Neither tells a quiet subscription from one whose server stopped emitting: `deliveryStatus` is optional and reports only past deliveries, and a server that loses its subscriptions (allowed for finite TTLs kept in memory) sends no `gap`; `events/subscribe` re-creates them, and nothing in the result says the subscription was not found. For the grant-change feed that matters, because a site relies on it to keep answers longer (§7.3); this profile refreshes once a minute and reads a second endpoint challenge as a lost subscription. A periodic signed heartbeat, or a refresh result that says whether the subscription was found, would replace both.
4. **No per-event expiry.** Retries follow the server's schedule (a SHOULD: servers cap attempts and window, "for example 3 to 5 attempts spread over no more than 10 to 15 minutes"), not the event's own `expires`, so a site may deliver an offer after its hold has ended. Our `expires` is in `data`, and agents ignore late events; an expiry on the occurrence would let the server stop.
5. **No subscription per person, or per grant.** The key is `(principal, delivery.url, name, arguments)`, one event type per subscription, so a grant with three types is three subscriptions, three refreshes and three terminations, and nothing names "every subscription of this grant". With the grant as principal that is workable, but a grant-scoped set (or several names per subscription) would match how people consent.
6. **Signatures are symmetric by default.** HMAC with the client's secret authenticates the site to the agent, but doesn't let the agent prove to anyone else what the site sent. The optional `v1a` (ed25519) server signature publishes its keys in the Server Card's `remotes[].extensionsInfo` member: ext-server-card#55, which adds it, was merged on 2026-11-19, but Server Cards are still an experimental extension (SEP-2127 is under review). We don't need it to prove who accepted an offer (the site records that from the call), but an operator that wants proof of origin does.
7. **Delivery needs no session, but subscribing does.** Webhooks reach an agent with no live MCP session, but `events/subscribe`, refresh and `events/unsubscribe` need an authenticated principal, so an agent needs a live token at those times. That is why §3.4 requires a key-bound refresh token for any grant with `events`; with no expiry (§11.1), only subscribing and unsubscribing need one (SEP-3415 still says clients SHOULD refresh "occasionally", to read `deliveryStatus` and resume a suspended delivery, and that needs a token too), and a token refresh at least every 30 days keeps the grant's events. Poll and push need the agent online, so this profile doesn't use them.
8. **Endpoint challenges may be rate-limited per destination host.** The verification POST "SHOULD be rate-limited per destination host". An operator that hosts every receiver on one host could hit such a limit as people consent; this profile puts each receiver on its own host name. SEP-3415 also lets a receiver origin publish `/.well-known/mcp-webhook-receiver.json`, which verifies covered URLs without a challenge POST. An operator that publishes one needs no challenge per receiver; this profile's SHOULD of one host name per receiver is for operators that don't.
9. **Emit-only types lose events during an outage, possibly without a signal.** They "are at-most-once across server restarts", and with no replay `cursor` is `null` and `truncated` "SHOULD be `false`", so the agent may get no `gap` at all. For offers that is acceptable (they lapse); an agent that gets a `gap`, or has been unreachable, SHOULD read the current state (for example `bookings://{id}`) instead of assuming nothing happened.
10. **Which principal, for an agent acting for many people, is left to the server.** `principal` is "the server's canonical identifier for the authenticated subject, such as an OAuth `sub`, an API key ID or a service-account name", and authorization "uses the same MCP principal as tools". For a token that one agent holds for one person, that could be the person, the agent or the grant. This profile picks one: the grant.

## 12. Relation to agents.txt

[agents.txt](https://github.com/kaylacar/agents-txt) (v1.0; `draft-car-agents-txt-wellknown-00`) is a robots.txt-style list, at `/.well-known/agents.txt` and `/.well-known/agents.json`, of what agents can do on a site: `Capability` blocks (`Endpoint`, `Protocol`, `Method`, `Auth`, `Scopes`, `Rate-Limit`, `Param`, `OpenAPI`) and `Agent:` blocks keyed on the User-Agent. Its identity is self-declared and its limits are advisory. The two files can live side by side; this section says how, so a site describes each action once.

### 12.1 Pointers both ways
- **From agents.txt to this file.** A top-level line `Agent-Policy: https://example-air.com/.well-known/agent-policy.json`. agents.txt keeps unknown top-level lines as metadata, so in `agents.json` it is `"metadata": { "Agent-Policy": "…" }`, which is what a stock parser makes of the line. Every capability that is an action here SHOULD also carry `Auth-Docs` with the same URL, so an agent that reads only the capability still finds this file.
- **From this file to agents.txt.** `connect.agents_txt` (§1).
- An agent follows the pointer only to the same origin as the agents.txt that names it (agents.txt section 8.5: a file speaks only for its own domain), and then discovers as in §2. From then on this file is what counts.

### 12.2 Mapping
A site SHOULD generate agents.txt from this file and its MCP `tools/list`, not write it by hand. One `Capability` per action:

| agents.txt | here | rule |
|---|---|---|
| `Capability` (id) | the action name | `_` is written `-` (agents.txt ids are lowercase letters, digits and hyphens): `book_flight` is `book-flight` |
| `Endpoint` | `connect.mcp` | the MCP endpoint, the same for every action |
| `Protocol` | | `MCP` |
| `Method` | | `POST` (MCP streamable HTTP) |
| `Param` | the tool's `inputSchema` in `tools/list` | one per property, location `body`, `required` as in the schema |
| `OpenAPI` | | not used for MCP actions; if present it MUST describe the same arguments |
| `Auth`, `Auth-Endpoint` | `principal` (§4.1), the authorization servers (§2) | `oauth2` with the first listed AS's token endpoint for `principal: required`; otherwise none. agents.txt has no value for a signed request (§3.2), so `Auth` never says it: the `Agent-Policy-Signature` line does (below) |
| `Scopes` | `authorization_details.actions` (§3.3) | not used: the person's token lists actions, not scopes |
| `Rate-Limit` under `Agent: *` | `defaults.rate.anonymous` | `30/min` is written `30/minute`. An agent known only by its User-Agent is, at best, a signed agent with no person; `with_principal`, `unsigned` and `new_directories` have no agents.txt counterpart |
| `Description` | the tool's `description` | |

`Agent:` blocks, `Allow` and `Disallow` have no counterpart: a site MUST NOT relax any rule of this file because of a User-Agent.

**Capability ids.** Action names SHOULD use only lowercase letters, digits and `_`, and two actions MUST NOT map to the same capability id (`a_b` and `a-b`). A site whose actions collide, or that has an action with no valid id, can't generate agents.txt from this file and MUST NOT publish one by hand that names only one of them.

**Rates.** Every agents.txt `Rate-Limit`, on a capability or under `Agent: *`, is read as a limit on **anonymous** agents (signed, no person) for that capability: a User-Agent can't identify a key or a person, so agents.txt can't say anything about `with_principal`. A capability `Rate-Limit` is therefore a per-action anonymous rate, which this file has no field for; it is honoured under §12.3 and is otherwise lost.

**Signed requests.** agents.txt's `Auth` types (`none`, `api-key`, `bearer-token`, `oauth2`, `hmac`) have no value for an HTTP message signature, and a capability that needs only a signature would show the default `none`. So a site says it with a top-level line, which a stock parser keeps as metadata exactly as it keeps `Agent-Policy:` (§12.1), so it breaks no parser:

```
Agent-Policy-Signature: web-bot-auth; required=all
```
`required=all` means every capability's requests need one Web Bot Auth signature (§3.2): the site's `defaults.unsigned` is `deny`. `required=auth` means only the capabilities that have an `Auth` line (those that carry a person's token): `defaults.unsigned` is `read-only`. An agent that knows this spec reads the line and signs as §3.2 says. The line does nothing for a stock agents.txt agent, which ignores it exactly as it ignores `Auth-Docs`: that agent sends an unsigned request, gets `invalid_signature`, and finds in the body `policy`, the policy file's URL (§6). Only an agents.txt `Auth` value for HTTP message signatures would tell a stock agent to sign ([OPEN-QUESTIONS.md](OPEN-QUESTIONS.md) Q12); if one is added, the generator writes it too, and the line stays for older parsers.

### 12.3 When they disagree
This file wins: it is the one the gateway enforces. An agent uses its endpoint, protocol, arguments and rules whatever agents.txt says; a capability that names no action here is not callable (`unknown_action`); an action agents.txt leaves out is governed by this file alone. **Rate limits are the exception: the stricter applies.** An agent keeps to the lower of an agents.txt `Rate-Limit` (on the capability or under `Agent: *`) and the matching rate here, and a site SHOULD enforce the lower one too, or fix the file.

### 12.4 What agents.txt leaves to this spec
Signed identity (§3.1, §3.2; agents.txt's User-Agent is self-declared); the person behind the agent and binding their token to the agent's key (§3.3, §3.4); enforced rate limits and spending limits (§4.2, §4.3); confirmation by the person (§5); refusals with reasons (§6); revocation and current permissions (§7); member tiers (§10); and events and offers (§11), which ride on MCP.

## Still open
The design questions this version leaves open, each with the problem, why it is open and the option we lean towards, are in [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md) (Q1 to Q19). The spec is frozen for review: a change to it starts as an issue.
