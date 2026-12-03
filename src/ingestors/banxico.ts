import { classifyChannel } from "./keywords";
import type { IngestedItem, IngestResult, Source } from "../types";

export const BANXICO_NORMATIVA_URL = "https://www.banxico.org.mx/marco-normativo/normativa-agrupada-por-ano-cr.html";

export async function ingestBanxico(fetchFn: typeof fetch = fetch): Promise<IngestResult> {
  let httpStatus: number | null = null;
  let error: string | null = null;
  const items: IngestedItem[] = [];
  let rawCount = 0;
  try {
    const res = await fetchFn(BANXICO_NORMATIVA_URL, {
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
    const rowRegex = /<tr>[\s\S]*?<\/tr>/gi;
    const rows = html.match(rowRegex) || [];
    const candidates: { circularNum: string; subject: string; sourceUrl: string; sourceId: string; title: string }[] = [];
    for (const row of rows) {
      const linkMatch = row.match(/<td[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/td>/i);
      if (!linkMatch) continue;
      const rawHref = linkMatch[1].trim();
      const circularNum = linkMatch[2].replace(/<[^>]+>/g, "").trim();
      const tdMatches = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)];
      let subject = "";
      if (tdMatches.length >= 2) {
        subject = tdMatches[1][1].replace(/<[^>]+>/g, "").trim();
      }
      if (!circularNum || !rawHref) continue;
      const title = `Circular ${circularNum}${subject ? `: ${subject}` : ""}`;
      const sourceUrl = rawHref.startsWith("http") ? rawHref : `https://www.banxico.org.mx${rawHref}`;
      const cleanNum = circularNum.replace(/[^a-zA-Z0-9_-]/g, "_");
      const sourceId = `banxico_circ_${cleanNum}`;
      candidates.push({ circularNum, subject, sourceUrl, sourceId, title });
    }
    rawCount = candidates.length;
    const seen = new Set<string>();
    for (const c of candidates) {
      const combined = `${c.title} ${c.subject} banxico circular spei pagos credito`;
      const channel = classifyChannel(combined) || "fintech_banca";
      if (seen.has(c.sourceId)) continue;
      seen.add(c.sourceId);
      items.push({
        source: "BANXICO",
        source_url: c.sourceUrl,
        source_id: c.sourceId,
        title: c.title,
        raw_snippet: `${c.title}. Disposición regulatoria emitida por el Banco de México. Asunto: ${c.subject || "Normativa Financiera"}`.trim(),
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
