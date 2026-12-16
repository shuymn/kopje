import type { CardCrawl } from "../core/links";
import { coreStore } from "../db/core-store";
import { logWarn } from "../platform/log";
import { readBoundedBytes, safeFetch } from "../platform/safe-fetch";
import { type Embed, previewCard, readPage } from "./card-page";
import { CRAWLER_AGENT, fetchPage } from "./link-page";
import { dispatchLive } from "./streaming";

const MAX_OEMBED_BYTES = 256 * 1024;

export function isCardCrawl(body: unknown): body is CardCrawl {
  const message = body as Partial<CardCrawl> | null;
  return (
    message?.kind === "fetch-card" &&
    typeof message.domain === "string" &&
    typeof message.statusId === "string" &&
    typeof message.url === "string" &&
    (message.editedAt === null || typeof message.editedAt === "number")
  );
}

async function fetchEmbed(url: string): Promise<Embed | null> {
  try {
    const response = await safeFetch(url, { headers: { accept: "application/json", "user-agent": CRAWLER_AGENT } });
    if (response.status !== 200) {
      await response.body?.cancel();
      return null;
    }
    const text = new TextDecoder().decode(await readBoundedBytes(response, MAX_OEMBED_BYTES));
    const embed = JSON.parse(text) as unknown;
    return typeof embed === "object" && embed !== null && !Array.isArray(embed) ? (embed as Embed) : null;
  } catch {
    return null;
  }
}

export async function fetchCard(env: Env, message: CardCrawl): Promise<void> {
  try {
    const page = await fetchPage(message.url);
    if (page === null) {
      return;
    }
    const meta = readPage(page.html, page.url);
    const embed = meta.oembed === null ? null : await fetchEmbed(meta.oembed);
    const card = previewCard(meta, page.url, embed);
    const saved =
      card !== null && (await coreStore(env).saveCard(message.statusId, message.editedAt, JSON.stringify(card)));
    if (saved) {
      await dispatchLive(env, message.domain);
    }
  } catch (error) {
    logWarn("kopje.card.unfetched", { message: error instanceof Error ? error.message : "unknown" });
  }
}
