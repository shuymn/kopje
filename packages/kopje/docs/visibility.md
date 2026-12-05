# Visibility and audience

Who may see a status or an account, what a viewer filters out, who is notified and whom an author may address are
decided in one module: `src/domain/audience.ts`. It is plain SQL fragments, spliced into the queries that read and
write. No read path, notification path or delivery path keeps its own copy of a rule. The threat model states the
invariants (VIS-1 to VIS-20, VIS-22, VIS-23, VIS-25 to VIS-32, NET-2, PUSH-3); this page describes how the code applies
them.

## The viewer context

`ViewerContext { accountId: string | null; now: string }` is the viewer and the time a read is judged at. `accountId`
is null for an anonymous viewer or an app token. `now` is the request time as an ISO 8601 UTC string, the form
`mutes.expires_at` is stored in. Only the auth wrappers in `src/domain/auth.ts` build one:

- `userReadOperation`, `userWriteOperation` and the other guarded wrappers pass it to the operation after the
  credential is checked, in the same transaction;
- `optionalUserReadOperation` passes it for routes whose token is optional. The time is the credential's, or the
  request time in the input when the request has no token.

An operation binds the context's fields as parameters of its query and passes their placeholders to the fragments.
Every fragment that depends on the viewer's choices takes the viewer and the time together, so a rule that depends on
time (a mute's expiry) cannot be applied without it.

## The predicates

Fragments take SQL expressions: `x` is an account id, `s` the alias of a `statuses` row, `viewer` the viewer's
account id (NULL for anonymous) and `now` the context's time.

Accounts (always over an account id, never over a status or a follow row):

| Fragment                                                                   | Rule                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `availableSql(x)`, `availableLocalSql(l)`                                  | R1: the account is not a suspended local account, nor a remote account the instance suspended (R38), whose deletion has started, or that an instance domain block covers (R38). The second form takes the `local_accounts` row of a local account already joined; `availableJoinedSql(a, l)` reads both joined rows, as account presentation does.                                                     |
| `foundSql(a)`                                                              | R1's account reads: the account row `a` is found by id or address unless it is a remote account whose deletion has started (Mastodon 4.7's `Account.without_requested_deletion`); a suspended account is found, and shown redacted.                                                                                                                                                                    |
| `blocksSql(owner, x)`, `domainBlocksSql(owner, x)`, `blockedSql(owner, x)` | `owner` blocks `x`, blocks its domain, or either.                                                                                                                                                                                                                                                                                                                                                      |
| `inDomainSql(a, domain)`                                                   | The account row `a` lives on `domain`: its stored domain or the host of its actor id, exactly.                                                                                                                                                                                                                                                                                                         |
| `filteredForSql(x, viewer, now)`                                           | R7: the viewer blocks `x`, mutes it while the mute applies, or blocks its domain. Nobody filters themselves; an anonymous viewer filters nothing.                                                                                                                                                                                                                                                      |
| `listedForSql(x, viewer, now)`                                             | R12: `x` may be listed among others (who favourited or boosted, the profile directory's entries): available, not filtered, and not blocking the viewer.                                                                                                                                                                                                                                                |
| `followListsShownSql(owner, viewer)`                                       | R13: the viewer is shown the owner's followers and following: the owner is available and, unless the viewer is the owner, neither hides its network (`hide_collections`) nor blocks the viewer.                                                                                                                                                                                                        |
| `followListedSql(x, owner, viewer, now)`                                   | R13: `x` is listed among the owner's followers or following: to an anonymous viewer and the owner, always; to anyone else, unless they block or mute `x` (while the mute applies) or `x` blocks them.                                                                                                                                                                                                  |
| `endorsementsShownSql(owner)`, `endorsementListedSql(x)`                   | R28: the accounts the owner endorses are listed, to anyone, while the owner is available; an endorsed account is listed while it is available.                                                                                                                                                                                                                                                         |
| `suggestionSourceSql(owner, viewer)`                                       | R39: the viewer's follow of `owner` brings the accounts the owner follows into their suggestions: R13 shows the viewer the owner's following (`followListsShownSql`).                                                                                                                                                                                                                                  |
| `suggestionCandidateSql(a, viewer)`                                        | R39: the account of the accounts row `a` in scope is a candidate for the viewer's suggestions: someone else, discoverable, not moved (`movedRowSql`), no move being resolved (`move_pending`), neither followed nor requested by the viewer, and not dismissed by them (`follow_recommendation_mutes`). R12 judges each candidate after it.                                                            |
| `announcementShownSql(a)`                                                  | R40: the announcement row `a` is published, so every signed-in local user is shown it and may dismiss it and react to it.                                                                                                                                                                                                                                                                              |
| `trendableStatusSql(s, now, langs)`                                        | R41: the status row `s` may trend at `now`: a public original that is not a reply, without a content warning and not sensitive, in a language Mastodon supports (`langs`), published by `now`, by an available and discoverable author anyone may see (R2 with no viewer), quoting nothing or a status its quote lets through that is present, public, plain and by an available, discoverable author. |
| `findableBySql(x, viewer)`                                                 | R14: the viewer finds `x` by account search or search resolution: available, and not on a domain the viewer blocks. It reads no move: search resolution answers a moved account.                                                                                                                                                                                                                       |
| `accountSearchListedSql(a, viewer, domain, username)`                      | R14 for account search's own results: `findableBySql`, and the account of the accounts row `a` has not moved (`movedRowSql`) unless `domain` and `username` are its exact address (both NULL: none).                                                                                                                                                                                                   |
| `movedRowSql(a)`                                                           | The account of the accounts row `a` has moved: its `moved_to_account_id` names a stored account the presenter shows (`movedTargetShownSql`). R39, account search and the link timeline read it.                                                                                                                                                                                                        |
| `linkFeedAuthorSql(s)`                                                     | R8 on the link timeline: the author of the status row `s` is discoverable and has not moved (`movedRowSql`).                                                                                                                                                                                                                                                                                           |
| `mentionableBySql(x, author)`                                              | R17: the author may mention or address `x`: available, and the author blocks neither it nor its domain.                                                                                                                                                                                                                                                                                                |
| `followableBySql(x, viewer)`                                               | R21: the viewer may follow `x`: available, someone else, has not moved (`moved_to_account_id` IS NULL, or naming no account the presenter shows as `moved`: `movedTargetShownSql`), no block either way, no domain block by the viewer.                                                                                                                                                                |

Statuses:

| Fragment                                           | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `visibleSql(s, viewer)`, `canView(db, viewer, id)` | R2 (`StatusPolicy#show?`): an available author; a withdrawn status (`statuses.withdrawn`: its `Delete` or `Undo` is recorded, or its own URI answered 404 to a pin sync's or a replies walk's fetch, and its removal runs) is seen by nobody, its author included, as Mastodon's kept scope leaves out a discarded status; the author sees all else of their own; an author who blocks the viewer hides everything from them; public and unlisted are seen by everyone else but a remote account on a domain the author blocks, private by accepted followers and the mentioned, direct and limited by the mentioned only (silent mentions included). It has no time. |
| `viewableSql(s, viewer)`                           | R3: visible, and so is a reblogged original.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `listableSql(s, viewer, now)`                      | R8 (`StatusFilter`): viewable, and the viewer filters neither the author nor a reblogged original's author. Feeds, context, bookmarks, favourites and search.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `homeFilterSql(s, viewer, now)`                    | R9, what home hides for the viewer's choices (`FeedManager#filter_from_home`): what the list rule hides, and a status or boosted original that mentions (not silently) an account the viewer blocks or mutes. The viewer's own statuses pass. Home membership and the follow's options (boosts, replies, languages) stay in the home query.                                                                                                                                                                                                                                                                                                                           |

Annual reports:

| Fragment                        | Rule                                                                                                                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `annualReportOwnSql(r, viewer)` | R44: the annual report row `r` is the viewer's own; anyone else's is a report that does not exist.                                                                                          |
| `annualReportCountedSql(s)`     | R44: the status row `s` counts for its author's annual report: not withdrawn, of any visibility, boosts included. The caller names the author (the report's owner) and the year's id range. |

Collections:

| Fragment                               | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `collectionFoundSql(c)`                | R45: the collection row `c` is found: its owner is available (R1). Otherwise it is not found anywhere.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `collectionShownSql(c, viewer)`        | R45 (`CollectionPolicy#show?`): found, and the viewer is anonymous or neither blocked nor domain-blocked by the owner. A found collection not shown answers 403 by its id and is left out everywhere else.                                                                                                                                                                                                                                                                                                                 |
| `collectionListedSql(c, viewer)`       | R45: shown, and discoverable unless the viewer is the owner (an account's list of collections).                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `collectionItemShownSql(i, c, viewer)` | R45 (`Collection#items_for`): the item `i` of `c` has an account, which is available and which the viewer does not block; the owner sees it pending or accepted, anyone else accepted; an item of a remote collection only while it is listed (`uri` set) or to its own member signed in.                                                                                                                                                                                                                                  |
| `featureApprovalSql(a, viewer)`        | R45 (`feature_approval.current_user`): Mastodon's policy for the viewer in its order (anonymous: `denied`; a local account `denied` unless discoverable, then `denied` while locked unless the viewer follows it or is it, else `automatic`; a remote one by its stored `canFeature`: `missing` while it is 0, then `automatic` and `manual` by each half's public, followers and following, `unknown` with an unsupported half, else `denied`), then `denied` when either blocks the other or the account is unavailable. |
| `mayFeatureSql(owner, member)`         | R45 (`AccountPolicy#feature?`): the member's `featureApprovalSql` answer to the owner is `automatic` or `manual`. A remote member that consents is added `pending` and asked with a `FeatureRequest`.                                                                                                                                                                                                                                                                                                                      |
| `inCollectionsSql(i, c, viewer)`       | R45: the item `i` is the viewer's, in any state, and its collection `c` is found (the viewer's own memberships).                                                                                                                                                                                                                                                                                                                                                                                                           |

Home (`homeTimeline` in `src/domain/timelines.ts`, R9 with `FeedManager#filter_from_home`) has the viewer's own
statuses, the public, unlisted and private statuses of the accounts the viewer follows (accepted), and their direct
and limited statuses that mention the viewer. Of these, a status that is not the viewer's also needs the follow's
options: a boost needs `show_reblogs`, a post in a language needs the follow's languages (if any) to include it, and a
reply (`in_reply_to_uri` set) passes only when its conversation partner (`in_reply_to_account_id`, carried through
self-replies) is known and is the author, the viewer or an account the viewer follows. A reply whose partner is
unknown is left out: its parent was never stored (the partner is written with the parent), it continues such a reply,
or the partner's account was purged (the purge clears the partner and ends every follow of that account, so no
follow would let the reply through anyway, and a reply home left out stays out). A reply whose parent is deleted keeps
its partner. Then `homeFilterSql` applies. A status that is not the viewer's is also left out when its author is in one
of the viewer's exclusive lists, a pending member included (`EXCLUSIVE_MEMBERS` in `timelines.ts`: Mastodon's
`FeedManager#filter_from_home` answers `:skip_home` for an author in `crutches_exclusive_list_users`). It is home's
own filter, not part of `homeFilterSql`: Mastodon's `FeedInsertWorker#notify?` refuses only `:filter`, so an exclusive
member's post still notifies a follower with `notify` on, as the post notification rule below has it.

