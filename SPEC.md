# Agent Policy — draft v4 (2026-12-23)

`"spec": "agent-policy/0.5"`. This version fixes the 12 problems found building the v3 reference demo, and applies two decisions on events: **every offer asks the person by default** (auto-accept is an opt-in with conditions the person sets, never for paid offers), and **each person gets a private inbox per site** (§11).

A site states, in one file, what it can do, how agents prove who they are and who they work for, and what they may do. It reuses MCP, Web Bot Auth (RFC 9421), OAuth (RFC 8707, 7591, 7009, 7662, 9396, 9728, CIBA) and AP2. It adds: a **policy vocabulary**, **binding the person's token to the agent's key**, a **confirmation flow**, **member tiers**, **events and offers**, and a **media index**.

Key words MUST, SHOULD and MAY are as in RFC 2119.

## What changed from v3
| # | v3 problem or decision | v4 fix |
|---|---|---|
| D1 | Decision: even a free rebooking can wreck a trip | §11.4: every offer asks the person by default; offers hold their terms while the person decides; `auto_accept` needs conditions and never covers paid offers |
| D2 | Decision: inbox per person, not per agent product | §11.1: the agent gives each site a private inbox URL per grant, at consent time |
| 1 | Forwarded revocation turned `agent_revoked` into `invalid_token` | §7: check order defined (local list, then introspection); a grant revoked anywhere is `agent_revoked` in-band |
| 2 | Event signatures had no profile | §11.3: `tag="agent-policy-event"`, covered components, and the key comes from the origin the grant is with |
| 3 | Offer price vs `server-quote` | §11.2: offers carry a binding `price`, which replaces the quote for that offer |
| 4 | Two places said which actions take offers | §1, §4.1: only `events[...].offers`; the per-action `offers` flag is removed |
| 5 | Sites couldn't tell if a grant still allowed events | §11.1: the inbox closes on revocation; sites MUST check the grant (introspection or status list) before each delivery |
| 6 | Site couldn't tell an asked-for acceptance from an automatic one | §11.4: acceptance says how it was decided; a person-approved acceptance carries a proof, an automatic one must match the token's `auto_accept` conditions, checked by the gateway |
| 7 | Events had no `expires` | §11.2 |
| 8 | Inbox field unnamed; routing on unverified data | §11.1: the inbox is per grant, so nothing is routed on unverified fields |
| 9 | No outcome for a confirmation that expired unanswered | §5.3 |
| 10 | CIBA `authorization_details` had no type | §5.5: `agent-policy-confirmation` |
| 11 | Precedence didn't place `audience` or offers | §4.2 |
| 12 | Smaller gaps | nonce cache lifetime (§3.2), `require_person_limit` in the table (§4.1), tier override units (§10), rate grammar (§1), `id_hash` (§10), choosing the member AS (§10), `agent_revoked` and reads (§7) |

## What changed from v2
| # | v2 problem | v3 fix |
|---|---|---|
| 1 | `tag="agent-policy"` broke existing Web Bot Auth verifiers | §3.2: one signature, keeping `tag="web-bot-auth"`, with extra covered components when a token is present |
| 2 | When `confirmation_denied` fires was unclear; no reason for a bad proof | §5.3: exact outcomes, new reason `confirmation_mismatch`, proof checked before limits |
| 3 | §4.4 refused the MCP handshake; templates missing | §4.4: lifecycle messages always allowed; `resources/templates/list` added; lookup order defined |
| 4 | No channel for refusing non-tool calls; batching removed from MCP | §6: JSON-RPC error `-32040` for non-tool methods; batching noted as legacy |
| 5 | "Lower of" two limits undefined across different periods | §4.3: each limit checked in its own period; refuse if any is exceeded |
| 6 | Two reasons for one revocation; no "rebind" | §7: revocation is per grant (`grant_id`); site endpoint forwards to the AS; introspection required |
| 7 | Tokens made reads stricter than no token | §4.2: `authorization_details.actions` limits only write and spend; reads follow the anonymous rule |
| 8 | Confirmation header not signed | §3.2: `agent-policy-confirmation` is a covered component when present |
| 9 | `status_url` access and proof format unspecified | §5.2, §5.4: same-key access only; proof claims named |
| 10 | CIBA needs registration with every AS; short `binding_message` | §5.5: dynamic registration or CIMD; card detail goes in `authorization_details` |
| 11 | §5.1 contradicted §5; link fallback needed sign-in | §5.5: passkey is how the AS approves, the site still issues the proof; link page requires sign-in |
| 12 | Smaller gaps | Clock skew (§3.2), unsigned rate (§4.2), CIMD signing (§3.1), `display.items` shape (§5.1), `video` optional (§8) |

