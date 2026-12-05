# frozen_string_literal: true

# The JSON-LD contexts compact.rb, readings.rb and retractions.rb read, served from the copies their input carries
# (Fedify's preloaded ones, which the -in.mjs generators and compact-in.mjs write) instead of fetched, so that a capture
# runs with no network and reads the same documents every run. Load it after Mastodon's json_ld_helper.rb, or, in a
# web container, run it before the script (effects.rb says how). Both of
# json-ld's ways to a document go through it:
# - Mastodon's own loader (JsonLdHelper#load_jsonld_context, which Mastodon passes as the documentLoader of its
#   compaction): Mastodon preloads only what json-ld's preloaded set and its own config/initializers/json_ld_*.rb hold,
#   and json-ld looks a context up there by its http: spelling, so data-integrity/v1, did/v1, multikey/v1 and
#   gotosocial's reach the loader, which in a web container fetches them;
# - json-ld's built-in loader (JSON::LD::API.documentLoader), which json-ld calls for a context it loads without
#   Mastodon's (a @context nested in a node of the body, as in forms.mjs's "a context in a proof of the object"): in a
#   web container a network fetch outside Mastodon's cache, offline a failure.
# json-ld keeps the contexts it parsed in a weak cache, which the garbage collector may empty between two bodies; the
# caches are made strong, so that each context is parsed once from the copy served.
# A URL the input lists in `absent` fails to load, as a fetch of a URL that serves no context does. Any other URL
# neither carried nor absent fails to load too and is recorded in CarriedContexts.uncarried, which each script checks
# after its run: it then exits with an error instead of writing readings that depend on a document it did not carry.

require 'set'

module CarriedContexts
  @contexts = {}
  @absent = Set.new
  @uncarried = Set.new

  class << self
    attr_reader :uncarried

    def install(contexts, absent = [])
      @contexts = contexts
      @absent = absent.to_set
      # Strong caches, so that the documents served once stay parsed.
      JSON::LD::Context.instance_variable_set(:@cache, {})
      JSON::LD::Context.instance_variable_set(:@inverse_cache, {})
    end

    def document(url)
      url = url.to_s
      unless @contexts.key?(url)
        @uncarried << url unless @absent.include?(url)
        raise JSON::LD::JsonLdError::LoadingDocumentFailed, "not carried: #{url}"
      end

      JSON::LD::API::RemoteDocument.new(JSON.generate(@contexts[url]), documentUrl: url)
    end

    # Exits with an error when a context was asked for that the input does not carry.
    def check!
      return if @uncarried.empty?

      warn "contexts asked for but not carried: #{@uncarried.to_a.sort.join(', ')}"
      exit 1
    end
  end
end

# Reopened through the constant, so that in a web container Rails loads Mastodon's own module first.
JsonLdHelper.module_eval do
  def load_jsonld_context(url, _options = {})
    document = CarriedContexts.document(url)
    block_given? ? yield(document) : document
  end
end

JSON::LD::API.define_singleton_method(:documentLoader) do |url, **_options, &block|
  document = CarriedContexts.document(url)
  block ? block.call(document) : document
end
