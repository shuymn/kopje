import { env } from "cloudflare:workers";
import { beforeAll } from "vitest";

// The suites run without isolation, so the media bucket of a worker outlives each suite: each suite starts on an empty
// bucket, as it did isolated; every test has a Store of its own name (test/helpers.ts).
beforeAll(async () => {
  let cursor: string | undefined;
  do {
    const listed = await env.MEDIA.list(cursor === undefined ? {} : { cursor });
    if (listed.objects.length > 0) {
      await env.MEDIA.delete(listed.objects.map((object) => object.key));
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);
});
