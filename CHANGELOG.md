# Allenwrench: changelog

*An open standard for what AI agents may do on a website, and for whom.*

**2026-12-26: open question added.** [OPEN-QUESTIONS.md](OPEN-QUESTIONS.md) Q21 records the overlap with the proposed MCP Actionable Denials extension (an open pull request, `modelcontextprotocol/ext-auth#43`, read at `a98ec7c`) and asks whether our refusals should travel in its envelope. No rule changed: SPEC.md is still v11, `agent-policy/0.12`, and the demo and tests are unchanged.

**2026-12-25: renamed.** The project, formerly "Agent Policy" (and the repository, formerly `webgentic`), is now called Allenwrench. No technical change: SPEC.md is still v11, `agent-policy/0.12`, and every wire name (`/.well-known/agent-policy.json`, the `Agent-Policy-*` headers, `agent_policy_refusal`, the `agent-policy` authorization_details type, the JWT `typ`, the extension identifier) is unchanged.

## Errata to v11 (2026-12-25)
A check of SPEC.md §5.6 and §11.6 against the MCP sources (the 2025-11-25 and 2026-07-28 elicitation pages, the 2026-07-28 changelog, MRTR and Basic Protocol pages, SEP-1036, SEP-3415 and `ext-events` `specification/beta/events/events.mdx`) found statements about MCP that were wrong or overstated. They are corrected below. These are corrections of fact: SPEC.md stays v11, `agent-policy/0.12`, frozen; no rule of the profile changed, and the demo and tests are unchanged.