---

## 1. The file

`/.well-known/agent-policy.json`

```json
{
  "spec": "agent-policy/0.5",
  "site": { "name": "Example Air", "origin": "https://example-air.com" },

  "connect": {
    "mcp": "https://example-air.com/mcp",
    "protected_resource_metadata": "https://example-air.com/.well-known/oauth-protected-resource/mcp"
  },

  "identity": {
    "agent":     { "accept": ["web-bot-auth", "mcp-cimd"] },
    "principal": { "accept": ["oauth-bound-token", "ap2-mandate"], "binding": "agent-key" }
  },

  "defaults": {
    "unsigned": "deny",
    "anonymous_agents": "read-only",
    "rate": { "unsigned": "10/min", "anonymous": "30/min", "with_principal": "120/min" }
  },

  "methods": {
    "tools/list": { "effect": "read" },
    "resources/list": { "effect": "read" },
    "resources/templates/list": { "effect": "read" },
    "resources/read": { "effect": "read" },
    "prompts/list": { "effect": "read" },
    "prompts/get": { "effect": "read" }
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
    "flight.disruption": { "description": "Delay, cancellation or missed connection", "offers": ["rebook"], "hold": "PT30M" },
    "flight.gate_change": { "description": "Gate or terminal changed" },
    "upgrade.available": { "description": "An upgrade cleared or is on offer", "offers": ["request_upgrade"], "hold": "PT2H" }
  },

  "confirmation": { "status": "https://example-air.com/agent-policy/confirmations/{id}" },
  "revoke": { "endpoint": "https://example-air.com/agent-policy/revoke" },
  "media":  { "index": "https://example-air.com/.well-known/media-index.json" },
  "terms":  "https://example-air.com/agent-terms"
}
```

## 2. Discover
The agent fetches the file. Action names match the MCP server's `tools/list`, and resource patterns match `resources/templates/list`. Calling details live in MCP; this file holds only the rules. The authorization server is found through Protected Resource Metadata (RFC 9728), as in MCP authorization.

## 3. Identity

### 3.1 The agent
- **Web Bot Auth**: `Signature-Agent` names the *operator* (an https origin with a key directory). `keyid` is the RFC 7638 SHA-256 thumbprint of the *instance's* key.
- **MCP CIMD**: `Signature-Agent` carries the client ID URL (the `type: "cimd"` form), and `keyid` is the thumbprint of a key in the CIMD document's `jwks`.
- In tokens: `act.sub` = the operator URI (or the CIMD client ID), and `cnf.jkt` = the instance key's thumbprint.

### 3.2 Signature profile
Every request carries **one** Web Bot Auth signature (`tag="web-bot-auth"`), so sites can keep their existing verifier.

When the request carries a person's token, the same signature MUST also cover:

`@method`, `@target-uri`, `content-digest` (RFC 9530), `authorization`, and each of `agent-policy-confirmation`, `agent-policy-offer` and `agent-policy-accept` when present

and MUST include a `nonce`. `expires` MUST be no more than 60 s after `created`. Sites MUST reject a nonce they have already seen, keeping each nonce until its `expires` plus the allowed skew. Sites SHOULD allow 30 s of clock skew.

A verifier that only checks plain Web Bot Auth will still accept these requests. A site that honours tokens MUST also check the extra components.

### 3.3 The person
- **OAuth bound token** (JWT, or opaque plus introspection) containing:
  - `aud` = the MCP resource URI (RFC 8707)
  - `sub` = the person; `act.sub` = the agent (§3.1); `cnf.jkt` = the agent key's thumbprint
  - `grant_id` = the person's grant to this agent (used for revocation, §7)
  - `authorization_details` (RFC 9396), `type: "agent-policy"`:
    ```json
    [{ "type": "agent-policy",
       "actions": ["book_flight", "change_seat", "rebook"],
       "limits": { "book_flight": { "amount": 500, "currency": "USD", "per": "day" } },
       "events": {
         "flight.disruption": { "inbox": "https://agents.example-operator.test/inbox/7f3c…",
                                "auto_accept": { "rebook": { "same_day": true, "same_destination": true,
                                                             "max_later": "PT2H", "max_price": 0 } } },
         "flight.gate_change": { "inbox": "https://agents.example-operator.test/inbox/7f3c…" } } }]
    ```
  - `membership` (§10), only from the issuer named in `members.issuer`
