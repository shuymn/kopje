# frozen_string_literal: true

# Mastodon's reading of each body proof-shapes.mjs, edge-shapes.mjs or sensitive-shapes.mjs writes, as compact.rb reads
# a body (ActivityPub::ProcessActivityService#call: check_jsonld_limits!, compact under full_context,
# check_jsonld_limits! again, and, in a release whose JsonLdHelper has it, 4.7's patch_for_forwarding!), with Mastodon's
# own JsonLdHelper, context_helper.rb and JSON-LD preloads, outside Rails: each context Mastodon would fetch is served
# from the copy the input carries (Fedify's preloaded one, carried-contexts.rb), so it runs with no network. Writes
# { reference, readings }, one letter per body in order: `c` compacted, `k` compacted and then refused by the limits (a
# @graph the compaction wrote: a proof kept something), `r` refused by JSON::LD (Mastodon reads both of those as
# received, without the signature), `e` an error json-ld's expansion or compaction raises outside its own error classes
# (a type array it cannot sort: its job raises, and applies nothing). Any other error, or a context asked for that the
# input does not carry, is no shape's reading: the run then writes nothing and exits 1. With `sensitive`, also
# { sensitive }, one letter per body: `t` where the status Mastodon creates from the object it reads is sensitive
# (Create#process_status, create.rb:115: the object's `sensitive` or false, as its boolean column casts it), `f` where
# not. Run as each generator says.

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

input = JSON.parse(File.read(ARGV[0]))
CarriedContexts.install(input['contexts'], input.fetch('absent', []))
PATCHES = JsonLdHelper.method_defined?(:patch_for_forwarding!)
FAILURES = []

class Reader
  include JsonLdHelper

  # The reading's letter and the body Mastodon reads.
  def reading(received)
    check_jsonld_limits!(received)
    json = compact(received)
    check_jsonld_limits!(json)
    patch_for_forwarding!(received, json) if PATCHES && json['signature'].present?
    ['c', json]
  rescue Mastodon::InvalidJsonLdError
    ['k', received.without('signature')]
  rescue JSON::LD::JsonLdError
    ['r', received.without('signature')]
  rescue StandardError => e
    FAILURES << "#{e.class}: #{e.message} (#{e.backtrace&.first})" unless e.backtrace&.first&.include?('/lib/json/ld/')
    ['e', nil]
  end
end

reader = Reader.new
readings = input['bodies'].map { |body| reader.reading(body) }
CarriedContexts.check!
unless FAILURES.empty?
  warn "errors no shape's reading expects:\n#{FAILURES.uniq.join("\n")}"
  exit 1
end
output = { reference: "mastodon-#{Mastodon::Version.to_a.join('.')}", readings: readings.map(&:first).join }
if ARGV[1] == 'sensitive'
  boolean = ActiveModel::Type::Boolean.new
  output[:sensitive] = readings.map do |_, json|
    object = json && json['object']
    object.is_a?(Hash) && boolean.cast(object['sensitive'] || false) ? 't' : 'f'
  end.join
end
puts JSON.generate(output)
