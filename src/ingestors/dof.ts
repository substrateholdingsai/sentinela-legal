import { parseRssItemsRaw } from "./keywords";
import type { IngestedItem, IngestResult, Source } from "../types";

export const DOF_RSS_URL = "https://dof.gob.mx/rss/notas_nuevas.xml";

export async function ingestDof(fetchFn: typeof fetch = fetch): Promise<IngestResult> {
  let httpStatus: number | null = null;
  let error: string | null = null;
  try {
    const res = await fetchFn(DOF_RSS_URL, { headers: { "User-Agent": "Sentinela/1.0" } });
    httpStatus = res.status;
    if (!res.ok) {
      const body = (await res.text()).slice(0, 200);
      error = `HTTP ${res.status}: ${body}`;
      return { items: [], error, httpStatus, rawCount: 0, keptCount: 0 };
    }
    const xml = await res.text();
    const all = parseRssItemsRaw(xml, "DOF");
    const rawCount = all.length;
    const kept = all.filter((i) => i.channel_hint !== null);
    const keptCount = kept.length;
    return { items: kept, error: null, httpStatus, rawCount, keptCount };
  } catch (e: any) {
    error = String(e?.message ?? e);
    return { items: [], error, httpStatus: null, rawCount: 0, keptCount: 0 };
  }
}