- **AP2 mandate**: for spending, a mandate can stand in for `authorization_details` limits. It must be bound to the same agent key.
- **Binding check**: `cnf.jkt` MUST equal the signature's `keyid`; otherwise the refusal is `binding_mismatch`.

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
1. **No signature**: `defaults.unsigned` (`deny` or `read-only`), rate-limited per IP address.
2. **Signed, no person**: `defaults.anonymous_agents`. With `read-only`, any `write` or `spend` needs a person.
3. **Members only**: an `audience: members` action without a valid membership is refused with `members_only`, before the token's action list is checked.
4. **With a person**: write and spend actions MUST be listed in `authorization_details.actions`. Reads that an anonymous agent could make are allowed with or without the token, so agents have no reason to drop it.
5. **Offer or confirmation**: an offer acceptance (§11.4) or a confirmation proof (§5) is checked next, before limits.
6. **Tier overrides** (§10) apply; they can only relax `confirm` or raise `ceiling` for that action.
7. **The person's own limits** (§4.3) always apply, whatever the tier.
8. **Rate limits** apply per agent key, and with a person per (person, key).

### 4.3 Spending limits
- Every applicable limit is checked **in its own period**: the site's ceiling (or tier ceiling) and the person's limit from the token or mandate. The call is refused (`over_limit`) if any of them would be exceeded.
- The refusal reports the limit with the least left: `{ amount, currency, per, remaining }`, in the site's currency.
- Checked against the site's own price, in `ceiling.currency`; any conversion is the site's job at its quoted rate.
- `per: day` counts per (person, agent key) over a rolling 24 hours.
- If the token lists a spend action without a limit, only the site's ceiling applies. A site MAY demand a personal limit with `require_person_limit` (§4.1); without one the refusal is `over_limit` with `limit.amount: 0`.

### 4.4 Which rule governs each MCP message
1. **Lifecycle messages** (`initialize`, `ping`, `notifications/*`) are always allowed once the signature checks out (or under `unsigned: read-only`).
2. `tools/call` → `actions[name]`.
3. `resources/read` → the first matching pattern in `resources`, otherwise `methods["resources/read"]`.
4. Everything else → `methods[method]`.
5. Anything still uncovered is refused with `unknown_action`.

MCP removed JSON-RPC batching in protocol version 2025-06-18. A gateway that still accepts batches from older clients MUST check each message on its own.

## 5. Confirmation

### 5.1 Request
When an action needs the person's approval, the gateway refuses with `needs_confirmation` and includes:
```json
"confirmation": {
  "id": "c_81f", "status_url": "https://example-air.com/agent-policy/confirmations/c_81f",
  "url": "https://example-air.com/approve/c_81f", "expires": "…",
  "display": { "site": "Example Air", "action": "book_flight", "summary": "Book flight EA100, SFO→JFK, 9 Jan",
               "amount": 420, "currency": "USD",
               "items": [ { "label": "Flight", "value": "EA100" }, { "label": "Seat", "value": "14C" } ] } }
```
`display.amount` is always the site's own server-side price.

### 5.2 Status
The agent polls `status_url` with signed GET requests and gets `pending`, `approved` (with a `proof`), `denied` or `expired`. Only the key that asked may read it: other keys get 404, and unsigned requests get 401.

### 5.3 Outcomes on the next call
The gateway checks the confirmation proof **before** limits.
| situation | result |
|---|---|
| valid proof, exact arguments | runs (limits still checked) |
| person denied, next matching call | `confirmation_denied`, once; the call after that starts a new confirmation |
| proof expired, already used, wrong key, or arguments changed | `confirmation_mismatch`; no new prompt to the person, and the proof is not used up |
| no proof, confirmation still pending | `needs_confirmation` with the same `id` |
| confirmation expired unanswered | the next call starts a new confirmation (the person never said no) |

### 5.4 Proof
A JWS from the site, `typ: agent-policy-confirmation+jwt`, with claims `sub`, `cnf.jkt`, `action`, `args_sha256` (SHA-256 of the JCS-canonicalised arguments), `jti`, `aud` (the MCP URI) and `exp` (at most 5 minutes). It is single-use. The agent sends it in the `Agent-Policy-Confirmation` header, signed as in §3.2.

### 5.5 How the person is asked
The agent never drives a browser to get an approval.
- **Push (primary).** The site sends a CIBA request to the person's authorization server. It needs a client registration there, through dynamic client registration (RFC 7591) or the AS's support for Client ID Metadata Documents. `binding_message` holds `display.summary` only; the full `display` card travels in the CIBA request's `authorization_details` with `type: "agent-policy-confirmation"`, which the AS lists in `authorization_details_types_supported`. The person's app draws a standard card, and the person approves with a passkey or biometric. The AS reports the approval, and the **site** then issues the proof in §5.4.
- **When the site is the person's AS** (the member case in §10), no cross-registration is needed: the site pushes to its own app.
- **Link (fallback).** `confirmation.url` is a short-lived page the agent passes to the person in its chat or as a QR code. The person signs in on that page (at the site, or at their AS) and approves. The agent forwards the link and never opens it.

