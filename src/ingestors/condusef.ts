import { classifyChannel } from "./keywords";
import type { IngestedItem, IngestResult, Source } from "../types";

export const CONDUSEF_PRENSA_URL = "https://www.gob.mx/condusef/archivo/prensa";

export async function ingestCondusef(fetchFn: typeof fetch = fetch): Promise<IngestResult> {
  let httpStatus: number | null = null;
  let error: string | null = null;
  const items: IngestedItem[] = [];
  let rawCount = 0;
  try {
    const res = await fetchFn(CONDUSEF_PRENSA_URL, {
      headers: {
        "User-Agent": "Sentinela/1.0 (RegTech Observability; pavel@arksystems.site)",
        "Accept": "text/html,application/xhtml+xml",
      },
    });
    httpStatus = res.status;
    if (!res.ok) {
      const body = (await res.text()).slice(0, 200);
      error = `HTTP ${res.status}: ${body}`;
      return { items: [], error, httpStatus, rawCount: 0, keptCount: 0 };
    }
    const html = await res.text();
    const articleRegex = /<article[\s\S]*?<\/article>/gi;
    const articles = html.match(articleRegex) || [];
    const candidates: { title: string; sourceUrl: string; sourceId: string; timeStr: string }[] = [];
    for (const article of articles) {
      const titleMatch = article.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
      const linkMatch = article.match(/<a[^>]*class="[^"]*small-link[^"]*"[^>]*href="([^"]+)"/i) ||
                        article.match(/<a[^>]*href="([^"]*\/condusef\/prensa\/[^"]*)"/i);
      const timeMatch = article.match(/<time[^>]*datetime="([^"]+)"[^>]*>([\s\S]*?)<\/time>/i);

      const title = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, "").trim() : "";
      const rawHref = linkMatch ? linkMatch[1].trim() : "";
      const timeStr = timeMatch ? timeMatch[1].trim() : "";

      if (!title || !rawHref) continue;
      const sourceUrl = rawHref.startsWith("http") ? rawHref : `https://www.gob.mx${rawHref}`;
      const sourceId = rawHref.split("?")[0].replace(/^\/condusef\/prensa\//, "") || rawHref;
      candidates.push({ title, sourceUrl, sourceId, timeStr });
    }
    rawCount = candidates.length;
    const seen = new Set<string>();
    for (const c of candidates) {
      const combined = `${c.title} ${c.timeStr} condusef redeco cobranza financiero`;
      const channel = classifyChannel(combined) || "cobranza";
      const source_id = `condusef_${c.sourceId}`;
      if (seen.has(source_id)) continue;
      seen.add(source_id);
      items.push({
        source: "CONDUSEF",
        source_url: c.sourceUrl,
        source_id,
        title: c.title,
        raw_snippet: `${c.title}. Publicado el: ${c.timeStr}`.trim(),
        channel_hint: channel,
        publishedAt: null,
      });
    }
    return { items, error: null, httpStatus, rawCount, keptCount: items.length };
  } catch (e: any) {
    error = String(e?.message ?? e);
    return { items: [], error, httpStatus: null, rawCount: 0, keptCount: 0 };
  }
}
