import { ingestDof } from "./ingestors/dof";
import { ingestSat } from "./ingestors/sat";
import { ingestCondusef } from "./ingestors/condusef";
import { ingestCnbv } from "./ingestors/cnbv";
import { ingestBanxico } from "./ingestors/banxico";
import { analyzeItem } from "./ai/analyzer";
import { insertEvent, getEventBySourceId } from "./lib/db";
import { dispatchEvent } from "./webhook/dispatcher";
import { generateId } from "./lib/crypto";
import type { IngestedItem, IngestResult, PipelineSummary, Source, SourceResult } from "./types";

const DEFAULT_MAX_ITEMS = 25;
const PER_SOURCE_MAX = 8;
const CONCURRENCY = 3;
const DISPATCH_TIMEOUT_MS = 15000;
const DEDUP_LIMIT_PER_SOURCE = 40;
export const ITEM_TIMEOUT_MS = 30000;
export const AI_CACHE_TTL = 60 * 60 * 24 * 30;

const SOURCES: Source[] = ["DOF", "SAT", "CONDUSEF", "CNBV", "BANXICO"];

const INGESTORS: Record<Source, () => Promise<IngestResult>> = {
  DOF: ingestDof,
  SAT: ingestSat,
  CONDUSEF: ingestCondusef,
  CNBV: ingestCnbv,
  BANXICO: ingestBanxico,
};

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }).catch((e) => { clearTimeout(t); reject(e); });
  });
}

export function allocateQuota(counts: Record<Source, number>, totalCap: number, perSourceMax: number): Record<Source, number> {
  const alloc: Record<Source, number> = {} as Record<Source, number>;
  let total = 0;
  for (const s of SOURCES) {
    alloc[s] = Math.min(counts[s] ?? 0, perSourceMax);
    total += alloc[s];
  }

  if (total > totalCap) {
    while (total > totalCap) {
      let target: Source | null = null;
      let maxAlloc = -1;
      for (const s of SOURCES) {
        const minFloor = counts[s] > 0 ? 1 : 0;
        if (alloc[s] > minFloor && alloc[s] > maxAlloc) {
          maxAlloc = alloc[s];
          target = s;
        }
      }
      if (!target) break;
      alloc[target]--;
      total--;
    }
  } else {
    let remainder = totalCap - total;
    while (remainder > 0) {
      let progressed = false;
      for (const s of SOURCES) {
        if (remainder === 0) break;
        if (alloc[s] < (counts[s] ?? 0)) {
          alloc[s]++;
          remainder--;
          total++;
          progressed = true;
        }
      }
      if (!progressed) break;
    }
  }
  return alloc;
}

