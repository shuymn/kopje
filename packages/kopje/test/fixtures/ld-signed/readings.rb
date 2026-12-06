# frozen_string_literal: true

# Mastodon's reading of each body proof-shapes.mjs, edge-shapes.mjs or sensitive-shapes.mjs writes, as
# ActivityPub::ProcessActivityService#call reads a body its own actor sends: check_jsonld_limits!, compact under
# full_context, check_jsonld_limits! again, and, in a release whose JsonLdHelper has them (4.7), patch_for_forwarding!
# and safe_for_forwarding?, with Mastodon's own JsonLdHelper, context_helper.rb and JSON-LD preloads, outside Rails:
# each context Mastodon would fetch is served from the copy the input carries (Fedify's preloaded one,
# carried-contexts.rb), so it runs with no network. Writes { reference, readings }, one letter per body in order: `c`
# compacted, `k` compacted and then refused by the limits (a @graph the compaction wrote: a proof kept something), `r`
# refused by JSON::LD (Mastodon reads both of those as received, without the signature), `e` an error Mastodon's job
# raises (a type array json-ld cannot sort: it applies nothing), each only from the step that gives it (the limits, the
# compaction). Each error is held to expected-errors.json by the body's name (expectations.rb), and a mismatch, an
# error from another step, or a context asked for that the input does not carry, makes the run write nothing and exit
# 1. With `sensitive`, also { sensitive }, one letter per body: `t` where the status Mastodon creates from the object
# it reads is sensitive (Create#process_status, create.rb:115: the object's `sensitive` or false, as its boolean column
# casts it), `f` where not. Run as each generator says.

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

  # The reading's letter, the body Mastodon reads, and the error its job raises. The service's rescues cover its
  # limits checks and its compaction only (process_activity_service.rb:23-38): the patch and safe_for_forwarding?
  # (4.7) run after them, so that an error there raises out of the run.
  def reading(received)
    letter, json, error = compaction(received)
    if letter == 'c' && PATCHES && json['signature'].present?
      patch_for_forwarding!(received, json)
      json.delete('signature') unless safe_for_forwarding?(received, json)
    end
    [letter, json, error]
  end

  # Each outcome only from the phase that gives it: `k` from the limits (Mastodon::InvalidJsonLdError), `r` from the
  # compaction (JSON::LD::JsonLdError), `e` from the compaction when json-ld itself raised it; any other raises out.
  def compaction(received)
    phase = :limits
    check_jsonld_limits!(received)
    phase = :compaction
    json = compact(received)
    phase = :limits
    check_jsonld_limits!(json)
    ['c', json, nil]
  rescue Mastodon::InvalidJsonLdError
    raise unless phase == :limits

    ['k', received.without('signature'), nil]
  rescue JSON::LD::JsonLdError
    raise unless phase == :compaction

    ['r', received.without('signature'), nil]
  rescue StandardError => e
    raise unless phase == :compaction && e.backtrace&.first&.include?('/lib/json/ld/')

    ['e', nil, e]
  end
end

reader = Reader.new
names = input.fetch('names')
Expected.select(STAGE)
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
