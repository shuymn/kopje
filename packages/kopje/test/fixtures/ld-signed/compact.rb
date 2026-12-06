# frozen_string_literal: true

# Mastodon's reading of each received body, from the signer compact-in.mjs names for it, by the release's own
# ActivityPub::ProcessActivityService#call (compact-offline.rb), stopped where it hands the activity to its handler
# (Activity.factory):
# - The service checks the JSON-LD limits, compacts a body whose signature is an object under full_context and checks
#   the limits again; where the limits or json-ld refuse it, it reads the body as received without its signature
#   (:23-38 at v4.7.7 and v5.0.0). The entry then gains `fallback`, the error its compaction or limits check raised
#   there (recorded as it passes out of JsonLdHelper#compact or #check_jsonld_limits! on its way to the service's
#   rescue).
# - Where the compaction's actor is not the signer, the service takes the body as relayed (different_actor?): it
#   verifies the Linked Data signature and the FEP-8b32 proof, which here are placeholders that never verify, so it
#   drops the signature and returns before any handler (:42-79 at v5.0.0, :42-62 at v4.7.7). The entry gains
#   `handled: false` and `relayed: true`, and `mastodon` is the body it read (the compaction without its signature).
# - Otherwise it hands the handler its body, which the entry records as `mastodon` where the compaction succeeded:
#   Mastodon 5.0 hands the compaction as it is (it removed patch_for_forwarding!), with the body as received kept apart
#   for forwarding (@options[:forwardable_json], :73-74: the body as received when it carries `signature` or `proof`),
#   which the entry records as `forwarded`; Mastodon 4.7.7 patches the compaction toward the body as received (:66-72,
#   JsonLdHelper#patch_for_forwarding!: under each key both have, a one-element array the compaction made a single
#   value is an array again, and as:Public the public collection's full IRI again) and drops its signature unless
#   safe_for_forwarding? holds, and forwards that body itself where the signature is kept.
# - A service that returns before a handler for another reason (a body naming no ActivityStreams context) gives
#   `handled: false`.
# Each entry also gains `reference`, the release that read it. An error the service raises is Mastodon's job raising
# (Sidekiq then retries it); each is held to expected-errors.json (expectations.rb), which declares none for these
# stages, and a mismatch, or a context asked for that the input does not carry (carried-contexts.rb), makes the run
# write nothing and exit 1.
#
# It runs with no network in the reference release's image, over compact-in.mjs's output, which carries Fedify's
# preloaded copy of each context the bodies name. From packages/kopje (forms.mjs's entries are bob's, as signer):
#
#   node test/fixtures/ld-signed/compact-in.mjs corpus payloads.json fedify.json > compact-in.json
#   node test/fixtures/ld-signed/compact-in.mjs forms --signer https://mastodon.example/users/bob forms-in.json \
#     > compact-in.json
#   docker run --rm --network none -v "$PWD/test/fixtures/ld-signed:/f:ro" -v "$PWD:/w:ro" --entrypoint bundle \
#     ghcr.io/mastodon/mastodon:v5.0.0 exec ruby /f/compact-offline.rb /f/compact.rb /w/compact-in.json > read.json
#
# Run in the v4.7.7 image instead, it gives 4.7.7's reading. corpus.json is this over capture.rb's output from each
# Mastodon release and fedify.mjs's; forms.json over forms.mjs's. Writes nothing.

include JsonLdHelper

# The error the service's compaction or limits check raises, which its own rescue then reads the body as received for.
ActivityPub::ProcessActivityService.prepend(Module.new do
  def compact(...)
    super
  rescue StandardError => e
    $compaction_error ||= e
    raise
  end

  def check_jsonld_limits!(...)
    super
  rescue StandardError => e
    $compaction_error ||= e
    raise
  end
end)

input = JSON.parse(File.read(ARGV.fetch(1)))
CarriedContexts.install(input.fetch('contexts'), input.fetch('absent'))
Expected.install(input, RELEASE)
stage = input.fetch('stage')
Expected.select(stage)
failures = []

entries = input.fetch('entries')
entries.each do |entry|
  received = entry['received']
  signer = entry.delete('signer') || raise("no signer: #{entry['name']}")
  row = [entry['sender'], entry['name']].compact.join(' ')
  entry['reference'] = RELEASE

  $handed = nil
  $relayed = false
  $compaction_error = nil
  service = ActivityPub::ProcessActivityService.new
  error = nil
  begin
    service.call(JSON.generate(received), Account.new(signer))
  rescue StandardError => e
    error = e
  end
  Expected.check(stage, row, error)

  read = $handed ? $handed.handed_json : service.instance_variable_get(:@json)
  fallback = $compaction_error
  if fallback.is_a?(Mastodon::InvalidJsonLdError) || fallback.is_a?(JSON::LD::JsonLdError)
    entry['fallback'] = "#{fallback.class}: #{fallback.message}"
    failures << "#{row}: the service read a fallback otherwise" unless read == received.without('signature')
  elsif fallback
    failures << "#{row}: the compaction raised #{fallback.class}: #{fallback.message}"
  else
    entry['mastodon'] = read
  end
  if $handed
    forwardable = $handed.handed_options[:forwardable_json]
    entry['forwarded'] = forwardable if forwardable
  else
    entry['handled'] = false
    entry['relayed'] = true if $relayed
  end
end

CarriedContexts.check!
Expected.check!
unless failures.empty?
  warn failures.join("\n")
  exit 1
end
puts JSON.pretty_generate(entries)
