# frozen_string_literal: true

# What Mastodon applies from each entry, with its readers: ActivityPub::ProcessActivityService#call (compaction, 4.7's
# patch_for_forwarding! where the release has it, ActivityPub::Activity.factory and #perform) run in the reference
# release's web container on the body as received, from a remote `bob` (the entries' actor) to a local account named on
# the command line. Its input is compact-in.mjs's output over forms.mjs's entries, and carried-contexts.rb and
# expectations.rb run before it, so that each context Mastodon would fetch is served from the copy the input carries
# and none is fetched or cached. Every HTTP request a handler makes (Request#perform) fails as a connection error,
# with no network use, and is recorded as the entry's `fetched` URLs. Each error the job raises (stage effects), each
# error Mastodon's inbox raises on the body before it would queue the job (effects-inbox, recorded as `inbox`:
# inboxes_controller.rb unknown_affected_account?, read from the controller's source), and each entry's fetches
# (effects-fetch) are held to expected-errors.json; a mismatch, or a context asked for that the input does not carry,
# makes the run exit 1 with no JSON. The runner's output is written to a file first, so that its exit status is the
# command's, and the JSON is taken from it after (it starts at the first line that is `[`: Sidekiq may log its
# connection to stdout before it). From packages/kopje, with M2's web container (the local Mastodon v5.0.0 stack):
#
#   node test/fixtures/ld-signed/forms.mjs > forms-in.json
#   node test/fixtures/ld-signed/compact-in.mjs effects --signer https://mastodon.example/users/bob forms-in.json \
#     > effects-in.json
#   docker exec -i kmv-m2-web-1 bin/rails runner "$(cat test/fixtures/ld-signed/carried-contexts.rb \
#     test/fixtures/ld-signed/expectations.rb test/fixtures/ld-signed/effects.rb)" <username> \
#     < effects-in.json > effects-run.txt && sed -n '/^\[$/,$p' effects-run.txt > effects-read.json
#
# No record is kept: each entry runs in its own transaction, rolled back, with Sidekiq's jobs held in memory and dropped
# (what they would do later, notifications and fetches, is not observed), and the trends' registration of a status, a
# tag or a link (Redis counters outside the transaction) made a no-op. What the run still leaves outside the database's
# transaction, all of it accepted: Postgres sequences moved on, and in Redis the locks the handlers take and release,
# delete_upon_arrival keys (each expiring), unlinks of cache keys of statuses that no longer exist, a stoplight entry,
# and sidekiq-unique-jobs digests of the jobs held in memory, which never run. The entries' local references (kopje.test)
# are rewritten to records made inside that transaction: the local account, its statuses local-1 and local-2, and its
# follow request to bob (follows/1; for an entry named for an accepted follow, its follow of bob); bob's own statuses
# (deleted, pinned, and quoting, whose quote of local-1 is pending), bob2 and, for an Undo, his follow of the local
# account (follows/14) and, for an entry named for a block, his block of it (blocks/1) are made there too. For a
# QuoteRequest, local-1 lets anyone quote it; for an entry named for our quote request, local-2 quotes bob's pinned
# status, pending, under the request local-2#quote-request.
# The output lists, per entry, what bob's activity left: statuses (text, spoiler, sensitive, reply, poll and its voters,
# mentions, visibility, tags, conversation, quote (legacy or not) and quote policy, media and their blurhash and focus),
# his display name, fields, the emojis read from his tags or his status's, whether he is locked or discoverable, follows
# and follow requests, favourites, blocks, reblogs, pins, featured tags, reports, quotes and the seeded quotes whose
# state changed, removed statuses, follows and follow requests (his, and the local account's of him), and any error the
# job would raise (Sidekiq then retries it), `inbox` and `fetched` (above), and `reference`, the release that applied
# it. effects.json holds v5.0.0's
# rows, run as M2's local account quoter, and the rows v4.7.7 wrote, run as alice, for the 154 forms it was run over.

require 'sidekiq/testing'
Sidekiq::Testing.fake!
Trends.define_singleton_method(:register!) { |*| nil }
[Trends::Tags, Trends::Statuses, Trends::Links].each { |trend| trend.define_method(:register) { |*| nil } }

# Every HTTP request a handler makes, recorded and failed as a connection error, as one to a host that does not resolve.
FETCHED = []
Request.prepend(Module.new do
  def perform
    FETCHED << @url.to_s
    raise HTTP::ConnectionError, "not served in the capture: #{@url}"
  end
end)

