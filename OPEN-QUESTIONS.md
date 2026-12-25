# Allenwrench: open questions

*An open standard for what AI agents may do on a website, and for whom.*

[SPEC.md](SPEC.md) v11 (`agent-policy/0.12`) is frozen for review. These are the design questions it
leaves open. Each one gives the problem, why it is still open, and the option we lean towards. None of
them blocks reading or implementing the draft. Where a question can be settled without changing the
wire, the spec already says what to do in the meantime.

To comment on one, open an [issue](https://github.com/arunvenkatadri/allenwrench/issues) and name it by
its number (for example "Q4").

**Closed in v11:** one `sub` per person across clients (grant status is now the bridge, SPEC §5.1);
subscriptions that outlive their agent (the 30-day lapse and the 24-hour `410` rule, §11.1); and "URL
elicitation or CIBA, never both" (now "one channel per confirmation", §5.5).

## Where MCP doesn't carry it yet

### Q1. A grant-change feed can fail quietly with its subscription intact

The site refreshes its feed subscription once a minute (SPEC §7.3), which catches an AS that lost its
subscriptions, because the AS challenges the endpoint again. It doesn't catch an AS whose store is fine
but whose emitter is broken: refreshes succeed and no event is sent, so for up to
`agent_policy_grant_events_max_age` (15 minutes) a site keeps answers it should have dropped.

*Why open:* only the Events extension can fix it. Its heartbeat is for push only, and the optional
`deliveryStatus` a refresh may return (`lastDeliveryAt` among it) says when the AS last delivered, which
a quiet feed and a broken emitter share (SPEC §11.6 item 3).

*Leaning:* ship with the bound stated (such a failure is no worse than having no feed and a 15-minute
max-age), and propose a signed heartbeat to SEP-3415.

### Q2. `retry_after` is ours, not MCP's

A pending ask carries `retry_after` in our refusal body (SPEC §5.3), so only clients that know the
extension read it. A stock client retries as it likes, and when its host can't tell that the person is
back from the page, the person can wait up to `retry_after` after approving.

*Why open:* the fix is a retry-after hint in MRTR (SPEC §5.6 item 1), which is MCP's to add. A server can
already answer a retry with another `InputRequiredResult`, but nothing in it says when to retry.

*Leaning:* keep `retry_after` until MRTR has one, then use MRTR's and drop ours.

### Q3. Stock clients on stateless 2025-11-25 never get URL elicitation

A stateless 2025-11-25 server can't see a client's `initialize` capabilities, so a stock client that
declared `elicitation.url` only there gets the in-band refusal and CIBA (SPEC §0, §5.6 item 3). That is
safe, but it is a worse experience for the clients most people use today. Repeating the capabilities in
`_meta["io.modelcontextprotocol/clientCapabilities"]` on 2025-11-25 is our convention, not MCP's.

*Why open:* v10 cut the per-key memory of `initialize` that worked around it, on purpose; the real fix is
protocol 2026-07-28, which sends capabilities on every request.

*Leaning:* accept it, flag it in the proposal, and don't bring the memory back.

### Q4. The site is a relying party of every AS its customers use

The approval page signs the person in with OpenID Connect at the AS that issued the grant (SPEC §5.1). The
site was already an OAuth client of each AS (CIBA, introspection, grant status); this adds a redirect URI
and a sign-in for each person, and a person in the middle of a chat with their agent has to sign in at
their AS on the page. An AS session makes that one tap, but not always.

*Why open:* MCP requires the server to check that the person who completes the elicitation is the one who
started it. For a web-reachable server it suggests comparing the page's session cookie with the `sub` from
the server's own AS; otherwise it says only to "use a different mechanism" (SPEC §5.6 item 4). A site whose
customers come from many ASes has no session of its own at them. Every alternative we have looked at
either trusts the client, which SEP-1036 rules out, or needs the AS anyway.

*Leaning:* accept it. A person who would rather not sign in on a page can now have approvals come to their
phone instead (`confirm_channel`, SPEC §5.5).

### Q5. The operator can't prove what the site sent

Events are signed with an HMAC secret the agent chose (SPEC §11.3). That proves to the agent that the site
sent them, but nobody else can check it, because the operator holds the same secret.

*Why open:* SEP-3415's optional asymmetric `v1a` signature would fix it, and it depends on the Server Card
`remotes[].extensionsInfo` member. ext-server-card#55 added it (merged 2026-11-19), but Server Cards are
still an experimental extension (SPEC §11.6 item 6).

*Leaning:* agents SHOULD verify `v1a` where a site offers it (already in §11.3); make it a MUST once
Server Cards are no longer experimental.

### Q6. Several subscriptions per grant

The Events extension has one event type per subscription, so a grant with three types has three
subscriptions, three refreshes and three terminations, and nothing names "every subscription of this grant"
(SPEC §11.6 item 5).

*Why open:* it works with the grant as the principal; a grant-scoped set would be a change to SEP-3415.

*Leaning:* leave it, and raise it with the SEP as a nice-to-have.

## Design choices we would like reviewed

### Q7. The stock-client identical retry is a weaker binding than a proof

A client that doesn't know the extension can't send the proof, so its identical retry of an approved call
runs once (SPEC §0, §5.3). It is safe (same person, key, action and arguments, approved, never an offer,
once), but a site can't tell a deliberate retry from an accidental repeat while the confirmation lives.

*Why open:* on 2026-07-28 MRTR echoes `requestState` for any client, so the gap is mostly a 2025-11-25 one.

*Leaning:* keep the rule, and drop it when 2025-11-25 support is no longer needed.

### Q8. AP2 mandates are outside the current-permissions rule

A spend can rest on an AP2 mandate instead of the token's limits (SPEC §3.3), but §7.2's "the grant as it
is now" covers only `authorization_details`. A mandate is its own record, with its own revocation.

*Why open:* AP2 has no status check comparable to grant status, and the demo doesn't implement mandates.

*Leaning:* treat a mandate as its own record for now, and say so; revisit once AP2 has a status mechanism.

### Q9. Key self-revocation is per site

A compromised key stops at once only where it revoked itself (SPEC §7.4); a site the operator forgot keeps
accepting its anonymous requests until its cached directory expires.

*Why open:* a revocation list in the directory doesn't help (the sites that need it hold a cached copy),
and a shared revocation service is a new mechanism.

*Leaning:* keep it: short directory max-ages bound the gap, and revoking the key's grants at the AS stops
it acting for anyone everywhere.

### Q10. The new-directory cap's list of known operators needs a source

Sites cap fetches of key directories they have never seen, and SHOULD exempt operators they know
(SPEC §3.2). The spec doesn't say where that list comes from.

*Why open:* a shared registry would be the obvious source, and nobody runs one.

*Leaning:* default to the site's own history (operators it has seen in the last month); allow a published
registry the site trusts.

### Q11. What counts as the agent being alive for the 30-day lapse

A grant lapses for events after 30 days with no refresh and no call the AS learns of (SPEC §11.1). The AS
sees calls only through introspection; a site that uses a token status list instead doesn't tell it.

*Why open:* new in v11. In practice a working agent refreshes its 15-minute tokens whenever it acts, so
refreshes alone are a good signal.

*Leaning:* keep the rule as written; if reviewers find a case where an active agent doesn't refresh, count
grant status asks as well.

### Q12. agents.txt has no way to say "sign your requests"

agents.txt's `Auth` types have no value for HTTP message signatures, so the `Agent-Policy-Signature` line
(SPEC §12.2) helps only agents that know this spec, and agents.txt rates can't be per key or per person.

*Why open:* it is agents.txt's format to change.

*Leaning:* propose to agents.txt an `Auth` value for HTTP message signatures and a per-key rate; keep our
line for older parsers.

### Q13. A receiver that is down for a day loses its subscriptions

The 24-hour `410` rule (SPEC §11.1) ends subscriptions a vanished agent left behind. A receiver that is
misconfigured for a day loses them too, and the agent finds out only when it next looks.

*Why open:* new in v11; the trade-off between cleaning up and tolerating outages is a judgement.

*Leaning:* keep 24 hours as the most. An agent that comes back subscribes again (its refresh token still
works); `410` means "gone", and a receiver that is only down should answer `503`, which is retried.

### Q14. One approval channel per grant, not per call

`confirm_channel` is a setting the person makes at their AS, per grant (SPEC §5.5). An agent that knows the
person has just walked away from the screen can't say so for one call.

*Why open:* new in v11. A per-call hint from the client would let the client choose where the person is
asked, which v9 deliberately left to the site and the person.

*Leaning:* leave it to the person's setting.

### Q15. Pairwise identifiers need a grant status call before the first approval page

With grant status as the bridge (SPEC §5.1), a site that decided a call on the token's copy alone asks grant
status once more before drawing the card, to learn the person's `sub` for its own client. The bridge is
also untested against a real AS: the demo's ASes are fakes.

*Why open:* new in v11.

*Leaning:* accept the one call per grant (the site keeps the `sub`), and test against at least one real AS
with pairwise identifiers before the proposal is submitted.

## Scope and process

### Q16. Agent to sub-agent delegation

An agent that hands part of a task to another agent has no way to pass on the person's grant.

*Why open:* out of scope for v11; both options change the token.

*Leaning:* a new token per hop (OAuth token exchange, RFC 8693), bound to the sub-agent's own key, rather
than nested `act` claims that every site would have to check.

### Q17. Which `auto_accept` conditions should be standard beyond travel

The defined conditions (`same_day`, `same_destination`, `max_later`, `max_arrives_later`, `max_price`,
SPEC §11.4) are about flights. Hotels, deliveries and banking need others.

*Why open:* we have one example domain.

*Leaning:* keep the defined set small, let sites define more in their policy file (an undefined condition
fails closed), and collect examples before standardising any.

### Q18. Should the media index be ours?

The media index (SPEC §8) is a small format of our own for image and video descriptions.

*Why open:* schema.org and IPTC already describe media; it isn't clear the index needs its own format.

*Leaning:* keep it small, map its fields to IPTC, and offer it there rather than standardise it here.

### Q19. Identifier, and where to submit

The extension identifier `io.github.arunvenkatadri/agent-policy` is a placeholder (SPEC §0), and the
proposal hasn't been submitted anywhere.

*Why open:* both depend on where the work ends up.

*Leaning:* propose the policy file, the proof, tiers and offers as an MCP extension, with the gaps in SPEC
§5.6 and §11.6 raised against SEP-1036 and SEP-3415; take identity, signing and key binding to the IETF
Web Bot Auth work. Choose the identifier when that is settled.

### Q20. Should the wire identifiers move off "agent-policy"?

The project was renamed Allenwrench on 2026-12-25, but the wire names kept the old one: the policy file
at `/.well-known/agent-policy.json`, the `agent-policy/0.12` version string, the `Agent-Policy-*` headers,
`agent_policy_refusal`, the `agent-policy` authorization_details type, the JWT `typ` and the extension
identifier `io.github.arunvenkatadri/agent-policy`. "Agent Policy" is also the name of two other specs, so
a reader, or a registry, may take one for the other.

*Why open:* the names describe what they carry, and v11 is frozen. Moving them would touch every part of
the wire: a new well-known path (and its registration), a new `spec` string and extension `revision`, new
header, error-member and claim names, a new authorization_details type that every AS would have to accept,
and a new JWT `typ`, with the demo, its tests and any early implementers changing in step. A clash that
only confuses readers costs less to explain than to fix; a clash in a registry (well-known URIs,
authorization_details types) can't be explained away.

*Leaning:* keep the wire names for review, check the well-known and authorization_details registries for
a real collision, and decide together with Q19's identifier, so that the wire changes at most once.
