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

### Q21. Should our refusals travel in the Actionable Denials envelope?

[Actionable Denials](https://github.com/modelcontextprotocol/ext-auth/pull/43) is a proposed MCP
extension, `io.modelcontextprotocol/actionable-denials`, for the same job as our refusal body (SPEC §6):
telling the client why a call was refused and what it can do next. It is an open pull request for an
Experimental extension in `modelcontextprotocol/ext-auth`, not merged; it grew out of SEP-2643 and
SEP-2848, which are both still draft pull requests. What follows is from
`specification/experimental/actionable-denials.mdx` and `deferred-calls.mdx`, read on 2026-12-26 at the
pull request's head commit `a98ec7c` (2026-12-21). It may change.

What it defines: one envelope under the `_meta` key `io.modelcontextprotocol/actionable-denials`, with
`reason` (one value, `insufficient_authorization`), `remediation` (`available`, `unavailable` or
`undisclosed`), an optional `authorizationContextId` that the client echoes on retry, and
`remediationHints` of type `url`, `task` or `authorization_remediation`. "A JSON-RPC error that expresses
an authorization denial MUST use the error code `-31403`." It "applies to protocol revision 2026-07-28",
on every transport.

Where it overlaps:

- **The ask.** Its "Returned Remediation at a URL" is "an `InputRequiredResult` whose `inputRequests` carry
  a URL-mode elicitation, with the envelope in its `_meta`", and with a `url` hint. Our 2026-07-28 ask
  (SPEC §5.1) has the same shape, with our `agent_policy_refusal` body under our own `_meta` key and the
  proof as `requestState` (§5.4). Its two extra rules already hold for us: the result carries only the
  remedy's elicitation, and every `InputRequiredResult` for the call carries the denial until the person
  answers (§5.3).
- **Who approves.** "A server MUST NOT offer a remedy at a URL in place of a decision that policy requires
  from someone other than the requester." In Allenwrench the person who approves is the token's `sub`, the
  person the agent acts for, and the agent is `act.sub` (SPEC §3.3), so our confirmation is a remedy at a
  URL and this rule fits. Its examples of such a remedy include "confirming with a passkey", which is what
  our page does, and Deferred Calls requires what §5.1 already does: the server "MUST establish that the
  user who completes the interaction is the principal" of the call.
- **The binding.** Deferred Calls binds a call waiting on a remedy to "the effective arguments", the tool,
  the objects it acts on, the caller (subject, client and delegation chain) and its delegated authority,
  all held by the server: "The client carries only the server-generated `taskId`. The server MUST NOT
  require the client to read, store, or forward any authorization artifact." Our proof (SPEC §5.4) binds
  the approval to the agent key, the action and the exact arguments, and is held by the client for the
  retry, which the agent can check too. The returned form, which is ours, allows state on the client: it
  "travels with the response that expressed the denial, such as `requestState`".
- **A wider grant.** Its `authorization_remediation` hint carries RFC 9396 `authorization_details` "built
  from the failed request", for a new credential. Our refusals carry nothing like it: `action_not_allowed`
  and `over_limit` say whether the token is out of date (`token_out_of_date`, SPEC §6), and the agent
  refreshes from the same grant (§3.4, §7.2); a wider grant is something the person sets at their AS.
  `authorization` (the RFC 9728 metadata URL) is the only pointer we give.

What it doesn't cover: the policy file (§1), spending limits and held spend (§4.3; its only amount is an
example of a grant with a ceiling), binding the token to the agent's key (§3.3; it mentions RFC 9421, but
only as a way for a client to check that a denial came from the server), the 2025-11-25 `-32042` ask, the
in-band refusal with a card pushed by CIBA (§5.5), and anything the site sends first (§11; Deferred Calls
uses `notifications/tasks` about a call the client made). It does add one thing we have no form for:
deferring the call to a task that the server runs once the remedy is complete.

Three places where the mapping isn't settled. The owner raised the first two with the authors on
2026-12-26 ([comment](https://github.com/modelcontextprotocol/ext-auth/pull/43#issuecomment-8102238598)).

- A CIBA ask (§5.5) is the person's own approval, made away from the client. It is not a URL remedy, and
  "approval" there means someone other than the requester. The nearest value is `undisclosed`, under
  which the client "MUST NOT retry the request unchanged until it learns that the remediation is
  complete", but the retry is how our agent learns it (§5.3). The returned form comes close: an
  `InputRequiredResult` with the envelope "can omit `inputRequests` and carry only `requestState`, for
  example to ask the client to retry while an interaction that the user accepted is incomplete". But it
  gives no retry interval, and its only hint for that result is `url`, which a pushed card has none of.
- After the person says no (`confirmation_denied`), the returned form is silent: it says only that the
  result that ends the request "carries the envelope only if it is itself a denial", not which
  `remediation` value. Deferred Calls lists "Input declined, or impossible to collect" among "Other
  denials, all with `undisclosed`". Our rule, that the next call starts a new confirmation (§5.3), fits
  `undisclosed` together with "A fresh user instruction or independently triggered application action can
  initiate a new call with the same arguments", not `unavailable` ("MUST NOT retry the request
  unchanged"). What doesn't fit is the wording of `undisclosed`, which describes a remedy still in
  progress; after a no, nothing is.
- Our JSON-RPC errors use `-32010` (§6), and denials there use `-31403`.

*Options.*

- **(a) Carry our refusal inside their envelope**, keeping only our reason codes, the `display` card,
  `retry_after` and the proof under our own key. §5.1's 2026-07-28 row would add the envelope with a `url`
  hint beside `agent_policy_refusal`; the 2025-11-25 and in-band rows wouldn't change, since the extension
  doesn't apply to 2025-11-25. §6 would add a column mapping each reason to a `remediation` value, put the
  envelope in the `_meta` of every in-band tool result, and move JSON-RPC errors from `-32010` to
  `-31403`. Clients that know only Actionable Denials would learn whether to retry; ours would lose
  nothing.
- **(b) Propose our reason codes there as hint types**, so that more of §6 lives in their extension.
  Most of our reasons are not remedies (`over_limit`, `members_only`, `agent_revoked`); the ones that are
  would be candidates: a push to the person's phone, a refresh of the same grant, and a retry-after.
  §5.1 would change as in (a), and §6 would keep only what they did not take. It depends on their
  authors, and the wire would change twice.
- **(c) Keep our own format and map between them.** §5.1 and §6 stay as they are on the wire, and SPEC
  gains an informative table from each reason to the envelope a gateway would send; a site that also
  declares Actionable Denials MAY add the envelope.

*Why open:* the extension is unmerged and Experimental, and v11 is frozen. Its handling of an approval by
the requester away from the client, and of a denial that a new ask can follow, decides how well (a)
fits.

*Leaning:* (c) for review, then (a) if the extension is merged, since the envelope is added beside our
body, not in place of it. Settle the CIBA case and the `confirmation_denied` case with its authors (raised 2026-12-26). This
touches Q2 (none of its hints says when to retry; deferred tasks have `pollIntervalMs`), Q3 (it doesn't
apply to 2025-11-25), Q7 (a deferred call would let a stock client that declares Tasks follow a task
instead of making the identical retry), Q14 (the CIBA path is the one that doesn't map), Q19 (ext-auth,
where its authors work, is one more place the proposal could go) and Q20 (any change to the wire should
be made once, with the identifiers).