# The request's check before the job: the controller's own method over the body it parses.
class InboxCheck
  include JsonLdHelper

  CONTROLLER = Rails.root.join('app/controllers/activitypub/inboxes_controller.rb').read
  class_eval(CONTROLLER[/^  def unknown_affected_account\?\n.*?^  end\n/m] || raise('no unknown_affected_account?'))

  attr_reader :parsed_body

  def initialize(body) = (@parsed_body = JSON.parse(body))
end

# The emojis Mastodon's readers take from a tag (Create#process_emoji, ProcessAccountService#process_emoji), recorded
# as each sets its image, which then fails to download here, so none is stored.
EMOJIS = []
CustomEmoji.prepend(Module.new do
  def image_remote_url=(url)
    EMOJIS << shortcode
    super
  end
end)

username = ARGV.fetch(0)
LOCAL = 'https://kopje.test'
BOB = 'https://mastodon.example/users/bob'

def remote_account(name, **attrs)
  uri = "https://mastodon.example/users/#{name}"
  Account.new(username: name, domain: 'mastodon.example', uri: uri, url: "https://mastodon.example/@#{name}",
              inbox_url: "#{uri}/inbox", followers_url: "#{uri}/followers",
              featured_collection_url: "#{uri}/collections/featured", protocol: :activitypub,
              public_key: OpenSSL::PKey::RSA.new(2048).public_key.to_pem, **attrs).tap { |a| a.save!(validate: false) }
end

def remote_status(account, name, **attrs)
  Status.create!(account: account, uri: "#{account.uri}/statuses/#{name}", url: "#{account.uri}/statuses/#{name}",
                 text: name, visibility: :public, local: false, **attrs)
end

def uri(status)
  ActivityPub::TagManager.instance.uri_for(status)
end

def effect(bob, before) # rubocop:disable Metrics/AbcSize
  statuses = Status.where(account: bob).where.not(id: before[:statuses].keys).map do |s|
    {
      uri: s.uri, text: s.text, spoiler: s.spoiler_text, sensitive: s.sensitive, visibility: s.visibility,
      reply_to: s.thread && uri(s.thread), reblog_of: s.reblog && uri(s.reblog), poll: s.preloadable_poll&.options,
      mentions: s.mentions.map { |m| m.account.acct }, media: s.media_attachments.size,
      quote: s.quote && { uri: s.quote.quoted_status && uri(s.quote.quoted_status), state: s.quote.state,
                          **(s.quote.legacy? ? { legacy: true } : {}) },
      voters: s.preloadable_poll&.voters_count, tags: s.tags.map(&:name).presence,
      conversation: s.conversation&.uri, quote_policy: s.quote_approval_policy.nonzero?,
      media_meta: s.media_attachments.filter_map do |m|
        { blurhash: m.blurhash, focus: m.file_meta&.dig('focus') }.compact.presence
      end.presence
    }.compact
  end
  {
    statuses: statuses,
    removed_statuses: before[:statuses].filter_map do |id, uri|
      status = Status.with_discarded.find_by(id: id)
      uri if status.nil? || status.deleted_at.present?
    end,
    follows: Follow.where(account: bob).where.not(id: before[:follows]).map { |f| f.target_account.acct },
    removed_follows: (before[:follows] - Follow.where(id: before[:follows]).pluck(:id)).size,
    follow_requests: FollowRequest.where(account: bob).map { |f| f.target_account.acct },
    local_requests_removed: (before[:requests] - FollowRequest.where(id: before[:requests]).pluck(:id)).size,
    local_follows: Follow.where(target_account: bob).map { |f| f.account.acct },
    local_follows_removed: (before[:local_follows] - Follow.where(id: before[:local_follows]).pluck(:id)).size,
    favourites: Favourite.where(account: bob).map { |f| uri(f.status) },
    blocks: Block.where(account: bob).map { |b| b.target_account.acct },
    pins: StatusPin.where(account: bob).map { |p| uri(p.status) },
    reports: Report.where(account: bob).map { |r| { target: r.target_account.acct, statuses: r.status_ids.size } },
    quotes: Quote.where(account: bob).where.not(id: before[:quotes]).map do |q|
      { status: q.status && uri(q.status), state: q.state }
    end,
    quote_changes: Quote.where(id: before[:quote_states].keys).filter_map do |q|
      { status: uri(q.status), state: q.state } if q.state != before[:quote_states][q.id]
    end,
    featured_tags: FeaturedTag.where(account: bob).map(&:name),
    moved_to: bob.reload.moved_to_account&.acct,
    display_name: bob.display_name.presence,
    fields: bob.fields.map(&:name),
    emojis: EMOJIS.dup,
    locked: bob.locked || nil,
    discoverable: bob.discoverable || nil,
  }.reject { |_, v| v.nil? || v == [] || v == 0 }
