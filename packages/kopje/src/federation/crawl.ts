import type { CardCrawl, LinkCheck } from "../core/links";
import type { QuoteCheck } from "../core/quotes";
import { logWarn } from "../platform/log";

export async function queueCrawls(env: Env, ...crawls: (LinkCheck | CardCrawl | QuoteCheck | null)[]): Promise<void> {
  try {
    for (const crawl of crawls) {
      if (crawl !== null) {
        await env.QUEUE.send(crawl);
      }
    }
  } catch (error) {
    logWarn("kopje.crawl.unqueued", { message: error instanceof Error ? error.message : "unknown" });
  }
}