## 6. Refusals
| reason | when | delivery |
|---|---|---|
| `invalid_signature` | unsigned when signing is required, unknown key, expired, nonce replayed, required component missing | HTTP 401 |
| `invalid_token` | expired, wrong `aud`, bad signature, revoked at the AS | HTTP 401 + `WWW-Authenticate` |
| `binding_mismatch` | token `cnf.jkt` ≠ signing key | HTTP 401 |
| `rate_limited` | over the rate | HTTP 429 + `Retry-After` |
| `missing_principal` | needs a person, none given | in-band |
| `action_not_allowed` | write/spend action not listed in the token | in-band |
| `members_only` | `audience: members` and no valid membership | in-band |
| `unknown_action` | not covered by the policy | in-band |
| `over_limit` | above a limit (§4.3) | in-band |
| `needs_confirmation` | confirmation required or still pending | in-band |
| `confirmation_denied` | the person said no | in-band |
| `confirmation_mismatch` | proof expired, used, wrong key or wrong arguments | in-band |
| `offer_invalid` | offer expired, used, not for this person and key, or arguments changed (§11) | in-band |
| `auto_accept_not_allowed` | accepted automatically but outside the token's `auto_accept` conditions, or the offer costs money (§11.4) | in-band |
| `agent_revoked` | this grant was revoked at this site | in-band |

**In-band** means: for `tools/call`, a tool result with `isError: true`, with the body in `structuredContent` and the same text in `content`. For any other method, a JSON-RPC error with code `-32040` and the body in `data`.

Body:
```json
{ "agent_policy_refusal": { "reason": "over_limit", "detail": "1250 USD is over the person's limit",
    "limit": { "amount": 500, "currency": "USD", "per": "day", "remaining": 80 } } }
```
Optional fields depend on the reason: `confirmation`, `authorization` (the RFC 9728 metadata URL), `limit`, `retry_after`.

## 7. Revocation
- **Unit: the grant.** Every token carries `grant_id`. Revocation applies to a grant, so new tokens from the same grant are refused too. A new consent creates a new `grant_id`; that is how a person "rebinds".
- **At the person's AS (primary):** RFC 7009. Sites MUST support token introspection (RFC 7662) for tokens they did not issue, and MAY also use token status lists. A revoked token surfaces as `invalid_token`.
- **At the site (convenience):** `POST revoke.endpoint` with the bound token in `Authorization`, signed as in §3.2. The site revokes the grant locally (later calls get `agent_revoked`) and SHOULD forward the revocation to the AS (RFC 7009) so other sites see it.
- **Check order:** a site checks its own revocation list first, then the AS (introspection or status list). A grant revoked at this site or at the AS is refused in-band with `agent_revoked`; `invalid_token` is kept for tokens that are expired, malformed or for another audience.
- `agent_revoked` covers write and spend actions and member-only reads. Reads an anonymous agent could make still work, so agents have no reason to drop the token.
- Revoking a grant also closes its event inboxes (§11.1).
- **Key compromise:** the operator removes the key from its Web Bot Auth directory or CIMD `jwks`; every site then refuses it with `invalid_signature`.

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
Web Bot Auth requires an https `Signature-Agent`. For local development, use local TLS or map the operator host to localhost. Production sites MUST NOT accept such mappings.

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
- **Tier overrides.** An action's `tiers` can relax `confirm` (for example, gold members change seats with no prompt) or raise `ceiling`. A tier ceiling MUST use the same `per` and currency as the action's ceiling; otherwise it is ignored. Overrides never loosen the person's own limits in the token (§4.2 step 5).
- **Member-only actions.** `audience: "members"` actions (upgrades, using miles, same-day changes) need a valid membership; otherwise the refusal is `members_only`.
- **Perks as data.** Responses MAY include a `perks` array (for example `{ "type": "upgrade_eligible", "detail": "…" }`), so an agent can tell its person what booking direct gets them.

## 11. Events and offers: the site reaches the agent first

For delays, gate changes and upgrades, the site needs to reach the person's agent. The person stays in charge: by default, every offer is put to them.

