# frozen_string_literal: true

# Each capture's errors, held to expected-errors.json, which the input carries (`expected`): per release, per stage
# (corpus, forms, edge-shapes, proof-shapes, sensitive-shapes, retractions and retractions-inbox, effects, effects-inbox
# and effects-fetch) and per row, the class of the error Mastodon raises there, or for effects-fetch the URLs its
# handlers fetch. A row that raises another class, raises where none is declared, does not raise where one is, or
# fetches other URLs, and a declared row the run never reached in a stage it selected, is a mismatch: the script then
# exits 1 before it writes anything (Expected.check!). A release or stage the file does not declare fails the run too.

module Expected
  @declared = {}
  @seen = {}
  @mismatches = []

  class << self
    def install(input, release)
      releases = input.fetch('expected')
      abort "expected-errors.json declares nothing for #{release}" unless releases.key?(release)
      @release = release
      @declared = releases.fetch(release)
    end

    # The declaration of a stage, as { row => class or URLs }.
    def stage(stage)
      @declared.fetch(stage) { abort "expected-errors.json declares no #{stage} for #{@release}" }
    end

    # Registers the stages a run captures, before its rows, so that a declared row the run never reaches is a mismatch
    # even where it reaches no row of the stage.
    def select(*stages)
      stages.each do |name|
        stage(name)
        @seen[name] ||= []
      end
    end

    # Holds a row's outcome (an exception, a class name, a list of URLs, or nil) to the stage's declaration.
    def check(stage, row, outcome)
      abort "stage #{stage} not selected" unless @seen.key?(stage)

      declared = stage(stage)[row]
      actual = outcome.is_a?(Exception) ? outcome.class.name : outcome
      actual = nil if actual == []
      @seen[stage] << row
      return if declared == actual

      @mismatches << "#{stage} #{row.inspect}: declared #{declared.inspect}, got #{actual.inspect}" \
                     "#{outcome.is_a?(Exception) ? " (#{outcome.message[0, 120]})" : ''}"
    end

    def check!
      @declared.each do |stage, rows|
        next unless @seen.key?(stage)

        (rows.keys - @seen[stage]).each { |row| @mismatches << "#{stage} #{row.inspect}: declared, never reached" }
      end
      return if @mismatches.empty?

      warn "outcomes expected-errors.json does not declare (#{@release}):\n#{@mismatches.join("\n")}"
      exit 1
    end
  end
end
