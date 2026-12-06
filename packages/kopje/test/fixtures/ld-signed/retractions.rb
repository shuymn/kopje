# frozen_string_literal: true

# What Mastodon does with each retraction retractions.mjs writes, sent by its signer: its own
# ActivityPub::ProcessActivityService#call (process_activity_service.rb: check_jsonld_limits!, the compaction under
# full_context, the fallback to the body as received, different_actor?, and 4.7's patch_for_forwarding! and
# safe_for_forwarding? or 5.0's forwardable_json, as the release has them) run as it is, with no network, in
# compact-offline.rb's environment (its stubs: the signer's account, the signature and proof verification, which never
# verify, the logger, and Activity.factory, which records the activity it is handed). Writes { reference, readings },
# one per entry in order: { name, reading } where the factory was reached, reading being what the activity's handler
# reads (its type, ActivityPub::Activity#object_uri, and of an embedded object its type and the ids of its actor and
# object, as value_or_id reads them), or { name, error } where the service, or one of those reads after it, raised
# (the job then applies nothing), or { name, relayed: true } where it judged the body relayed, or { name } where it
# returned without one. Each also gains `inbox`, the error where Mastodon's inbox raises on the body as received before
# it queues the job (inboxes_controller.rb skip_unknown_actor_activity: its own unknown_affected_account?, read from the
# controller's source, with the account lookup that follows the read stubbed), so that the request answers 500 and
# nothing is applied whatever the service reads. Each error, of the service (stage retractions) and of the inbox
# (retractions-inbox), is held to expected-errors.json (expectations.rb), and a mismatch, or a context asked for that
# the input does not carry, makes the run write nothing and exit 1. Run as retractions.mjs says.

input = JSON.parse(File.read(ARGV.fetch(1)))
CarriedContexts.install(input['contexts'], input.fetch('absent'))
Expected.install(input, RELEASE)
Expected.select('retractions', 'retractions-inbox')

class ActivityPub::Activity
  # What the handlers read (delete.rb, block.rb, undo.rb, reject.rb).
  def reading
    reading = { type: @json['type'], object: object_uri }
    return reading unless @object.is_a?(Hash)

    reading.merge(object_type: @object['type'], object_actor: value_or_id(@object['actor']),
                  object_object: value_or_id(@object['object']))
  end
end

readings = input['entries'].map do |entry|
  $handed = nil
  $relayed = false
  signer = Account.new(entry['signer'])
  result = { name: entry['name'] }
  error = nil
  begin
    ActivityPub::ProcessActivityService.new.call(JSON.generate(entry['body']), signer)
    result[:reading] = $handed.reading if $handed
  rescue StandardError => e
    error = e
    result[:error] = "#{e.class}: #{e.message[0, 80]}"
  end
  Expected.check('retractions', entry['name'], error)
  result[:relayed] = true if $relayed
  inbox = nil
  begin
    InboxCheck.new(JSON.generate(entry['body'])).unknown_affected_account?
  rescue StandardError => e
    inbox = e
    result[:inbox] = "#{e.class}: #{e.message[0, 80]}"
  end
  Expected.check('retractions-inbox', entry['name'], inbox)
  result
end
CarriedContexts.check!
Expected.check!
puts JSON.pretty_generate({ reference: RELEASE, readings: readings })