end

input = JSON.parse($stdin.read)
CarriedContexts.install(input['contexts'], input.fetch('absent'))
RELEASE = "mastodon-#{Mastodon::Version}"
Expected.install(input, RELEASE)
Expected.select('effects', 'effects-inbox', 'effects-fetch')
entries = input['entries']
results = entries.map do |entry|
  result = { name: entry['name'], sender: entry['sender'], reference: RELEASE }.compact
  FETCHED.clear
  ActiveRecord::Base.transaction do
    local = Account.find_local!(username)
    bob = remote_account('bob')
    remote_account('bob2', also_known_as: [bob.uri])
    policy = entry['name'].start_with?('QuoteRequest') ? InteractionPolicy::POLICY_FLAGS[:public] << 16 : 0
    local1 = Status.create!(account: local, text: 'local 1', visibility: :public, quote_approval_policy: policy)
    local2 = Status.create!(account: local, text: 'local 2', visibility: :public)
    ours = entry['name'].include?('accepted follow') ? Follow : FollowRequest
    request = ours.create!(account: local, target_account: bob,
                           uri: "https://#{Rails.configuration.x.local_domain}/follows/1")
    remote_status(bob, 'deleted')
    pinned = remote_status(bob, 'pinned')
    quoting = remote_status(bob, 'quoting')
    Quote.create!(account: bob, status: quoting, quoted_status: local1, quoted_account: local, state: :pending)
    if entry['name'].include?('our quote request')
      # Mastodon names a local quote's request itself on create (Quote#set_activity_uri); Kopje's names its status.
      Quote.create!(account: local, status: local2, quoted_status: pinned, quoted_account: bob, state: :pending)
           .update_columns(activity_uri: "#{ActivityPub::TagManager.instance.uri_for(local2)}#quote-request")
    end
    undo = entry['name'].start_with?('Undo')
    Follow.create!(account: bob, target_account: local, uri: "#{bob.uri}/follows/14") if undo
    Block.create!(account: bob, target_account: local, uri: "#{bob.uri}/blocks/1") if entry['name'].include?('a block')
    StatusPin.create!(account: bob, status: pinned) if entry['name'].start_with?('Remove')
    tag = ActivityPub::TagManager.instance
    body = JSON.generate(entry['received'])
               .gsub("#{LOCAL}/ap/users/alice", tag.uri_for(local))
               .gsub("#{LOCAL}/ap/o/local-1", tag.uri_for(local1))
               .gsub("#{LOCAL}/ap/o/local-2", tag.uri_for(local2))
               .gsub("#{LOCAL}/ap/follows/1", request.uri)
    before = {
      statuses: Status.where(account: bob).pluck(:id, :uri).to_h,
      local_follows: Follow.where(target_account: bob).pluck(:id),
      follows: Follow.where(account: bob).pluck(:id),
      quotes: Quote.where(account: bob).pluck(:id),
      quote_states: Quote.pluck(:id, :state).to_h,
      requests: FollowRequest.where(target_account: bob).pluck(:id),
    }
    inbox = nil
    begin
      InboxCheck.new(body).unknown_affected_account?
    rescue StandardError => e
      inbox = e
      result[:inbox] = "#{e.class}: #{e.message[0, 120]}"
    end
    Expected.check('effects-inbox', entry['name'], inbox)
    error = nil
    begin
      ActivityPub::ProcessActivityService.new.call(body, bob)
    rescue StandardError => e
      error = e
      result[:error] = "#{e.class}: #{e.message[0, 120]}"
    end
    Expected.check('effects', entry['name'], error)
    Expected.check('effects-fetch', entry['name'], FETCHED.dup)
    result[:fetched] = FETCHED.dup unless FETCHED.empty?
    # The local records' URIs are written back as the entries name them, and the local account's handle as alice.
    result[:effect] = JSON.parse(JSON.generate(effect(bob, before))
                                     .gsub(tag.uri_for(local1), "#{LOCAL}/ap/o/local-1")
                                     .gsub(tag.uri_for(local2), "#{LOCAL}/ap/o/local-2")
                                     .gsub("\"#{local.acct}\"", '"alice"'))
    Sidekiq::Worker.clear_all
    EMOJIS.clear
    raise ActiveRecord::Rollback
  end
  result
end
CarriedContexts.check!
Expected.check!
puts JSON.pretty_generate(results)