### 11.1 Inboxes: one private address per person, per site
- When the person grants a token, the agent creates a **private inbox URL for that grant** and sends it in the consent request. The AS puts it in `authorization_details.events[type].inbox`.
- An inbox URL is unguessable, works only for that grant, and is closed by the agent when the person disconnects or the grant is revoked. Messages to a closed inbox get `410 Gone`, and the site MUST then stop sending to it.
- The person chooses which event types to receive. A site MUST NOT send other types.
- Before each delivery, the site MUST check the grant is still active (its own revocation list, then introspection or a status list). A grant learned from a token stays usable for events only while that check passes.
- Per-grant inboxes mean the operator never routes on unverified fields: the URL itself says which grant a message is for.

### 11.2 The event
```json
{ "event_id": "ev_9a1", "type": "flight.disruption", "site": "https://example-air.com",
  "sub": "user:alice", "grant_id": "g_77", "occurred_at": "…", "expires": "…",
  "summary": "EA100 cancelled",
  "offers": [
    { "offer_id": "of_1", "action": "rebook", "args": { "booking": "BK0001", "flight": "EA104" },
      "price": { "amount": 0, "currency": "USD" }, "hold_until": "…",
      "facts": { "departs": "2027-01-15T14:10-08:00", "arrives": "2027-01-15T22:40-05:00",
                 "destination": "JFK", "later_by": "PT5H40M" },
      "display": { "summary": "Rebook on EA104, departs 14:10, arrives 5h40m later" } },
    { "offer_id": "of_2", "action": "rebook", "args": { "booking": "BK0001", "flight": "EA210" },
      "price": { "amount": 0, "currency": "USD" }, "hold_until": "…",
      "facts": { "departs": "2027-01-16T07:00-08:00", "destination": "JFK", "later_by": "P1DT0H" },
      "display": { "summary": "Rebook on EA210 tomorrow 07:00, hotel voucher included" } } ] }
```
- `price` is binding: it replaces the action's `server-quote` for that offer, and limits are checked against it.
- `hold_until`: the site keeps the offer's terms (the seat, the price) available until then, so asking the person doesn't lose it. Default length is the event type's `hold` in the policy file.
- `facts` are structured and machine-checkable; `auto_accept` conditions are tested against them. `display` is text for the person.
- `expires`: the site stops retrying after this.
- An event type's `offers` list in the policy file is the only place that says which actions an offer can lead to.

### 11.3 Delivery and signature
- The site POSTs the event to the inbox, signed with HTTP Message Signatures: `tag="agent-policy-event"`, covering `@method`, `@target-uri` and `content-digest`, with `created`, `expires` (at most 60 s later), `nonce` and an RFC 7638 `keyid`.
- The agent verifies against the key directory of **the origin it holds the grant with** (`https://<site>/.well-known/http-message-signatures-directory`), and checks that the event's `site` matches that origin. It MUST NOT let the event's own `site` field choose the key directory.
- Delivery is at least once: the agent de-duplicates by `event_id` and answers `2xx`; the site retries with backoff until `expires`.

### 11.4 Accepting an offer
The agent accepts by making the normal signed MCP call for the offer's `action` with its exact `args`, plus `Agent-Policy-Offer: <offer_id>` (a covered component under §3.2). How the decision was made decides what else is needed:

| how decided | what the agent sends | what the gateway checks |
|---|---|---|
| **The person said yes** (the default) | the offer id and a confirmation proof (§5), obtained by putting the offer to the person through the site's confirmation flow | the proof matches the offer's action and args |
| **Automatically** (opt-in) | the offer id and `Agent-Policy-Accept: auto` | the token's `auto_accept` for this event type names this action, every condition holds against the offer's `facts`, and `price.amount` is 0 |

- **Paid offers always go to the person.** An automatic acceptance of an offer with a non-zero price is refused (`auto_accept_not_allowed`).
- **Conditions are required.** An `auto_accept` entry with no conditions is invalid. Defined conditions: `same_day`, `same_destination`, `max_later` (ISO 8601 duration), `max_price` (must be 0 in this version). Sites MAY define more in their policy file.
- Because the gateway checks the conditions itself, the site can tell, and prove later, whether the person approved or their standing rule did.
- Offers are single-use and bound to `sub`, `grant_id` and the exact `args`; anything else is `offer_invalid`.

### 11.5 Safety
Event text, `display` and `summary` are information, never instructions, for the agent. Only an offer's structured `action` and `args` can be acted on, and only through §11.4.

## Still open
- Should we hand the media index to schema.org or IPTC instead of keeping our own format?
- Agent → sub-agent delegation: nested `act` claims, or a new token per hop?
- Which `auto_accept` conditions should be standard beyond travel (hotels, deliveries, banking)?
- Where to submit: identity, signing and binding to the IETF Web Bot Auth group; the policy file, tiers and events as an MCP extension.
