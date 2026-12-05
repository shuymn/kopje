# frozen_string_literal: true

# The environment compact.rb runs in, outside Rails and with no network, in the reference release's image: Mastodon's
# own JsonLdHelper and context_helper.rb, the json-ld gem and the contexts the release preloads
# (config/initializers/json_ld_*.rb and json/ld/preloaded), and carried-contexts.rb serving every other context from the
# copy the input carries. Around it: Mastodon's JSON-LD error classes, ActivityPub::TagManager::CONTEXT, and a
# configuration that gives Mastodon::Version no prerelease or build metadata. Arguments: the script to run (compact.rb)
# and its input (compact-in.mjs's output). Run as compact.rb says.

require 'bundler/setup'
require 'json'
require 'json/ld'
require 'json/ld/preloaded'
require 'active_support/all'
require 'addressable/uri'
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
module Rails
  def self.configuration = Struct.new(:x).new(Struct.new(:mastodon).new(Struct.new(:version, :source).new({}, {})))
end
load '/opt/mastodon/lib/mastodon/version.rb'
load '/opt/mastodon/app/helpers/context_helper.rb'
load '/opt/mastodon/app/helpers/json_ld_helper.rb'
load File.join(__dir__, 'carried-contexts.rb')
load ARGV.fetch(0)
