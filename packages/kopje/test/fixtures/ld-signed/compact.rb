# frozen_string_literal: true

# Mastodon's reading of each received body, sent by its own actor, as ActivityPub::ProcessActivityService#call reads it
# (process_activity_service.rb): when its signature is an object, check_jsonld_limits!, compact under full_context,
# check_jsonld_limits! again (:23-31 at v5.0.0, :23-38 at v4.7.7); Mastodon::InvalidJsonLdError or
# JSON::LD::JsonLdError reads the body as received without signature (:32-38). What the release does next is read from
# its own JsonLdHelper:
# - Mastodon 5.0 (no patch_for_forwarding!) hands that body to the activity's handler as it is (@json), and keeps the
#   body as received apart for forwarding (@options[:forwardable_json], :73-74: the sender being the actor, the body
#   as received when it carries `signature` or `proof`), so an entry gains `mastodon` (the compaction, its signature
#   put back) or `fallback` (the error), and `forwarded`, the body a forward of it carries, when there is one;
# - Mastodon 4.7 patches a compaction that keeps its signature against the body as received (:66-72 at v4.7.7,
#   JsonLdHelper#patch_for_forwarding!: under each key both have, a one-element array the compaction made a single
#   value is an array again, and as:Public the public collection's full IRI again), and its readers read that, so an
#   entry gains `mastodon` (the patched compaction) or `fallback`.
# Each entry also gains `reference`, the release that read it. Any other error is Mastodon's job raising (Sidekiq then
# retries it), which no entry here expects: the run then writes nothing, prints the entries and errors, and exits 1, as
# it does when a context was asked for that the input does not carry (carried-contexts.rb).
#
# It runs with no network in the reference release's image, through compact-offline.rb, over compact-in.mjs's output,
# which carries Fedify's preloaded copy of each context the bodies name. From packages/kopje:
#
#   node test/fixtures/ld-signed/compact-in.mjs entries.json [more.json ...] > compact-in.json
#   docker run --rm --network none -v "$PWD/test/fixtures/ld-signed:/f:ro" -v "$PWD:/w:ro" --entrypoint bundle \
#     ghcr.io/mastodon/mastodon:v5.0.0 exec ruby /f/compact-offline.rb /f/compact.rb /w/compact-in.json > read.json
#
# Run in the v4.7.7 image instead, it gives 4.7's reading. corpus.json is this over capture.rb's output from each
# Mastodon release and fedify.mjs's; forms.json over forms.mjs's. Writes nothing.

include JsonLdHelper

input = JSON.parse(File.read(ARGV.fetch(1)))
CarriedContexts.install(input['contexts'], input['absent'])
patches = JsonLdHelper.method_defined?(:patch_for_forwarding!)
failures = []

entries = input['entries']
entries.each do |entry|
  received = entry['received']
  json = received
  entry['reference'] = "mastodon-#{Mastodon::Version}"
  begin
    if json['signature'].is_a?(Hash)
      check_jsonld_limits!(json)
      json = compact(json)
    end
    check_jsonld_limits!(json)
    patch_for_forwarding!(received, json) if patches && json['signature'].present?
    entry['mastodon'] = json
  rescue Mastodon::InvalidJsonLdError, JSON::LD::JsonLdError => e
    entry['fallback'] = "#{e.class}: #{e.message}"
  rescue StandardError => e
    failures << "#{entry['sender']} #{entry['name']}: #{e.class}: #{e.message}"
  end
  read = entry.key?('mastodon') ? entry['mastodon'] : received.without('signature')
  # Mastodon returns before the handler and before any forward where the body it reads names no ActivityStreams context
  # (:40), which no entry here expects.
  failures << "#{entry['sender']} #{entry['name']}: not an ActivityStreams context" unless supported_context?(read)
  entry['forwarded'] = received if !patches && (received['signature'] || received['proof'])
end

CarriedContexts.check!
unless failures.empty?
  warn "Mastodon's job raises on entries no row expects to raise on:\n#{failures.join("\n")}"
  exit 1
end
puts JSON.pretty_generate(entries)
