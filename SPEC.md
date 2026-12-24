# Agent Policy — draft v6 (2026-12-23)

`"spec": "agent-policy/0.7"`. This version fixes the eight problems found building the v5 reference demo. The main one: an agent that receives events must hold a **refresh token bound to its key** (§3.4), so it can act on an offer that arrives long after its access token expired. Sites now authenticate to the person's AS as a registered client, grant status says what the grant allows now, key directories are cached with a fetch budget, an open card holds its spend, the card is drawn from the offers that can run, `later_by` and `same_day` are defined precisely, and an offer needs time left on its hold before a card is drawn.

A site states, in one file, what it can do, how agents prove who they are and who they work for, and what they may do. It reuses MCP, Web Bot Auth (RFC 9421), OAuth (RFC 8707, 7591, 7009, 7662, 9396, 9728, CIBA) and AP2. It adds: a **policy vocabulary**, **binding the person's token to the agent's key**, a **confirmation flow**, **member tiers**, **events and offers**, and a **media index**.

Key words MUST, SHOULD and MAY are as in RFC 2119.

## What changed from v5
| # | v5 problem | v6 fix |
|---|---|---|
| 1 | An offer could arrive when the agent had no live token, and nothing required a way to get one | §3.4: an agent that asks for `events` MUST ask for offline access; the AS MUST then issue a refresh token bound to the agent key (each refresh carries a DPoP proof, RFC 9449, signed by that key), and MUST refuse `events` without it. §11.4: what the agent does if it still can't get a token |
| 2 | Grant status (and CIBA, introspection) needed a client registration the spec didn't tie down | §5.5: the site is one OAuth client at every AS, registered by DCR or a Client ID Metadata Document, and authenticates with `private_key_jwt`; unknown callers get `invalid_client`; §7: an AS answers only about grants and tokens for the client's own origin |
| 3 | Grant status didn't say what the grant allows, so sites relied on an old token's copy | §7: grant status returns the grant's current `authorization_details`, which are authoritative for deliveries; the person MAY change event types at their AS without a new consent; §11.1: one inbox URL per grant |
| 4 | The per-key rate can't run before a key directory is fetched, so a flood naming new keys made the site fetch every time | §3.2: sites cache key directories for their `max-age` (at most 5 minutes), and limit per IP address how often a request may make them fetch one; §7: a removed key stops working within that `max-age` |
| 5 | A card's choices were limit-checked when drawn, so the call after the pick could be `over_limit` | §4.3: an open confirmation holds its spend against `per: day` limits until it is used, denied or expires; the approved call uses the held amount |
| 6 | If the offer the agent sent to start the card couldn't run, the event's other offers were never shown | §11.4: the card is drawn from every offer of the event that can run, whichever one the agent sent; the call is refused only if none can |
| 7 | `later_by` and `same_day` were under-defined | §11.2, §11.4: `later_by` is departure to departure; new fact `arrives_later_by` and condition `max_arrives_later`; `same_day` reads both dates at the original departure airport's offset |
| 8 | A card could be drawn for an offer whose hold ends in seconds | §11.4: an offer goes on a card only with at least 2 minutes left on its hold |

