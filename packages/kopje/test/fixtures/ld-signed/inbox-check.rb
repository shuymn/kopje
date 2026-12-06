# frozen_string_literal: true

# The request's check before the job, as Mastodon's inbox runs it: the controller's own unknown_affected_account?
# (inboxes_controller.rb skip_unknown_actor_activity), read from the release's controller source, over the body it
# parses. Each caller names the controller's path (InboxCheck.read_from) and keeps its own rescue: compact-offline.rb
# (for retractions.rb) and effects.rb, which runs it after carried-contexts.rb and expectations.rb in a web container.

class InboxCheck
  include JsonLdHelper

  def self.read_from(path)
    method = File.read(path)[/^  def unknown_affected_account\?\n.*?^  end\n/m]
    class_eval(method || raise('no unknown_affected_account?'))
  end

  attr_reader :parsed_body

  def initialize(body) = (@parsed_body = JSON.parse(body))
end