Home also has the public statuses, not boosts, that carry a hashtag the viewer follows (`tag_follows`, migration
`0016_tags`), whoever wrote them: Mastodon's `FanOutOnWriteService#deliver_to_hashtag_followers!` puts a broadcastable
status into its hashtag followers' home feeds, and `FeedManager#filter_from_tags?` leaves out a status whose author or
active mention the viewer blocks or mutes, whose author blocks the viewer, or whose author's domain the viewer blocks:
`homeFilterSql` for such a status. None of the follow's options nor the exclusive lists apply to them, as Mastodon's
`:tags` filter checks neither; a status that home has by more than one way is shown once. Kopje has no silenced
accounts, the third condition of Mastodon's `broadcastable?`. As home is read, a followed hashtag's statuses from before
the follow are shown too, and they leave home when the follow ends (Mastodon's `TagUnmergeWorker`).

Home reads each followed hashtag's public statuses as a stream, through the partial index `status_tags_public`, so a
hashtag's unlisted, private, direct and limited statuses are never read; an account follows at most
`MAX_FOLLOWED_TAGS` (100) hashtags, Kopje's cap where Mastodon has none, so the streams of a page are bounded.
Home and a list's timeline merge streams into one candidate window (see "Read bounds" below): for each account home
shows (for a list, each active member), its public, unlisted and private statuses from the cursor through the partial
index `statuses_feed`; home adds the viewer's own statuses, whatever their visibility, the direct and limited statuses
that mention the viewer, as a stream per followed account of the viewer's mentions by that account, through the
partial index `status_mentions_requires_mention` of the mentions in direct and limited statuses by recipient and
author (`status_mentions.requires_mention` and `author_id`, which the writers of `status_mentions` copy from the status,
migration `0008_status_mentions_requires_mention`), and the followed hashtags' streams. An account the rule rejects as
a whole (unavailable, blocking the viewer, filtered by them) has no stream. The rule, the follow's options,
`homeFilterSql` and, on home, the request's `exclude_direct`, `exclude_reblogs`, `exclude_quotes` and `exclude_replies`
then apply to the window's candidates. Mastodon filters home as statuses arrive, and 5.0 applies the `exclude_*` to its
cached feed within the cursor range; Kopje filters it as it is read, so a page whose window holds fewer than `limit`
candidates they pass is short or empty, and, when the window was cut and byte admission did not cut the page, its link
in the direction of travel (`next`, or `prev` for `min_id`) moves on past the window. A followed account's direct and
limited statuses to others are never read, and neither are the viewer's mentions in public, unlisted and private
statuses or by accounts they do not follow. The number of streams is the number of accounts the viewer follows (a list's
active members are among them): the viewer's own choice, not data others control, and not a hard bound. The follow API
has Mastodon's `FollowLimitValidator` as an admission rule on the viewer's own follows: a new follow or request is
refused (422) once the viewer has 7,500 accepted follows, or past that 1.1 times their followers
(`test/follow-limit.test.ts`). Pending requests do not count and may all be accepted later, authorizing a request or a
Move's follower transfer is not limited, and the ratio grows with followers, so the rule keeps the windows near 7,500
only for an account that follows through the API and has few followers.

A list (`src/domain/lists.ts`) belongs to a local account and holds the owner or accounts the owner follows or has asked
to follow (Mastodon's `ListAccount#validate_relationship`). A member leaves the owner's lists when that follow ends,
whatever ends it: the trigger `list_members_follow_ended` of migration `0007_list_members` deletes the rows with the
follow, as Mastodon's foreign keys from `list_accounts` to `follows` and `follow_requests` do. A request accepted later
keeps its row. A list's timeline (`listTimeline` in `src/domain/timelines.ts`, Mastodon's `ListFeed` as
`FanOutOnWriteService#deliver_to_lists` and `FeedManager#filter` with `timeline_type` `:list` fill it) has the public,
unlisted and private statuses and boosts of its active members: the owner, when a member, and the members the owner
follows (accepted). A member with a pending request contributes nothing until the request is accepted. Of these, a
status that is not the owner's needs the follow's options as in home (`show_reblogs`, languages), and a reply passes
when its partner is known and is the author or the owner, or by the list's `replies_policy`
(`FeedManager#filter_from_list?` with the list's `crutches_following`): `followed`, any reply of the owner's own and one
to an account the owner follows; `list`, one to a member of the list (pending included); `none`, nothing more. Then
`homeFilterSql` applies for the owner. Exclusive does not change the list's own timeline. Only the owner reads or
changes a list; to anyone else it is not found.

Conversations (`src/domain/conversations.ts`, Mastodon's `AccountConversation` and `Api::V1::ConversationsController`)
are written when a direct status is stored, never worked out when read (R25). A local author's own direct status joins
the author's conversation (`FanOutOnWriteService#deliver_to_conversation!`), read; a direct status a local account is
notified of as a mention joins that account's (`NotifyService#push_to_conversation!`, called from `notify`), unread. So
the notification rule (R15) decides who receives one: a status from an account the owner blocks or mutes with
notifications adds nothing, and a limited status (a silent recipient) is not a direct message. A conversation is keyed
by its owner, its thread and its participants (`src/domain/conversation-rows.ts`): the participants are the status's
author and its mentions (not silent) less the owner; the thread is `statuses.thread`, Mastodon's `conversation_id`,
written once when a status is stored and never changed: a reply to a status stored takes that status's thread; a
received status that names its conversation (Mastodon's `conversation`, which `ActivityPub::Activity::Create` reads)
takes that identifier, so the statuses of a thread delivered out of order share it; otherwise a reply to a status not
stored takes the uri it names (`in_reply_to_uri`), and any other status its own uri (the trigger `statuses_thread`).
Any identifier is taken, whatever its origin, as Mastodon takes it: a sender can only group its own statuses with
others, and a conversation is also keyed by its participants, the sender among them. Deleting a status or a conversation
changes no other status's thread, so a later reply joins the thread its parent was stored in. Migration
`0009_conversations` gives the statuses already stored theirs by the same rule, from the start of each reply chain down
(a status in a cycle of replies, or below one, takes what a start would), reading the conversation a received status
named from the object it keeps (`raw`), with the same checks as the receive path. A status leaves its conversations
however it is deleted (a delete, an inbound `Delete`, a purge): its `conversation_statuses` rows cascade, and the
trigger `conversation_statuses_removed` of migration `0009_conversations` moves the last status back to the newest left,
or deletes the conversation when none is left (`AccountConversation.remove_status`). A block ends the blocker's
conversations with the blocked account (`AfterBlockService#clear_conversations!`). The list reads only the owner's rows,
newest last status first, through the `(account_id, last_status_id)` index; anyone else's conversation is not found,
read, marked or deleted. Mastodon renders a conversation's last status with no read rule; Kopje shows it only when the
owner may still see it (`statusReads` under `visible`, R2) and it is not a boost, and otherwise shows `last_status:
null`, as Mastodon does for a last status it can no longer load: so a last status whose author is suspended or blocks
the owner is not shown, while the conversation and its participants stay. Mastodon never puts a boost in a conversation,
and no writer of Kopje's links one (`addToConversation`), so only a restored row names one, as its last status or as a
link the trigger moves the last status back to; the read shows it as null (RES-3). The participants are presented as
accounts are elsewhere (an unavailable one redacted); with nobody else in it, the owner's own account.

Notifications: `shownSql(r, type, from, status, now, admin, warning, item, collection)` is R15, one rule for writing
(`notify`), listing and reading notifications, and for sending their pushes (`domain/push.ts`, judged again at the time
of sending). The sender is not the recipient (but for the end of the recipient's own poll and a `moderation_warning`,
whose sender is its recipient: `NotifyService::DropCondition#drop?` exempts both from its from-self check), is
available, is neither blocked (either way), muted with notifications nor domain-blocked by the recipient, and the
recipient may see the status. A reblog notification also needs the sender's boost to be visible to the recipient. A
mention is left out when its status mentions or replies to an account the recipient blocks or mutes with notifications.
A post notification (`status`) is shown only for a status that is not a reply, or is one in the author's own
conversation (its partner is the author; an unknown partner does not count), and only when `homeFilterSql` passes for
it, as Mastodon's `FeedInsertWorker` notifies only of what home shows: so a sender the recipient mutes, with or without
notifications, sends none. A report notification (`admin.report`) is shown only while its recipient is the OAuth admin
(R37; `shownSql`'s `admin`, `adminAccountIdOnce`), and goes with its report. A `moderation_warning` is shown only when
it is from its recipient and names (`warning`) a warning of that recipient (R42); it goes with its warning. An
`added_to_collection` (about an item, `item`) and a `collection_update` (about a collection, `collection`) are shown
while their collection is the sender's and R45 shows it to the recipient (`collectionShownSql`: the sender's
availability and direct blocks are terms of R15 already, so the arm adds that the sender does not domain-block the
recipient); each goes with its item or collection (migration `0107_collection_notifications`).

R15 also has a policy part, the recipient's notification policy (`notificationPolicySql`, Mastodon's
`NotifyService::DropCondition#drop?` and `FilterCondition#filter?`, migrations `0020_notification_policies` and
`0095_notification_policy_bots`), which `notify` applies as it writes: for each of its conditions the recipient chooses
accept, filter or drop (`notification_policies`, Mastodon's defaults without a row: private mentions and limited
accounts filtered, the rest, bots included, accepted). The conditions are a sender the recipient does not follow; a
sender that has not followed the recipient for three days (a follow counts from its acceptance, when Mastodon creates
the `Follow`; one accepted before Kopje 0.10.0 counts from its request); an account younger than 30 days the recipient
does not follow; a mention in a direct status from an account the recipient does not follow that answers none of the
recipient's private mentions of the sender (the walk up the thread reads the parent and at most 100 statuses above it,
as Mastodon's);
a notification its writer marks limited from an account the recipient does not follow: a mention a remote
`Create` tags without addressing its recipient (not in `to` or `cc`, and not delivered to the recipient's own inbox;
Mastodon's `silenced` option, `notifyCreated` in `src/domain/remote-statuses.ts`), never one an edit adds; and a sender
whose actor type is `Application` or `Service` (`BOT_ACTOR_TYPES`, the list the account entity's `bot` reads) the
recipient does not follow. Only mentions, boosts, favourites, follows and follow requests are filterable, and a sender
the recipient accepted a request from (`notification_permissions`) is always accepted. A condition chosen as drop drops
the notification (nothing is written); otherwise one chosen as filter filters it: it is written with
`notifications.filtered` set and no group, is not pushed, does not join a conversation, and a mention opens or updates
its sender's request (`notification_requests`). Kopje has no silenced accounts and no staff role. Every read of
notifications leaves a filtered one out unless the request asks for filtered ones (`include_filtered`, or `account_id`
in v1, as Mastodon's `Notification.browserable`): `statusReads(...).notifications` takes `includeFiltered` and otherwise
adds the term `n.filtered = 0`, which reads the partial index `notifications_unfiltered` of the unfiltered rows, so no
list or count reads a filtered notification; a read by id (v1, and `ungrouped-<id>` in v2, as Mastodon's `show`) shows
one. The push target leaves them out too (`UNFILTERED_SQL`). Accepting a request records the permission and unfilters
the sender's filtered notifications, adding its direct mentions to the recipient's conversations, as Mastodon's
`UnfilterNotificationsWorker` does; dismissing one, or several at once, deletes them; both walk the sender's
notifications in bounded batches (`src/domain/notification-requests.ts`), the first in the request and the rest with the
inbound jobs. Requests, the policy and permissions are their recipient's alone: only their owner reads or answers them.

A remote status's mentions and post notifications are written when it is delivered, or when Kopje fetches it, on any
path, within the real-time window (published at most six hours before it arrived; `withinRealTimeWindow` in
`src/domain/real-time-window.ts`, the window the streaming `update` event uses); a fetched status's limited condition
counts only its `to` and `cc`. A status that arrives again notifies no one. Mastodon's update fan-out (`notifyEdited`
in `src/domain/update-fan-out.ts`) notifies the local quoted account of the status's accepted quote and each active
local mention, each when it has no kept notification (the mentions without the limited condition), then the local
boosters and quoters: on a significant remote edit (text, spoiler text, media or poll), on a remote `Update` of the same
version that resets its accepted quote (a new approval stamp, not its legacy form alone; a pending quote's new stamp
notifies at its decision instead), on the quote state changes Mastodon broadcasts (a stamp's `Delete` that revokes the
accepted quote it approved, not the other quotes its batches reject or revoke; the `Delete` of a local quote's stamp;
the revoke API; an `Accept` of a local quote's request, not its `Reject` nor an accepted `QuoteRequest`; a
verification round's decision that moves the quote's state when the work's first verification is a same-version
`Update`'s that reset nothing or a relayed `Delete`'s recheck, or follows a failure that may pass, not a `Create`'s or
a newer `Update`'s), and on every accepted local edit, one that changes only the quote policy through
`PUT /api/v1/statuses/:id` included (not through `/interaction_policy`). So a quote or mention notification the policy
dropped or this rule refused at the time, or one its recipient dismissed or cleared, is notified then.

R15 also hides what its recipient cleared or dismissed (migration `0023_notification_clears`). Clearing
(`POST /api/v1/notifications/clear` and its v2 form, Mastodon's `delete_all`) records the highest id of the recipient's
notifications at the time (`notification_clears`), and dismissing a group
(`POST /api/v2/notifications/:group_key/dismiss`, `destroy_all` of `by_group_key`) the highest id of that group's
(`notification_dismissals`); a later one raises it. From then on, no reader shows a notification of the recipient at or
below the clear, or of the group at or below its dismissal: `statusReads(...).notifications` (the lists, a notification
by id, the grouped reads, both unread counts) takes the higher of the cursor and the clear (and, for a read of one
group, its dismissal) as the lower bound on the id (`keptFloorSql`), a constant over key lookups, so the index walk
starts above what is hidden and never reads it; a read of every group checks each notification's group dismissal by its
key. The push target and an accepted request's job check both by key (`keptSql`), so a cleared notification is not
pushed, unfiltered or added to a conversation. A notification written later has a higher id (notification ids are never
reused) and shows as usual; `notify` does not join a group with no notification above them (a dismissed group is not
remembered, as when its rows were deleted). A notification whose natural key a hidden row still holds replaces that row
(`notify` deletes it first), so it is not lost to the conflict. The hidden rows are then deleted in bounded batches,
newest first (`removeNotifications` in `src/domain/notifications.ts`), the first in the request and the rest with the
inbound jobs; the record goes with the last of them. An `ungrouped-<id>` key and a single dismissal
(`POST /api/v1/notifications/:id/dismiss`) delete their one notification at once.

An account becomes unavailable when its deletion starts: a remote actor's `Delete` writes `accounts.deleted_at` in the
transaction that writes its purge job (`deleteActor` in `src/domain/inbox.ts`), before the purge's batches remove its
relationships, notifications and statuses, so none of them is shown while they are removed. Blocks and mutes of the
account go last, once nothing they filter (its statuses, mentions of it, replies to it, its notifications) is left. The
row goes with the purge's last batch; until then the actor's own activities are ignored, its document is not stored
again, and no boost of its statuses is accepted nor any status of it fetched (its tombstone, `isDeletedActor`).
`availableSql` finds a deleted account through the partial index `accounts_deleted`, which holds only such accounts, so
for any other account the rule reads its `local_accounts` row alone. A local account is never marked (the schema refuses
it), so `availableLocalSql` needs only that row.

A remote account is a viewer when it acts on a local status: an inbound `Like` (a favourite, a Misskey reaction or an
`EmojiReact`) or `Announce` is stored only if the actor may see the status by itself (`canView`, through `mayInteract`
in `src/domain/inbox.ts`; an `Announce` must also wrap a public or unlisted status or the actor's own, VIS-6). So an
author who blocks the actor, or blocks its domain, refuses both, and so does a private, direct or limited status the
actor is not in the audience of. Mastodon 4.5's `ActivityPub::Activity::Like` checks no read rule, and its `Announce`
only `announceable?`, leaving it to `NotifyService` to filter the author's notification. Kopje refuses the interaction
itself (VIS-13, VIS-15). A reply is a status of the actor's own: it is stored whatever the author of its parent blocks,
as Mastodon stores it, and that author's blocks keep it out of their lists and notifications (R7, R15).

A received status's visibility is read from its addressing as Mastodon's `StatusParser#visibility` and
`Announce#visibility_from_audience` read it (`interpretAddressing` in `src/domain/audience.ts`, `boostVisibility` in
`src/domain/inbox.ts`): Public in `to` makes it public, Public in `cc` unlisted, its author's followers collection in
`to` private, and anything else direct (limited with silent recipients, VIS-2). That collection, and the followers and
following collections a remote quote policy names (R36), are read from the author's stored document as Mastodon's
`valid_collection_uri` stores them (`collectionRead` in `src/domain/collection-requests.ts`): the last member of the
name, an array's first value, an object's last `id`, and of a string the URI Addressable writes back from it (the scheme
`http` or `https` in lower case, then `//` and a host; the port as an integer, the userinfo stripped, the fragment cut
at a line feed), compared with the addressing as spelled. Any other value is none, which Mastodon stores as an empty
string and compares as one: a status whose `to` holds `""` is private when its author names no followers collection, and
a quote policy's `""` names that collection. A value Kopje cannot read as Mastodon stores it is named by no addressing,
so a status addressed to it is direct, and of a quote policy's entries, read in Mastodon's order (one spelling of the
public collection, the followers collection, then the following one), a string adds nothing after it but the public
collection's flag, and a value that is not a string `unsupported_policy`
([mastodon-deviations.md](mastodon-deviations.md), Remote collections).

A quote (R35, VIS-27; Mastodon 4.5's `REST::BaseQuoteSerializer` and `StatusFilter#filter_state_for_quote`) is shown
with the status that makes it, and never widens what that status's rule passed: the quoted status is judged on its own
by R2 for the same viewer. `quoteReads(viewer).of` in `src/domain/audience.ts` is the only read of `quotes` for a
client. For each status it gives the quote's state and, when the viewer is shown it, the quoted status:

- a status with no quote, or with a legacy quote (a Note without `quote`, a Misskey quote) that is not accepted, has
  none (`quote: null`), as Mastodon's `Quote#acceptable?`;
- a quote in a stored state other than accepted (`pending`, `rejected`, `revoked`, `deleted`) shows that state and no
  status, except in the response to its deletion (`DELETE /api/v1/statuses/:id`, for redrafting), which shows the
  quoted status when the viewer may see it (R2);
- an accepted quote is, in this order: `accepted` for the quoted author; `unauthorized` when the viewer may not see the
  quoted status (R2), with no status; for a signed-in viewer, `blocked_domain` when they block its author's domain,
  `blocked_account` when they block its author, and `muted_account` when they mute its author (while the mute applies),
  each with the status for the client to fold; `accepted` otherwise. A quoted status that is gone has made its quote
  `deleted` already (the detach in `quotes.ts` and `inbox.ts`).

The presenter embeds the quoted status as a full status for the same viewer (its own flags, `filtered`, media and
poll), whose own `quote` is a ShallowQuote (the state and the id of the status it quotes, from the same rule), never a
second embedded status; a boost shows its original's quote in its `reblog` and none of its own (Mastodon gives a reblog
no quote; one a converted row attaches to a boost is not read). Feeds neither include nor exclude a status
for its quote: the state tells the client what to hide. `GET /api/v1/statuses/:id/quotes` lists the statuses that
quote a status the viewer may see by itself (R3), by their accepted quotes, under R8 for anyone but the quoted author,
and R2 for the quoted author, who may see the quotes of accounts they block or mute (Mastodon skips `StatusFilter`
for them).

Who may quote a status is R36. Its policy part, `quotePolicySql` in `src/domain/audience.ts`, is Mastodon's
`Status#quote_policy_for_account`: a status's quote policy (`statuses.quote_policy`, Mastodon's bit flags, automatic
approval in the high 16 bits and manual approval in the low ones, each of `unsupported_policy`, `public`, `followers`
and `following`) answers a quoter `automatic` when its automatic half allows public, or followers and the quoter
follows the author (an accepted follow), or following and the author follows the quoter; `manual` when its manual half
allows the same; `unknown` when either half sets `unsupported_policy`; and `denied` otherwise, and to an anonymous
viewer. It judges the policy alone. The rest of R36, `mayQuoteSql` (Mastodon's `StatusPolicy#quote?` with `Quote`'s
validations), judges the quoter: the status is not a boost, the quoter may see it by itself (R3, so an author who
blocks the quoter or its domain refuses), the quoter blocks neither its author nor the author's domain, and either it
is the quoter's own and neither direct nor limited, or it is public or unlisted and its policy does not answer
`denied`. An inbound QuoteRequest for a local status is decided by `mayQuoteSql` alone, read in the inbox's final
Store round (`answerQuoteRequest` in `src/domain/quotes.ts`): an object that is not a local, available author's public
or unlisted original gets no answer at all, so no answer confirms that a private status exists; a refusal is a
`Reject`; an acceptance is the approval (Kopje stores no manual policy of its own), and adds the quoted author as a
silent mention of the quoting status, so the author may always see the quote (Mastodon's `Quote#ensure_quoted_access`).
A local status gets its policy when it is posted, scheduled, edited or given one through `interaction_policy`: its
author's choice, or their `default_quote_policy`, and nobody (0) for a status that is not public or unlisted
(`storedQuotePolicy`, Mastodon's `Status#downgrade_quote_policy`); statuses stored before quote policies existed
keep 0. A remote status gets the policy its Note states (`interactionPolicy.canQuote`, `remoteQuotePolicy` in
`src/domain/remote-statuses.ts`, 0 when it states none) when it is first stored and on every `Update` of it, never from
a `Create` of a status already stored; remote statuses stored before Kopje read policies keep 0 until such an `Update`.
Every status shows its policy as `quote_approval` (a boost its original's), with `current_user` R36 for the viewer
(`quoteApprovalReads`): `denied` whenever R36 refuses, `automatic` for the viewer's own status, and otherwise what the
policy answers them. This is stricter than Mastodon, which answers by the policy alone, so a client never offers a quote
that the post would refuse. Notes advertise the automatic half (`interactionPolicy.canQuote`); that is advisory to
receivers (FEP-044f), and only the quoted author's answer approves a quote (VIS-28).

A local quote (`quoted_status_id` on `POST /api/v1/statuses`, rechecked at scheduled publication) is authorized by
R36 in the writing transaction (`preparePost` in `src/domain/statuses.ts`). Refusal returns Mastodon's 404 without
confirming an invisible status. The quoted author is a silent recipient who can always see the quote, including a
private one. Local targets are accepted immediately; remote targets wait for their author's `Accept` (VIS-28).
Quoting one's own private status makes the quote private; a direct quote of another author's status must mention them.
R35 shows the stored state to every viewer and embeds the target only when the viewer may see it independently.

The domain term of R2 applies only to a remote viewer, as Mastodon's `author_blocking_domain?` does: whether the viewer
is remote does not depend on the status, so SQLite evaluates it once per query (one row for a local viewer, none for
an anonymous one), and the domain block is looked up only for a remote viewer. Nothing serves a status to a remote
account as a viewer otherwise: the object endpoint and the outbox serve public and unlisted statuses to anyone, signed
or not (R4).

Visibility sets are generated from `isDistributable` and `requiresMention`: `DISTRIBUTABLE_SQL` (public, unlisted),
`REQUIRES_MENTION_SQL` (direct, limited) and `REACHES_FOLLOWERS_SQL` (public, unlisted, private, the list of the
partial index `statuses_feed`, which SQLite uses only for the same list). SQL elsewhere writes `visibility IN
${DISTRIBUTABLE_SQL}`, never the literals.

## The rules as the module implements them

| Rule                         | Where it is applied                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1 available                 | `availableSql` in every status and account rule below, which covers a remote account the instance suspended (R38) as well; account presentation reads it live with the row (`availableJoinedSql` in `ACCOUNT_COLUMN_MAP`); the object endpoint, outbox, followers and following collections and web pages (`availableLocalSql`); user counts. The account presenter shows an unavailable account redacted (`suspended: true`), nested in another entity too; the account reads by id or address (`GET /api/v1/accounts/:id`, every `/api/v1/accounts/:id/...` route but `email_subscriptions`, which reads local accounts only, lookup, `GET /api/v1/accounts` and relationships) do not find a remote account whose deletion has started (`foundSql` through `routeAccountId` in `accounts.ts`), as Mastodon 4.7 leaves out a deleted account. A suspended local sender's queued deliveries are dropped when claimed (`REFUSED_SENDER` in `deliveries.ts`, through `availableLocalSql`), except retractions (`outboundKind`) and its suspension's own actor `Update`, so its queued content is dropped when it is claimed while the account is suspended, which the queue does within moments of the suspension. Relationships leave unavailable accounts out unless `with_suspended` is true (Mastodon's `Account.without_suspended`; `relationshipsOf` with `availableJoinedSql`), and a deleting one either way (`foundSql`). A remote account's Delete, or a 410 at its actor URI (`actorGone` in `inbox.ts`), leaves it unavailable while its purge runs. |
| R2, R3 show and view         | `visibleSql`, `viewableSql`, `canView`: single status, history, write responses, replies, favourites and boosts, inbound `Like` and `Announce`, search resolution (with `domainBlocksSql` of the author), web pages, the start of a context's replies refresh (`startRepliesRefresh`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| R4 servable                  | `SERVABLE` in `activities.ts` (`DISTRIBUTABLE_SQL` and `availableLocalSql`); web pages use `visibleSql` with no viewer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| R5 source                    | The author only (`statusSource`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| R6 history                   | `canView`, with the audience frozen at write time (`editStatus`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| R7 filtered                  | `filteredForSql`, inside `listableSql`, account statuses (boosted originals), familiar followers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| R8 listable                  | `listableSql`: public, tag, link (`linkTimeline`: a link's public copies, public originals by discoverable authors who have not moved, `linkFeedAuthorSql`), bookmarks, favourites, context, status and hashtag search.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| R9 home                      | `homeFilterSql` in `homeTimeline`, with its membership, the follow's options (boosts, languages, reply partners) and the viewer's exclusive lists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| R10 public and tag feeds     | `publicConditions` in `timelines.ts` on `listableSql`; the tag feed and a tag's history take their candidates from the hashtags of public statuses (`status_tags.public`, written with `tagPublicSql`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| R11 account statuses         | `visibleSql`, `blocksSql` (the viewer blocks the account), and `visibleSql` with `filteredForSql` for a boosted original; with `exclude_direct`, `listEligibleSql` (public, unlisted and private, Mastodon's `list_eligible`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| R12 listed accounts          | `listedForSql` in `favourited_by` and `reblogged_by` (`DISTRIBUTABLE_SQL` boosts, not withdrawn), and in the profile directory (`directory` in `directory.ts`) over its entries: the discoverable accounts that have not moved (`moved_to_account_id` IS NULL, by the partial indexes of migration `0126_directory_unmoved`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| R13 follower lists           | `followListsShownSql` and `followListedSql` in `listFollows` (`GET /api/v1/accounts/:id/followers` and `/following`); `hidesCollectionsSql` in familiar followers (none for an account that hides its network, whoever asks; no follower that hides its own); `followListsShownSql` with no viewer in the ActivityPub followers and following collections: a hidden network shows `totalItems` only, and a page of it answers 403. `listFollowsWithin` with no viewer and `availableSql` on the window's candidates in `webFollowsPage` (the public pages, VIS-8).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| R14 account search           | `accountSearchListedSql` in `findAccountIds` (`findableBySql`, and no move as `movedRowSql` reads one unless the query is the account's exact address as `parseAddress` reads it), and `findableBySql` alone in `searchAccountIds` for an account answered by search resolution and in a URL lookup (`GET /api/v2/search` and `GET /api/v1/accounts/search`), which answer a moved account. Mastodon's account search leaves out suspended accounts only; Kopje also leaves out those on a domain the viewer blocks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| R15 notifications            | `shownSql` in `notify` (through `notifiedSql`, which adds R31, with `notificationPolicySql`, the recipient's policy), `listNotifications`, `getNotification`, the grouped reads and unread counts (`notification-groups.ts`) and the push target, each leaving out filtered notifications (`UNFILTERED_SQL`) unless asked for, and cleared or dismissed ones (`keptFloorSql`, `keptSql`); an `admin.report` only while its recipient is the OAuth admin (R37, `shownSql`'s `admin`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| R16 push                     | `shownSql` and `pushWantedSql` at record, claim and confirm time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| R17 mentionable              | `mentionableBySql` in `resolveMentions`; an edit drops mentions the author now blocks (`blockedSql`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| R18 reblog, R19 favourite    | `canView` and `blocksAuthor` (`blocksSql`) in `statuses.ts`; for an inbound `Announce` or `Like`, `canView` of the actor (`mayInteract` in `inbox.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| R20 reply                    | `canView` of the parent.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| R21 follow                   | `followableBySql` for a local follow, for each follower a `Move` carries (one refused keeps its follow of the source and its lists; a target that has moved or whose move is being resolved, `moveTargetHeldSql`, read at admission and before each batch, takes none) and for a held `Follow`'s replay (`handshake-replays.ts`), which a refused one defers to its next check, the follow kept pending. The follow API judges it after availability (404) and before an existing follow is read, so a refused follow (403) changes none of its options; a target that passes it while its move is being resolved (`accounts.move_pending`) is then held: the follow API answers 503, writes nothing and asks for the jobs round whose collection sync resolves the move, after which R21 judges it again, and a held `Follow`'s replay defers it as a refused one; `/authorize_interaction`'s follow (`webFollow`) reads the follow's state first and then runs the same follow, answering a refusal as its `refused` outcome and a held one as its `pending` outcome on HTTP 200; an inbound `Follow` is rejected when the target blocks it or its domain (`blockedSql`), and taken as any other when the actor blocks the target (Mastodon's `follow.rb:18`). Unlocking accepts the pending requests as authorizing does, without its `follow` notification (`answerPendingFollow`, `unlock-accepts.ts`), passing over an unavailable requester (`availableSql`) or one the target blocks or domain-blocks (`blockedSql`), which stays pending.              |
| R22 addressing               | `addressingOf` for a status; for a boost, `addresses` (through `boostAnnounce`): the `Announce` leaves out an author the booster blocks or domain-blocks, its `Undo` names them. See "Outbound recipients".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| R23 delivery targets         | `recipientsFor`, by `outboundKind`, turned into inboxes by `audienceTargets` in `deliveries.ts`; a follower's or voter's inbox judged in SQL (`reachInboxSql`). See "Outbound recipients".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| R24 list timeline            | `homeFilterSql` in `listTimeline`, with the list's active members, the follow's options and the list's `replies_policy`; the owner's lists only (`ownList` in `lists.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| R25 conversations            | `visibleSql` (through `statusReads`) for each last status; rows are the owner's only (`listConversations`, `markConversation`, `deleteConversation` in `conversations.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| R26 scheduled statuses       | `scheduledOwnSql` in every read of `scheduled_statuses`, all in `scheduled-statuses.ts`: the owner's alone, anyone else's not found; published through `writePost`, after which R1 to R25 apply.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| R29 hashtags                 | `tag_follows` read in `tags.ts` (the viewer's own) and in home's `TagWindows` (R9) alone; featured hashtags (`featured-tags.ts`) shown to anyone for an available account (R1, `availableSql`), none for an unavailable one, and in the actor's `featuredTags` collection for an available local actor.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| R27 polls                    | `viewableStatusId` (R3) for a poll's status in `getPoll`, `vote` and the presenter's callers; `mayVoteSql` (R3, and the voter blocks neither the author nor its domain) for a local vote and a received one; `poll_votes` read in `polls.ts`, only the viewer's own (with `ownVotedSql` and `ownVotedPollsSql`, a status search's ids of polls the viewer voted in), and in `status-rows.ts` only for the viewer's own votes of the current generation, through `currentVotesSql`, the one join `presentPolls` (`poll-presenter.ts`), R's count and `ownVotedSql` share.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| R28 endorsements, notes      | `endorsementsShownSql` and `endorsementListedSql` in `endorsedPage` and `accountEndorsementsWithin` (`endorsements.ts`): an account's endorsements, to anyone (the API, and the Featured tab's `webFeaturedPage`), and the viewer's own. A private note is its author's alone: read only in the viewer's relationships (`relationshipsOf` in `accounts.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| R31 pins, conversation mutes | Pins: `accountStatuses` with `pinned` (R11 over the account's pins), `getFeatured` in `local-notes.ts` (R4: the Note of a public or unlisted pin, the uri of any other). Conversation mutes: `conversationMutedSql`, read only in `audience.ts`, for the viewer's `muted` (the presenter) and in `notifiedSql`, which `notify` applies (R15 at write time).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| R32 stream delete            | `streamDelete` (`streaming.ts`), at four sites (their inventory: `test-node/layering.test.ts`), once, before a status's audience first changes and outside any batch, so a failing batch keeps it (`test/stream-delete.test.ts`, `test/inbound-job-isolation.test.ts`): a row per listening account that may view the status (R3, `deleteAudience` in `audience.ts`); for an account on `user` or a list, with the boosts of it the account may view that it or an account it follows made, at most 40, and for the status and each boost the account's subscribed lists whose read positioned at it returned it (`listStatus`); for a public status that is not a boost, a tombstone (local, media, the hashtags some account subscribes to) while an account listens on a feed it reaches. A `delete` goes only where the capture allows, on a list only while it is still the viewer's (`ownList`), on a `public*` or `hashtag*` stream only for the status itself, never a boost, when its tombstone matches the stream (`tombstoneFeeds`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| R33 stream membership        | `streamUnit` (`streaming.ts`), re-authorizing the token (`authorizeStream`): a `notification` if the notification list positioned at it shows it (`streamedNotification`); `update` if home positioned at it does (`homeStatus`, R9) within the real-time window, on `list:<id>` if the list positioned at it does (`listStatus`, the viewer's list only), and on a `public*` or `hashtag*` stream if the public or the hashtag's timeline positioned at it does (`publicStatus`, `tagStatus`, R8) and it mentions no account the viewer blocks or mutes (`mentionsFilteredFor`); `status.update` (an edit, a change of its quote's state, `stream_quote_state`, or of a local status's quote policy, `journalStatusUpdate`) if home, a list, such a feed or, with a notification scope, the mention reference does (`mentionedStatus`; not for a change through `/interaction_policy` or a quote's acceptance by its `QuoteRequest`, which Mastodon sends with `skip_notifications`); `conversation` on `direct` if the conversation is the viewer's row (`streamedConversation`, presented as the list presents it, R25); `notifications_merged` under a notification scope, on the transition to no pending accept job; `announcement`, `announcement.reaction` and `announcement.delete` on `user` under a status scope, the same for every listener: the announcement as it is when sent (R40: published, its entity with no `read` or `me`; otherwise its delete), `streamedAnnouncement` and `streamedAnnouncementReaction` (`announcements.ts`).        |
| R34 reports                  | `reports` read and written only in `reports.ts` (the reporter's own report by `createReport`, answered once, a remote reporter's by `fileRemoteReports` from an inbound Flag, and the OAuth admin's reads and actions under R37), read by `report-presenter.ts` (the reporter's Report entity), counted for the OAuth admin by `admin-measures.ts` (R37) and deleted by a remote account's purge (`inbox.ts`) when its target or its reporter is purged; a local reporter's status passes `accountStatusIds` in `timelines.ts` (R11 less the reporter's own block of the account, as Mastodon's `AccountStatusesFilter`), a remote reporter's `remoteReportableSql` (`remoteReportStatusIds` in `audience.ts`); the Flag of a forwarded report goes to `reportForwardees` (R23), signed by the instance actor. A **remote** report's `status_ids` (the ids admitted when it was filed) are metadata shown only to the admin (R15, R37). A report's `admin.report` (`notifyStaff`) is written in its transaction and deleted before it by the purge.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| R35 quotes                   | `quoteReads` (`audience.ts`): each quote's state and quoted status by `visibleSql`, `domainBlocksSql`, `blocksSql` and `mutesSql` for the viewer, read by the presenter (`status-presenter.ts`) for a response's statuses and originals, then for the quoted statuses it embeds; a `DELETE` response's source reads the quoted status in any state. The quotes list (`statusQuotes` in `statuses.ts`): `viewable` (R3) for the quoted status, then one window of accepted quotes (`acceptedQuoteWindow` in `quotes.ts`) under `listableSql` (R8), or `visibleSql` (R2) for the quoted author.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| R36 quote policies           | `quotePolicySql` (`audience.ts`) answers the policy flags (Mastodon's `Status#quote_policy_for_account`); `mayQuoteSql` checks visibility, ownership, boosts and account/domain blocks, and alone decides an inbound QuoteRequest. `storedQuotePolicy` stores nobody unless public or unlisted; `remoteQuotePolicy` stores a remote Note's; `quote_approval` shows the flags (a boost its original's) and `current_user` by `quoteApprovalReads` (R36 for the viewer). Posting a quote (`preparePost` in `statuses.ts`) applies `mayQuoteSql`. See the policy rules above.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| R37 admin views              | Only the OAuth admin (`adminAccountId`, `admin-authority.ts`: the one local account whose email matches `admin_email`, failing closed), through a token covering the route's admin scope, reads or acts through `/api/v1/admin/*` (`adminReadOperation`, `adminWriteOperation` in `auth.ts`, checked in the operation's transaction, and only for the permissions in `ADMIN_PERMISSIONS`). The admin sees every report and its accounts (`presentAdminAccount`, local emails included); a report's statuses only while its reporter may still see them (`accountStatusIds` with `viewerOf(admin, reporter)`, or for a remote reporter `remoteReportStatusIds` with its domain), presented with the admin as the viewer. With manage_users, the admin lists and shows every account, local and remote, with each local account's email (`listAdminAccounts`, `getAdminAccount` in `admin-accounts.ts`); an unavailable account (R1) is shown as suspended. It suspends and unsuspends local accounts other than its own (`actOnAccount`, `unsuspendAdminAccount`; `suspension.ts`), which makes them unavailable (R1) and fences their tokens; the Access admin unsuspends, too (`unsuspendAccount`). An action of type `none` warns a local target other than its own (R42). The admin alone is shown a report's `admin.report` notification (R15).                                                                                                                                                                                                             |
| R38 instance suspension      | `suspendRemote`/`unsuspendRemote` and the jobs in `remote-suspension.ts`; `availableSql` makes a suspended account unavailable (R1) from the commit, and a `suspend` block every account it covers by either key (a host's rule is its longest matching block). The inbox gate (`receive` in `inbox.ts`), `upsertRemoteActor` and `storeRemoteStatus` gate inbound work; a running `Move` from it stops, `answerFollowRequest` refuses it and `listFollowRequests` and `follow_requests_count` leave it out. Unsuspension restores availability when no `suspend` block still covers the account, not what was severed; a `Follow` or `Accept` the send-time check dropped meanwhile is held and sent then (`handshake-replays.ts`). See the remote suspension paragraphs below, "Instance domain blocks" and "Held handshakes".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| R39 suggestions              | `suggestionSourceSql` and `suggestionCandidateSql`, then `listedForSql` (R12), in `suggestions` (`suggestions.ts`, `GET /api/v1/suggestions` and `/api/v2/suggestions`); see "Suggestions" below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| R40 announcements            | `announcementShownSql` (`audience.ts`), in `announcements.ts` alone (the only module that reads or writes the three tables): a published announcement is shown to every signed-in local user alike, unpublished announcements are omitted from the list and answer 404 to dismiss and reaction requests; dismissals and a reaction's `me` are the viewer's own, counts are everyone's; mentions name available accounts only (R1); the text is the operator's own. No per-viewer filter.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| R41 trends                   | `trendableStatusSql` (`audience.ts`) and `trendAllowedTagSql` / `trendAllowedStatusSql` / `trendAllowedLinkSql` (`trends.ts`), in `trends.ts` alone (the only module that reads or writes the eight trend tables): the trending statuses are each author's top-scoring stored rows, allowed (its review, its author's, the default) and trendable, the top 200, then the list rule (R8; R2 with no viewer); hashtags count public originals of available accounts only, links plain public originals of available authors and their public boosts by available boosters (VIS-12), both the same for everyone; a listed link shows its qualifying public copy's card; see "Trends" below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| R42 account warnings         | `account_warnings` read and written only in `account-warnings.ts` (and read by R15's `shownSql`): written by the OAuth admin's account action (`actOnAccount` in `admin-accounts.ts`, R37) for a local target, read only through that target's own `moderation_warning` notification (`warningOf` in `notifications.ts`, v1, v2 and streaming alike), and presented only when the warning's target and the notification's sender are its recipient, so a restored row linked to another account shows nothing. No other read exposes a warning. Its `status_ids` are ids copied from the report the admin named, which may name statuses the target cannot see (as in Mastodon); no content is shown.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| R43 status cards             | `cardEligibleSql` and `cardPublicSql` (`audience.ts`), in `link-cards.ts` alone (the only module that writes `status_cards`, but for `card-images.ts`'s image link): a status's link is enqueued, claimed and its card recorded or copied from another status's card only while it is an original, public or unlisted, by an available author (R1), with no shown attachment and no quote; the hide step of a remote delete (`deleteStatusBatch` in `inbox.ts`) deletes its row. Private, direct and limited statuses are never fetched (Mastodon fetches every visibility). `public` is set from the status at record and copy (never from the donor) and cleared at enqueue, and the triggers of `0071_link_trends` refuse it under a status that is not public, so `status_cards_public_link` holds public statuses' cards only; `trends.ts` reads it and writes nothing. The presenter (`status-presenter.ts`) shows a card on a public or unlisted status only, never on a boost's row or a quoted status, and its `missing_attribution` to a signed-in viewer only, `true` only for the viewer the card's unverified author is (a trend link's card alike). A local status's Note lists its card as a FEP-8967 `Link` only where the presenter shows it (`shownCardUrl`, which `activities.ts` reads the attached row with).                                                                                                                                                                                                                              |
| R44 annual reports           | `annualReportOwnSql` and `annualReportCountedSql` (`audience.ts`), in `annual-reports.ts` alone (the only module that reads or writes `annual_reports`): a report is listed, shown and marked read by its owner only, and another account's year answers as one without a report; a report counts the owner's statuses of the year that are not withdrawn, of every visibility, boosts included; its top status is presented only when the owner may view it (R3, VIS-12); see "Annual reports" below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| R45 collections              | `collectionFoundSql`, `collectionShownSql`, `collectionListedSql`, `collectionItemShownSql`, `featureApprovalSql`, `mayFeatureSql` and `inCollectionsSql` (`audience.ts`), in `collections.ts`, its presenter `collection-presenter.ts` and `collection-documents.ts` alone (the only modules that read or write `collections` and `collection_items`, but for the block step `collections.ts` exports, the purge in `inbox.ts`, the report's target check in `reports.ts`, R15's collection arms in `audience.ts`, and the writes of remote accounts' collections and their checks in `remote-featured-collections.ts` and `collection-checks.ts`, which present nothing), and every account answer's `feature_approval.current_user` (`featureApprovalReads`, at most one statement per chunk); see "Collections" below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

The streaming API (`src/domain/streaming.ts`, `src/stream-hub.ts`) judges each message when it is made, never when the
write is journaled (R33), and a `delete` by what was captured before the status's audience changed (R32). "Positioned at
x" is the REST read with `max_id` just above x and `limit` 1: its predicates, cursor and windows. `statusReads` takes
`only` for it, which adds `s.id = x` to every branch, cuts an author window to x's author and the followed hashtags to
x's own; home's exclusive-list exclusion is read for x's author alone, from the viewer's lists, and each of x's followed
hashtags is bounded at x, whose window it heads. Positioned membership agrees with a page read from the top for every
per-row predicate. It differs only for home's followed-hashtag windows, which a page cuts at `streamWindow` candidates
from its cursor: a post of a followed hashtag behind 40 or more newer posts the viewer's home hides is sent, though the
first page of home leaves it out. That is what `max_id` paging returns, and the post passes R9; the difference is
accepted. R32 differs from Mastodon in two accepted ways ([mastodon-deviations.md](mastodon-deviations.md), Streaming):
at most 40 boosts of a deleted status are deleted on each viewer's stream (those by the viewer and the accounts it
follows), and an account's purge sends no `delete`. A list's
read positioned at x (`listStatus`) cuts the list's members to x's author, read by the list's key; the list must be the
viewer's. A conversation is not a status position: `conversation` is sent for the viewer's own row, by the owner's
change sequence (`conversations.stream_seq`, from a mark that is never lowered), journaled as one event per owner until
it is sent, at most the 20 newest changes each. The `public*` and `hashtag*` streams are the public timeline (local,
remote or both, media only or not) and a hashtag's timeline (`hashtag:local`: local statuses only) positioned at x:
public statuses, not boosts, the public timeline's not replies to others (a hashtag's keeps them, as Mastodon's
`TagFeed` and hashtag streams do), of authors the viewer neither blocks, mutes nor domain-blocks and who do not block
the viewer (R8). Positioned at x, the read is the status's own row: the public timeline's by its key, a hashtag's by the
status's row of the hashtag. Mastodon's streaming server also drops, per connection, a status that mentions an account
the viewer blocks or mutes; Kopje does the same (`mentionsFilteredFor`), which only narrows R33. A status on them is
presented as REST presents it to the viewer, as on every stream (its flags, poll votes, quote approval and quote state,
R35, its accounts' `feature_approval.current_user`, R45, and `filtered` are the viewer's), unlike Mastodon's rendering
of these streams for no viewer ([mastodon-deviations.md](mastodon-deviations.md), feed streams). Mastodon sends nothing
on these streams for a silenced account; Kopje has no silencing. A `delete` on them is the status's alone: Mastodon's
`RemoveStatusService` publishes a public status's delete on `public`, its local or remote stream, their media streams
when it had media, and the hashtag streams of its hashtags (`:local` for a local status), and none for a boost; Kopje's
tombstone holds those facts from before the delete, and the hashtags only some account subscribed to then. Unlike
Mastodon, the viewer must have been able to view the status at capture (R3): an author who blocks the viewer sends them
no `delete`.

Pins and conversation mutes (`src/domain/status-actions.ts`, Mastodon's `StatusPin` and `ConversationMute`, migration
`0018_status_pins_and_conversation_mutes`) act on a status the viewer may see by itself (R3; anything else is not
found). A pin is of the viewer's own status, not a boost, direct or limited, at most five (`StatusPinValidator`; storage
holds five for a local account and 20 for a remote one, imports included: RES-4 in [threat-model.md](threat-model.md));
pins are public (R31): `GET /api/v1/accounts/:id/statuses?pinned=true` reads at most the account's limit of pins through
their primary key and applies the account statuses rule (R11), newest pin first; the actor's `featured` collection
serves them as the object endpoint serves statuses (R4), the uri alone of a private one, as Mastodon's
`CollectionsController` does; and pinning or unpinning records an `Add` or `Remove` for the followers (R23, kind
`other`), after an `Update` of the actor before the account's first one, pin or featured hashtag (`announceFeatured` in
`actor-update.ts`). A conversation mute is its owner's and names a thread (`statuses.thread`); only the policy module
reads it (`conversationMutedSql`): the presenter shows it in the viewer's `muted` of each status (a boost's own thread,
as Mastodon gives a boost its own conversation), and `notify` writes through `notifiedSql`, R15 less a notification
about a status of a conversation the recipient mutes (`NotifyService#conversation_muted?`; a reblog notification names
the original). Listing and pushes keep `shownSql`: a notification written before the mute stays, as Mastodon drops only
new ones.

Endorsements (`src/domain/endorsements.ts`, Mastodon's `AccountPin`, migration `0014_account_notes_and_pins`) are the
accounts a local user features. An account is endorsed only while its endorser follows it (an accepted follow,
`AccountPin#validate_follow_relationship`): the trigger `account_pins_follow_ended` deletes the endorsement with the
follow, whatever ends it, as `Follow#remove_endorsements` does. They are public (R28):
`GET /api/v1/accounts/:id/endorsements` lists an account's to anyone, viewer or not, and `GET /api/v1/endorsements` the
viewer's own, by the same rule: nothing while the owner is unavailable, and of the endorsed accounts only the available
ones (`Account.without_suspended`). No block, mute or hidden network changes the list, as in Mastodon 4.5, whose
`Accounts::EndorsementsController` checks none. They are not federated: Mastodon 4.5's actor has no endorsements
collection. A private note (`account_notes`, Mastodon's `AccountNote`) is shown only to its author, as the `note` of
their Relationship with the account; no other path reads it (the architecture test below).

The profile directory (`src/domain/directory.ts`, `GET /api/v1/directory`, Mastodon's `Api::V1::DirectoriesController`)
lists the discoverable accounts that R12 lists to the viewer: `accounts.discoverable` is 1, a local account's setting
(`update_credentials` or the profile update) or what a remote actor published, read through Rails' boolean cast (an
actor that published nothing is not listed), and `listedForSql` leaves out an unavailable account (R1) and, for a
signed-in viewer, one they block or mute (while the mute applies), one on a domain they block, and one that blocks them:
Mastodon's `Account.discoverable` with `not_excluded_by_account` and `not_domain_blocked_by_account` (Kopje has no
silenced accounts). An account whose `moved_to_account_id` is set is no entry, whatever its target, as in Mastodon: the
directory's partial indexes hold the discoverable accounts that have not moved (migration `0126_directory_unmoved`), so
a moved account takes no place in a window. A local account is never on a blocked domain, so
`local=true` changes nothing there, as in Mastodon. `order=active` orders by the account's newest public, unlisted or
private status (`accounts.last_status_id`, which the triggers of migration `0021_directory` keep as statuses are stored,
deleted or hidden), accounts without one last, then by id; `order=new` by id. A page reads the partial index of its
order (discoverable accounts that have not moved, all or local) from the start, a window of `DIRECTORY_WINDOW` (2) times
offset plus limit entries, judges each by key, and answers those R12 lists from the offset: so it never reads an account
that is not discoverable or has moved nor one below the window, and when R12 hides more than half the window from the
viewer the page comes back short (a slice of the full directory, since the window is a prefix of it;
`docs/mastodon-deviations.md`, Profile directory). An offset above `MAX_DIRECTORY_OFFSET` (400)
answers no accounts.

A scheduled status (`src/domain/scheduled-statuses.ts`, migration `0011_scheduled_statuses`) is not a status: it is
a row of `scheduled_statuses` with the post's parameters, and its owner's alone (R26, `scheduledOwnSql`). No read,
notification or delivery path reads that table (the architecture test below), so nothing of it is listed, notified or
sent before it is published. The cron publishes it, when it is due, through `preparePost` and `writePost` in
`src/domain/statuses.ts`, the path of an immediate post, in the transaction that deletes the row; from then on it is
an ordinary status under the rules above. The uploads it will attach are held (`media_attachments.scheduled_status_id`),
so no other post attaches them and the sweep of unattached uploads leaves them. `test/scheduled-statuses.test.ts`
("nothing leaks before publication") schedules generated posts of every visibility, with mentions and replies, and
checks after each that no other table changed and that each account sees only its own.

A poll (`src/domain/polls.ts`, migration `0013_polls`) is shown with its status, to whoever may see the status, and
its API id is its status's: `GET /api/v1/polls/:id` and its votes answer 404 for a poll on a status the viewer may
not see by itself (R3). A signed-in read of a remote poll refreshes it from its post's document only for a reader who
may see the status, judged again when the attempt is reserved, and the answer after the refresh is judged again
([mastodon-deviations.md](mastodon-deviations.md), "Polls"). Who may vote is R27 (`mayVoteSql`, Mastodon's
`PollPolicy#vote?`): the status is viewable and the voter blocks neither its author (an author who blocks the voter
hides it already) nor the author's domain (where the vote would not be delivered); a remote vote, a Note naming a
choice in reply to a local poll, passes the same rule (Mastodon checks none for it) and is never stored as a status.
Votes are their voters' own: a poll shows its counts (`votes_count`, `voters_count`, and each choice's, which
`hide_totals` hides from everyone, the author included, until the poll ends, as `Poll#show_totals_now?`), and the
viewer's own votes (`voted`, `own_votes`), never who voted. The counts are kept as votes are cast, never recounted on
read. A poll's end notifies its local author and local voters (`poll`, from the poll's author; R15 applies, with the
author's own poll the one notification from oneself). Its `Question` goes to its status's audience (R23), and its
Update of counts also to the remote voters of a public or unlisted status; a local vote in a remote poll goes to the
poll's author alone.

A report (`src/domain/reports.ts`, Mastodon's `Report` and `ReportService`, migration `0022_reports`) is its
reporter's (R34): it is stored for the instance's moderation and answered once, to its reporter, and nothing else reads
it (the architecture test below) but the OAuth admin of the Mastodon admin API (R37). That admin lists every report,
newest first, by state, reporter and reported account, and resolves, reopens, assigns and re-categorizes them; each such
write is recorded in the moderation log in its transaction. The admin is shown a report's statuses only while its
reporter may still see them by the rule the report was made under (R11, the reporter as the viewer); Mastodon shows
them all, deleted ones included. A resolved report shows `action_taken` to its reporter. It names an available account
(any other is not found) and only statuses of that account the reporter may see by the account statuses rule (R11,
`accountStatusIds`): one they may not see, or of another account, makes the whole report not found, as Mastodon's
`.find` does. Unlike the profile read, the reporter's own block of the account hides nothing there, as
`AccountStatusesFilter#blocked?` is the account's block of the reporter alone. Forwarded, the report becomes a `Flag`
from the instance actor (so it names no local account), carrying the reporter's comment and the uris of the account and
its reported statuses, to the servers Mastodon chooses (`reportForwardees`, R23, below). A reported status deleted later
stays named by its id; a remote account's purge deletes the reports of it, and the notification of each before it.

A remote server reports by a `Flag` (Mastodon's `ActivityPub::Activity::Flag`): its actor, a remote account, is the
reporter, and each local account it names (or remote one, with a named status replying to a local account) gets a
report under the Flag's id, once. Its named statuses are attached by the remote reporter rule (`remoteReportableSql`,
Mastodon's `ReportService#reported_status_ids` for a remote source): the reported account's originals that are public
or unlisted, private ones while the account has an accepted follower on the reporter's domain (two bounded probes), and
any that itself mentions an account there. The admin is shown them while they still pass; the report's `status_ids`
keep what was admitted. A domain block with `reject_reports` ruling the reporter's stored domain refuses the Flag
(reason `reports-rejected`, nothing written), and one actor's unresolved reports are capped (RES-7).

A report also notifies the OAuth admin (`admin.report`, Mastodon's `ReportService#notify_staff!`) when no other report
of the same account is unresolved; the notification carries the report as its reporter sees it, and R15 shows it to
the current admin alone (R37): it leaves every read, stream and push when `admin_email` changes, and comes back with
the match. The admin's own report notifies nobody (R15: not from oneself). Each report has its own notification
(migrations `0040_report_notifications` and `0041_report_notifications_key`), also several of one reporter.

The same admin, with manage_users, lists every account, local and remote, through `GET /api/v1/admin/accounts` and
`/api/v2/admin/accounts` (R37, `src/domain/admin-accounts.ts`), and shows one: a local account with its email and role,
a remote one with the fields of a missing user null, and an unavailable account (R1: a suspended local account, or a
remote one whose deletion has started) as suspended, its nested account redacted as everywhere. The filters are
Mastodon's (`AccountFilter`), read as each version's controller reads them, and Fedilab's v1 names sent to v2 are read
as v1's. `enable`, `unsilence` and `unsensitive` change nothing and are logged; `approve` and `reject` are refused.

The admin suspends a local account other than its own (`POST .../action` with `suspend`, `src/domain/suspension.ts`),
which makes it unavailable (R1) at once, and unsuspends it. The suspension refuses every token and code issued before
it, also after the unsuspension (the credential epoch, which a suspension moves and an unsuspension keeps), resolves the
reports on the account frozen at its time, and sends an `Update` of the redacted actor; the unsuspension sends one of
the full actor. Both go to the audience of Mastodon's `AccountReachFinder` (R23, `reachFollowerInboxes`,
`reachMentioned`, `reachFollowing` and `reachAccount` in `audience.ts`): the accepted remote followers, the remote
accounts its newest 200 statuses of the two days before the suspension mention (at most 2,000), the remote accounts it
followed or asked to follow in those two days (at most 2,000 of each), and the remote accounts that reported it. The
`Update` is neither content nor a retraction, so no one is left out but an account whose stored inbox is past 4,096
bytes or holds a NUL (`reachInboxSql`), which Kopje's ingestion never stores. While the account is suspended, its lanes
send only retractions and that `Update` (R1 above).

The admin also suspends a remote account (R38, `src/domain/remote-suspension.ts`, migration `0045_remote_suspension`),
as Mastodon's `SuspendAccountService` for a remote account: it is unavailable (R1) from the suspension's commit, shown
redacted and as suspended (presentation reads availability live, in the query that reads the row), listed under
`status=suspended` and not under `active`, and unsuspended through `POST .../unsuspend` (403 when the instance did not
suspend it: not suspended, or only being deleted). Kopje does not fetch the account again at unsuspension, as Mastodon
does. The suspension resets the account's one job row (`remote_moderation_jobs`) in its transaction, freezing the
newest follow, report and moderation log id; each round first requires that the account is still individually
suspended, so an unsuspension ends the job, and a suspension again, also of an account already suspended (Mastodon's
`suspend!` runs again), restarts it from its reports stage with fresh bounds. The job resolves the reports frozen
at the suspension (VIS-29's fence), then ends the account's accepted follows of local accounts up to the follow bound,
each with a withdrawing `Reject` (VIS-3, a retraction, so neither admission nor the send-time check refuses it). Its
requests are kept, as Mastodon's `reject_remote_follows!` keeps `FollowRequest`s: the walk reads them (within its
`SEVER_ROUND`) and passes over them, so no `Reject` is sent, no notification goes and no id is recorded as retracted.
While the account is unavailable, `listFollowRequests` and `follow_requests_count` leave such a request out and
`answerFollowRequest` refuses it; after an unsuspension it is listed and answered again. The `Reject` goes to the
follower's current personal inbox alone, as Mastodon's `reject_remote_follows!` sends it (`inbox_url`), never to its
shared inbox and not to the earlier receivers of the `Accept`s it withdraws: a Follow's answer matters to the follower's
server only. Before it is recorded, the job supersedes those earlier `Accept`s in bounded steps, so none still waiting
is sent after it. Local accounts' follows of it are kept; a pending one's `Follow` is held and sent once the account is
available again ("Held handshakes", below), as is a local account's `Reject` of its request, and any other content to it
is dropped at send time (VIS-30). Each round writes at most `MODERATION_ROUND_ROWS` rows: a follow notification's push
deliveries are deleted in bounded steps before the follow ends. Severing a remote follower's follow, or its request in a
domain mode (a conversion, below, and the domain job), deletes its `follow` and `follow_request` notifications and
records its `Follow` id as retracted, under ID-7's rules for a pair id and the retraction cap.

Once the account job ends, the account's availability and `suspension_source` are a function of the final decisions
alone (the account's suspension source and the blocks), whatever the order of decisions and rounds; its exact
`suspended_at` is not, since a suspension writes its own time and a conversion keeps the one it finds. What the job
severed and resolved is not either: severing is monotone per follow generation (a follow row) and never reversed, as in
Mastodon, so a generation severed while the job held stays severed after the suspension or block is lifted, and which
generations were severed depends on the order of the decisions and the rounds. Reports are resolved a batch per round
(`REPORT_ROUND`), each committed round under its job generation's fence: a job ended or reset meanwhile keeps the
batches already resolved and leaves the rest open, or to the next generation's fence.

Unsuspending an account that a `suspend` block still covers answers 200 and converts the suspension: the
account keeps `suspended_at` with `suspension_source = 'domain'`, so it stays unavailable and the entity shows
`suspended: true`, and the same transaction resets its job to mode `domain` with a fresh follow bound. In that mode
each round requires the domain mark and live coverage, and the job severs both ways, its requests included, as the
domain job severs a covered account (below). Suspending it again sets mode `account` back, which keeps local follows
of it and its requests; a stale mode ends the job at its next round. An account held only by a domain mark answers 403:
lowering the block lifts it.

Inbound, the gate runs in every round after the deleted-actor check and before the actor upsert: a verified document
of an individually suspended actor updates only its inbox and shared inbox, so the job's `Reject` reaches a current
inbox; then only its `Delete`, `DeleteActor`, `Undo` and `Reject` apply, with its stored row, which only remove state
(a `Reject` of a local follow of it must apply, since those follows are kept); anything else is ignored with the
reason `actor-suspended`, for an actor an instance domain block covers too. Mastodon also applies its `Update`; Kopje
does not. Through the API, following an unavailable account (R1, a suspended one included) answers 404, and so do
authorizing and rejecting a request from one (`answerFollowRequest`). `upsertRemoteActor` never refreshes an
unavailable account's profile, keys or domain, on any path (search resolution, quotes, Announce originals, Move
targets), and `storeRemoteStatus` stores nothing of an unavailable author, nor `storeFetchedStatus` updates a status
of one.

### Local custom emoji

Local custom emoji (`local-emojis.ts`, migration `0055_local_custom_emojis`) are instance data shown to anyone, as
Mastodon's: `GET /api/v1/custom_emojis` lists the enabled ones shown in the picker, and `GET /emojis/:id` serves any
local emoji's `Emoji` object, disabled ones included (Mastodon's `CustomEmoji.local.find`). The snapshot a status or
account keeps (`emojis`, and the `Emoji` tags of its Note or actor) is shown only where its status or account is (R1,
R3, through `audience.ts`).

### Announcements (R40)

Announcements (`announcements.ts`, migration `0056_announcements`) are the Access admin's: written only through
`/admin/announcements` (AUTH-5) and shown, while published (`announcementShownSql`), to every signed-in local user
alike, as Mastodon's `Announcement.published`. A draft, a scheduled or an unpublished announcement answers 404 to the
dismiss and reaction routes. What a viewer is shown of its own is its dismissal (`read`) and its reactions (`me`);
counts are everyone's. Mentions are resolved when read, to available accounts only (R1). The stream carries the same to
every listener on `user` (R33). The rule has no per-viewer filter.

### Trends (R41)

Trends (`trends.ts`, migrations `0057_trends` and `0071_link_trends`) are worked out by the cron from what the Store
holds (MD-5) and listed by `GET /api/v1/trends/tags`, `/statuses` and `/links`. A listed status passes
`trendableStatusSql`, which requires a public original by an available author with no viewer; so the anonymous trending
list is a subset of the anonymous public timeline (`publicConditions`), and a signed-in viewer's is that list less what
R8 filters for them. Reviews, the per-author maximum and the 200-row bound are the same for every viewer, so no viewer
learns of a status the public timeline would not show them. Hashtag names and counts come only from public originals of
available accounts (the round, `tagHistory`: VIS-12). A link (a card's final URL) is counted from plain public originals
of available authors and their public boosts by available boosters, read through public-only indexes
(`status_cards_public_link`, `statuses_public_boosts`) and checked live (`visibility = 'public'`,
`reblog_of_id IS NULL`, availability), so no unlisted, private, direct or limited post changes a count, a score or a
link's `history`, and none takes a raw slot. A listed link is allowed now (its review, else its publisher's by the
longest reviewed suffix, never the default) and shows the card of its qualifying copy, the newest of its 8 newest public
copies that is an appropriate card on a public original by an available author: content anyone may see on the public
timeline, the same for every viewer. Reviews are the Access admin's (AUTH-5). `test/policy-endpoints.test.ts` compares
every page of the list with the model's `trending`, for every viewer, the anonymous list with the public timeline, and
the trending links with their copies and history with `trendingLinks` and `linkHistory`.

The link timeline (`linkTimeline` in `timelines.ts`, Mastodon's `LinkFeed`) is open while trends are on and only for
a link listed and allowed now (`listedTrendLinkSql`, the gate `trends.ts` exports); otherwise it answers 404 (MD-5).
Its candidates are the link's public copies, read raw through `status_cards_public_link`, so every candidate is a
public status by the membership the triggers hold and no unlisted, private, direct or limited copy takes a window
slot. Over them it applies R8 (R2 with no viewer) and shows public originals by discoverable authors who have not
moved (`linkFeedAuthorSql`: a move read as the presenter reads it, `movedRowSql`), as Mastodon's `Account.discoverable`:
replies, content warnings and sensitive posts included, never a boost.
`test/policy-endpoints.test.ts` compares each link's timeline, every way, with the model's `linkTimeline`.

### Suggestions (R39)

Follow suggestions (`src/domain/suggestions.ts`, `GET /api/v1/suggestions` and `/api/v2/suggestions`, Mastodon's
`AccountSuggestions`) come from the one source Kopje has data for, friends of friends (`FriendsOfFriendsSource`): the
accounts the viewer's follows follow. A source is an accepted follow of the viewer's whose following R13 shows them
(`suggestionSourceSql`: available, not hiding its network, not blocking the viewer; Mastodon asks only the second, so
Kopje never counts an edge the viewer could not read in that following list, VIS-8). An edge is an accepted follow of a
source; its target is a candidate when `suggestionCandidateSql` passes (someone else, `accounts.discoverable` 1, no
follow by the viewer in either state, no dismissal, no move to a target the presenter shows as `moved`, and no move
being resolved, `accounts.move_pending`, until its collection sync settles it) and R12 lists it (`listedForSql`:
available, not blocked, muted while the mute applies or domain-blocked by the viewer by stored domain or actor host, not
blocking the viewer). Mastodon also leaves out silenced and memorial accounts, which Kopje does not record; a moved one
is left out here too. Candidates rank by how many counted edges reach them, then by `accounts.followers_count` (lowest
first, as `presentedCountSql` reads it), then by id (newest first); the first `SUGGESTIONS_KEPT` (40) are kept and a
request answers `offset` and `limit` of them (`[]` from offset 40 on, where Mastodon answers 500). A remote account's
follower count is the one its followers collection reports, learned by its collection sync (0 until then). There is no
cache: the order is deterministic, so an offset is stable only while the follows, blocks, mutes, dismissals and moves
(a move set or being resolved, or one settling with nothing) stay as they were. v2 wraps each account as `{"source":
"past_interactions", "sources": ["friends_of_friends"], "account": ...}`.

The ranking is over a bounded graph, by windows of follow ids that the query reads as ranges of `follows_following`
(`account_id`, `id`), each from the id of its last entry, which a scalar lookup of that index finds, so the access
does not depend on the planner's statistics:

- sources: the viewer's `SUGGESTION_SOURCES` (1,000) accepted follows with the highest ids; one R13 hides takes its
  slot and brings nothing;
- edges: each source's `SUGGESTION_EDGES_PER_SOURCE` (100) accepted follows with the highest ids, each taking a slot
  whatever its target (the viewer, an account they follow or dismissed, a hidden or undiscoverable one);
- cutoff: the first `SUGGESTION_EDGES` (10,000) edges, sources by descending follow id and each source's edges by
  descending follow id, the order the two ranges give, so no sort holds them;
- candidates: the distinct targets of the kept edges that pass `suggestionCandidateSql`, each judged by R12 before the
  ranking, so a hidden account takes no place in it and cannot change who else is shown.

So the answer is not a prefix of Mastodon's: an edge outside a window is not counted, which can reorder two candidates
or bring in one Mastodon ranks lower (`test/suggestions.test.ts`, "ranks over the windowed graph"). What the windows
still let a viewer infer comes from the raw edge window, kept so: an edge to an account the viewer is not shown takes a
slot, so whether a candidate behind it is counted can tell the viewer that a source's newest 100 follows hold one more
account than its following list shows them (`followListedSql` leaves out an account that blocks them or that they block
or mute). It tells neither which account nor why; R12's judgment of the candidates themselves reveals nothing
(`test/suggestions.test.ts`, "judges every candidate before the ranking": the same edge to an undiscoverable or a
discoverable account blocking the viewer leaves the answer unchanged).

A dismissal (`DELETE /api/v1/suggestions/:id`, `dismissSuggestion`) stores a row of `follow_recommendation_mutes`
(migration `0050_follow_recommendation_mutes`) for an account Kopje knows (a legacy id resolves) and answers `{}`
whatever the id, as Mastodon does. Only its owner's suggestions read it; a remote account's purge deletes the rows
naming it in bounded batches.

### Annual reports (R44)

Annual reports (`src/domain/annual-reports.ts`, `/api/v1/annual_reports`, Mastodon's `AnnualReport`) are their owner's
alone (`annualReportOwnSql`): `index` lists the owner's pending reports, `show` answers the owner's report of a year and
`read` marks it read; another account's year answers as a year without a report (404 `Record not found`), and `state`
and `generate` read the caller's own year only. A report counts the owner's statuses of the year's id range that are
not withdrawn (`annualReportCountedSql`): every visibility, boosts included, as Mastodon's sources read the account's
kept statuses. Its top status is chosen among those that are public or unlisted originals with a reply, boost or
favourite; the report stores its id, and the presenter shows it (`by_reblogs`, and the status in `statuses`) only when
`viewableStatusIds` admits it for the owner (R3): a top status deleted or withdrawn since, or an imported row naming a
status the owner may not see, leaves `by_reblogs` null and `statuses` empty (VIS-12). The followers count takes every
accepted follow of the owner dated in the year, whoever the follower is, as Mastodon's `passive_relationships` does: a
follow is dated by its acceptance (by its request when it was accepted before Kopje 0.10.0); it is a number and names
nobody. The top hashtag is a name of the owner's own counted statuses, presented through the hashtag bound
(`listedTagName`).

### Collections (R45)

Collections (`src/domain/collections.ts`, `/api/v1/collections` and `/api/v1_alpha/collections`, Mastodon's `Collection`
and `CollectionItem`) are a local account's lists of accounts it features. A collection is found while its owner is
available; otherwise it is not found by its id, where Mastodon 4.7.7 answers 403, and is listed nowhere, the owner's
list answering 404 as Mastodon's does for a suspended account (where a domain block's coverage differs, see
[mastodon-deviations.md](mastodon-deviations.md)). It is shown to an anonymous viewer and to any account its owner
neither blocks nor domain-blocks: one the owner blocks gets 403 by its id and `{"collections": []}` for the owner's
list. The owner's list shows only discoverable collections, but to the owner; a non-discoverable collection is still
shown by its id. Its items, and the accounts `GET /api/v1/collections/:id` presents with it, are those
`collectionItemShownSql` admits for the viewer: an unavailable member is left out where Mastodon shows it. An item of a
remote owner's collection is shown only while the owner lists it (its `uri` set) or to its own member signed in, so a
local member sees its own row at once and everyone else once the owner lists it, where Mastodon shows an accepted item
to everyone at once (ID-6, ID-9 in [threat-model.md](threat-model.md)).

An account may be featured only with its consent (`mayFeatureSql`): its answer to the owner (`featureApprovalSql`) is
`automatic` or `manual`. A remote account answers by the `canFeature` its actor document states (`missing` while it
states none), and one that consents is added `pending`, asked with a `FeatureRequest`, and shown only once its server
accepts (ID-6). A local account a remote owner asks for with a `FeatureRequest` is decided by the same rule while it
holds no row in that collection: it accepts, and is notified, only while it consents; once accepted, the row is its
consent, and every later request of that owner for that collection is accepted while the row stands, whatever the rule
answers then (ID-6, ID-9). Every account answer presents that answer to its viewer as `feature_approval.current_user`
(`denied` with no viewer), read for each chunk of accounts presented in one statement (`featureApprovalReads`), the
viewer taken from the Store's judgment of the token, never from the Worker.

`in_collections` lists the collections holding an item of the viewer, who must be the account asked about, in any state,
while the collection is found: the items are the viewer's own, so the owner's availability only hides a candidate of the
window ("Read bounds"), whose cursor is the item's id. A block by a local account revokes its items in the target's
collections and deletes the target's items in its own, in the block's transaction; a revoked item in a remote target's
collection sends the account's `Delete` of its authorization to that owner alone. An inbound `Block` changes no item,
and R45 hides the blocked side's view. A member added is notified `added_to_collection`, and each accepted member of a
collection whose name, description, sensitivity or tag changes `collection_update`, which replaces its earlier one (R15:
local recipients only, never the owner itself). Each is presented with its collection and items as R45 shows them to the
recipient, and is left out when R45 does not show the collection.

A local collection's public page (`/collections/:id`) reads it with no viewer, after answering for its owner as the
owner's profile does (a suspended owner's page is gone), so a non-discoverable collection is served and only its
accepted, available members are shown; a remote collection's id is not found there.

A status's `tagged_collections` are the collections it tags that R45 shows the viewer, each with the items R45 shows the
viewer, on an original and a quoted status: a boost presents `[]` and its `reblog` the original's. They are read once a
chunk of statuses presented (`taggedCollectionsOf` in `collection-presenter.ts`, from the status presenter's `hydrate`),
a collection several statuses tag once. A collection is shown, and named by a status, only while a status can tag it,
whatever the viewer (`taggableCollections`):

- its owner is available, and its name, description and tag are well-formed UTF-8 as stored;
- a local one is stored as local, its owner is a local account, and its id has the path the collection route takes;
- a remote one is stored as remote, its id is on its owner's origin and not on the instance's domain, and its name and
  description are within its writer's bounds.

So a restored dump's malformed UTF-8 is presented nowhere, and a restored row no writer would store (a remote row
under a local id included) is neither shown, listed nor authorized. The writer applies the same rule to a post's links
and a Note's tags before it takes the first four, so a collection no surface shows takes no slot; one that stops being
available after the post is written is left out when read. No public page presents them: the status page and its
thread, the profile's tabs and pins, the hashtag page, the interact handoff, oEmbed and the `/authorize_interaction`
result present `[]`.

A local collection's id is built from its owner's stored actor id, `<actor id>/collections/<id>`, by one function
(`localCollectionUri`) for every surface that names it (the API's `uri` and `tagged_collections`, the Note's tag, the
collection's documents, the owner's `featured_collections`, the activities and the page's alternate); it is none where
the account presenter shows no actor id either. None compares it with the request's host or the configured one, so a
collection's id resolves exactly when its owner's actor id does: an account whose actor id does not (restored
inconsistently, or kept from an earlier domain) has collections no more and no less reachable than itself, and the API
creates and updates its collections as any owner's. The owner's `featured_collections` lists its local collections
alone, under its stored actor id, wherever the actor route serves the owner. A link, a Note's tag, a Flag's object and a
search with `resolve=true` name a collection through one resolver (`namedCollection`): a local collection by its id
exactly as the surfaces emit it, or, over http or https on the instance's domain, by an address whose GET serves it as
the routes read it (`servedCollectionAddress`), never by the author's actor id or the request's host; any other URL on
that domain names none. It decides before any caller's filter, so a URL that names a local collection names no remote
one, and tags nothing when no status can tag that collection. No function that decides or looks up a local collection
takes a request's origin: the instance's domain is a value only `configuredDomain` makes.

A local status's ActivityPub forms name each collection it tags that a status can tag (`taggableCollections`, as the API
decides it before R45) by its id alone, so no collection's name, description or members travel in the post's activities.
That bounds the wire's content, not who learns of the collection: its id names the owner, and a fetch of it is judged by
R45 for the fetcher, so a server whose user the owner blocks may still read it with another key (its instance actor's,
unless the owner blocks that account or its domain), or show a copy it holds to that user.

A local account's collections are served over ActivityPub (FEP-7aa9, `src/domain/collection-documents.ts`): the
`featured_collections` collection and its pages, a `FeaturedCollection`, a `FeaturedItem` and a member's
`FeatureAuthorization`. Each reads R45 with the fetcher as its viewer: the remote account whose stored key the request's
signature names by its `keyId` (unverified, since every document is also served unsigned and naming a key only narrows
the answer), else none. Each document is not found to a fetcher the collection's owner blocks or domain-blocks, and a
document other than an authorization also while its owner is unavailable. An authorization is served while the
collection's owner is unavailable, where Mastodon 4.7.7 answers 404 ([mastodon-deviations.md](mastodon-deviations.md),
Collections); it is also not found to a fetcher its member blocks or domain-blocks, and exists only while its item is
accepted and its member local and available. Every
member list and count the documents give, embedded copies included, holds the accepted items whose member is available,
so a suspended member is in none of them and its `FeaturedItem` is not found. A non-discoverable collection is served:
`discoverable` governs listings only. Each change of a local collection is sent, signed by its owner, to the owner's
followers and the collection's pending and accepted remote members (R23: an `Update` is content, an `Add` or `Remove`
other): its `Add`, `Update` and `Remove`, and the `Add` and `Remove` of an item, the `Remove` also to the item's member,
and recorded too when a member revokes its item or a block takes it out. A block's `Remove` goes to the members from the
block on and to the owner's followers as a collection job reads them after it (as Mastodon's
`CollectionRawDistributionWorker`), after the item's `Add` in every lane. Its `Add` and `Update` embed the same
projection; a suspension sends nothing.

## Filters

A viewer's filters (`src/domain/filters.ts`, Mastodon's `CustomFilter`) are applied after the rules above, to what that
viewer is shown and to nobody else's reads. They are not a visibility rule and are not in `audience.ts`: a read first
selects what the rules let the viewer see, and the presenter then reports, in each status's `filtered`, every active
(unexpired) filter of the viewer that matches it, whatever its context and action (`warn`, `hide`, `blur`), as
Mastodon's `StatusRelationshipsPresenter` does; a boost and its original report the same. Nothing is removed on the
server: the client decides by context, so pages and cursors are those of the read. A filter matches a status by a
keyword in its spoiler text, text (a remote status's lines as Mastodon's `PlainTextFormatter` extracts them), poll
choices or media descriptions (of the original, for a boost), with `whole_word` as Mastodon's regex reads it, or by a
status it names (the status or, for a boost, its original). A filter status can be added only for a status the viewer
may view (`canView`); one they may not view is refused as a missing one is, and a filter status is listed by its ids
alone, whatever the viewer may see of it later. `test/policy-filters.test.ts` checks the endpoints on generated worlds
against a model of the matching. Matching is bounded per status and per response (VIS-18 in
[threat-model.md](threat-model.md); [mastodon-deviations.md](mastodon-deviations.md), "Filters").

## Outbound recipients

`recipientsFor(db, signer, activity, audience)` decides whom an activity of a local account reaches (R23), and
`addresses(db, kind, signer, x)` whether it names an addressed account (R22). Both read the activity's kind,
`outboundKind(activity)`:

| Kind       | Activities                                                                                           | Followers                                                                                | Addressed accounts                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| content    | `Create`, `Update` of a status or a collection, `Announce`                                           | accepted remote followers, less unavailable ones and those on a domain the signer blocks | remote, less unavailable ones and those the signer blocks or domain-blocks |
| retraction | `Delete`, `Undo` of anything, a `Reject` that ends an accepted follow                                | every accepted remote follower                                                           | every remote account of the audience, blocked or not                       |
| other      | `Update` of the actor, `Like`, `Follow`, `Accept`, a `Reject` of a request, `Block`, `Add`, `Remove` | every accepted remote follower                                                           | every remote account of the audience                                       |

A retraction also reaches every inbox that received what it withdraws, or may still: the receipts of its status, and
the delivery rows and unexpanded targets of earlier activities about it (`receiversOf` in `deliveries.ts`). So a
`Delete` reaches a follower who has left or been blocked since, and the `Undo` of a boost names and reaches the
original's author even when the booster blocks them or their domain (its `Announce` left them out).

A `Flag` (a forwarded report, kind other) is addressed to the accounts `reportForwardees` gives, as Mastodon's
`ReportService` chooses them: the reported remote account when its domain is among `forward_to_domains` (by default its
own), and the remote accounts on those domains that the reported statuses reply to, less any whose inbox is one of the
reported account's. It is the one activity signed by the instance actor rather than its lane's account (DATA-7).

The rule for activities that are neither content nor retractions is Mastodon 4.5's: none of them is filtered by
block or domain block. `FavouriteService`, `FollowService`, `BlockService` and `RejectFollowService` send to the
account's inbox, and `ActivityPub::UpdateDistributionWorker` sends a profile `Update` to `followers.inboxes`
(`AccountReachFinder`). A domain block instead ends the follows with the domain (`AfterBlockDomainFromAccountService`,
the cleanup in `blocks.ts`); until the cleanup reaches a follower there, it is sent profile changes but no content.

`audienceTargets` turns the recipients into targets: followers and accounts named in `to` or `cc` by shared inbox,
a silent recipient of an addressed activity by a copy of its own at its personal inbox (VIS-2), and the recipient of
an activity without `to` by shared inbox, else personal inbox (R38's severing `Reject` by personal inbox alone, its
`personalInbox` option). A follower's or poll voter's inbox is its shared inbox, else its personal one, chosen first
and then read only when it is text of 1 to 4,096 UTF-8 bytes without NUL (`reachInboxSql`), whether the activity's
targets are read at once or a retraction stages them in steps (as a block's collection `Remove`s stage followers);
outside it the recipient is returned with no inbox and reaches nothing. Kopje stores at most 2,048 bytes of an actor
document's inbox, so only an import or an older release holds such a value. No other SQL turns follows into inboxes or
reads an account's shared inbox (the architecture test below). The signed `Delete` of a public or unlisted status is
addressed to Public alone, so its targets follow the `to` and `cc` its unsigned form would have, which its envelope
records (`addressing`) and staging reads as `stagedAddressing` validates them: it reaches the same inboxes with the same
personal copies, each the signed body unchanged, which names nobody (VIS-2's exception and VIS-3 in
[threat-model.md](threat-model.md)).

A remote author's proven `Delete` of a public or unlisted original that local accounts boosted or quoted is forwarded
through each of them (VIS-3 in [threat-model.md](threat-model.md), with its gaps): its audience names only the owner's
references, which `shareReaches`' rule resolves when the forward is staged (one at a time, RES-6 in
[threat-model.md](threat-model.md)): its boost and its public, unlisted or private quoting statuses (`Audience.shares`)
into the owner's followers, by shared inbox, and every inbox that received each or may (`receiversOf`); its direct or
limited quoting statuses (`Audience.receiptShares`) into the inboxes the quote was delivered to alone (`receiptsOf`),
so no server that never received such a quote learns of it. The forwarded activity is the remote author's, so its
`to` never decides a target: no account it names is addressed and nobody gets a personal copy. It is a retraction, so
`recipientsFor` leaves out no follower and the send-time check never drops it. A direct or limited boost (a converted
one) is no member: its booster's followers may not see it, so it forwards nothing. A withdrawn quoting status is no
member either.

### Instance domain blocks (R38, VIS-30)

The instance's own domain policy (`instance_domain_blocks`, migration `0046_instance_domain_blocks`; Mastodon's
`DomainBlock`), written by the Store operations of `src/domain/instance-domain-blocks.ts`, each in one transaction
that fetches nothing. A block names a domain, stored as `blockedDomain` returns it, with severity `suspend` or `noop`.

- **The admin API.** The OAuth admin (VIS-29) lists, shows, creates, updates and deletes blocks through
  `/api/v1/admin/domain_blocks` (`src/domain/admin-domain-blocks.ts`), each write logged in its transaction. Beyond
  Mastodon's refusals, a create or update answers 422 for severity `silence` (not built; also Mastodon's default when
  none is sent) and for a comment longer than `MAX_BLOCK_COMMENT` (1,000) characters, which bounds a page of
  `MAX_DOMAIN_BLOCKS_LIMIT` (500) blocks. The domain is validated on create only, since an update never changes it: a
  raw domain longer than `MAX_DOMAIN_INPUT` is refused before it is normalized, a normalized one beyond Mastodon's 255
  characters or 63 per label is invalid, and one deeper than `MAX_BLOCK_LABELS` is refused before any ruling block is
  looked up. `reject_reports` refuses inbound Flags whose reporter's stored domain is ruled by that block (R34; the
  actor host is not read, as for `reject_media`). `reject_media` keeps the media of the domains ruled by that block out
  of the remote media cache (below). `obfuscate` changes only how the public block list shows the domain.
- **reject_media** (Mastodon's `DomainBlock.reject_media?`): the rule of a domain, its longest matching block as for
  coverage, has `reject_media` (`mediaRejectedSql` in `src/domain/audience.ts`: `hostMediaRejectedSql`,
  `domainMediaRejectedSql`, `accountMediaRejectedSql`), so a nearer block without it exempts its subdomains from a
  parent's. The rule walks a domain's suffixes only while some block has `reject_media` (`REJECT_MEDIA_BLOCKS_SQL`, one
  seek of the partial index `instance_domain_blocks_reject_media`), as coverage only while a suspend block exists. It is
  read live and decides no visibility, only what is cached and shown: no file of an account whose stored domain it rules
  (its profile images, its attachments' files and icons; by that domain alone, as Mastodon judges `account.domain` and
  as the account's emoji slots are keyed, where coverage also reads the actor host) or of an emoji named for a domain it
  rules is enqueued, claimed or recorded from the block's commit (`slotEligibleSql` in `src/domain/remote-media.ts`),
  and the validity walk deletes the files already cached (500 slots a round). The presenters withhold the media of an
  account whose stored domain it rules, from the block's commit and whatever is cached (`presentedMediaRejectedSql`,
  read in each presented account row's own query, #1560): the Account entity, its `moved` (judged by the target's own
  domain) and a grouped notification's partial account show the default avatar and header and no emoji, the display
  name's shortcodes as text, as Mastodon shows an account whose images it never downloaded. Its statuses, in every
  presented shape (a boost's original, a quote either way, a poll, the edit history), show no emoji and each attachment
  it owns as Mastodon shows one it never downloaded: `type` `unknown`, `url` and `preview_url` on the instance's
  `/media_proxy/<id>/original` and `/small` (which answer 404), `remote_url` and `preview_remote_url` as stored, the
  texts, meta and stored blurhash kept and nothing derived from the cache (`author_media_rejected` and
  `owner_media_rejected` in `src/domain/status-rows.ts`, `withheldMedia` in `src/domain/status-presenter.ts`). An
  attachment is judged by its owner's domain, which is its status's author's except in an imported row, and a history
  entry by the owner of the current attachment its id names, else the author. A stored domain past `DNS_NAME_UTF8_BYTES`
  bytes, which no server's name has, is shown as unruled. The rule holds in every answer made after the block's commit
  and ends in every answer made after the flag is turned off or the block deleted; an answer an HTTP cache holds runs
  out its stated lifetime ([mastodon-deviations.md](mastodon-deviations.md), Media). A block with only `reject_media` is
  not in the public block list, which Mastodon limits to silence and suspend blocks.
- **The public block list** (`GET /api/v1/instance/domain_blocks`, `publicDomainBlocks` in
  `src/domain/instance-domain-blocks.ts`; Mastodon's `Api::V1::Instances::DomainBlocksController`). A suspended user's
  token is answered 403 (`Your login is currently disabled`) first, whatever the settings. Then the setting
  `show_domain_blocks` decides: `all` lists to anyone, `users` to a user's valid token, `disabled` (also when unset) to
  no one, with Mastodon's empty 404. An unknown token, an expired or stale one of an available user and an app token
  read as anonymous. The list holds the suspend blocks only, never a noop, in domain order (SQLite's binary order), each
  as `{domain, digest, severity, comment}`: `domain` obfuscated as Mastodon's `DomainBlock#public_domain` when the block
  has `obfuscate`, `digest` the SHA-256 of the stored domain, and `comment` the public comment when
  `show_domain_blocks_rationale` shows it to the viewer by the same rule, else null. The private comment is never shown.
  The digest lets anyone test a guessed domain, as on Mastodon: obfuscation is not secrecy.
- **The admin measures** (`src/domain/admin-measures.ts`), of which Fediblockhole reads `instance_follows` before a
  block stricter than silence, count rows by a walk (all but `active_users`) that takes at most `MEASURE_ROWS` (20,000)
  raw candidates by one index (pending requests and accounts being deleted included), judged outside the walk (state,
  deletion, domain, resolution, time), and answer 422 beyond that, never an undercount. The follow walks start at the
  local accounts (a `CROSS JOIN`) and read each edge by `follows_pair` or `follows_target`, so a follow of no local
  account is never read and no Bloom filter scans `follows`; with `include_subdomains`, `instance_accounts` and
  `instance_media_attachments` first visit at most `MEASURE_DOMAINS` (10,000) domains. `instance_media_attachments`
  walks the domain's accounts by `accounts_domain_username`, each with its cache slots by `remote_media_account` (an
  account without one is a candidate too), and reads each counted slot's object and still by their primary keys and its
  attachment row by its id, inside the walk; it only reads the cache, which `remote-media.ts` and
  `remote-media-stills.ts` write. `active_users` reads one range of the `activity_logins` primary key, the days of both
  windows within the days kept at the Store's clock, at most `MEASURE_ROWS` + 1 candidate rows (`activeLogins` in
  `src/domain/instance-activity.ts`, the only module that reads those rows), and counts the distinct accounts in the
  Store. A series has at most `MEASURE_DAYS` (366) points, its dates from 1583-01-01 to 9998-12-31, and a request names
  at most `MAX_MEASURE_KEYS` (16) known keys, each repeating its series, so the answer stays under 400 KB
  (`test/admin-measure-helpers.ts` derives it); each distinct key is one read of at most 200,000 rows, and the domain
  processing of a request of all nine served keys (its authorization and each measure's read) reads at most 576,123 rows
  with 1,000 local accounts, the deployment assumption the figures rest on (`test/admin-measures-bounds.test.ts` derives
  both). That figure leaves out the applied migrations a cold Store's first call reads (125 rows) and each call's
  admission gate (`readGate`); with them the request stays far within 700,000. The totals fall as the domain job severs
  a blocked domain's follows.

- **Precedence.** The rule of a host is the block on the host itself or on its nearest parent, the longest match
  (Mastodon's `DomainBlock.rule_for`). A host is covered when its rule is a `suspend`, so a child `noop` exempts its
  subdomain tree from a parent's `suspend`. Creating a block follows Mastodon's refusals: a domain already blocked, or
  one whose ruling block is at least as strict (`stricter_than?`). An update checks no conflict: it keeps the domain
  and may set any severity whatever its parents' and children's blocks are.
- **Host keys.** A URL's host is ruled as one key everywhere: lowercase, punycode, without the port and without every
  trailing dot, as `hostDomain` (`src/platform/domain-name.ts`) gives it in the Worker (the fetch policy and its
  tickets, the inbox gate's actor host, the send-time check's inbox host) and `uriHostSql` (`src/domain/audience.ts`) in
  SQL (an account's actor host, a recipient's host); a stored domain is compared without its trailing dots too. So
  `blocked.example..` is ruled as `blocked.example` on every path, and the URL keeps its spelling
  (`test/host-trailing-dots.test.ts`). Mastodon drops a single trailing dot
  ([mastodon-deviations.md](mastodon-deviations.md)).
- **The label bound.** A stored block has at most `MAX_BLOCK_LABELS` (8) labels (the table's CHECK; the create
  operation refuses a deeper one), so a host's rule is among its suffixes of at most 8 labels, and a deeper host is
  still matched by them. The rule is by bytes (R-exact): a key's rule is that of the nearest block equal, byte for
  byte, to one of its literal-dot suffixes of 2 to 8 labels before its first NUL, the key itself standing for its
  longest when it has at most 7 dots. A block holds at most 7 dot bytes, so it can equal no other suffix.
  `hostCoveredSql` walks a host from that longest suffix (the key itself, or its last 8 labels, cut by their byte
  lengths) and drops a label a row, stopping at the first one a block names: at most 7 rows whatever the host's length,
  and at most two unique seeks per row. The walk's dot count, its step and its anchor each count bytes, so a restored
  key that is not valid UTF-8 (only a hand-crafted dump holds one, [dump-format.md](dump-format.md)) is judged by the
  same rule as any other; on valid UTF-8 each equals the character count. An account's actor host is read from its id
  by bytes too. No stored bound limits a host's length, so a host past 1,012 bytes is never walked and is covered: no
  server's name has more in either form (DNS's longest is 253 octets, RFC 1035 §2.3.4, and its U-labels decode to no
  more code points than that, each of at most 4 UTF-8 bytes). `test/domain-suffix-walk.test.ts` holds the walk's rows
  and verdicts to the rule over bytes on workerd, as `test-node/domain-walk-exactness.test.ts` does on Node and
  `test/main-runtime/domain-walk.test.ts` on the previous runtime. The check runs where the walk would: the inbox gate
  and fetch refusals always, availability only while a `suspend` block exists (below).
- **Availability.** `availableSql` makes a remote account unavailable when a block covers either key `inDomainSql`
  compares (its stored domain or its actor id's host), read live in every statement; no mark is read. While the
  instance has no `suspend` block the rule costs one constant seek per predicate a statement emits, and its `CASE`
  skips the walk in a result column too; otherwise it reads the account's row by its key and walks each key. Account
  presentation reads the same rule with the row (`availableJoinedSql`). The notification rule (`shownSql`) reads
  coverage of the sender, of the status's author and its original's, and of the quoted status's author and its
  original's; the boost a reblog names is the sender's, and the status arm's status is the one the status term reads,
  so neither walks again.
  The positioned home read (`homeStatus`) defines the coverage of the status's author and its original's once, as
  columns of a derived table over the status's row (`statusReads`' `hoisted`), which SQLite copies to each place the
  rule uses them and evaluates there, where it evaluated them before (the cursor rule below).
- **The domain job and its marks.** A write that moves the hosts a block's domain rules into or out of `suspend`
  coverage resets one `remote_moderation_jobs` row (kind `domain`) in its transaction, freezing the newest follow as its
  bound. Rounds reconcile the domain marks (`suspension_source = 'domain'`) with the live blocks; marks serve the
  admin's lists only, while availability reads coverage. Two walks:
  - **clear:** the suspended accounts by id (`accounts_suspended`, which holds every mark whatever the account's
    domain is now); a mark no block covers any more is cleared. A permitted refresh of a marked account
    (`upsertRemoteActor`, which stores only an uncovered account) clears its stale mark in its own transaction.
  - **mark** (only while a `suspend` block exists): every account by id, `MARK_WINDOW` (2,000) a round, the predicate
    evaluated for each remote one. A covered account that is not individually suspended is marked if it is not yet, and
    severed both ways up to the bound, marked or not: its follows of local accounts (an accepted one with a withdrawing
    `Reject` to its personal inbox, a request deleted without one, as Mastodon's `DeleteAccountService` purges
    `FollowRequest`s) and local accounts' follows and requests of it (each with its `Undo`), through `severFollow` with
    the account job's preparation. Before a local follower's follow ends, the preparation removes the account from that
    follower's lists, writing at most the round's room (257 rows, `src/domain/remote-suspension.ts`) a round, so the
    follow's final delete writes no list row. Its reads are not bounded the same way: each preparatory step, and the
    final delete's trigger (`list_members_follow_ended`), scans all of the follower's lists, O(L) for L lists. That is
    the follower's own data, at most 50 lists through the API (always removed in one round), and unbounded only for
    legacy lists a converted instance imported. At most `MARK_ACCOUNTS` (100) accounts are reconciled a round, one
    resumed from the round before included. An individually suspended account is skipped, so its local follows are kept
    (`account` wins; for Mastodon's rule, see [mastodon-deviations.md](mastodon-deviations.md), remote suspension).
    **Limit (imported lists):** the memberships are removed before the follow ends, and nothing restores them. A
    follower imported with more than 257 lists that include a covered account needs several rounds for them; if the
    block is lifted meanwhile (an unblock, or a conversion back to an individual suspension), the follow can survive
    with some of those list memberships removed.

  No account is stored or moves into a covered domain, so the last walk after the last reset finds every covered
  account. Once the job ends, the domain marks (`suspension_source = 'domain'`; not their exact `suspended_at`) and
  availability are a function of the final decisions alone (the blocks, each account's suspension source), whatever
  the order of transitions and rounds, and every covered account it did not skip has its follows up to the last
  reset's bound severed. A skipped account that is converted later is severed by its own account job (mode `domain`),
  so the follows of every covered account that is not individually suspended, up to the bounds of the jobs that
  reached it, are severed only once all moderation jobs have drained after the final decisions. Severing is monotone
  and never reversed, as for the account job (remote suspension, above). Every round reads at most `MARK_WINDOW`
  accounts or `CLEAR_ROUND` (500) suspended accounts, and `SEVER_ROUND` follows, and writes at most
  `MODERATION_ROUND_ROWS`.

- **The admin's lists.** `status=active` walks `accounts_active` and `status=suspended` `accounts_suspended`, which
  hold or leave out marked accounts; while the domain job exists both answer 503 with `Retry-After: 30` and the error
  "moderation in progress, try again", never a short or empty page. Searches, which filter by the live rule, are not
  affected.
- **For operators: how long marking takes.** On the benchmark store (1,000,000 accounts over 1,000 domains, in
  workerd's local SQLite), a round walking 2,000 accounts took 7 to 9 ms (at most 36 ms at the 99th percentile), so a
  walk of the whole store is about 500 rounds and 3 to 6 s of Store time; each Queue message runs 4 rounds, so the
  walk is about 125 messages back to back, and the lists answer 503 that long. A block covering many accounts marks
  about 100 a round (8 ms each): about 10,000 rounds, 80 s of Store time and 2,500 messages per million accounts it
  covers. The cron resumes the rounds if a message is lost.
- **Deliveries.** The send-time check below refuses a covered inbox host, and a row all of whose listed hosts are
  covered; retractions still go, and a refused `Follow` or `Accept` a follow still owes, or a refused `Reject` of a
  request, is held and sent once the block is lifted, unless the domain job severed that follow first ("Held
  handshakes", below).
- **Fetches (advisory).** The Worker asks the Store before each request, a redirect's included (`fetchRefused`), and
  makes none to a covered host: search resolution, `Announce` originals, keys, owner documents, collection syncs,
  quote rounds and replies walks. A block that commits between that read and a request costs that request, whose
  result the writes refuse.
- **Writes.** `upsertRemoteActor` stores no account whose actor host or domain is covered and refreshes no covered
  row (not even its routing), so no account moves into a blocked domain; `storeRemoteStatus` refuses an unavailable
  author, so nothing of a covered account is stored.
- **Inbound.** For an actor on a covered host, or whose stored account is covered (judged from the activity's
  envelope, whatever its type), the Worker ignores everything but `Delete`, `DeleteActor`, `Undo` and `Reject` before
  any fetch, and verifies those only against a key the Store already holds, of any age, with no fetch (a rotated key
  fails). The Store's gate holds such an actor in every round, as it holds an individually suspended one, without the
  routing refresh; an actor of a covered host with no stored row is ignored. An envelope that names no single actor,
  id and type (an actor array included) is checked with stored keys only and never causes a fetch: without a valid
  signature under a stored key it is refused (401, ID-1), and with a key id the Store does not hold it is ignored.

### The send-time check (VIS-30)

Each target also records the recipients behind it, so the check below can tell whose inbox it is: an inbox says nothing
about the accounts it serves, and may be on another host than theirs. `recipientsFor` returns recipients (each one's id
and the host of its actor id) rather than distinct inboxes, at most 34 per inbox: the first 17 by id and the first of
each of the first 17 hosts, enough to tell either overflow. A follower or voter whose inbox is outside `reachInboxSql`'s
rule comes with none, in a partition of its own that `targetsOf` drops, so it takes no place among an inbox's 34 and
becomes no target. `targetsOf` merges them per inbox across followers, addressed accounts, silent recipients, poll
voters and `reachOf` before deduplicating, keeping at most 17 accounts and 17 hosts per target. A target lists up to 16
accounts and their hosts; above 16 accounts it is marked `many` ("not all unavailable"), and above 16 hosts it lists
none. A target that also serves an inbox with unknown recipients (a retraction's earlier receivers) has none.

At the claim, and again at confirmation right before each POST (`confirmDelivery`; the RFC 9421 retry of a POST answered
400 or 401 is confirmed again), a row that is not a retraction is dropped when:

| Rule     | Refused when                                                                            |
| -------- | --------------------------------------------------------------------------------------- |
| sender   | the signer is unavailable (R1), but for its own suspension `Update`                     |
| inbox    | an instance domain block covers the inbox's host                                        |
| accounts | it lists accounts, and none of them exists and is available (R1)                        |
| domains  | it lists hosts, and an instance domain block covers every one                           |
| original | it is an `Announce` whose boosted original is gone, or whose author is unavailable (R1) |

`availableSql` reads an unknown id as available, so the accounts rule joins `accounts`: a purged recipient counts as
gone. A recipient the instance suspended (R38) is unavailable, so content to its personal inbox, or to a shared inbox
serving only suspended recipients, is dropped; a shared inbox that also serves an available recipient is sent (the
suspended one is left out of the content's audience already). A row without provenance, or whose stored accounts
`rowProvenanceSql` does not admit (TEXT of at most 337 bytes holding an array of at most 16 values; only an import
stores another), gets the sender and inbox rules only. Retractions are never dropped. A recipient covered only through a
stored domain that differs from the host its provenance lists counts as not covered at a shared inbox, as a mixed inbox
does; a row without provenance to a gateway inbox for a blocked domain is judged by the gateway's host. The oracle's
`sends` in `test/policy-model.ts` states the rule.

#### Held handshakes

A dropped row is deleted with its intent; what a follow still owes is kept apart, in `handshake_replays` (migration
`0088_handshake_replays`): one row per follow at most, keyed by the follow, which the follow's delete cascades to and
any change of its `uri` or `state` ends (`handshake_replays_generation`).

- **Held.** At the claim and at confirmation (`holdHandshake` in `deliveries.ts`), a row the check refuses for a
  reason other than its sender (the sender rule) holds its follow, due `HANDSHAKE_RECHECK_MS` (5 minutes) later, when
  its intent is neither superseded nor a retraction and is that follow's owed handshake: a `Follow` whose local
  account's follow of the account its object names is pending under that `Follow`'s id, or a follow pair's `Accept`
  whose remote follow is accepted under the `Follow` it answers (an edge without a `Follow` id, by an `Accept` that
  names none). Ids are compared by their bytes. An `Undo` of the target's `Accept` of a local follow supersedes that
  `Follow` (`retireFollow`), so a follow it turns back into a request owes no `Follow`: Mastodon never sends a revoked
  follow's `Follow` again. Nothing else is held but a `Reject` of a request (below): content, a
  `Block`, a quote's `Accept` or `Reject`, a superseded answer, a retraction, or a row whose sender was refused. A
  claim holds at most `CLAIM_LIMIT` rows, one hold for each refused row at most.
- **Held Rejects.** A local account's `Reject` of a remote account's `Follow` is held in `reject_replays` (migration
  `0092_reject_replays`), keyed by the pair, when the check refuses it for a reason other than its sender, its intent is
  neither superseded nor a retraction, its follow pair is a remote account (`accounts.domain IS NOT NULL`) and the pair
  holds no follow (`HOLD_REJECT` in `deliveries.ts`). A newer refused `Reject` of the pair replaces its hold: the
  receiver applies a `Reject` by its pair when the id names nothing it holds (Mastodon's `reject_embedded_follow`,
  Misskey by the pair alone), so the newest is enough. Its identity is taken by bytes: the `Follow`'s id within
  `ACTIVITY_ID_LIMIT`, or, for a `Reject` that names none, the edge id its own id ends with, only when that suffix is
  the canonical decimal of a 64-bit integer; anything else holds nothing. A local account holds at most
  `HELD_REJECTS_PER_ACCOUNT` (100) pairs; past it a new pair's `Reject` is dropped and logged
  (`kopje.delivery.reject_hold_capped`), the owner's own included while the account is saturated, and a slot a replay
  frees may go to any pair. The replay (`replayReject` in `handshake-replays.ts`) records the `Reject` again with its
  original id once, read live, both accounts are available and the follower's inbox is deliverable and uncovered; no
  block rule applies, as a `Reject` goes to its whole audience. A stored identity that is not valid UTF-8 is never sent:
  the item fails and parks (RES-5), and replays after a repair and the admin's retry. A hold ends with nothing recorded
  when a follow of the pair is stored (`reject_replays_follow_stored`: the new generation gets its own answer, which an
  older `Reject` would reach through the pair fallback), when the follower's `Undo` of a `Follow` names its `Follow` id,
  is a Misskey pair id within its pair, or ends the pair's follow whose stored id the hold names, compared in SQL (an
  import, whose triggers do not run, may keep the two together) (`cancelUndoneAnswers` in `inbox.ts`), and when the
  follower is purged.
- **Replayed.** A job family (`src/domain/handshake-replays.ts`, RES-5) takes a due hold at a time from either table, a
  due retry first (the earlier `due_at`), else the fresh hold with the earlier `check_at` (a held handshake before a
  held `Reject` on equal times, then the integer key), and reads a held handshake's follow as it is now: a local
  account's pending follow of a remote account owes its `Follow`, a remote account's accepted follow of a local account
  its `Accept`; any other ends the hold. The handshake is recorded again with its original id (activities.ts: a
  `Follow`'s id is `follows.uri`, an `Accept`'s derives from the `Follow` it answers, or from the follow's id without
  one) only when, read live, both accounts are available (R1), the inbox an activity without `to` selects (the shared
  inbox, else the personal one, `''` read as none) is a deliverable URL whose host no block covers, and the follow API's
  rule (`followableBySql`, and no move of the target being resolved) holds for a `Follow`, or inbound acceptance's (the
  local account blocks neither the follower nor its domain) for an `Accept`. The hold ends only once that recording
  inserted an intent with a target; otherwise it moves to its next check. A replayed `Accept` is the pair's current
  answer (NET-2).
- **The boundary.** No `Follow`, `Accept`, or `Reject` of a request that withdraws nothing is confirmed for sending
  while its recipient is unavailable (a retraction, a `Reject` that withdraws an accepted follow included, is exempt);
  a POST confirmed before an unavailability commits may still finish, as for any row. Once its replay records it, a
  held `Reject` is a queued answer under NET-2's keep rule and its accepted window ([threat-model.md](threat-model.md)).
- **Latency (an estimate, not a bound).** With an unloaded queue and no failures, a hold is sent 5 to 10 minutes after
  its recipient is available again (the cron and each jobs message run a round); backlog, maintenance and backoff
  make it longer.

## Status ids the presenter accepts

The status presenter (`src/domain/status-presenter.ts`) turns ids into Mastodon `Status` entities for every read path
and write response. It takes only ids the policy module made, as TypeScript brands (types only, nothing at run time):

| Type                       | Made by                                                            | Meaning                                                   |
| -------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------- |
| `VisibleStatusId`          | `statusReads(viewer, at)` (`select`, `union`), `viewableStatusId`  | The read rule passed this status for the viewer.          |
| `OwnStatusId`              | `ownStatusId(db, author, id)`                                      | The status is the viewer's own and not withdrawn (R2).    |
| `WithVisibleStatus<Row,K>` | `statusReads(viewer, at).notifications` (and the rows of `select`) | Rows whose column `K` holds `VisibleStatusId`s (or null). |

`statusReads(viewer, { viewer: '?1', now: '?5' })` writes a viewer's status queries itself, so the rule cannot be left
out of one and nothing is parsed at run time. A caller gives the parts of each SELECT; the reader writes the rest:

```sql
SELECT s.id AS id [, <expression> AS <column> ...] FROM <from> main.statuses s <join>
WHERE (<where>) AND (<rule over s>) AND (<and>) <tail>
```

- `select(db, rule, parts)` runs one such SELECT, after an optional `WITH` clause its joins and conditions may read,
  with further columns after the id. `rule` is `visible` (R2), `listable` (R8) or `homeFilter` (R9).
- `union(db, rule, { all, branches, tail })` combines several, each with the same rule and selecting the id alone:
  `SELECT id FROM (SELECT * FROM (<branch>) UNION [ALL] ...) <tail>`. A branch is such a SELECT or an `AuthorWindows`,
  a window of each author's statuses, in which the rule is a conjunct of the window's WHERE over its `statuses s`:

  ```sql
  SELECT w.id AS id FROM (SELECT wa.account_id FROM (<authors>) wa WHERE <rule over the author>) a
    CROSS JOIN main.statuses w ON w.id IN (SELECT s.id FROM <from> main.statuses s <join>
    WHERE (<author> = a.account_id AND <where>) AND (<rule over s>) AND (<and>) <window tail>)
  ```

  `<authors>` selects each author once as `account_id`, and the window's tail orders by id and cuts to a page. The
  rule over the author is the part of the rule that holds for all of an author's statuses or none (available, not
  blocking the viewer, and for `listable` and `homeFilter` not filtered by them), so an author it rejects has no
  window. `<author>` is `s.account_id` unless the window reads another index: home's mentions window reads the
  viewer's mentions by author (`m.author_id`), with `status_mentions m` in `<from>`.

  A branch may also be a `TagWindows`, a window of each followed hashtag's statuses (home's), in the same form with
  `(<tags>) g` selecting each hashtag once as `name` and `<tag> = g.name` in the window's WHERE; a hashtag has no rule
  of its own, so every status of its window is judged by the rule.

- `authorShown(db, rule, { author, and })` decides that part of the rule for one author, with `and`, before a read of
  that author's statuses alone, which can then return nothing without reading them.

- `notifications(db, parts)` selects `n.status_id` and further columns from `notifications n`, with `shownSql` (R15,
  the viewer as the recipient, which shows a status only if they may view it) as the rule. It reads the viewer's
  notifications only, within the parts' cursor (`range`) and above the viewer's clear, of one group (`group`) above its
  dismissal, or of every group each above its own; with `within`, the candidates of a window alone.
  `notificationWindow(db, parts)` reads those candidates: the same rows without the rule and the per-row dismissal.
- `authorRule(rule, author)` is the rule over the author as SQL, for a window's author-level exclusion.

The rule is a conjunct of the SELECT's own WHERE, over the `statuses s` whose id it selects, so no condition, subquery,
join or `WITH` table of the caller's can stand in for it. The reader and the fragments name their tables with the
`main.` schema, so a `WITH` table named `statuses` or `blocks` cannot take their place, and a further column is a plain
identifier other than the id column (`id`, or `status_id` for notifications), refused by the types and at run time.
The caller's conditions go before (`where`) or after (`and`) it, in the order a hand-written query would give them, so
the terms, the plan and the rows read are the same. Each query runs only with its parameters at `viewer` and `now`
bound to the context's account id and time. `viewableStatusId` is `canView` (R3) for one id. `ownStatusId` checks the
author. The callers:

| Caller                                                     | Ids from                                                                                                                                              |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| home (a page)                                              | `select` under `homeFilter` of its window's candidates; positioned (R33): the `union` of `AuthorWindows`, own and `TagWindows` narrowed to the status |
| list timeline                                              | as home: its window's candidates, or the narrowed `union` of one `AuthorWindows`                                                                      |
| public and tag feeds, bookmarks and favourites, context    | `select` under `listable` (feeds and edges: of their window's candidates)                                                                             |
| account statuses                                           | `authorShown`, then `select` under `visible` of its window, with `visibleSql` and `filteredForSql` for an original                                    |
| status search                                              | `select` under `listable`, with its candidates as a `WITH` table                                                                                      |
| notifications (list and one, groups, unread counts)        | `notifications`, with `includeFiltered`                                                                                                               |
| web profile, status and handoff pages                      | `select` under `visible` with no viewer; the parent through `viewableStatusId`                                                                        |
| conversations (list, read, unread)                         | `select` under `visible` of each last status                                                                                                          |
| single status, history, actions (favourite, bookmark, ...) | `viewableStatusId`                                                                                                                                    |
| search resolution                                          | `viewableStatusId`, after the domain block of the author                                                                                              |
| post, edit, delete, boost (and their repeats)              | `ownStatusId`, then `presentOwnStatus`                                                                                                                |

The presenter reads a boost's original through `visibleSql` for the same viewer, whatever brand the boost's id has: a
`VisibleStatusId` boost whose original the viewer may not see is left out (R3), and an `OwnStatusId` boost is shown
with `reblog: null`, as the response to deleting a boost of an original the viewer may no longer see. Only
`presentOwnStatus` takes `source` (the source text a delete answers with).

A domain block is stored normalized (lowercase, punycode, no trailing dot: `blockedDomain` in
`src/platform/domain-name.ts`, used by the API and by the cutover converter) and compared as it is with the account's
normalized domain and actor host, so each check is two seeks of the `(account_id, domain)` index, however many domains
the viewer blocks.
A Store converted by an earlier release may hold a block with a trailing dot; migration `0003_domain_block_form` removes
it, merging a row that then repeats a block of the same account.

## The architecture test

`test-node/policy-boundary.test.ts` reads the source tree (as `test-node/layering.test.ts` does) and keeps the rules of
this page in the policy module: SQL elsewhere calls its fragments instead of reading the tables they decide on. It pins
the single writers of notifications, outbound activities and the audience rows the same way, and the selection of an
activity's recipients: no other SQL turns follows into inboxes or picks an account's shared inbox. The inventory is the
test's `RULES` array: each entry is a pattern and the files allowed to match it, each with its reason, and an allowed
file that no longer matches fails the test too, so the list does not outlive its reason. Besides it:

- the status id brands (`VisibleStatusId`, `OwnStatusId`, `WithVisibleStatus`) are made by the policy module only:
  elsewhere a brand may be named only in an import or as the type of a function parameter, and statuses are presented
  only from `src/domain/`, where oxlint refuses an `any` argument (`.oxlintrc.json`) ("status id brands");
- no source deletes a local account ("local accounts").

`test/policy.test.ts` checks the generated visibility sets and that `REACHES_FOLLOWERS_SQL` is the list of the
`statuses_feed` index.

The fragments nest: Cloudflare's SQLite refuses an expression deeper than 100 levels, and each nested `EXISTS` and
each term of an `AND` chain adds to it; keep the deepest terms last in a chain and prefer `JOIN ... ON` to `WHERE` for
a lookup inside a subquery. SQLite 3.54.1 also refuses a statement that resolves a CTE reference after as many
numbered tables and subqueries as that limit, less 2 (less 3 for a recursive CTE): each coverage walk is a recursive
CTE, so a statement holding several reaches it first ([engineering.md](engineering.md), "Queries"). The Workers
suites allow `CTE_GUARD_LIMIT` (96) for both: `test/sql-depth-setup.ts` records each statement a suite runs through
`Db` and has it prepared at that limit on Node's SQLite 3.54.1 (`test-node/sql-depth.ts`, which first calibrates the
host's SQLite: a flat CTE behind 94 cursors prepares and behind 95 does not), so a statement nearing either refusal
fails the suite that runs it. The closest is the push target (`push.ts`), at 95: what precedes its rule runs first on
purpose, so moving it after would read more when it is false.

## Read bounds

A paged read whose rule hides rows reads a candidate window (`src/domain/windows.ts`; RES-7 in the threat model):

- From its cursor, in cursor order, it reads at most a fixed number of candidates through an index, with the conditions
  its index or stream serves (types, a hashtag's name, the follow relation of the stream) but without the rule.
- A request's own conditions that no index serves (account statuses' `only_media`, `tagged`, `exclude_replies`, and
  `exclude_direct` with `exclude_reblogs`; a hashtag timeline's `local`, `remote`, `only_media`, `all` and `none`) are
  tested by key on the candidates, outside the window's `LIMIT`, in rounds (`walkedWindow`) whose summed stream `LIMIT`s
  are at most `CONDITION_WALK` (2,000 entries within the audience a page, a status counted once per stream that reads
  it). Each round continues from the last candidate of the one before. A walk whose first round rejects nothing answers
  as the read without conditions, ending where that read's window ends; one that collects its window's candidates, or
  reaches the end of its range, answers as a single window would; one the budget cuts first continues from the last
  candidate it examined, which the audience passed, and its page may be short or empty. Home's `exclude_*` are not
  walked: they are tested by key with the rule on the candidates of home's own window, so the window is the one the
  request without them reads, and `exclude_quotes` adds one `quotes` key probe a candidate.
- It applies the rule to those candidates alone, each by its key, and returns the first that pass, at most a page.
- The page may be short or empty. When the window ended before the cursor's range did, the page's far end is the
  window's last candidate (or the last item of a full page), and the next link is offered whatever the page holds
  (`Page.cut`), so paging moves on by the window and reaches what lies behind any hidden range. `min_id`, `since_id`
  and the `prev` link keep Mastodon's meaning. Mastodon paginates its quotes list before it filters, and does the same.
- A public page's pager offers the side past its far end only where a row may lie (`Paging.more`): a row the rule
  passed lies past the page in the window, the window was cut, or the page was cut by bytes; a full page alone offers
  nothing, so an exact last page ends the walk. The quotes list, whose window is a page, reads one candidate past it
  for this.
- A merged read without request conditions (home, a list, a hashtag timeline's names) reads at most `streamWindow`
  candidates per stream and merges them up to the highest end of a stream that filled, at most `readWindow`, so no
  candidate below a stream's end is passed over; with conditions, each round of its walk merges the same way at the
  round's per-stream `LIMIT`. A read positioned at a status (`max_id` just above it, `limit` 1) has it as its first
  candidate, so the narrowed reads of R33 return it exactly when the positioned read does.

The cursor rule: a row hidden from the viewer by its own visibility or audience (private, direct or limited that they
may not see, a boost of such an original, a status of an author on whose blocked domain a remote viewer lives) is
never a candidate, so it never supplies a cursor, a Link id or any other id in a response. Candidate queries keep it out
with `audienceSql` (the row's visibility and audience, and its original's, without availability or filters), or with
`visibility IN ('public', 'unlisted')` for anonymous pages; a follower or interactor that blocks the viewer is left out
of their candidates too; a withdrawn row is a candidate of its author's reads only (`audienceSql`), where the rule
hides it: the author knows its id. A candidate may be hidden only by availability (an account being deleted or
suspended), by the viewer's own blocks, mutes and domain blocks, by a follow's options or the home filter, or, for rows
the viewer owns (their notifications, bookmarks, favourites, notification requests, list members, endorsements), by the
rule over what the row names: the viewer already knows their own relations and rows, and Mastodon paginates before
filtering there. A candidate may also be left out by the request's own conditions (a post without media, a reply, a
remote post on a local hashtag timeline), a status the viewer may see without them. Where a read cannot keep rows
hidden by visibility out with an index, it walks past them: such rows cost their number, never a cursor. A public page's
newer link from an empty page past its list's oldest is not an item's id but a boundary, `max_id` − 1 of that page's own
request (`src/web/view/pager.ts`): it may equal a hidden status's id and discloses nothing, as it is derived from the
request alone. A status page's replies list oldest first, and their earlier link from an empty page past their newest is
the same kind of boundary, `min_id` + 1.

The windows, for a page of `limit` (`readWindow(limit)` = max(3 × limit, 40); `streamWindow(limit)` = max(2 ×
limit, 40); statuses page by 20 and at most 40, accounts and notifications by 40 and at most 80):

| Read                                 | Window                                                                                                                          | What its candidates may hide                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| home                                 | `streamWindow` per followed account, mention stream, own and followed hashtag; merged `readWindow`                              | availability of a boosted original, filters, follow options, home filter, the request's `exclude_*` |
| list timeline                        | `streamWindow` per active member; merged `readWindow`                                                                           | availability of a boosted original, filters, follow options, home filter; no `exclude_*`            |
| public timeline                      | `readWindow`, on `statuses_public`                                                                                              | availability, the viewer's filters, a blocking author                                               |
| hashtag timeline                     | `streamWindow` per name (at most five), on `status_tags_public`; merged `readWindow`; with conditions, walked                   | as the public timeline                                                                              |
| link timeline                        | `readWindow` of the link's public copies, on `status_cards_public_link`                                                         | availability, discoverable and moved authors, the viewer's filters                                  |
| account statuses                     | `readWindow`, on `statuses_account` (`statuses_feed` with `exclude_direct` alone), within the audience; with conditions, walked | availability or filters of a boosted original                                                       |
| bookmarks, favourites                | `readWindow` of the viewer's edges                                                                                              | the rule over the status the viewer saved                                                           |
| notifications (v1)                   | `readWindow` of the viewer's notifications                                                                                      | R15                                                                                                 |
| grouped notifications, unread counts | at most `GROUP_WALK` (2,000) per page or count; a group's count, samples and oldest among `GROUP_COUNT` (400)                   | R15                                                                                                 |
| a group by its key                   | its own notifications, at most `GROUP_DISCOVERY` (20,000; see below)                                                            | R15                                                                                                 |
| a group's accounts                   | `readWindow` of the group's notifications                                                                                       | R15                                                                                                 |
| notification requests                | `readWindow` of the viewer's requests                                                                                           | an unavailable sender                                                                               |
| followers, following                 | `readWindow` of the account's accepted follows                                                                                  | the viewer's blocks and mutes                                                                       |
| `favourited_by`, `reblogged_by`      | `readWindow` of the status's favourites, or of its public boosts not withdrawn (`statuses_reblogged_by`)                        | availability, the viewer's filters                                                                  |
| list members, endorsements           | `readWindow` (1,000 answered without a page, within 8 MiB of accounts (RES-3): 3,000)                                           | availability                                                                                        |
| profile web page tabs                | `readWindow` of 20 (60), public and unlisted only (accountStatuses), walked for Posts, Media and a hashtag                      | availability of a boosted original                                                                  |
| follow list web pages                | `readWindow` of 40 (120) of the account's accepted follows                                                                      | availability                                                                                        |
| Featured tab's endorsements          | `readWindow` of 40 (120) of the account's endorsements; its 10 hashtags by key                                                  | availability                                                                                        |
| status web page's replies            | `readWindow` of 20 (60) of its public and unlisted replies not withdrawn, on `statuses_public_replies`                          | availability                                                                                        |
| status web page's boosts, favourites | `readWindow` of 40 (120), as `favourited_by` and `reblogged_by` (`interactorsWithin`)                                           | availability                                                                                        |
| status web page's quotes             | 20 accepted quotes and one more within the anonymous audience, as the quotes list (`statusQuotesWithin`)                        | R8                                                                                                  |
| hashtag web page                     | `streamWindow` of 20 (40) of the hashtag's public rows, walked for local authors (tagTimeline)                                  | as the public timeline                                                                              |
| outbox                               | `readWindow` of 21 (63), public and unlisted only                                                                               | availability of a boosted original                                                                  |
| quotes list (statuses.ts)            | `limit` + 1 accepted quotes; for anyone but the quoted author, within the audience (stricter than Mastodon)                     | R8, or R2 for the quoted author                                                                     |

The public timeline tests its `local`, `remote` and `only_media` conditions, and its reply predicate, inside its
window on `statuses_public`, so a range they reject costs its length (the RES-7 gap in the threat model).

Showing one group by its key (`GET /api/v2/notifications/:group_key`) is the one read with no cursor to resume from:
it walks at most `GROUP_DISCOVERY` (20,000) of that group's own notifications, through `notifications_group`, to find
its newest shown one, and a group whose newest 20,000 notifications are all hidden answers 404 even when a page of the
list shows it. The limit is deliberate: an unbounded walk would let a hidden range cost a request its whole length,
which these bounds exist to prevent, and Mastodon's API gives a group show no token to continue from.

Following and the interactors read their windows through the indexes of migration `0043_read_window_indexes`, in id
order, the boosts' through `statuses_reblogged_by` of migration `0083_kept_boosts`, over the boosts that are not
withdrawn. Reads bounded otherwise: search (2,500 per library source), the directory (`DIRECTORY_WINDOW`), the admin
lists (their residual budget), context (its traversal cap; the status web page's ancestors are its walk up, at most 40),
conversations (no rule before `LIMIT`), and the blocks, mutes, domain blocks and follow requests lists (no rule before
`LIMIT`).

Suggestions seek the R39 source and edge windows through `follows_following`, without sorting edges before the cutoff.
`test/suggestions-bounds.test.ts` checks fresh and stale statistics, growth below and beyond the windows with a 10-row
allowance, and all R12 terms over 10,000 distinct candidates, each moved to an account the presenter does not show, so
R39 reads its target too, with every source's move being resolved, which R39 reads of a candidate from its row alone.
The measured maximum is 326,768 rows; ranking returns at most 40 ids.

A cursor range is a direct range (`id < coalesce(?2, ':')`, `edgeRangeSql`), never `(?2 IS NULL OR id < ?2)`, which
no index can seek; `test-node/range-predicates.test.ts` checks every statement in `src`.

`test/read-windows.test.ts` checks that every windowed read stays bounded in front of hidden ranges of each kind,
that paging by `max_id` and by `min_id` reaches every visible row on both sides once, in order, and that no response
field names a status, blocking follower or interactor the viewer may not see. `test/condition-walk-reads.test.ts`
checks the walks under request conditions: equal rows in front of 5,000 or 20,000 rejected rows, the ceiling derived
from their statements, no match lost at a merge frontier, and continuations that pass the audience at every round end.

## The oracle and the bounds harness

A pull request that adds or changes a rule of this page changes `test/policy-model.ts` with it, and a new read or
delivery path takes its rule from the policy module rather than its own SQL.

`test/policy-model.ts` states the rules of this page in plain TypeScript, without importing the module.
`test/policy-world.ts` generates the worlds the harnesses share with [fast-check](https://fast-check.dev/); what a world
holds is its `World` type and `worldArb`. Each harness's header says what it builds and checks, and its cases are the
inventory:

- `test/policy-oracle.test.ts`: each fragment of the policy module accepts exactly the pairs the model's statement of
  its rule accepts, over every pair the rule takes. A failure prints the shrunk world, the pairs only one side accepts,
  and the seed; `FC_SEED=<seed> pnpm vitest run test/policy-oracle.test.ts` replays it.
- `test/policy-endpoints.test.ts`: the read endpoints themselves show only the statuses and accounts the endpoint's
  rule allows the viewer, and never a boost without its own visible original. The test names the lists whose ordered
  membership it checks exactly; home, list and link timelines also compare each page with the model's expected slice,
  so a page cannot come back short while members remain. Each endpoint must show something in some case, so a property
  cannot pass by showing nothing.
- `test/policy-writes.test.ts`: after each action of a generated sequence, what it recorded (targets, `to` and `cc`,
  notifications, pushes, list members, endorsements, conversations) agrees with the model (R15, R16, R22, R23, R25,
  VIS-30). Next to the property, witnesses written by hand run each scenario it must check, so coverage never depends
  on chance.
- `test/streaming-oracle.test.ts`: R33, each stream's statuses against the read positioned at the status, and the
  conversations against the owner's list; its window cases pin the accepted difference of home's followed-hashtag
  windows (the streaming API, above). `test/stream-delete.test.ts` checks R32's capture: when it is taken, whom it
  names, and its bounds.
- `test/policy-bounds.test.ts`, the bounds harness (RES-7): each read endpoint, streamed item and round stays within its
  case's growth budget as data it should not read grows. Its first case adds unrelated accounts with their rows to one
  generated world (an endpoint's extra rows are `UNRELATED_EXTRA`, each with its reason), its second replicates the
  world's history (the endpoints whose windows grow with it up to their limits are `GROWING`); both fail when a read
  shows the viewer nothing, or on its newest page something else than without the growth. Every other `describe` grows
  the dimension its title names.