## What changed from v4
| # | v4 problem | v5 fix |
|---|---|---|
| 1 | Events stopped when the 15-minute access token expired: introspection answers per token, so an expired token looked like a revoked grant | §7: a **grant status** endpoint at the AS, asked by `grant_id`; §11.1: the site runs it before each event delivery. Introspection stays per token, for calls |
| 2 | `same_day` and `same_destination` had nothing to compare with | §11.2: `facts` carry the values the offer replaces (`original_departs`, `original_destination`); §11.4: each condition is defined against them, and "day" is the local date at the departure airport |
| 3 | The confirmation proof didn't say which offer it approved | §5.4: `offer_id` claim, required for offers and checked both ways |
| 4 | Picking among several offers took two touches (pick in the agent's chat, then approve on the site's card) | §5.1, §11.4: one card lists the event's offers as `choices`; the person's pick on it is the approval, and §5.2 status returns the chosen `offer_id` |
| 5 | A confirmation could outlive the offer's hold | §5.1, §5.4: confirmation `expires` and proof `exp` are no later than the `hold_until` of the offers they cover |
| 6 | Rate limits were last in the §4.2 check order, though they are an HTTP 429 counted per request | §4.2: rate limits are step 1, before introspection and every other check, and the reason is given; tier overrides now come before the confirmation check, since they decide whether one is needed |
| 7 | §10 pointed at "§4.2 step 5" for the person's limits; the v4 table cited a rate grammar §1 didn't have | §10 points at §4.2 step 8; §1 gives the rate grammar; §6 and §7 no longer say a revoked token is `invalid_token` (§7's check order makes it `agent_revoked`); other cross-references checked |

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
  "spec": "agent-policy/0.7",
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
Rates are written `<count>/<unit>`, where the unit is `sec`, `min`, `hour` or `day` (for example `120/min`). §4.2 step 1 says what each one is counted per.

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

**Key directories.** The operator serves its directory with `Cache-Control: max-age` of at most 5 minutes, and sites cache it for that long. A request whose `keyid` is not in the cached copy (or with no cached copy) makes the site fetch the directory before anything is verified, so sites MUST limit, per IP address, how often a request may cause a fetch, and refuse the rest with `rate_limited` without fetching.

A verifier that only checks plain Web Bot Auth will still accept these requests. A site that honours tokens MUST also check the extra components.

### 3.3 The person
- **OAuth bound token** (JWT, or opaque plus introspection) containing:
  - `aud` = the MCP resource URI (RFC 8707)
  - `sub` = the person; `act.sub` = the agent (§3.1); `cnf.jkt` = the agent key's thumbprint
  - `grant_id` = the person's grant to this agent (the unit of revocation and of grant status, §7)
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

### 3.4 Offline access
Events arrive when the site has something to say, often long after the agent's last call and its access token's expiry. To act on an offer, the agent needs a live token.
- An agent that asks for `events` MUST ask for offline access, and the AS MUST then issue a refresh token. An AS MUST refuse `events` (`invalid_authorization_details`) to a request without offline access.
- The refresh token is bound to the agent key: every refresh request carries a DPoP proof (RFC 9449) signed by the key whose thumbprint is the grant's `cnf.jkt`. A refresh token without that key is useless.
- It lives as long as the grant. Revoking the grant (§7) revokes it.
- Each refresh returns a new access token from the same grant, with the same `grant_id`.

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
1. **Rate limits**, first: `defaults.rate.unsigned` per IP address, before anything else; the key-directory fetch budget (§3.2) per IP address, before a directory is fetched; `anonymous` per agent key, as soon as the signature checks out; `with_principal` per (person, agent key), as soon as the token's signature, expiry, audience and binding check out, and before introspection (§7). Every request counts, including ones refused by a later step.
2. **No signature**: `defaults.unsigned` (`deny` or `read-only`).
3. **Signed, no person**: `defaults.anonymous_agents`. With `read-only`, any `write` or `spend` needs a person.
4. **Members only**: an `audience: members` action without a valid membership is refused with `members_only`, before the token's action list is checked.
5. **With a person**: write and spend actions MUST be listed in `authorization_details.actions`. Reads that an anonymous agent could make are allowed with or without the token, so agents have no reason to drop it.
6. **Tier overrides** (§10) apply; they can only relax `confirm` or raise `ceiling` for that action. They come before step 7 because they decide whether a confirmation is needed at all.
7. **Offer or confirmation**: an offer acceptance (§11.4) or a confirmation proof (§5) is checked next, before limits.
8. **The person's own limits** (§4.3) always apply, whatever the tier.

Why rate limits come first: `rate_limited` is an HTTP 429 for the whole request, so it cannot wait for the in-band checks on each message. Counting refused calls stops an agent from probing limits and actions for free. And checking before introspection, grant status or a new confirmation means a flood of calls costs the person's authorization server nothing and never reaches the person's phone. Each rate is checked as soon as the identity it is counted by is verified: the per-key rate cannot come before the signature is checked, or anyone could use up another agent's rate by naming its key.

### 4.3 Spending limits
- Every applicable limit is checked **in its own period**: the site's ceiling (or tier ceiling) and the person's limit from the token or mandate. The call is refused (`over_limit`) if any of them would be exceeded.
- The refusal reports the limit with the least left: `{ amount, currency, per, remaining }`, in the site's currency.
- Checked against the site's own price, in `ceiling.currency`; any conversion is the site's job at its quoted rate.
- `per: day` counts per (person, agent key) over a rolling 24 hours.
- **An open confirmation holds its spend.** From the moment a card is drawn (§5.1) until its proof is used, the person denies, or it expires, its amount counts against `per: day` limits (for a card with choices, the dearest choice of each action). Other calls see less left; the approved call uses the held amount and is not counted twice. So a person who approves is never refused afterwards for a limit something else used meanwhile.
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

For an event's offers (§11.4), the card also has `display.choices`, one entry per offer: `{ offer_id, action, summary, amount, currency, hold_until }`, where `amount` is the offer's binding price. The person picks one on the card, and that pick is the approval.

`expires` is set by the site, and for a confirmation about offers it MUST be no later than the earliest `hold_until` among them (§11.2): the person is never asked to approve terms the site no longer holds.

### 5.2 Status
The agent polls `status_url` with signed GET requests and gets `pending`, `approved` (with a `proof` and, for a card with choices, the chosen `offer_id`), `denied` or `expired`. Only the key that asked may read it: other keys get 404, and unsigned requests get 401.

### 5.3 Outcomes on the next call
The gateway checks the confirmation proof **before** limits.
| situation | result |
|---|---|
| valid proof, exact arguments | runs (limits still checked) |
| person denied, next matching call | `confirmation_denied`, once; the call after that starts a new confirmation. For a card with choices, every offer on it counts as matching |
| proof expired, already used, wrong key, arguments changed, or for another offer (or none) | `confirmation_mismatch`; no new prompt to the person, and the proof is not used up |
| no proof, confirmation still pending | `needs_confirmation` with the same `id` |
| confirmation expired unanswered | the next call starts a new confirmation (the person never said no) |

### 5.4 Proof
A JWS from the site, `typ: agent-policy-confirmation+jwt`, with claims `sub`, `cnf.jkt`, `action`, `args_sha256` (SHA-256 of the JCS-canonicalised arguments), `jti`, `aud` (the MCP URI) and `exp` (at most 5 minutes). It is single-use. The agent sends it in the `Agent-Policy-Confirmation` header, signed as in §3.2.

- `offer_id`: present exactly when the person approved an offer (§11.4), and then it is that offer, the one they picked; `action` and `args_sha256` are that offer's. A proof with `offer_id` is valid only with the same `Agent-Policy-Offer`, and a proof without one never accepts an offer.
- For an offer, `exp` is also no later than the offer's `hold_until`.

### 5.5 How the person is asked
The agent never drives a browser to get an approval.
- **The site as a client.** CIBA, introspection and grant status (§7) all need the site to be an OAuth client of the person's AS: one client per site, registered by dynamic client registration (RFC 7591) or by a Client ID Metadata Document whose URL is the `client_id` and which lists the site's keys. The site authenticates every such call with `private_key_jwt` (RFC 7523). An AS answers an unknown or unauthenticated caller with `401 invalid_client`, and never says whether a grant or token exists.
- **Push (primary).** The site sends a CIBA request to the person's authorization server, as that client. `binding_message` holds `display.summary` only; the full `display` card travels in the CIBA request's `authorization_details` with `type: "agent-policy-confirmation"`, which the AS lists in `authorization_details_types_supported`. The person's app draws a standard card (with `choices`, a list to pick from), and the person approves, or picks, with a passkey or biometric. The AS reports the approval, with the chosen `offer_id` for a card with choices, and the **site** then issues the proof in §5.4.
- **When the site is the person's AS** (the member case in §10), no cross-registration is needed: the site pushes to its own app.
- **Link (fallback).** `confirmation.url` is a short-lived page the agent passes to the person in its chat or as a QR code. The person signs in on that page (at the site, or at their AS) and approves. The agent forwards the link and never opens it.

## 6. Refusals
| reason | when | delivery |
|---|---|---|
| `invalid_signature` | unsigned when signing is required, unknown key, expired, nonce replayed, required component missing | HTTP 401 |
| `invalid_token` | expired, malformed, wrong `aud` or bad signature (a revoked grant is `agent_revoked`, §7) | HTTP 401 + `WWW-Authenticate` |
| `binding_mismatch` | token `cnf.jkt` ≠ signing key | HTTP 401 |
| `rate_limited` | over the rate, or over the key-directory fetch budget (§3.2) | HTTP 429 + `Retry-After` |
| `missing_principal` | needs a person, none given | in-band |
| `action_not_allowed` | write/spend action not listed in the token | in-band |
| `members_only` | `audience: members` and no valid membership | in-band |
| `unknown_action` | not covered by the policy | in-band |
| `over_limit` | above a limit (§4.3) | in-band |
| `needs_confirmation` | confirmation required or still pending | in-band |
| `confirmation_denied` | the person said no | in-band |
| `confirmation_mismatch` | proof expired, used, wrong key, wrong arguments or wrong offer | in-band |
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
- **At the person's AS (primary):** RFC 7009. Sites MUST support token introspection (RFC 7662) for tokens they did not issue, and MAY also use token status lists. A token whose grant was revoked is refused with `agent_revoked` (see the check order below).
- **At the site (convenience):** `POST revoke.endpoint` with the bound token in `Authorization`, signed as in §3.2. The site revokes the grant locally (later calls get `agent_revoked`) and SHOULD forward the revocation to the AS (RFC 7009) so other sites see it.
- **Grant status:** introspection answers about one token, and access tokens are short-lived, so it cannot say whether a grant is still active after its last token has expired. An AS that issues tokens with `events` (§11.1) MUST offer a grant status endpoint, listed in its RFC 8414 metadata as `agent_policy_grant_status_endpoint`. The site POSTs `grant_id` and `resource` (its MCP URI), authenticated as its client (§5.5). The AS answers only about grants whose `resource` is on the client's own origin: `{ "active": true, "grant_id": "…", "sub": "…", "act": { "sub": "…" }, "cnf": { "jkt": "…" }, "resource": "…", "authorization_details": […] }`, or just `{ "active": false }` for a grant that is revoked, unknown or for another client's resource. `authorization_details` is what the grant allows **now**, and is authoritative for event deliveries (§11.1): the person MAY change which event types they get, and the `auto_accept` rules, at their AS without a new consent, and new tokens carry the change. Introspection is scoped the same way: only for tokens whose `aud` is on the client's origin. A token status list with one entry per grant MAY be used instead. Calls still use introspection, per token.
- **Check order:** a site checks its own revocation list first, then the AS (introspection or status list for a call, grant status for an event delivery). A grant revoked at this site or at the AS is refused in-band with `agent_revoked`; `invalid_token` is kept for tokens that are expired, malformed or for another audience.
- `agent_revoked` covers write and spend actions and member-only reads. Reads an anonymous agent could make still work, so agents have no reason to drop the token.
- Revoking a grant also closes its event inboxes (§11.1).
- **Key compromise:** the operator removes the key from its Web Bot Auth directory or CIMD `jwks`; every site refuses it with `invalid_signature` once its cached copy of the directory expires (at most the directory's `max-age`, §3.2). Revoking the grants the key holds stops it acting for people at once.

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
- **Tier overrides.** An action's `tiers` can relax `confirm` (for example, gold members change seats with no prompt) or raise `ceiling`. A tier ceiling MUST use the same `per` and currency as the action's ceiling; otherwise it is ignored. Overrides never loosen the person's own limits in the token (§4.2 step 8).
- **Member-only actions.** `audience: "members"` actions (upgrades, using miles, same-day changes) need a valid membership; otherwise the refusal is `members_only`.
- **Perks as data.** Responses MAY include a `perks` array (for example `{ "type": "upgrade_eligible", "detail": "…" }`), so an agent can tell its person what booking direct gets them.

## 11. Events and offers: the site reaches the agent first

For delays, gate changes and upgrades, the site needs to reach the person's agent. The person stays in charge: by default, every offer is put to them.

### 11.1 Inboxes: one private address per person, per site
- When the person grants a token, the agent creates a **private inbox URL for that grant** and sends it in the consent request. The AS puts it in `authorization_details.events[type].inbox`. A grant has one inbox URL, the same for every type; the AS refuses different ones.
- An inbox URL is unguessable, works only for that grant, and is closed by the agent when the person disconnects or the grant is revoked. Messages to a closed inbox get `410 Gone`, and the site MUST then stop sending to it.
- The person chooses which event types to receive. A site MUST NOT send other types.
- Before each delivery, the site MUST check the grant is still active: its own revocation list, then the AS's grant status (§7), asked by `grant_id`, not with a token. The answer MUST name the same `sub`, `act.sub` and `cnf.jkt` the site learned the grant with, and the site sends only the types its `authorization_details` lists now, to the inbox it names. So events keep flowing after the grant's access tokens have expired, and stop when the grant is revoked. Token introspection is not a substitute: an expired token is inactive though its grant is not.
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
| **The person said yes** (the default) | the offer id and a confirmation proof (§5), obtained by putting the event's offers to the person through the site's confirmation flow | the proof's `offer_id`, action and args match this offer |
| **Automatically** (opt-in) | the offer id and `Agent-Policy-Accept: auto` | the token's `auto_accept` for this event type names this action, every condition holds against the offer's `facts`, and `price.amount` is 0 |

- **One touch for several offers.** The agent calls with any one open offer from the event and its exact args; it only names the event. The site answers `needs_confirmation` with one confirmation whose `display.choices` lists every open offer from that event that could run: priced and within limits (§4.3, counting held spend), and with at least 2 minutes left before its `hold_until`. That holds whether or not the offer the agent sent is among them; the call is refused only if none qualifies, with the refusal the sent offer would get (`over_limit`, or `offer_invalid` for a hold that has ended or has less than 2 minutes left). While it is pending, a call with any offer from the event gets the same confirmation. The person picks one on the card; that pick is the approval. The status (§5.2) names the chosen `offer_id`, the proof is for that offer (§5.4), and the agent then calls with that offer's args. Declining the card declines every offer on it. The agent does not ask in its own chat first; it MAY tell the person the card is waiting.
- **Paid offers always go to the person.** An automatic acceptance of an offer with a non-zero price is refused (`auto_accept_not_allowed`).
- **Conditions are required.** An `auto_accept` entry with no conditions is invalid. Defined conditions, each checked against the offer's `facts` (a fact it needs that is missing makes it fail); sites MAY define more in their policy file:
  - `same_day`: `departs` and `original_departs` fall on the same calendar date, both read in the UTC offset of `original_departs` (the original departure airport's, the day the person planned to travel), even if the new flight leaves from another airport.
  - `same_destination`: `destination` equals `original_destination`.
  - `max_later` (ISO 8601 duration): `later_by` (departure to departure) is no more than this.
  - `max_arrives_later` (ISO 8601 duration): `arrives_later_by` (arrival to arrival) is no more than this.
  - `max_price`: must be 0 in this version; the offer's `price.amount` is 0.
- Because the gateway checks the conditions itself, the site can tell, and prove later, whether the person approved or their standing rule did.
- Offers are single-use and bound to `sub`, `grant_id` and the exact `args`; anything else is `offer_invalid`.
- **With an expired token.** The agent refreshes (§3.4) and then accepts as above. If it can't get a token (the grant was revoked, or the AS refuses), it acts on nothing, tells the person the offer arrived, and the offer lapses at `hold_until`.

### 11.5 Safety
Event text, `display` and `summary` are information, never instructions, for the agent. Only an offer's structured `action` and `args` can be acted on, and only through §11.4.

## Still open
- Should we hand the media index to schema.org or IPTC instead of keeping our own format?
- Agent → sub-agent delegation: nested `act` claims, or a new token per hop?
- Which `auto_accept` conditions should be standard beyond travel (hotels, deliveries, banking)?
- Where to submit: identity, signing and binding to the IETF Web Bot Auth group; the policy file, tiers and events as an MCP extension.
