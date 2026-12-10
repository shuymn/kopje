import { describe, expect, it } from "vitest";

import { MAX_URL_LENGTH } from "../src/domain/status-text";
import { parseRemoteStatus } from "../src/federation/remote-status";
import { ADOPTION_URL_LENGTH, adoptedMedia } from "../src/platform/media-adoption";
import { ADOPTION_INPUTS } from "./media-adoption-fixtures";

describe("the attachments the inbox stores", () => {
  it("are the ones adoptedMedia picks, by the URL limit the inbox reads mentions with", () => {
    expect(ADOPTION_URL_LENGTH).toBe(MAX_URL_LENGTH);
    for (const attachment of ADOPTION_INPUTS) {
      const status = parseRemoteStatus({ id: "https://r.example/s/1", type: "Note", content: "", attachment });
      expect(status?.media.map((m) => m.url)).toEqual(adoptedMedia(attachment).map((m) => m.url));
    }
  });
});
