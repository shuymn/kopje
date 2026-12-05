# frozen_string_literal: true

# The environment compact.rb and retractions.rb run in, outside Rails and with no network, in the reference release's
# image: Mastodon's own JsonLdHelper, context_helper.rb, ActivityPub::Activity and ActivityPub::ProcessActivityService,
# the json-ld gem and the contexts the release preloads (config/initializers/json_ld_*.rb and json/ld/preloaded),
# carried-contexts.rb serving every other context from the copy the input carries, and expectations.rb holding each
# error to the input's declaration. Stubbed around the service: the signer's account (a remote one, not suspended),
# the Linked Data signature's and the FEP-8b32 proof's verification (a placeholder never verifies; the first records
# that the service judged the body relayed), the logger (production's, which evaluates no debug block), Mastodon's
# JSON-LD error classes, ActivityPub::TagManager::CONTEXT, a configuration that gives Mastodon::Version no prerelease or
# build metadata, and Activity.factory, which records the activity and the options it is handed (the handler's body,
# and 5.0's forwardable_json) instead of performing it. Arguments: the script to run, then its input. Run as each
# script says.

require 'bundler/setup'
require 'json'
require 'json/ld'
require 'json/ld/preloaded'
require 'active_model'
require 'active_support/all'
require 'addressable/uri'
Dir['/opt/mastodon/config/initializers/json_ld_*.rb'].sort.each { |file| load file }
module Mastodon
  class Error < StandardError; end
  class InvalidJsonLdError < Error; end
end
module Rails
  class Logger
    def debug(*) = nil
  end

  def self.logger = Logger.new
  def self.configuration = Struct.new(:x).new(Struct.new(:mastodon).new(Struct.new(:version, :source).new({}, {})))
end
module ActivityPub
  class TagManager
    CONTEXT = 'https://www.w3.org/ns/activitystreams'
  end

  module OpenTelemetry
    def self.decorate_current_span(**) = nil
  end

  class LinkedDataSignature
    def initialize(_json) = nil

    def verify_actor!
      $relayed = true
      nil
    end
  end

  class ObjectIntegrityProof
    def initialize(_json) = nil
    def verify_actor! = nil
  end
end
class BaseService; end
module DomainControlHelper
  def domain_not_allowed?(_uri) = false
end
module Redisable; end
module Lockable; end
class Account
  attr_reader :uri

  def initialize(uri) = (@uri = uri)
  def suspended? = false
  def local? = false
  def self.exists?(**) = true
end
load '/opt/mastodon/lib/mastodon/version.rb'
load '/opt/mastodon/app/helpers/context_helper.rb'
load '/opt/mastodon/app/helpers/json_ld_helper.rb'
load '/opt/mastodon/app/lib/activitypub/activity.rb'
load '/opt/mastodon/app/services/activitypub/process_activity_service.rb'
load File.join(__dir__, 'carried-contexts.rb')
load File.join(__dir__, 'expectations.rb')

class ActivityPub::Activity
  # The activity the service hands on, and the options it hands with it.
  def self.factory(json, account, **options)
    $handed = new(json, account, **options)
    nil
  end

  def handed_json = @json
  def handed_options = @options
end

# The request's check before the job: the controller's own method over the body it parses.
class InboxCheck
  include JsonLdHelper

  CONTROLLER = File.read('/opt/mastodon/app/controllers/activitypub/inboxes_controller.rb')
  class_eval(CONTROLLER[/^  def unknown_affected_account\?\n.*?^  end\n/m] || raise('no unknown_affected_account?'))

  attr_reader :parsed_body

  def initialize(body) = (@parsed_body = JSON.parse(body))
end

RELEASE = "mastodon-#{Mastodon::Version.to_a.join('.')}"
load ARGV.fetch(0)
