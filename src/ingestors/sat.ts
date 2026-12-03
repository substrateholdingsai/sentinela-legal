import { classifyChannel } from "./keywords";
import type { IngestedItem, IngestResult, Source } from "../types";

export const SAT_PAGE_URL = "https://www.sat.gob.mx/portal/public/tramites-y-servicios";

export async function ingestSat(fetchFn: typeof fetch = fetch): Promise<IngestResult> {
  let httpStatus: number | null = null;
  let error: string | null = null;
  const items: IngestedItem[] = [];
  let rawCount = 0;
  try {
    const res = await fetchFn("https://www.sat.gob.mx/", { headers: { "User-Agent": "Sentinela/1.0" } });
    httpStatus = res.status;
    if (!res.ok) {
      const body = (await res.text()).slice(0, 200);
      error = `HTTP ${res.status}: ${body}`;
      return { items: [], error, httpStatus, rawCount: 0, keptCount: 0 };
    }
    const html = await res.text();
    const linkRegex = /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    let m: RegExpExecArray | null;
    const candidates: { href: string; text: string }[] = [];
    while ((m = linkRegex.exec(html)) !== null) {
      const href = m[1];
      const text = m[2].replace(/<[^>]+>/g, "").trim();
      if (!text || text.length < 15) continue;
      candidates.push({ href, text });
    }
    rawCount = candidates.length;
    const seen = new Set<string>();
    for (const c of candidates) {
      const combined = `${c.text} ${c.href}`;
      if (!/sat|impuesto|fiscal|cfdi|deducci|miscel/i.test(combined)) continue;
      const channel = classifyChannel(combined + " sat impuesto fiscal cfdi");
      const href = c.href.startsWith("http") ? c.href : `https://www.sat.gob.mx${c.href}`;
      if (seen.has(href)) continue;
      seen.add(href);
      items.push({
        source: "SAT",
        source_url: href,
        source_id: href,
        title: c.text,
        raw_snippet: c.text,
        channel_hint: channel || "fiscal",
        publishedAt: null,
      });
    }
    return { items, error: null, httpStatus, rawCount, keptCount: items.length };
  } catch (e: any) {
    error = String(e?.message ?? e);
    return { items: [], error, httpStatus: null, rawCount: 0, keptCount: 0 };
  }
}
