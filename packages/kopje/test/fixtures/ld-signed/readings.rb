# frozen_string_literal: true

# Mastodon's reading of each body proof-shapes.mjs, edge-shapes.mjs or sensitive-shapes.mjs writes, as
# ActivityPub::ProcessActivityService#call reads a body its own actor sends: check_jsonld_limits!, compact under
# full_context, check_jsonld_limits! again, and, in a release whose JsonLdHelper has them (4.7), patch_for_forwarding!
# and safe_for_forwarding?, with Mastodon's own JsonLdHelper, context_helper.rb and JSON-LD preloads, outside Rails:
# each context Mastodon would fetch is served from the copy the input carries (Fedify's preloaded one,
# carried-contexts.rb), so it runs with no network. Writes { reference, readings }, one letter per body in order: `c`
# compacted, `k` compacted and then refused by the limits (a @graph the compaction wrote: a proof kept something), `r`
# refused by JSON::LD (Mastodon reads both of those as received, without the signature), `e` an error Mastodon's job
# raises (a type array json-ld cannot sort: it applies nothing). Each error is held to expected-errors.json by the
# body's name (expectations.rb), and a mismatch, or a context asked for that the input does not carry, makes the run
# write nothing and exit 1. With `sensitive`, also { sensitive }, one letter per body: `t` where the status Mastodon
# creates from the object it reads is sensitive (Create#process_status, create.rb:115: the object's `sensitive` or
# false, as its boolean column casts it), `f` where not. Run as each generator says.

require 'bundler/setup'
require 'json'
require 'json/ld'
require 'json/ld/preloaded'
require 'active_model'
require 'active_support/all'
Dir['/opt/mastodon/config/initializers/json_ld_*.rb'].sort.each { |file| load file }
module Mastodon
  class Error < StandardError; end
  class InvalidJsonLdError < Error; end
end
module ActivityPub
  class TagManager
    CONTEXT = 'https://www.w3.org/ns/activitystreams'
  end
end
load '/opt/mastodon/lib/mastodon/version.rb'
load '/opt/mastodon/app/helpers/context_helper.rb'
load '/opt/mastodon/app/helpers/json_ld_helper.rb'
load File.join(__dir__, 'carried-contexts.rb')
load File.join(__dir__, 'expectations.rb')

input = JSON.parse(File.read(ARGV[0]))
CarriedContexts.install(input['contexts'], input.fetch('absent', []))
RELEASE = "mastodon-#{Mastodon::Version.to_a.join('.')}"
Expected.install(input, RELEASE)
STAGE = input.fetch('stage')
PATCHES = JsonLdHelper.method_defined?(:patch_for_forwarding!)

class Reader
  include JsonLdHelper

  # The reading's letter, the body Mastodon reads, and the error its job raises.
  def reading(received)
    check_jsonld_limits!(received)
    json = compact(received)
    check_jsonld_limits!(json)
    if PATCHES && json['signature'].present?
      patch_for_forwarding!(received, json)
      json.delete('signature') unless safe_for_forwarding?(received, json)
    end
    ['c', json, nil]
  rescue Mastodon::InvalidJsonLdError
    ['k', received.without('signature'), nil]
  rescue JSON::LD::JsonLdError
    ['r', received.without('signature'), nil]
  rescue StandardError => e
    ['e', nil, e]
  end
end

reader = Reader.new
names = input.fetch('names')
readings = input['bodies'].each_with_index.map do |body, at|
  letter, json, error = reader.reading(body)
  Expected.check(STAGE, names.fetch(at), error)
  [letter, json]
end
CarriedContexts.check!
Expected.check!
output = { reference: RELEASE, readings: readings.map(&:first).join }
if ARGV[1] == 'sensitive'
  boolean = ActiveModel::Type::Boolean.new
  output[:sensitive] = readings.map do |_, json|
    object = json && json['object']
    object.is_a?(Hash) && boolean.cast(object['sensitive'] || false) ? 't' : 'f'
  end.join
end
puts JSON.generate(output)
