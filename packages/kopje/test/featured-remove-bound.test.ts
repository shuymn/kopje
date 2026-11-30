import { describe, expect, it } from "vitest";

import { DELIVERY_BYTES } from "../src/domain/answer-bytes";
import { featuredChangeEnvelope, REMOVE_SPELLING_UNITS, taggedUrl } from "../src/domain/featured-tags";
import { USERNAME_LIMIT } from "../src/domain/profile-bounds";
import { TAG_NAME_BYTES } from "../src/domain/status-bounds";
import { ACTOR_URI_LIMIT } from "../src/platform/identity-bounds";

// C20 (#1888): the Remove of a featured hashtag (featured-tags.ts removeFeatured) stays within DELIVERY_BYTES, the bound
// of what an inbox accepts, with every field at its cap at once: the spelling at REMOVE_SPELLING_UNITS code units of
// the character JSON escapes longest (U+0001, six bytes), the actor and its origin at ACTOR_URI_LIMIT, the username at
// USERNAME_LIMIT, and the href's key at TAG_NAME_BYTES bytes, each percent-encoded to three (a Remove carries an href or
// no such spelling's subject, never both at their caps; both are counted). The body is the envelope recordOutbound
// stores (insertIntent).
const utf8 = new TextEncoder();

describe("the Remove of a featured hashtag at its caps", () => {
  it("is within DELIVERY_BYTES", () => {
    const origin = `https://${"o".repeat(ACTOR_URI_LIMIT - "https://".length)}`;
    const actor = origin;
    const key = "é".repeat(TAG_NAME_BYTES / 2);
    expect(utf8.encode(key).byteLength).toBe(TAG_NAME_BYTES);
    const href = taggedUrl(origin, "u".repeat(USERNAME_LIMIT), key);
    const spelling = "\u0001".repeat(REMOVE_SPELLING_UNITS);
    const envelope = featuredChangeEnvelope(actor, `${actor}#featured_tags/${"9".repeat(18)}`, "Remove", {
      type: "Hashtag",
      href,
      name: `#${spelling}`,
    });
    const body = JSON.stringify(envelope);
    // The name at its worst escaping, and the href at its longest.
    expect(JSON.stringify(spelling).length).toBe(6 * REMOVE_SPELLING_UNITS + 2);
    expect(href.length).toBe(ACTOR_URI_LIMIT + "/@".length + USERNAME_LIMIT + "/tagged/".length + 3 * TAG_NAME_BYTES);
    expect(utf8.encode(body).byteLength).toBeLessThanOrEqual(DELIVERY_BYTES);
  });
});