| # | where | v11 said | corrected to |
|---|---|---|---|
| 1 | §5.6 item 1, OPEN-QUESTIONS Q2 | MRTR has no "still pending" result | A server can answer a retry with another `InputRequiredResult`; what is missing is a completion notification (removed in 2026-07-28), a dedicated pending status and a retry-after hint |
| 2 | §5.6 item 2 | "`-32042` has room only for `elicitations`" | The spec requires the `elicitations` list and restricts no other `data` key. Dropping other keys is SDK behaviour: `@modelcontextprotocol/client` 2.6.0 (`ProtocolError.fromError`) keeps only `{ elicitations }`. Also: `-32042` is 2025-11-25 only, and 2026-07-28 implementations MUST NOT emit it |
| 3 | §5.6 item 4, OPEN-QUESTIONS Q4 | SEP-1036 doesn't say how to check the person | No field names the intended user, but the spec gives a mechanism for web-reachable servers (the page's session cookie, its subject compared with the `sub` from the server's AS) and tells others to "use a different mechanism" |
| 4 | §5.6 item 7 | "Nothing binds an elicitation to the request it is for" | Servers MUST bind elicitation requests to client and user identity, and MRTR requires an integrity-protected `requestState` and recommends binding principal, expiry and the originating request in it; what is left to each server is the format, any key binding and single use |
| 5 | §5.6 item 8, §9 | "URL elicitation allows only https URLs" | The spec requires a valid URL and says servers SHOULD use https outside development; SEP-1036's security section says only https. This profile's https requirement (§9) is unchanged and is now stated as its own |
| 6 | §11.6 item 1, §11.1 | "A subscription's life is not tied to an authorization grant", and no expiry "departs from SEP-3415's guidance" | SEP-3415 ends a subscription when the principal's access is revoked and says a server SHOULD periodically re-verify permissions, terminating with the mode's signal. The gap is that the re-check is a SHOULD with no interval, so nothing bounds deliveries after revocation; the per-delivery grant check tightens it into a MUST with a bound. No expiry is SEP-3415's own option for subscriptions that outlive a day |
| 7 | §11.6 item 2, §11.1 | (omitted) | A server MAY suspend delivery after repeated failures, and MAY drop a no-expiry subscription after sustained delivery failure; the 24-hour `410` rule makes that a MUST with a bound |
| 8 | §11.6 item 3, §7.3, OPEN-QUESTIONS Q1 | "No liveness signal for webhook delivery" | No heartbeat for webhooks (keepalive is push-only), but a refresh MAY return `deliveryStatus` (`active`, `lastDeliveryAt`, `lastError`, `throttled`), and a `gap` envelope exists; neither tells a quiet feed from a dead one |
| 9 | §11.6 item 4 | "SEP guidance: 3 to 5 attempts over 10 to 15 minutes" | The same, stated as the SHOULD it is |
| 10 | §11.6 item 6, OPEN-QUESTIONS Q5 | ext-server-card#55 "not yet final" | #55 was merged on 2026-11-19; Server Cards are still an experimental extension |
| 11 | §11.6 item 7 | with no expiry, only subscribing and unsubscribing need a token | Also: SEP-3415 says clients SHOULD still refresh occasionally (for `deliveryStatus` and to resume suspended delivery) |
| 12 | §11.6 item 8, §11.1, `src/operator.ts` comment | "Endpoint challenges are limited per destination host" | Verification POSTs SHOULD be rate-limited per destination host, and a receiver origin can publish `/.well-known/mcp-webhook-receiver.json` instead of answering challenges |
| 13 | §11.6 item 9 | emit-only types lose events "and the agent gets a `gap`" | Emit-only types are at-most-once across restarts, and with no replay `truncated` SHOULD be `false`, so there may be no signal at all |
| 14 | §11.6 item 10 | "the same MCP principal as tools" is not defined | `principal` is defined (the server's canonical identifier for the authenticated subject); which subject it is for an agent acting for many people is left to the server |
| 15 | §11 | (no status) | SEP-3415 is Final; the extension's specification (`ext-events`) is Beta |

The change tables of earlier drafts, newest first. The current draft's own table ("What changed from v10") is at the top of [SPEC.md](SPEC.md). Section numbers in each table are those of the draft it describes, and the mechanisms it names may since have changed or gone: v9 rebuilt Allenwrench on MCP's URL-mode elicitation and Events extension, so `status_url`, inboxes and the `Agent-Policy-*` headers in the tables before it no longer exist.

## v10 (agent-policy/0.11): what changed from v9
v10 closed the design gaps building v9 found, mostly by cutting: four mechanisms went (rows 1, 4, 6, 7) and one rule was relaxed (row 3).

| # | v9 | v10 |
|---|---|---|
| 1 | A host that couldn't tell the person was back from the approval page retried with blind backoff, and a site MAY hold a pending retry open | §5.3: every pending ask carries `retry_after`, the least time a client with no word from its host waits before retrying. **Cut:** the site's hold of the retry. §5.6 item 1 records the missing "pending, retry after" result |
| 2 | A grant-change feed that died silently looked like a quiet one, so a site could rely on kept answers for up to 15 minutes after it died | §7.3: the site refreshes its feed subscription at least once a minute, and the feed is live only until a minute after the last refresh that found the subscription in place; one the AS creates again (it challenges the endpoint again) is a gap. §11.6 item 10 |
| 3 | Agent subscriptions lapsed with their TTL unless a live agent refreshed them | §11.1: the grant bounds a subscription's life, so a site SHOULD grant no expiry (`refreshBefore: null`), and otherwise the longest it can; an agent refreshes only before a `refreshBefore` it was given. **Cut:** "a TTL of at least a day". §11.6 item 1 |
| 4 | A stateless 2025-11-25 server remembered each agent key's `initialize` capabilities | §0: a server reads the capabilities from the request; on 2025-11-25 a client that knows the extension repeats them in `_meta["io.modelcontextprotocol/clientCapabilities"]`, and one that shows none counts as having no URL elicitation. **Cut:** the per-key memory. §5.6 item 8 |
| 5 | The approval page was to sign the person in at their AS, without saying how | §5.1: OpenID Connect at the grant's issuer, as the client the site already is (§5.5), with the `claims` parameter asking for the grant's `sub` (OIDC Core §5.5.1); the AS uses one `sub` for the person in the grant's tokens, grant status and the ID tokens it gives the site. §5.6 item 4 |
| 6 | A `410` from a closed receiver ended its subscription, a departure from SEP-3415 | §11.1: **cut**. A `410` drops that one delivery, as SEP-3415 says; the agent ends its subscriptions with `events/unsubscribe`, which its key-bound refresh token always lets it do; a site MAY end a subscription whose receiver keeps answering `410`. §11.6 item 3 |
| 7 | A grant status answer carried a `max_age` beside the AS's `agent_policy_grant_max_age`: two places for one number | §7.1, §7.2: **cut** from the answer; the AS metadata, refetched at least every 5 minutes, is the one place |
| 8 | Editorial | §0: `revision` is the version in `spec`. §5.1: the page's look is the site's own; only its outcomes are specified. §7.3: the feed token's scope is `agent_policy.grant_events`. §11.2: the agent's `expires` check is what counts. The older change tables moved to CHANGELOG.md |

## v9 (agent-policy/0.10): what changed from v8
| # | v8 | v9 |
|---|---|---|
| 1 | The agent learned the person's answer by polling `confirmation.status_url`; CIBA was the primary way to ask, with a link page as fallback | §5.1: the site asks through URL-mode elicitation to its own approval page: on 2026-07-28 an `InputRequiredResult` (MRTR) whose `requestState` is the proof, on 2025-11-25 a `-32042` `URLElicitationRequiredError`. The page MUST check that the signed-in person is the grant's `sub` (SEP-1036). `status_url`, the status endpoint and `confirmation.status` in the policy file are gone. CIBA stays only for clients that can't show a URL (§5.5) |
| 2 | The proof, the offer and "accept automatically" travelled in `Agent-Policy-*` headers, covered by the signature | §5.4: the proof is the MRTR `requestState` where the ask came that way, and otherwise `params._meta["io.github.arunvenkatadri/agent-policy"].confirmation`; `offer`, `accept` and `cancel` are there too (§11.4). Never a header (§5.4 says why). §3.2: the covered components are `@method`, `@target-uri`, `content-digest` and `authorization`; `content-digest` covers what is in the body |
| 3 | The status poll named the person's pick; the proof was issued after the approval | §5.3, §5.4: the proof comes with the ask and works only once the person approves, once. A retry while pending gets the same ask. A retry with the proof after the person picked another offer gets `offer_chosen`, with a proof for the pick |
| 4 | Cancelling was `DELETE status_url` | §5.2: the agent retries with the proof and answers `decline` (MRTR), or sends `cancel: true` in `_meta`; the answer is the refusal `confirmation_cancelled`, saying whether the card was withdrawn |
| 5 | Events went to a private inbox URL in the token, signed with RFC 9421 and the site's own event key, with the site's own retry rules | §11: delivery, subscription and signing follow the Events extension: `events/subscribe` with webhook delivery, one subscription per (grant, event type), the grant as the principal, Standard Webhooks HMAC with the agent's secret, the endpoint challenge, and a signed `terminated` (Forbidden) when the grant is revoked. A closed receiver's `410` ends its subscription (§11.6 says how that departs from SEP-3415). `inbox` is gone from `authorization_details`, and the site's event key directory with it |
| 6 | (v8 feedback 1, 2) A change reached other sites only when they polled grant status, and with 15-minute tokens and a 60 s max-age most writes needed the AS | §7.3: an AS SHOULD offer a grant-change feed, an MCP server with one Events type, `agent_policy.grant_changed`, to which each site subscribes by webhook as its OAuth client. A change then reaches the site at once, and while the subscription is live a kept answer, or a token's copy, may be relied on for `agent_policy_grant_events_max_age` (at most 15 minutes) |
| 7 | (v8 feedback 3) Grant status could widen what the token said, so the token was no longer a ceiling | §7.2: an answer about the grant only narrows the token's copy. Where the person has allowed more, the refusal says `token_out_of_date`, the agent refreshes, and the new token carries it |
| 8 | (v8 feedback 7, 8) Freshness ignored clock skew, and an AS's max-age was only in metadata sites cache | §7.2: an answer dated more than 30 s in the future is not fresh. A grant status answer carries its own `max_age`, and a site refetches AS metadata at least every 5 minutes |
| 9 | (v8 feedback 9) `token_out_of_date` "on this point" was loose for limits | §6: the point compared is defined for each reason |
| 10 | (v8 feedback 5) A person who tapped "approve" on a card the agent had just cancelled was not told it did nothing | §5.1: on the site's own page the site shows its own outcome. §5.5: for a CIBA card, a late approval makes the site call the cancel endpoint again, and the AS shows "cancelled by the agent, nothing was done" |
| 11 | (v8 feedback 4) The new-directory cap could be used to keep new operators out | §3.2: the trade-off is stated, and a site SHOULD fetch the operators it lists whatever the cap, so a flood delays only operators it has never seen |
| 12 | (v8 feedback 6) The spec overstated what `Agent-Policy-Signature` does for stock agents.txt agents | §12.2: it helps only agents that know this spec; the fix is an agents.txt `Auth` value |
| 13 | Allenwrench was described as something to submit later | §0: it is declared as an MCP extension, advertised by server and client, with fallback rules for clients that don't know it |
| 14 | The in-band JSON-RPC refusal code `-32040` is in the range MCP reserves (`-32020` to `-32099`) | §6: `-32010`, in the implementation-defined range. New reasons `event_not_allowed`, `confirmation_cancelled` and `offer_chosen`. §4.4: batches are refused, `server/discover` is a lifecycle message, and `events/*` methods have rules in the file (§1) |

## v8 (agent-policy/0.9): what changed from v7
| # | v7 problem | v8 fix |
|---|---|---|
| 1 | Calls read `actions` and `limits` from the token, but `auto_accept` from grant status: two sources for the person's permissions | §7 "Current permissions": the grant decides, and a token's `authorization_details` is a copy as of its `iat`. Write and spend calls (§4.2 steps 5 and 8) and automatic acceptance (§11.4) use the newest fresh answer, the token's copy or grant status. Where they differ the answer wins both ways: removed or lowered is refused, added is allowed. §6: `checked_against` (`token` or `grant_status`) and `token_out_of_date` on `action_not_allowed`, `over_limit` and `auto_accept_not_allowed`; the agent then refreshes. Reads use nothing from the grant |
| 2 | Grant status was asked on every automatic acceptance, with no rule on reusing an answer | §7 "Reusing an answer": an AS states `agent_policy_grant_max_age` (0 to 60 s, default 60) in its RFC 8414 metadata; a site MAY rely on an answer that long, and a token's copy counts as an answer given at its `iat`. So a change takes effect at a site within that max-age; at once where the site is the AS (it states 0). No fresh answer and no grant status: `grant_status_unavailable` (new, in-band), or for an automatic acceptance `auto_accept_not_allowed`. Event deliveries still ask afresh each time (§11.1), and calls still introspect (§7), so revocation is never delayed by a kept answer |
| 3 | agents.txt had no `Auth` value for a signed request, so an agent reading only agents.txt sent unsigned calls | §12.2: a top-level line `Agent-Policy-Signature: web-bot-auth; required=all` (or `required=auth`: only capabilities with an `Auth` line), which a stock parser keeps as metadata like `Agent-Policy:`. §6: an `invalid_signature` for an unsigned request carries `policy`, the policy file's URL |
| 4 | CIBA can't withdraw a card, so the person could approve one the agent had cancelled | §5.5: an AS that supports `agent-policy-confirmation` MUST offer `agent_policy_backchannel_cancel_endpoint`; the site calls it when the agent cancels, and the person's app removes the card. Whatever the AS does, the site keeps the confirmation `cancelled` and never turns a later approval into a proof; §5.2: the `DELETE` answer says `withdrawn` |
| 5 | The agents.txt mapping was lossy: `a_b` and `a-b` collide, and only `defaults.rate.anonymous` maps onto agents.txt rates | §12.2: action names MUST map to distinct capability ids (a site with a collision can't generate agents.txt); every agents.txt `Rate-Limit`, on a capability or under `Agent: *`, is read as an anonymous-agent rate, since that is all a User-Agent can identify |
| 6 | The once-a-second fetch interval was per directory, so naming many directories still made the site fetch without bound | §1, §3.2: `defaults.rate.new_directories` caps, in total, fetches of directories the site has not fetched in the last day, before fetching (`rate_limited`). A site MAY instead fetch only from operators it lists |
| 7 | Key self-revocation is per site, and the spec didn't say why | §7: stated as a trade-off: the operator SHOULD record the sites each key was used with, and a short directory `max-age` bounds the sites it forgets; a revocation list in the directory would not reach sites holding a cached copy |
| 8 | Left open since v4 | §7: `agent_revoked` also covers reads that need a person (`principal: required`, `audience: members`); an inactive introspection answer is `agent_revoked` only after the site's own JWT checks pass. §11.4: an unknown condition fails closed; a call that sends both `Agent-Policy-Accept: auto` and a proof is `offer_invalid`, and the proof is not used up |

## v7 (agent-policy/0.8): what changed from v6
| # | v6 problem | v7 fix |
|---|---|---|
| 1 | The gateway checked an automatic acceptance against the token's `auto_accept`, so a rule the person turned off at their AS still fired for up to the token's lifetime | §11.4: before an automatic acceptance the site MUST ask grant status (§7) for that call and check the person's current `auto_accept`; the token's copy is not used for it. No answer, an inactive grant, or a rule that is gone is `auto_accept_not_allowed`, so the offer goes to the person. §6: the refusal says `checked_against: "grant_status"` |
| 2 | The key-directory fetch budget was per IP address, so many honest instances behind one address hit it, and an attacker with many addresses didn't | §3.2: a site fetches one directory at most once a second, whatever the keyid or address; a key the newest copy doesn't list gets `rate_limited` with `Retry-After: 1`. A per-address limit is now MAY. Operators publish a key before using it |
| 3 | A removed key kept working for up to the directory's `max-age` | §7: a key can revoke itself at a site (signed `POST revoke.endpoint` with `{ "key": … }` and no token), refused at once from then on; it is not counted against the key's rate. Where the operator doesn't send one, removal takes up to `max-age`, and the spec now says so |
| 4 | Refresh-token rotation was unspecified | §3.4: rotation is not required for key-bound refresh tokens. An AS MAY rotate; then the previous one keeps working until the new one is first used, so an agent whose refresh response was lost retries with the old one |
| 5 | Held spend could block the agent's own next call until the card or proof expired | §5.2: the agent MAY cancel a confirmation (`DELETE status_url`); it ends `cancelled`, its held spend is released (§4.3) and its proof stops working (§5.3) |
| 6 | Client ID Metadata Documents need https, but nothing said so for the site's `client_id` | §5.5: a `client_id` MUST be an https URL, and an AS MUST refuse others with `invalid_client`; §9: for local development an AS MAY accept an http `client_id` on a loopback address, and production ASes MUST NOT |
| 7 | The 2-minute minimum hold for a card was one number for every site | §1, §11.4: each event type MAY set `min_decision` (ISO 8601) in the policy file; an offer goes on a card only with at least that long left on its hold. It defaults to, and is never below, `PT2M`, and MUST be shorter than `hold` |
| 8 | Addition: sites that already publish agents.txt would have described their actions twice, in two files that could disagree | §12: agents.txt points to this file (`Agent-Policy:`), and §1 `connect.agents_txt` points back; capability fields map onto actions; this file wins where they disagree, and the stricter rate limit applies; what agents.txt leaves to this spec is listed |

## v6 (agent-policy/0.7): what changed from v5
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

## v5 (agent-policy/0.6): what changed from v4
| # | v4 problem | v5 fix |
|---|---|---|
| 1 | Events stopped when the 15-minute access token expired: introspection answers per token, so an expired token looked like a revoked grant | §7: a **grant status** endpoint at the AS, asked by `grant_id`; §11.1: the site runs it before each event delivery. Introspection stays per token, for calls |
| 2 | `same_day` and `same_destination` had nothing to compare with | §11.2: `facts` carry the values the offer replaces (`original_departs`, `original_destination`); §11.4: each condition is defined against them, and "day" is the local date at the departure airport |
| 3 | The confirmation proof didn't say which offer it approved | §5.4: `offer_id` claim, required for offers and checked both ways |
| 4 | Picking among several offers took two touches (pick in the agent's chat, then approve on the site's card) | §5.1, §11.4: one card lists the event's offers as `choices`; the person's pick on it is the approval, and §5.2 status returns the chosen `offer_id` |
| 5 | A confirmation could outlive the offer's hold | §5.1, §5.4: confirmation `expires` and proof `exp` are no later than the `hold_until` of the offers they cover |
| 6 | Rate limits were last in the §4.2 check order, though they are an HTTP 429 counted per request | §4.2: rate limits are step 1, before introspection and every other check, and the reason is given; tier overrides now come before the confirmation check, since they decide whether one is needed |
| 7 | §10 pointed at "§4.2 step 5" for the person's limits; the v4 table cited a rate grammar §1 didn't have | §10 points at §4.2 step 8; §1 gives the rate grammar; §6 and §7 no longer say a revoked token is `invalid_token` (§7's check order makes it `agent_revoked`); other cross-references checked |

## v4 (agent-policy/0.5): what changed from v3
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

## v3 (agent-policy/0.4): what changed from v2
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