export async function runPipeline(
  env: Env,
  options?: { maxItems?: number }
): Promise<{ processed: number; skipped: number; failed: number }> {
  const kv = env.KV;

  // Resolve maxItems: options.maxItems > env.MAX_PIPELINE_ITEMS > DEFAULT_MAX_ITEMS
  const envLimit = env.MAX_PIPELINE_ITEMS ? parseInt(env.MAX_PIPELINE_ITEMS, 10) : NaN;
  const totalCap = options?.maxItems ?? (!isNaN(envLimit) && envLimit > 0 ? envLimit : DEFAULT_MAX_ITEMS);

  // 1. Ingest all sources
  const sourceResults: Record<Source, IngestResult> = {} as Record<Source, IngestResult>;
  const settled = await Promise.allSettled(SOURCES.map((s) => INGESTORS[s]()));
  SOURCES.forEach((s, i) => {
    if (settled[i].status === "fulfilled") {
      sourceResults[s] = settled[i].value;
    } else {
      const e = settled[i].reason as any;
      sourceResults[s] = { items: [], error: String(e?.message ?? e), httpStatus: null, rawCount: 0, keptCount: 0 };
    }
  });

  // 2. Deduplicate per source (KV seen + D1), capped at first 40 items per source
  const deduped: Record<Source, IngestedItem[]> = {} as Record<Source, IngestedItem[]>;
  const skippedPerSource: Record<Source, number> = {} as Record<Source, number>;
  const truncatedPerSource: Record<Source, number> = {} as Record<Source, number>;
  for (const s of SOURCES) {
    const result = sourceResults[s];
    const itemsToCheck = result.items.slice(0, DEDUP_LIMIT_PER_SOURCE);
    truncatedPerSource[s] = result.items.length - itemsToCheck.length;
    const kept: IngestedItem[] = [];
    let skipped = 0;
    for (const item of itemsToCheck) {
      const dedupKey = `seen:${item.source}:${item.source_id}`;
      const seen = await kv.get(dedupKey);
      if (seen) { skipped++; continue; }
      const existing = await getEventBySourceId(env.DB, item.source, item.source_id);
      if (existing) { await kv.put(dedupKey, "1", { expirationTtl: AI_CACHE_TTL }); skipped++; continue; }
      kept.push(item);
    }
    deduped[s] = kept;
    skippedPerSource[s] = skipped;
  }

  // 3. Apply quota per source
  const counts: Record<Source, number> = {} as Record<Source, number>;
  for (const s of SOURCES) counts[s] = deduped[s].length;
  const alloc = allocateQuota(counts, totalCap, PER_SOURCE_MAX);

  // 4. Process each allocated item with concurrency
  let totalProcessed = 0;
  let totalSkipped = 0;
  let totalFailed = 0;
  let totalDispatchFailures = 0;
  const perSource: Record<Source, SourceResult> = {} as Record<Source, SourceResult>;

  for (const s of SOURCES) {
    const items = deduped[s].slice(0, alloc[s]);
    let processed = 0;
    let failed = 0;

    const worker = async () => {
      while (items.length > 0) {
        const item = items.shift()!;
        const aiCacheKey = `ai:${item.source}:${item.source_id}`;
        let analysis: any = null;
        const cached = await kv.get(aiCacheKey);
        if (cached) {
          try { analysis = JSON.parse(cached); } catch { analysis = null; }
        }
        if (!analysis) {
          try {
            analysis = await withTimeout(analyzeItem(env.AI, item), ITEM_TIMEOUT_MS);
            await kv.put(aiCacheKey, JSON.stringify(analysis), { expirationTtl: AI_CACHE_TTL });
          } catch {
            failed++;
            continue;
          }
        }

        const ev = {
          id: generateId("reg"),
          source: item.source,
          source_url: item.source_url,
          source_id: item.source_id,
          channel: analysis.channel,
          title: item.title,
          summary: analysis.summary,
          severity: analysis.severity,
          effective_date: analysis.effective_date,
          laws_affected: analysis.laws_affected,
          raw_snippet: item.raw_snippet,
          action_required: analysis.action_required,
        };
        await insertEvent(env.DB, ev as any);
        const inserted = await getEventBySourceId(env.DB, item.source, item.source_id);
        let dispatchFailures = 0;
        if (inserted) {
          try {
            const d = await withTimeout(dispatchEvent(env, inserted), DISPATCH_TIMEOUT_MS);
            dispatchFailures = d.failures;
          } catch {
            dispatchFailures = 1;
          }
        }
        await kv.put(`seen:${item.source}:${item.source_id}`, "1", { expirationTtl: AI_CACHE_TTL });
        processed++;
        totalDispatchFailures += dispatchFailures;
      }
    };

    const workers = Array.from({ length: Math.min(CONCURRENCY, items.length) }, () => worker());
    await Promise.all(workers);

    totalProcessed += processed;
    totalFailed += failed;
    perSource[s] = {
      source: s,
      error: sourceResults[s].error,
      httpStatus: sourceResults[s].httpStatus,
      rawCount: sourceResults[s].rawCount,
      keptCount: sourceResults[s].keptCount,
      processed,
      skipped: skippedPerSource[s],
      failed,
    };
  }
  totalSkipped = SOURCES.reduce((a, s) => a + skippedPerSource[s], 0);

  const summary: PipelineSummary = {
    sources: perSource,
    totalProcessed,
    totalSkipped,
    totalFailed,
    totalDispatchFailures,
    truncatedCount: SOURCES.reduce((a, s) => a + truncatedPerSource[s], 0),
    runAt: new Date().toISOString(),
  };

  console.log(JSON.stringify(summary));
  await kv.put("pipeline:last_run", JSON.stringify(summary));

  return { processed: totalProcessed, skipped: totalSkipped, failed: totalFailed };
}
