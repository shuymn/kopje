# Visibility and audience

Who may see a status or an account, what a viewer filters out, who is notified and whom an author may address are
decided in one module, `src/domain/audience.ts`: SQL fragments spliced into the queries that read and write. No read,
notification or delivery path keeps its own copy of a rule. The threat model states the invariants (VIS-1 to VIS-20,
VIS-22, VIS-23, VIS-25 to VIS-32, NET-2, PUSH-3); this page states the rules and their limits.

## The viewer context

A viewer is an account id, null for an anonymous viewer or an app token, and the request time. Only the auth wrappers
in `src/domain/auth.ts` build one, after the credential check and in the same transaction. A rule that depends on time
(a mute's expiry) takes the viewer and the time together.

## The rules as the module implements them

| Rule                         | What it decides                                                                                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1 available                 | An account is unavailable while suspended (local, or remote by R38), covered by an instance `suspend` block (R38), or while its deletion runs. See "Accounts". |
| R2, R3 show and view         | Who sees a status (R2, Mastodon's `StatusPolicy#show?`) and its boosted original too (R3). See "Statuses".                                                     |
| R4 servable                  | The object endpoint, outbox and web pages serve public and unlisted statuses of available local authors to anyone, signed or not.                              |
| R5 source                    | A status's source text is its author's alone.                                                                                                                  |
| R6 history                   | Edit history follows R3, with the audience frozen at write time.                                                                                               |
| R7 filtered                  | The viewer filters an account they block, mute (while the mute applies) or whose domain they block. Nobody filters themselves.                                 |
| R8 listable                  | Mastodon's `StatusFilter`: viewable (R3), and the viewer filters neither the author nor a boosted original's author.                                           |
| R9 home                      | Home's membership and filter. See "Home and lists".                                                                                                            |
| R10 public and tag feeds     | R8 over public statuses; the tag feed and a tag's history read only public statuses' hashtags.                                                                 |
| R11 account statuses         | R2, nothing when the viewer blocks the account, and R2 with R7 for a boosted original. `exclude_direct` keeps Mastodon's `list_eligible`.                      |
| R12 listed accounts          | An account listed among others (favourited or boosted by, the directory) is available, not filtered by the viewer and not blocking them.                       |
| R13 follower lists           | Who is shown an account's followers and following, and which entries. See "Accounts".                                                                          |
| R14 account search           | Search finds an available account not on a domain the viewer blocks. Account search leaves out a moved account unless the query is its exact address.          |
| R15 notifications            | Who is notified of what, and which notifications a reader sees. See "Notifications".                                                                           |
| R16 push                     | A push is sent only for a notification R15 shows and its subscription wants, judged at record, claim and confirm time.                                         |
| R17 mentionable              | An author may mention or address an available account it neither blocks nor domain-blocks; an edit drops mentions it now blocks.                               |
| R18 reblog, R19 favourite    | The viewer may boost or favourite a status they may view (R3) whose author they do not block. See "Remote viewers" for inbound ones.                           |
| R20 reply                    | The parent is viewable (R3).                                                                                                                                   |
| R21 follow                   | Who may follow whom. See "Follows".                                                                                                                            |
| R22 addressing               | Whom a status or a boost names. See "Outbound recipients".                                                                                                     |
| R23 delivery targets         | Whom an activity of a local account reaches. See "Outbound recipients".                                                                                        |
| R24 list timeline            | A list's membership and filter. See "Home and lists".                                                                                                          |
| R25 conversations            | Direct conversations. See "Conversations".                                                                                                                     |
| R26 scheduled statuses       | A scheduled status is its owner's alone; anyone else's is not found. Once published, R1 to R25 apply.                                                          |
| R29 hashtags                 | A followed hashtag is its follower's alone and feeds home (R9). Featured hashtags are public while their account is available.                                 |
| R27 polls                    | Who sees and votes in a poll. See "Polls".                                                                                                                     |
| R28 endorsements, notes      | See "Endorsements and notes".                                                                                                                                  |
| R31 pins, conversation mutes | See "Pins and conversation mutes".                                                                                                                             |
| R32 stream delete            | Who gets a streaming `delete`. See "Streaming".                                                                                                                |
| R33 stream membership        | What each stream sends. See "Streaming".                                                                                                                       |
| R34 reports                  | See "Reports".                                                                                                                                                 |
| R35 quotes                   | How a quote and its quoted status are shown. See "Quotes".                                                                                                     |
| R36 quote policies           | Who may quote a status. See "Quotes".                                                                                                                          |
| R37 admin views              | Only the OAuth admin reads or acts through `/api/v1/admin/*`. See "Moderation".                                                                                |
| R38 instance suspension      | Remote account suspension and instance domain blocks. See "Remote suspension" and "Instance domain blocks".                                                    |
| R39 suggestions              | See "Suggestions (R39)".                                                                                                                                       |
| R40 announcements            | See "Announcements (R40)".                                                                                                                                     |
| R41 trends                   | See "Trends (R41)".                                                                                                                                            |
| R42 account warnings         | A warning is shown only through its target's own `moderation_warning` notification. See "Moderation".                                                          |
| R43 status cards             | Which statuses get a link card, and where it is shown. See "Status cards (R43)".                                                                               |
| R44 annual reports           | See "Annual reports (R44)".                                                                                                                                    |
| R45 collections              | See "Collections (R45)".                                                                                                                                       |

## Accounts

R1. An account is unavailable when it is a suspended local account, a remote account the instance suspended or a
`suspend` block covers (R38), or a remote account whose deletion has started (its `Delete`, or a 410 at its actor URI).
An unavailable account is left out of every status and account rule and shown redacted (`suspended: true`), nested in
another entity too; availability is read live with each row.

- A remote account whose deletion has started is not found by id or address (every `/api/v1/accounts/:id/...` route
  but `email_subscriptions`, lookup, `GET /api/v1/accounts`, relationships), as Mastodon 4.7's
  `Account.without_requested_deletion`; a suspended account is found and shown redacted.
- Relationships leave out unavailable accounts unless `with_suspended` is true (Mastodon's `Account.without_suspended`),
  and a deleting one either way.
- While a remote account's purge runs, its own activities are ignored, its document is not stored again, and no boost
  of its statuses is accepted nor any status of it fetched. Its blocks and mutes go last, once nothing they filter is
  left.
- A suspended local sender's queued deliveries are dropped when claimed, except retractions and its suspension's own
  actor `Update`.

R13. The viewer is shown an owner's followers and following while the owner is available and, unless the viewer is the
owner, it neither hides its network (`hide_collections`) nor blocks the viewer. An entry is listed to an anonymous
viewer and the owner always, and to anyone else unless they block or mute it or it blocks them. Familiar followers show
none for an account that hides its network, and no follower that hides its own. The ActivityPub followers and following
collections apply the rule with no viewer: a hidden network shows `totalItems` only, and a page of it answers 403
(VIS-8).

A viewer's domain block is stored normalized (lowercase, punycode, no trailing dot) and compared with an account's
normalized domain and actor host.

## Statuses

R2: the author is available; a withdrawn status (its `Delete` or `Undo` recorded, or its URI answered 404 to a pin
sync's or replies walk's fetch, while its removal runs) is seen by nobody, its author included, as Mastodon's kept
scope leaves out a discarded status; the author sees all else of their own; an author who blocks the viewer hides
everything from them. Otherwise public and unlisted are seen by everyone but a remote viewer on a domain the author
blocks (Mastodon's `author_blocking_domain?`), private by accepted followers and the mentioned, direct and limited by
the mentioned only, silent mentions included. R2 does not depend on time.

R2 and R3 decide the single status, history, write responses, replies, favourites and boosts, inbound `Like` and
`Announce`, search resolution (also leaving out an author whose domain the viewer blocks), web pages and the start of a
context's replies refresh. R8 decides the public, tag and link feeds, bookmarks, favourites, context, and status and
hashtag search.

### Received visibility

A received status's visibility is read from its addressing as Mastodon's `StatusParser#visibility` and
`Announce#visibility_from_audience` read it: Public in `to` makes it public, Public in `cc` unlisted, its author's
followers collection in `to` private, anything else direct (limited with silent recipients, VIS-2).

That followers collection, and the collections a remote quote policy names (R36), are read from the author's stored
document as Mastodon's `valid_collection_uri` stores them (the last value of a name, an array's first, an object's last
`id`, a string as Addressable writes it back), and compared with the addressing as spelled. Any other value is none,
which Mastodon stores and compares as an empty string: a `to` holding `""` is private when the author names no
followers collection. A value Kopje cannot read as Mastodon does is named by no addressing
([mastodon-deviations.md](mastodon-deviations.md), Remote collections).

### Remote viewers

A remote account is a viewer when it acts on a local status: an inbound `Like` (a favourite, a Misskey reaction or an
`EmojiReact`) or `Announce` is stored only if the actor may see the status (R3); an `Announce` must also wrap a public
or unlisted status or the actor's own (VIS-6). Mastodon 4.5 checks no read rule there; Kopje refuses the interaction
(VIS-13, VIS-15). A reply is the actor's own status: it is stored whatever the parent's author blocks, as Mastodon does,
and that author's blocks keep it out of their lists and notifications (R7, R15).

## Home and lists

Home (R9, Mastodon's `FeedManager#filter_from_home`) has the viewer's own statuses, the public, unlisted and private
statuses of accounts the viewer follows (accepted), and their direct and limited statuses that mention the viewer.

- A status that is not the viewer's also needs the follow's options: a boost needs `show_reblogs`, a post needs the
  follow's languages (if any) to include its language.
- A reply passes only when its conversation partner (`in_reply_to_account_id`, carried through self-replies) is known
  and is the author, the viewer or an account the viewer follows. A reply whose partner is unknown is left out; one
  whose parent is deleted keeps its partner.
- Home's filter then hides what R8 hides, and a status or boosted original that mentions (not silently) an account the
  viewer blocks or mutes; the viewer's own statuses pass.
- A status whose author is in one of the viewer's exclusive lists, a pending member included, is left out (Mastodon's
  `:skip_home`). That is not part of the filter: Mastodon's `FeedInsertWorker#notify?` refuses only `:filter`, so an
  exclusive member's post still notifies a follower with `notify` on.
- Home also has the public statuses, not boosts, carrying a hashtag the viewer follows, whoever wrote them (Mastodon's
  `FanOutOnWriteService#deliver_to_hashtag_followers!`), under the filter alone (`FeedManager#filter_from_tags?`). They
  include statuses from before the follow and leave when it ends (`TagUnmergeWorker`). A status home has by more than
  one way is shown once.

Mastodon filters home as statuses arrive, Kopje as it is read, so a page may come back short or empty ("Read bounds").
An account follows at most `MAX_FOLLOWED_TAGS` hashtags (Mastodon has no cap). A new follow or request is refused with
422 once the viewer has 7,500 accepted follows, or past that 1.1 times their followers (Mastodon's
`FollowLimitValidator`); pending requests, authorizing a request and a Move's follower transfer are not limited.

A list (R24, `src/domain/lists.ts`) belongs to a local account and holds the owner or accounts the owner follows or has
asked to follow (Mastodon's `ListAccount#validate_relationship`); a member leaves when that follow ends. Its timeline
(Mastodon's `ListFeed`) has the public, unlisted and private statuses and boosts of its active members: the owner, and
the members the owner follows (accepted). The follow's options apply as in home; a reply passes when its partner is
known and is the author or the owner, or by `replies_policy` (`followed`: one to an account the owner follows or of the
owner's own; `list`: one to a member, pending included; `none`: nothing more). Then home's filter applies for the
owner. Exclusive does not change the list's own timeline. To anyone but its owner a list is not found.

## Conversations

Conversations (R25, Mastodon's `AccountConversation`) are written when a direct status is stored, never worked out when
read. A local author's own direct status joins the author's conversation, read; a direct status a local account is
notified of as a mention joins that account's, unread (Mastodon's `NotifyService#push_to_conversation!`). So R15
decides who receives one, and a limited status (a silent recipient) is not a direct message.

- A conversation is keyed by its owner, its thread and its participants (the author and its mentions, not silent, less
  the owner). The thread is Mastodon's `conversation_id`, set once when a status is stored: a reply to a stored status
  takes its thread; a received status that names its conversation takes that, whatever its origin, as Mastodon does (a
  sender can only group its own statuses with others, and the participants key includes the sender); otherwise a reply
  takes the uri it names, and any other status its own uri.
- A status leaves its conversations however it is deleted; a conversation with none left is deleted. A block ends the
  blocker's conversations with the blocked account (`AfterBlockService#clear_conversations!`).
- Only the owner reads, marks or deletes its conversations. Mastodon renders the last status with no read rule; Kopje
  shows it only when the owner may still see it (R2) and it is not a boost, and otherwise `last_status: null`.

## Notifications

R15 is one rule for writing, listing and reading notifications and for sending their pushes:

- The sender is not the recipient (but for the end of the recipient's own poll and a `moderation_warning`, which
  `NotifyService::DropCondition#drop?` exempts), is available, is neither blocked either way, muted with notifications
  nor domain-blocked by the recipient, and the recipient may see the status.
- A reblog notification also needs the boost to be visible to the recipient. A mention is left out when its status
  mentions or replies to an account the recipient blocks or mutes with notifications.
- A post notification (`status`) is only for a status that is not a reply, or whose partner is the author, and only
  when home's filter passes, as Mastodon's `FeedInsertWorker` notifies only of what home shows.
- An `admin.report` is shown only while its recipient is the OAuth admin (R37). A `moderation_warning` is shown only
  when it is from its recipient and names a warning of that recipient (R42).
- An `added_to_collection` and a `collection_update` are shown while their collection is the sender's and R45 shows it
  to the recipient.
- A notification is not written for a status of a conversation the recipient mutes (R31); one written before the mute
  stays, as Mastodon drops only new ones.

The recipient's notification policy (Mastodon's `NotifyService::DropCondition#drop?` and `FilterCondition#filter?`) is
applied as `notify` writes. For each condition the recipient chooses accept, filter or drop; without a row, Mastodon's
defaults (private mentions and limited accounts filtered, the rest accepted).

- The conditions: a sender the recipient does not follow; one that has not followed the recipient for three days
  (from the follow's acceptance; one accepted before Kopje 0.10.0 from its request); an account younger than 30 days
  the recipient does not follow; a private mention from an account the recipient does not follow that answers none of
  the recipient's private mentions of it (the walk up reads the parent and at most 100 statuses above, as Mastodon's);
  a limited notification (a mention a remote `Create` tags without addressing, Mastodon's `silenced`; never one an edit
  adds) from an account the recipient does not follow; a bot sender (`BOT_ACTOR_TYPES`) the recipient does not follow.
- Only mentions, boosts, favourites, follows and follow requests are filterable, and a sender whose request the
  recipient accepted is always accepted.
- Drop writes nothing. Filter writes the notification marked filtered with no group, does not push it or join a
  conversation, and a mention opens or updates its sender's request. Every read leaves filtered notifications out
  unless asked for (`include_filtered`, or `account_id` in v1, as Mastodon's `Notification.browserable`); a read by id
  shows one.
- Accepting a request unfilters the sender's notifications and adds its direct mentions to conversations (Mastodon's
  `UnfilterNotificationsWorker`); dismissing deletes them; both in bounded batches. Requests, the policy and
  permissions are their owner's alone.

A remote status's mentions and post notifications are written when it is delivered or fetched, on any path, within the
real-time window (`src/domain/real-time-window.ts`); a fetched status's limited condition counts only its `to` and
`cc`. A status that arrives again notifies no one. Mastodon's update fan-out (`src/domain/update-fan-out.ts`) notifies
the local quoted account of the accepted quote and each active local mention lacking a kept notification, then the
local boosters and quoters, on a significant remote edit, on every accepted local edit, and on the quote-state changes
Mastodon broadcasts. So a notification refused or dropped at the time, or dismissed or cleared since, is notified then.

Clearing (`POST /api/v1/notifications/clear` and its v2 form) and dismissing a group (`POST
/api/v2/notifications/:group_key/dismiss`) record the highest id they hide; no reader then shows a notification at or
below it. Ids are never reused, so a later notification shows as usual. The hidden rows are deleted in bounded batches.
An `ungrouped-<id>` key and `POST /api/v1/notifications/:id/dismiss` delete their one notification at once.

## Quotes

A quote (R35, VIS-27; Mastodon 4.5's `REST::BaseQuoteSerializer` and `StatusFilter#filter_state_for_quote`) is shown
with the status that makes it and never widens what that status's rule passed: the quoted status is judged on its own
by R2 for the same viewer. Its state:

- no quote, or a legacy quote (a Note without `quote`, a Misskey quote) that is not accepted: `quote: null`, as
  Mastodon's `Quote#acceptable?`;
- a stored state other than accepted (`pending`, `rejected`, `revoked`, `deleted`): that state and no status, except in
  the response to its deletion (for redrafting), which shows the quoted status when the viewer may see it (R2);
- an accepted quote, in this order: `accepted` for the quoted author; `unauthorized`, with no status, when the viewer
  may not see the quoted status; for a signed-in viewer `blocked_domain`, `blocked_account` or `muted_account` when they
  block its author's domain, block or mute its author, each with the status for the client to fold; else `accepted`. A
  quoted status that is gone has made its quote `deleted`.

The embedded quoted status's own `quote` is a ShallowQuote, never a second embedded status; a boost shows its
original's quote in its `reblog`. Feeds neither include nor exclude a status for its quote. `GET
/api/v1/statuses/:id/quotes` lists the accepted quotes of a status the viewer may see (R3), under R8 for anyone but the
quoted author and R2 for the quoted author (Mastodon skips `StatusFilter` for them).

R36, who may quote:

- The policy part is Mastodon's `Status#quote_policy_for_account` over its bit flags (automatic approval in the high 16
  bits, manual in the low, each of `unsupported_policy`, `public`, `followers`, `following`): `automatic` when the
  automatic half allows public, or followers and the quoter follows the author (accepted), or following and the author
  follows the quoter; `manual` likewise for the manual half; `unknown` when either half sets `unsupported_policy`;
  `denied` otherwise and to an anonymous viewer.
- The quoter part (Mastodon's `StatusPolicy#quote?` with `Quote`'s validations): the status is not a boost, the quoter
  may see it (R3) and blocks neither its author nor the author's domain, and either it is the quoter's own and neither
  direct nor limited, or it is public or unlisted and its policy does not answer `denied`.
- An inbound QuoteRequest for a local status is decided by the quoter part alone. An object that is not a local,
  available author's public or unlisted original gets no answer, so none confirms a private status exists; a refusal
  is a `Reject`; an acceptance is the approval and adds the quoted author as a silent mention (Mastodon's
  `Quote#ensure_quoted_access`).
- A local status's policy is its author's choice or `default_quote_policy`, and 0 for a status that is not public or
  unlisted (Mastodon's `Status#downgrade_quote_policy`). A remote status takes the policy its Note states
  (`interactionPolicy.canQuote`, 0 when none) when first stored and on every `Update`.
- `quote_approval.current_user` is `denied` whenever R36 refuses, `automatic` for the viewer's own status, else what the
  policy answers. Mastodon answers by the policy alone; Kopje is stricter so a client never offers a quote the post
  would refuse. `canQuote` is advisory to receivers (FEP-044f); only the quoted author's answer approves (VIS-28).
- A local quote (`quoted_status_id`, rechecked at scheduled publication) is authorized by R36 in the writing
  transaction; a refusal returns Mastodon's 404. The quoted author is a silent recipient. A local target is accepted
  at once, a remote one waits for its author's `Accept` (VIS-28). Quoting one's own private status makes the quote
  private; a direct quote of another author's status must mention them.

## Follows

R21: the viewer may follow an available account other than itself that has not moved (or whose move names no account
the presenter shows as `moved`), with no block either way and no domain block by the viewer.

- The follow API judges it after availability (404) and before an existing follow is read, so a refused follow (403)
  changes none of its options. A target whose move is being resolved is held: 503, nothing written.
  `/authorize_interaction` answers a refusal as `refused` and a hold as `pending`, on HTTP 200.
- The rule also decides each follower a `Move` carries (a refused one keeps its follow of the source and its lists; a
  target that has moved or whose move is being resolved takes none) and a held `Follow`'s replay ("Held handshakes").
- An inbound `Follow` is rejected when the target blocks its actor or its domain, and taken as any other when the actor
  blocks the target (Mastodon's `follow.rb:18`).
- Unlocking accepts the pending requests as authorizing does, without its `follow` notification, passing over an
  unavailable requester or one the target blocks or domain-blocks, which stays pending.

## Streaming

The streaming API (`src/domain/streaming.ts`) judges each message when it is made, never when the write is journaled
(R33). "Positioned at x" is the REST read with `max_id` just above x and `limit` 1: its predicates, cursor and windows.

R33, what a stream sends, re-authorizing the token each time:

- `notification` when the notification list positioned at it shows it;
- `update` on `user` when home positioned at it shows it within the real-time window; on `list:<id>` when the viewer's
  list positioned at it does; on a `public*` or `hashtag*` stream when that timeline positioned at it does (R8) and it
  mentions no account the viewer blocks or mutes, as Mastodon's streaming server drops it;
- `status.update` (an edit, a change of its quote's state or of a local status's quote policy) where `update` would go,
  or under a notification scope where the mention would; not for a change through `/interaction_policy` or a quote's
  acceptance by its `QuoteRequest`, which Mastodon sends with `skip_notifications`;
- `conversation` on `direct` for the viewer's own conversation, as the list presents it (R25), at most its 20 newest
  changes;
- `notifications_merged` under a notification scope, when no accept job is pending;
- `announcement`, `announcement.reaction` and `announcement.delete` on `user` under a status scope, the same for every
  listener (R40).

The `public*` and `hashtag*` streams carry public statuses, not boosts, the public one no replies to others (a
hashtag's keeps them, as Mastodon's `TagFeed`; `hashtag:local` local statuses only). A status is presented as REST
presents it to the viewer, unlike Mastodon's rendering of these streams for no viewer
([mastodon-deviations.md](mastodon-deviations.md), feed streams).

Accepted difference: a positioned read agrees with a page read from the top for every per-row predicate but home's
followed-hashtag windows, so a followed hashtag's post behind 40 or more newer posts the viewer's home hides is sent
though the first page of home leaves it out. It is what `max_id` paging returns, and the post passes R9.

R32: a `delete` is decided by what was captured once, before a status's audience first changes and outside any batch:
each listening account that may view the status (R3), with up to 40 of its boosts the account may view that it or an
account it follows made, and the account's lists that showed them; for a public status that is not a boost, the
public, local, media and subscribed hashtag feeds it reached. A `delete` on `public*` or `hashtag*` is the status's
alone, never a boost's, as Mastodon's `RemoveStatusService` publishes it. Unlike Mastodon, an author who blocks the
viewer sends them no `delete`. Kopje also deletes at most 40 boosts per viewer and sends none for an account's purge
([mastodon-deviations.md](mastodon-deviations.md), Streaming). `test-node/layering.test.ts` inventories the capture
sites.

## Pins and conversation mutes

Pins and conversation mutes (R31, `src/domain/status-actions.ts`, Mastodon's `StatusPin` and `ConversationMute`) act on
a status the viewer may see (R3; anything else is not found).

- A pin is of the viewer's own status, not a boost, direct or limited, at most five (`StatusPinValidator`; RES-4 in
  [threat-model.md](threat-model.md)). Pins are public: `?pinned=true` reads them under R11; the actor's `featured`
  collection serves them as the object endpoint does (R4), the uri alone of a private one, as Mastodon's
  `CollectionsController`; pinning and unpinning send an `Add` or `Remove` to the followers (R23).
- A conversation mute is its owner's and names a thread. It shows as each status's `muted` (a boost's own thread, as
  Mastodon gives a boost its own conversation) and stops new notifications about the thread (R15,
  `NotifyService#conversation_muted?`).

## Endorsements and notes

Endorsements (R28, Mastodon's `AccountPin`) are the accounts a local user features while it follows them (accepted).
They are public: an account's to anyone, nothing while the owner is unavailable, and of the endorsed accounts only the
available ones. No block, mute or hidden network changes the list, as in Mastodon 4.5. They are not federated (Mastodon
4.5's actor has no endorsements collection). A private note is shown only to its author, as the `note` of their
Relationship with the account.

## The profile directory

`GET /api/v1/directory` lists the discoverable accounts R12 lists to the viewer, as Mastodon's `Account.discoverable`
with `not_excluded_by_account` and `not_domain_blocked_by_account`. A remote actor's `discoverable` is read through
Rails' boolean cast; nothing published is not listed. A moved account is no entry, whatever its target.
`order=active` orders by the newest public, unlisted or private status, accounts without one last; `order=new` by id. A
page reads a window of `DIRECTORY_WINDOW` times offset plus limit entries, so when R12 hides more than half of it the
page comes back short ([mastodon-deviations.md](mastodon-deviations.md), Profile directory). An offset above
`MAX_DIRECTORY_OFFSET` answers no accounts.

## Scheduled statuses

A scheduled status (R26) is not a status until published: no read, notification or delivery path reads
`scheduled_statuses` (the architecture test). The cron publishes it through the path of an immediate post, in the
transaction that deletes the row. Its uploads are held, so no other post attaches them and the sweep of unattached
uploads leaves them.

## Polls

A poll (R27) is shown with its status, and its API id is its status's: `GET /api/v1/polls/:id` and its votes answer 404
when the viewer may not see the status (R3).

- A signed-in read of a remote poll refreshes it only for a reader who may see the status
  ([mastodon-deviations.md](mastodon-deviations.md), "Polls").
- Who may vote (Mastodon's `PollPolicy#vote?`): the status is viewable and the voter blocks neither its author nor the
  author's domain. A remote vote (a Note naming a choice in reply to a local poll) passes the same rule, where Mastodon
  checks none, and is never stored as a status.
- A poll shows its counts (`hide_totals` hides them from everyone, the author included, until it ends, as
  `Poll#show_totals_now?`) and the viewer's own votes, never who voted.
- Its end notifies its local author and local voters (`poll`, from the poll's author). Its `Question` goes to its
  status's audience (R23), and its Update of counts also to the remote voters of a public or unlisted status; a local
  vote in a remote poll goes to the poll's author alone.

## Reports

A report (R34, Mastodon's `Report` and `ReportService`) is its reporter's, answered once, to its reporter; only the
OAuth admin (R37) reads it otherwise.

- A report names an available account and only statuses of it the reporter may see by R11; any other makes the whole
  report not found, as Mastodon's `.find`. The reporter's own block of the account hides nothing there
  (`AccountStatusesFilter#blocked?` reads only the account's block of the reporter).
- Forwarded, it becomes a `Flag` from the instance actor (so it names no local account), with the reporter's comment
  and the uris of the account and its reported statuses ("Outbound recipients").
- A remote server reports by a `Flag` (Mastodon's `ActivityPub::Activity::Flag`): each local account it names (or
  remote one, with a named status replying to a local account) gets a report, once. Its statuses are admitted as
  Mastodon's `ReportService#reported_status_ids` for a remote source: the account's public or unlisted originals,
  private ones while it has an accepted follower on the reporter's domain, and any that mentions an account there.
  Their `status_ids` are metadata shown only to the admin. `reject_reports` refuses the Flag ("Instance domain
  blocks"), and one actor's unresolved reports are capped (RES-7).
- A report notifies the OAuth admin (`admin.report`, Mastodon's `ReportService#notify_staff!`) when no other report of
  the account is unresolved; the admin's own report notifies nobody. The notification leaves every read, stream and
  push when `admin_email` changes, and comes back with the match.
- A remote account's purge deletes the reports of it and their notifications. A reported status deleted later stays
  named by its id.

## Moderation

R37: the OAuth admin is the one local account whose email matches `admin_email` (`src/domain/admin-authority.ts`,
failing closed), acting through a token covering the route's admin scope and only for the permissions in
`ADMIN_PERMISSIONS`, checked in the operation's transaction.

- Reports: the admin lists, resolves, reopens, assigns and re-categorizes them, each write logged in its transaction,
  and sees a report's statuses only while its reporter may still see them (Mastodon shows them all), presented with the
  admin as the viewer. A resolved report shows `action_taken` to its reporter.
- Accounts, with manage_users (`src/domain/admin-accounts.ts`): every account, a local one with its email and role, a
  remote one with a missing user's fields null, an unavailable one as suspended. The filters are Mastodon's
  `AccountFilter`, read as each version's controller reads them; Fedilab's v1 names sent to v2 are read as v1's.
  `enable`, `unsilence` and `unsensitive` change nothing and are logged; `approve` and `reject` are refused.
- Local suspension (`src/domain/suspension.ts`): the admin suspends and unsuspends a local account other than its own;
  the Access admin unsuspends too. A suspension makes the account unavailable at once, refuses every token and code
  issued before it (also after the unsuspension), resolves the reports on it frozen at its time, and sends an `Update`
  of the redacted actor; the unsuspension sends one of the full actor. Both reach Mastodon's `AccountReachFinder`
  audience: accepted remote followers, the remote accounts its newest 200 statuses of the two days before mention (at
  most 2,000), those it followed or asked to follow in those two days (at most 2,000 each), and those that reported it.
- R42: an action of type `none` warns a local target other than the admin. Its `status_ids` are copied from the report
  named and may name statuses the target cannot see (as in Mastodon); no content is shown, and a restored row linked to
  another account shows nothing.

### Remote suspension

The admin suspends a remote account (R38, `src/domain/remote-suspension.ts`), as Mastodon's `SuspendAccountService`.

- It is unavailable from the suspension's commit, listed under `status=suspended`, and unsuspended through
  `POST .../unsuspend` (403 when the instance did not suspend it). Kopje does not fetch the account again at
  unsuspension, as Mastodon does.
- A job resolves the reports frozen at the suspension (VIS-29's fence), then ends the account's accepted follows of
  local accounts up to the follow frozen at the suspension, each with a withdrawing `Reject` (VIS-3) to the follower's
  current personal inbox alone, as Mastodon sends it (`inbox_url`): a Follow's answer matters to the follower's server
  only. Its requests are kept, as Mastodon's `reject_remote_follows!` keeps `FollowRequest`s, but hidden from the
  request list and count, and authorizing one is refused.
- Severing deletes the follower's `follow` and `follow_request` notifications and records its `Follow` id as retracted
  (ID-7). Each round writes at most `MODERATION_ROUND_ROWS` rows.
- Local accounts' follows of it are kept. A pending one's `Follow`, and a local account's `Reject` of its request, are
  held and sent once it is available again ("Held handshakes"); other content to it is dropped at send time (VIS-30).
- An unsuspension ends the job; a suspension again, also of an account already suspended (Mastodon's `suspend!` runs
  again), restarts it from its reports with fresh bounds. Once the job ends, availability is a function of the final
  decisions alone; which follows were severed is not, since severing is never reversed, as in Mastodon.
- Unsuspending an account a `suspend` block still covers answers 200 and converts the suspension to the domain's: the
  account stays unavailable, and its job severs both ways, requests included, as the domain job does. Suspending it
  again keeps local follows of it. An account held only by a domain mark answers 403: lowering the block lifts it.

Inbound, a verified document of an individually suspended actor updates only its inboxes, so the job's `Reject` reaches
a current inbox. Then only its `Delete`, `DeleteActor`, `Undo` and `Reject` apply, which only remove state; anything
else is ignored (reason `actor-suspended`). Mastodon also applies its `Update`; Kopje does not. Through the API,
following an unavailable account answers 404, and so do authorizing and rejecting its request. Nothing of an unavailable
account's profile, keys, domain or statuses is stored or refreshed, on any path.

### Local custom emoji

Local custom emoji are instance data shown to anyone, as Mastodon's: `GET /api/v1/custom_emojis` lists the enabled ones
shown in the picker, and `GET /emojis/:id` serves any local emoji's `Emoji` object, disabled ones included (Mastodon's
`CustomEmoji.local.find`). The snapshot a status or account keeps is shown only where its status or account is (R1, R3).

### Announcements (R40)

Announcements are the Access admin's (AUTH-5) and shown, while published, to every signed-in local user alike, as
Mastodon's `Announcement.published`. A draft, scheduled or unpublished one is not listed and answers 404 to the dismiss
and reaction routes. A viewer's own are its dismissal (`read`) and its reactions (`me`); counts are everyone's.
Mentions resolve when read, to available accounts only (R1). The stream carries the same to every listener (R33).

### Trends (R41)

Trends (`src/domain/trends.ts`) are worked out by the cron from what the Store holds (MD-5). Reviews, the per-author
maximum and the 200-row bound are the same for every viewer.

- A trending status is a public original that is not a reply, without a content warning and not sensitive, in a
  language Mastodon supports, published, by an available and discoverable author anyone may see, quoting nothing or a
  present, public, plain status by such an author. So the anonymous list is a subset of the anonymous public timeline,
  and a signed-in viewer's is that list less what R8 filters for them.
- Hashtag names and counts come only from public originals of available accounts (VIS-12).
- A link (a card's final URL) is counted from plain public originals of available authors and their public boosts by
  available boosters; no other post changes a count, score or `history`. A listed link is allowed now (its review, else
  its publisher's by the longest reviewed suffix, never the default) and shows the card of the newest of its 8 newest
  public copies that is an appropriate card on a public original by an available author.

The link timeline (Mastodon's `LinkFeed`) is open while trends are on and only for a link listed and allowed now;
otherwise it answers 404 (MD-5). It applies R8 with no viewer to the link's public copies and shows public originals by
discoverable authors who have not moved: replies, content warnings and sensitive posts included, never a boost.

### Status cards (R43)

A status's link is fetched and its card kept only while it is an original, public or unlisted, by an available author,
with no shown attachment and no quote. Private, direct and limited statuses' links are never fetched (Mastodon fetches
every visibility). The presenter shows a card on a public or unlisted status only, never on a boost's row or a quoted
status, and `missing_attribution` only to a signed-in viewer, `true` only for the card's unverified author. A local
Note lists its card as a FEP-8967 `Link` only where the presenter shows it.

### Suggestions (R39)

Follow suggestions (`src/domain/suggestions.ts`, Mastodon's `AccountSuggestions`) come from friends of friends, the one
source Kopje has data for (`FriendsOfFriendsSource`).

- A source is an accepted follow of the viewer whose following R13 shows them. Mastodon asks only about the hidden
  network; Kopje never counts an edge the viewer could not read in that list (VIS-8).
- An edge is an accepted follow of a source. Its target is a candidate when it is someone else, discoverable, not moved
  and no move being resolved, neither followed nor requested by the viewer, not dismissed, and listed by R12. Mastodon
  also leaves out silenced and memorial accounts, which Kopje does not record.
- Candidates rank by counted edges, then by follower count (lowest first; a remote account's from its followers
  collection, 0 until synced), then by id (newest first). The first `SUGGESTIONS_KEPT` are kept and a request answers
  `offset` and `limit` of them (`[]` past them, where Mastodon answers 500). There is no cache, so an offset is stable
  only while the follows, blocks, mutes, dismissals and moves stay as they were.
- v2 wraps each account as `{"source": "past_interactions", "sources": ["friends_of_friends"], "account": ...}`.
- A dismissal (`DELETE /api/v1/suggestions/:id`) answers `{}` whatever the id, as Mastodon does.

The graph is bounded: the viewer's `SUGGESTION_SOURCES` newest sources (one R13 hides takes its slot), each source's
`SUGGESTION_EDGES_PER_SOURCE` newest edges, and the first `SUGGESTION_EDGES` edges in that order; each candidate is
judged by R12 before the ranking, so a hidden account cannot change who else is shown. So the answer is not a prefix of
Mastodon's.

Accepted leak: an edge to an account the viewer is not shown takes a slot, so whether a candidate behind it is counted
can tell the viewer that a source's newest edges hold one more account than its following list shows them. It tells
neither which account nor why.

### Annual reports (R44)

Annual reports (`/api/v1/annual_reports`, Mastodon's `AnnualReport`) are their owner's alone: another account's year
answers as a year without a report (404 `Record not found`), and `state` and `generate` read the caller's own year. A
report counts the owner's statuses of the year that are not withdrawn, boosts included, as Mastodon's sources read the
kept statuses. Its top status is shown only while the owner may view it (R3); otherwise `by_reblogs` is null and
`statuses` empty (VIS-12). The followers count takes every accepted follow of the owner dated in the year (by
acceptance, or by request when accepted before Kopje 0.10.0); it names nobody.

### Collections (R45)

Collections (`src/domain/collections.ts`, Mastodon's `Collection` and `CollectionItem`) are a local account's lists of
accounts it features.

- Found while its owner is available; otherwise not found by its id, where Mastodon 4.7.7 answers 403, and listed
  nowhere, the owner's list answering 404 as Mastodon's does for a suspended account.
- Shown (`CollectionPolicy#show?`) to an anonymous viewer and to any account its owner neither blocks nor
  domain-blocks; one the owner blocks gets 403 by its id and `{"collections": []}` for the owner's list. The owner's
  list shows only discoverable collections but to the owner; a non-discoverable one is still shown by its id.
- Its items (`Collection#items_for`) have an available account the viewer does not block; the owner sees them pending
  or accepted, anyone else accepted. An unavailable member is left out where Mastodon shows it. An item of a remote
  collection is shown only while its owner lists it, or to its own member, where Mastodon shows an accepted item to
  everyone at once (ID-6, ID-9).
- `in_collections` lists the collections holding an item of the viewer, who must be the account asked about.
- A local collection's public page reads it with no viewer, so a non-discoverable collection shows only its accepted,
  available members; a remote collection is not found there.

Consent (`AccountPolicy#feature?`, `feature_approval.current_user`): an account may be featured only when its answer to
the owner is `automatic` or `manual`.

- A local account answers by Mastodon's policy (anonymous: `denied`; `denied` unless discoverable; while locked,
  `denied` unless the viewer follows it or is it; else `automatic`); a remote one by its actor's `canFeature`
  (`missing` while unset, then by each half's public, followers and following, `unknown` with an unsupported half);
  either way `denied` when either blocks the other or the account is unavailable.
- A remote account that consents is added `pending`, asked with a `FeatureRequest`, and shown once its server accepts
  (ID-6). A local account a remote owner asks is decided by the same rule while it holds no row there; once accepted,
  the row is its consent, and later requests of that owner for that collection are accepted while it stands (ID-6,
  ID-9).
- Every account answer shows the answer to its viewer as `feature_approval.current_user` (`denied` with no viewer), the
  viewer taken from the Store's judgment of the token.
- A block by a local account revokes its items in the target's collections and deletes the target's items in its own;
  a revoked item in a remote collection sends the authorization's `Delete` to that owner alone. An inbound `Block`
  changes no item; R45 hides the blocked side's view.
- `added_to_collection` and `collection_update` (which replaces the member's earlier one) go to local members, never
  the owner, presented as R45 shows the collection to them.

A status's `tagged_collections` are the collections it tags that R45 shows the viewer, on an original and a quoted
status (a boost presents `[]`). A collection is shown or named by a status only while a status can tag it: its owner is
available and its texts are well-formed UTF-8; a local one is stored as local with a local owner and the collection
route's path; a remote one is on its owner's origin, not the instance's domain, and within its writer's bounds. So a
restored row no writer would store is neither shown, listed nor authorized. The writer applies the same rule before
taking a post's first four.

A local collection's id is `<actor id>/collections/<id>` from its owner's stored actor id, never from a request's host.
A link, a Note's tag, a Flag's object and `resolve=true` name a collection by one resolver: a local collection by that
id, or by an address on the instance's domain whose GET serves it; any other URL on that domain names none, and a URL
that names a local collection names no remote one. A local status's activities name the collections it tags by id
alone; a fetch of the id is judged by R45 for the fetcher, so a server may still read it with another key.

Over ActivityPub (FEP-7aa9, `src/domain/collection-documents.ts`) each document is judged by R45 for the fetcher: the
remote account whose stored key the signature's `keyId` names, unverified, since every document is also served unsigned
and naming a key only narrows the answer. A document is not found to a fetcher the owner blocks or domain-blocks, and
but for an authorization also while the owner is unavailable. An authorization is served then, where Mastodon 4.7.7
answers 404 ([mastodon-deviations.md](mastodon-deviations.md), Collections); it exists only while its item is accepted
and its member local and available, and is not found to a fetcher the member blocks. Member lists and counts hold only
accepted, available members. Each change of a local collection goes, signed by its owner, to its followers and the
collection's pending and accepted remote members (R23), an item's `Remove` also to its member; a suspension sends
nothing.

## Filters

A viewer's filters (Mastodon's `CustomFilter`) are not a visibility rule: a read selects what the rules let the viewer
see, and the presenter reports in each status's `filtered` every active filter of the viewer that matches it, whatever
its context and action, as Mastodon's `StatusRelationshipsPresenter`. Nothing is removed on the server, so pages and
cursors are the read's. A filter matches by keyword in the spoiler text, text (a remote status's as Mastodon's
`PlainTextFormatter` extracts it), poll choices or media descriptions of the original, with `whole_word` as Mastodon's
regex reads it, or by a status it names. A filter status can be added only for a status the viewer may view. Matching
is bounded per status and per response (VIS-18; [mastodon-deviations.md](mastodon-deviations.md), "Filters").

## Outbound recipients

R23 decides whom an activity of a local account reaches and R22 whether it names an addressed account, both by the
activity's kind:

| Kind       | Activities                                                                                           | Followers                                                                                | Addressed accounts                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| content    | `Create`, `Update` of a status or a collection, `Announce`                                           | accepted remote followers, less unavailable ones and those on a domain the signer blocks | remote, less unavailable ones and those the signer blocks or domain-blocks |
| retraction | `Delete`, `Undo` of anything, a `Reject` that ends an accepted follow                                | every accepted remote follower                                                           | every remote account of the audience, blocked or not                       |
| other      | `Update` of the actor, `Like`, `Follow`, `Accept`, a `Reject` of a request, `Block`, `Add`, `Remove` | every accepted remote follower                                                           | every remote account of the audience                                       |

- A retraction also reaches every inbox that received, or may still receive, what it withdraws. So a `Delete` reaches a
  follower who has left or been blocked since, and the `Undo` of a boost reaches the original's author even when the
  booster blocks them.
- Kind other follows Mastodon 4.5: none of it is filtered by block or domain block (`FavouriteService`,
  `FollowService`, `BlockService`, `RejectFollowService`, and `UpdateDistributionWorker`'s `followers.inboxes`). A
  domain block instead ends the follows with the domain (Mastodon's `AfterBlockDomainFromAccountService`); until then a
  follower there gets profile changes but no content.
- A `Flag` (kind other) goes to the accounts Mastodon's `ReportService` chooses: the reported remote account when its
  domain is among `forward_to_domains`, and the remote accounts on those domains that the reported statuses reply to,
  less any whose inbox is the reported account's. It is the one activity signed by the instance actor (DATA-7).

Targets: followers and accounts in `to` or `cc` by shared inbox, a silent recipient by a copy at its personal inbox
(VIS-2), and the recipient of an activity without `to` by shared inbox, else personal inbox (R38's severing `Reject` by
personal inbox alone). A follower's or voter's inbox is used only when it is text of 1 to 4,096 UTF-8 bytes without
NUL; otherwise the recipient reaches nothing. Kopje stores at most 2,048 bytes of an inbox, so only an import or an
older release holds such a value. The signed `Delete` of a public or unlisted status is addressed to Public alone but
reaches the targets its unsigned form would, each getting the signed body unchanged (VIS-2's exception, VIS-3).

A remote author's proven `Delete` of a public or unlisted original that local accounts boosted or quoted is forwarded
through each of them (VIS-3, with its gaps), one at a time (RES-6): their boost and public, unlisted or private quotes
reach the owner's followers by shared inbox and every inbox that received them; a direct or limited quote reaches only
the inboxes it was delivered to, so no server that never received it learns of it. The forwarded activity is the remote
author's, so its `to` decides no target. It is a retraction. A direct or limited boost and a withdrawn quote forward
nothing.

### Instance domain blocks (R38, VIS-30)

The instance's domain policy (Mastodon's `DomainBlock`) is written by `src/domain/instance-domain-blocks.ts`, each write
in one transaction that fetches nothing. A block names a normalized domain with severity `suspend` or `noop`.

- **The admin API.** The OAuth admin (VIS-29) manages blocks through `/api/v1/admin/domain_blocks`, each write logged.
  Beyond Mastodon's refusals, a create or update answers 422 for severity `silence` (not built; also Mastodon's default
  when none is sent) and for a comment longer than `MAX_BLOCK_COMMENT`. On create, a raw domain longer than
  `MAX_DOMAIN_INPUT` is refused before normalizing, a normalized one past Mastodon's 255 characters or 63 per label is
  invalid, and one deeper than `MAX_BLOCK_LABELS` is refused. `reject_reports` refuses inbound Flags whose reporter's
  stored domain the block rules (R34). `obfuscate` changes only how the public list shows the domain.
- **reject_media** (Mastodon's `DomainBlock.reject_media?`): read from the domain's ruling block, so a nearer block
  without it exempts its subdomains. It decides no visibility, only what is cached and shown, by the account's stored
  domain alone, as Mastodon judges `account.domain`. From the block's commit no file of such an account, nor of an
  emoji named for a ruled domain, is cached, and cached files are deleted. The presenters show its account with the
  default avatar and header and no emoji, and each attachment as Mastodon shows one it never downloaded (`type`
  `unknown`, `url` and `preview_url` on `/media_proxy/<id>/...`, which answer 404, `remote_url` kept). A stored domain
  past `DNS_NAME_UTF8_BYTES` bytes is unruled. An HTTP cache runs out its stated lifetime
  ([mastodon-deviations.md](mastodon-deviations.md), Media). A block with only `reject_media` is not publicly listed.
- **The public block list** (`GET /api/v1/instance/domain_blocks`). A suspended user's token gets 403 first. Then
  `show_domain_blocks`: `all` to anyone, `users` to a user's valid token, `disabled` (also when unset) to no one, with
  Mastodon's empty 404; an unknown, expired or app token reads as anonymous. It lists suspend blocks in domain order as
  `{domain, digest, severity, comment}`: `domain` obfuscated as Mastodon's `DomainBlock#public_domain` when set,
  `digest` the SHA-256 of the stored domain, `comment` the public comment when `show_domain_blocks_rationale` shows it
  by the same rule. The private comment is never shown. The digest lets anyone test a guessed domain, as on Mastodon.
- **The admin measures** (`src/domain/admin-measures.ts`; Fediblockhole reads `instance_follows` before a strict
  block) count by walks of at most `MEASURE_ROWS` candidates, `MEASURE_DOMAINS` domains with `include_subdomains`, and
  answer 422 beyond, never an undercount. A series has at most `MEASURE_DAYS` points and a request at most
  `MAX_MEASURE_KEYS` keys, so the answer stays under 400 KB; all nine keys read at most 576,123 rows with 1,000 local
  accounts, the deployment assumption, within 700,000 with a cold Store's reads (`test/admin-measure-helpers.ts` and
  `test/admin-measures-bounds.test.ts` derive them).

- **Precedence.** The rule of a host is the block on the host or its nearest parent (Mastodon's
  `DomainBlock.rule_for`). A host is covered when its rule is a `suspend`, so a child `noop` exempts its subtree.
  Creating a block follows Mastodon's refusals: a domain already blocked, or one whose ruling block is at least as
  strict (`stricter_than?`). An update checks no conflict and may set any severity.
- **Host keys.** A URL's host is ruled as one key everywhere: lowercase, punycode, without the port and every trailing
  dot (`src/platform/domain-name.ts`, and in SQL `audience.ts`); a stored domain too. So `blocked.example..` is ruled as
  `blocked.example` on every path. Mastodon drops a single trailing dot
  ([mastodon-deviations.md](mastodon-deviations.md)).
- **The label bound.** A stored block has at most `MAX_BLOCK_LABELS` (8) labels (the table's CHECK), so a host's rule
  is among its suffixes of at most 8 labels. The rule is by bytes: a key's rule is that of the nearest block equal,
  byte for byte, to one of its literal-dot suffixes of 2 to 8 labels before its first NUL. A restored key that is not
  valid UTF-8 ([dump-format.md](dump-format.md)) is judged by the same rule. A host past 1,012 bytes is never walked
  and is covered: no server's name is longer (DNS's longest is 253 octets, RFC 1035 §2.3.4, each code point at most 4
  UTF-8 bytes).
- **Availability.** A remote account is unavailable when a block covers either its stored domain or its actor id's
  host, read live in every statement; no mark is read. While no `suspend` block exists, the rule costs one constant
  seek.
- **The domain job and its marks.** A write that moves hosts into or out of `suspend` coverage resets a domain job,
  frozen at the newest follow. Its rounds reconcile the domain marks, which serve only the admin's lists:
  - **clear:** a mark no block covers any more is cleared; a permitted refresh of a marked account clears it too.
  - **mark** (while a `suspend` block exists): every covered account that is not individually suspended is marked and
    severed both ways up to the bound: its follows of local accounts (an accepted one with a `Reject` to its personal
    inbox, a request deleted without one, as Mastodon's `DeleteAccountService`) and local accounts' follows and
    requests of it, each with its `Undo`. An individually suspended account is skipped, so its local follows are kept
    ([mastodon-deviations.md](mastodon-deviations.md), remote suspension).
  - **Limit (imported lists):** a covered account leaves a local follower's lists before the follow ends, at most 257
    rows a round, and nothing restores them; a follower imported with more lists that include it needs several rounds,
    and if the block is lifted meanwhile the follow can survive with some memberships removed.

  No account is stored or moves into a covered domain, so the last walk finds every covered account. Once all jobs
  drain, marks and availability are a function of the final decisions alone; severing is never reversed. Each round
  reads at most `MARK_WINDOW` accounts or `CLEAR_ROUND` marks and `SEVER_ROUND` follows, and writes at most
  `MODERATION_ROUND_ROWS`.

- **The admin's lists.** While the domain job exists, `status=active` and `status=suspended` answer 503 with
  `Retry-After: 30` and "moderation in progress, try again", never a short page. Searches read the live rule.
- **For operators: how long marking takes.** On the benchmark store (1,000,000 accounts over 1,000 domains), a walk of
  the whole store is about 500 rounds, 3 to 6 s of Store time and 125 Queue messages back to back, and the lists answer
  503 that long. A block covering many accounts marks about 100 a round: about 80 s of Store time and 2,500 messages
  per million accounts it covers. The cron resumes the rounds if a message is lost.
- **Deliveries.** The send-time check refuses a covered inbox host, and a row all of whose listed hosts are covered;
  retractions still go, and a refused handshake is held ("Held handshakes").
- **Fetches (advisory).** The Worker asks the Store before each request, a redirect's included, and makes none to a
  covered host. A block committing between that read and the request costs that request, whose result the writes
  refuse.
- **Writes.** No account whose actor host or domain is covered is stored or refreshed (not even its routing), and
  nothing of a covered account is stored.
- **Inbound.** For an actor on a covered host, or whose stored account is covered, the Worker ignores everything but
  `Delete`, `DeleteActor`, `Undo` and `Reject` before any fetch, and verifies those only against a key the Store
  already holds, with no fetch (a rotated key fails). The Store holds such an actor as an individually suspended one,
  without the routing refresh; one with no stored row is ignored. An envelope that names no single actor, id and type
  is checked with stored keys only: without a valid signature under one it is refused (401, ID-1), and with a key id
  the Store does not hold it is ignored.

### The send-time check (VIS-30)

Each target also records the recipients behind it, because an inbox says nothing about the accounts it serves and may
be on another host than theirs. A target lists up to 16 accounts and their hosts; above 16 accounts it is marked `many`
("not all unavailable"), and above 16 hosts it lists none. A target that also serves an inbox with unknown recipients (a
retraction's earlier receivers) has none.

At the claim, and again right before each POST (the RFC 9421 retry of a POST answered 400 or 401 included), a row that
is not a retraction is dropped when:

| Rule     | Refused when                                                                            |
| -------- | --------------------------------------------------------------------------------------- |
| sender   | the signer is unavailable (R1), but for its own suspension `Update`                     |
| inbox    | an instance domain block covers the inbox's host                                        |
| accounts | it lists accounts, and none of them exists and is available (R1)                        |
| domains  | it lists hosts, and an instance domain block covers every one                           |
| original | it is an `Announce` whose boosted original is gone, or whose author is unavailable (R1) |

A purged recipient counts as gone. A shared inbox that also serves an available recipient is sent. A row without
provenance, or with provenance only an import stores, gets the sender and inbox rules only. A recipient covered only
through a stored domain that differs from its listed host counts as not covered at a shared inbox; a row without
provenance to a gateway inbox for a blocked domain is judged by the gateway's host. The oracle's `sends` in
`test/policy-model.ts` states the rule.

#### Held handshakes

A dropped row is deleted with its intent; what a follow still owes is kept apart, one hold per follow at most, ended by
any change of the follow.

- **Held.** A row the check refuses for a reason other than its sender holds its follow, rechecked
  `HANDSHAKE_RECHECK_MS` later, when it is that follow's owed handshake: a `Follow` of a local account's pending follow
  under that id, or an `Accept` of a remote follow accepted under the `Follow` it answers. Ids are compared by bytes. An
  `Undo` of the target's `Accept` of a local follow supersedes that `Follow`, as Mastodon never sends a revoked follow's
  `Follow` again.
- **Held Rejects.** A local account's `Reject` of a remote account's `Follow` is held by the pair when the check
  refuses it for a reason other than its sender and the pair holds no follow. A newer refused `Reject` of the pair
  replaces it: a receiver applies a `Reject` by its pair when its id names nothing it holds (Mastodon's
  `reject_embedded_follow`, Misskey by the pair alone), so the newest is enough. A local account holds at most
  `HELD_REJECTS_PER_ACCOUNT` pairs; past it a new pair's `Reject` is dropped and logged
  (`kopje.delivery.reject_hold_capped`), the owner's own included, and a freed slot may go to any pair. A hold ends
  with nothing sent when a follow of the pair is stored, when the follower's `Undo` names its `Follow`, and when the
  follower is purged. A stored identity that is not valid UTF-8 is never sent (RES-5).
- **Replayed.** A job family (`src/domain/handshake-replays.ts`, RES-5) takes one due hold at a time and records the
  handshake again with its original id only when, read live, the follow still owes it, both accounts are available, the
  inbox is deliverable and uncovered, and R21 (no move being resolved) holds for a `Follow`, or inbound acceptance (no
  block nor domain block of the follower) for an `Accept`; a `Reject` needs no block rule. Otherwise the hold waits for
  its next check. A replayed `Accept` is the pair's current answer (NET-2).
- **The boundary.** No `Follow`, `Accept`, or `Reject` of a request is confirmed for sending while its recipient is
  unavailable; a POST confirmed before an unavailability commits may still finish. A replayed `Reject` is a queued
  answer under NET-2's keep rule and its accepted window ([threat-model.md](threat-model.md)).
- **Latency (an estimate, not a bound).** With an unloaded queue and no failures, a hold is sent 5 to 10 minutes after
  its recipient is available again; backlog, maintenance and backoff make it longer.

## Status ids the presenter accepts

The status presenter (`src/domain/status-presenter.ts`) takes only ids the policy module made, as TypeScript brands
(types only): `VisibleStatusId` (the read rule passed it for the viewer), `OwnStatusId` (the viewer's own, not
withdrawn) and `WithVisibleStatus<Row, K>` (rows whose column `K` holds `VisibleStatusId`s). `statusReads` in
`audience.ts` writes the rule into each of a viewer's status queries as a conjunct of its own WHERE, with the viewer and
time bound as parameters, so no caller can leave it out or stand in for it.

The presenter reads a boost's original under R2 for the same viewer whatever the boost's brand: a visible boost whose
original the viewer may not see is left out (R3), and an own boost is shown with `reblog: null`, as the response to
deleting a boost of an original the viewer may no longer see. Only the own-status form takes `source`.

## The architecture test

`test-node/policy-boundary.test.ts` keeps the rules of this page in the policy module: SQL elsewhere calls its fragments
instead of reading the tables they decide on. It also pins the single writers of notifications, outbound activities and
audience rows, the selection of an activity's recipients, where the status id brands may be made and named, and that no
source deletes a local account. Its `RULES` array is the inventory, each entry with its reason.

The fragments nest within SQLite's depth limits ([engineering.md](engineering.md), "Queries").

## Read bounds

A paged read whose rule hides rows reads a candidate window (`src/domain/windows.ts`; RES-7):

- From its cursor, in cursor order, it reads at most a fixed number of candidates through an index, with the conditions
  the index or stream serves but without the rule, applies the rule to those candidates by key, and returns the first
  that pass, at most a page.
- A request's own conditions no index serves (account statuses' `only_media`, `tagged`, `exclude_replies`, and
  `exclude_direct` with `exclude_reblogs`; a hashtag timeline's `local`, `remote`, `only_media`, `all` and `none`) are
  tested by key in rounds whose summed `LIMIT`s are at most `CONDITION_WALK`. A walk the budget cuts continues from the
  last candidate it examined, which the audience passed. Home's `exclude_*` are tested inside home's own window.
- The page may be short or empty. When the window ended before the cursor's range did, the next link is offered at the
  window's end whatever the page holds, so paging reaches what lies behind any hidden range. `min_id`, `since_id` and
  the `prev` link keep Mastodon's meaning. Mastodon paginates its quotes list before it filters, and so does Kopje.
- A public page's pager offers the side past its far end only where a row may lie; a full page alone offers nothing, so
  an exact last page ends the walk.
- A merged read (home, a list, a hashtag timeline's names) reads at most `streamWindow` candidates per stream and
  merges them up to the highest end of a stream that filled, at most `readWindow`. A read positioned at a status has it
  as its first candidate, so R33's narrowed reads return it exactly when the positioned read does.

The cursor rule: a row hidden from the viewer by its own visibility or audience (private, direct or limited that they
may not see, a boost of such an original, a status of an author on whose blocked domain a remote viewer lives) is never
a candidate, so it never supplies a cursor, a Link id or any other id in a response. A follower or interactor that
blocks the viewer is left out of the candidates too; a withdrawn row is a candidate of its author's reads only, whose
author knows its id.

A candidate may be hidden only by availability, by the viewer's own blocks, mutes and domain blocks, by a follow's
options or home's filter, or, for rows the viewer owns (notifications, bookmarks, favourites, notification requests,
list members, endorsements), by the rule over what the row names: the viewer knows their own rows, and Mastodon
paginates before filtering there. A request's own conditions may also leave out a status the viewer may see. A public
page's link from an empty page past its list's end is a boundary derived from the request alone (`max_id` − 1, or
`min_id` + 1 for a status page's replies): it may equal a hidden status's id and discloses nothing.

The windows, for a page of `limit` (`readWindow(limit)` = max(3 × limit, 40); `streamWindow(limit)` = max(2 × limit,
40); statuses page by 20 and at most 40, accounts and notifications by 40 and at most 80):

| Read                                 | Window                                                                                                      | What its candidates may hide                                                                        |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| home                                 | `streamWindow` per followed account, mention stream, own and followed hashtag; merged `readWindow`          | availability of a boosted original, filters, follow options, home filter, the request's `exclude_*` |
| list timeline                        | `streamWindow` per active member; merged `readWindow`                                                       | availability of a boosted original, filters, follow options, home filter                            |
| public timeline                      | `readWindow`                                                                                                | availability, the viewer's filters, a blocking author                                               |
| hashtag timeline                     | `streamWindow` per name (at most five); merged `readWindow`; with conditions, walked                        | as the public timeline                                                                              |
| link timeline                        | `readWindow` of the link's public copies                                                                    | availability, discoverable and moved authors, the viewer's filters                                  |
| account statuses                     | `readWindow` within the audience; with conditions, walked                                                   | availability or filters of a boosted original                                                       |
| bookmarks, favourites                | `readWindow` of the viewer's edges                                                                          | the rule over the status the viewer saved                                                           |
| notifications (v1)                   | `readWindow` of the viewer's notifications                                                                  | R15                                                                                                 |
| grouped notifications, unread counts | at most `GROUP_WALK` per page or count; a group's count, samples and oldest among `GROUP_COUNT`             | R15                                                                                                 |
| a group by its key                   | its own notifications, at most `GROUP_DISCOVERY` (see below)                                                | R15                                                                                                 |
| a group's accounts                   | `readWindow` of the group's notifications                                                                   | R15                                                                                                 |
| notification requests                | `readWindow` of the viewer's requests                                                                       | an unavailable sender                                                                               |
| followers, following                 | `readWindow` of the account's accepted follows                                                              | the viewer's blocks and mutes                                                                       |
| `favourited_by`, `reblogged_by`      | `readWindow` of the status's favourites, or of its public boosts not withdrawn                              | availability, the viewer's filters                                                                  |
| list members, endorsements           | `readWindow` (1,000 answered without a page, within 8 MiB of accounts (RES-3): 3,000)                       | availability                                                                                        |
| profile web page tabs                | `readWindow` of 20 (60), public and unlisted only, walked for Posts, Media and a hashtag                    | availability of a boosted original                                                                  |
| follow list web pages                | `readWindow` of 40 (120) of the account's accepted follows                                                  | availability                                                                                        |
| Featured tab's endorsements          | `readWindow` of 40 (120) of the account's endorsements; its 10 hashtags by key                              | availability                                                                                        |
| status web page's replies            | `readWindow` of 20 (60) of its public and unlisted replies not withdrawn                                    | availability                                                                                        |
| status web page's boosts, favourites | `readWindow` of 40 (120), as `favourited_by` and `reblogged_by`                                             | availability                                                                                        |
| status web page's quotes             | 20 accepted quotes and one more within the anonymous audience, as the quotes list                           | R8                                                                                                  |
| hashtag web page                     | `streamWindow` of 20 (40) of the hashtag's public rows, walked for local authors                            | as the public timeline                                                                              |
| outbox                               | `readWindow` of 21 (63), public and unlisted only                                                           | availability of a boosted original                                                                  |
| quotes list                          | `limit` + 1 accepted quotes; for anyone but the quoted author, within the audience (stricter than Mastodon) | R8, or R2 for the quoted author                                                                     |

The public timeline tests its `local`, `remote` and `only_media` conditions and its reply predicate inside its window,
so a range they reject costs its length (the RES-7 gap in the threat model).

Showing one group by its key (`GET /api/v2/notifications/:group_key`) has no cursor to resume from: it walks at most
`GROUP_DISCOVERY` of the group's notifications to find its newest shown one, and a group whose newest that many are all
hidden answers 404 even when a page of the list shows it. An unbounded walk would let a hidden range cost a request its
whole length, and Mastodon's API gives a group show no token to continue from.

Reads bounded otherwise: search (2,500 per library source), the directory (`DIRECTORY_WINDOW`), the admin lists, context
(its traversal cap; the status web page's ancestors at most 40), conversations, and the blocks, mutes, domain blocks and
follow requests lists (no rule before `LIMIT`). Suggestions read their R39 windows as index ranges; the measured maximum
is 326,768 rows over 10,000 candidates (`test/suggestions-bounds.test.ts`). A cursor range is a direct range that an
index can seek (`test-node/range-predicates.test.ts`). `test/read-windows.test.ts` and
`test/condition-walk-reads.test.ts` check bounds, continuation and non-disclosure.

## The oracle and the bounds harness

A pull request that adds or changes a rule of this page changes `test/policy-model.ts` with it, and a new read or
delivery path takes its rule from the policy module rather than its own SQL.

`test/policy-model.ts` states the rules in plain TypeScript, without importing the module; `test/policy-world.ts`
generates the worlds the harnesses share with [fast-check](https://fast-check.dev/). Each harness's header says what it
checks:

- `test/policy-oracle.test.ts`: each fragment accepts exactly the pairs the model's rule accepts. A failure prints the
  shrunk world and the seed; `FC_SEED=<seed> pnpm vitest run test/policy-oracle.test.ts` replays it.
- `test/policy-endpoints.test.ts`: the read endpoints show only what their rule allows, never a boost without its
  visible original, and no page comes back short while members remain.
- `test/policy-writes.test.ts`: what each action records (targets, `to` and `cc`, notifications, pushes, list members,
  endorsements, conversations) agrees with the model (R15, R16, R22, R23, R25, VIS-30).
- `test/streaming-oracle.test.ts` (R33) and `test/stream-delete.test.ts` (R32).
- `test/policy-bounds.test.ts`, the bounds harness (RES-7): each read, streamed item and round stays within its growth
  budget as data it should not read grows.
