import { classifyChannel } from "./keywords";
import type { IngestedItem, IngestResult, Source } from "../types";

const SIDOF_BASE = "https://sidof.segob.gob.mx/dof/sidof/notas";
const USER_AGENT = "Sentinela/1.0 (+https://sentinela.substrateholdingsai.workers.dev; pavel@arksystems.site)";

function formatDateSIDOF(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("day")}-${get("month")}-${get("year")}`;
}

function toPublishedAt(fecha: string | undefined): string | null {
  if (!fecha) return null;
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(fecha);
  if (!m) return null;
  const [, dd, mm, yyyy] = m;
  return `${yyyy}-${mm}-${dd}T00:00:00.000Z`;
}

function fechaNotaToUrl(fecha: string | undefined, fallback: string): string {
  if (!fecha) return fallback;
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(fecha);
  if (!m) return fallback;
  const [, dd, mm, yyyy] = m;
  return `${dd}/${mm}/${yyyy}`;
}

export async function ingestDof(fetchFn: typeof fetch = fetch): Promise<IngestResult> {
  let httpStatus: number | null = null;
  let error: string | null = null;
  const items: IngestedItem[] = [];
  let rawCount = 0;

  const now = new Date();
  const today = formatDateSIDOF(now);
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const yesterdayStr = formatDateSIDOF(yesterday);

  const dates = [today, yesterdayStr];

  for (const dateStr of dates) {
    let res: Response;
    try {
      res = await fetchFn(`${SIDOF_BASE}/${dateStr}`, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      });
    } catch (e: any) {
      error = String(e?.message ?? e);
      continue;
    }

    httpStatus = res.status;
    if (!res.ok) {
      const body = (await res.text()).slice(0, 200);
      error = `HTTP ${res.status}: ${body}`;
      continue;
    }

    let json: any;
    try {
      json = await res.json();
    } catch (e: any) {
      error = `JSON invalido para ${dateStr}: ${String(e?.message ?? e)}`;
      continue;
    }

    if (json.messageCode !== 200) {
      error = `SIDOF messageCode != 200 para ${dateStr}: ${json.messageCode}`;
      continue;
    }

    const matutinas: any[] = Array.isArray(json.NotasMatutinas) ? json.NotasMatutinas : [];
    const vespertinas: any[] = Array.isArray(json.NotasVespertinas) ? json.NotasVespertinas : [];
    const extraordinarias: any[] = Array.isArray(json.NotasExtraordinarias) ? json.NotasExtraordinarias : [];
    const notas = [...matutinas, ...vespertinas, ...extraordinarias];

    for (const n of notas) {
      const codNota = String(n.codNota ?? "");
      if (!codNota) continue;
      rawCount++;
      const title = String(n.titulo ?? "");
      const orgParts: string[] = [];
      if (n.nombreCodOrgaUno) orgParts.push(String(n.nombreCodOrgaUno));
      if (n.codOrgaDos) orgParts.push(String(n.codOrgaDos));
      const rawSnippet = orgParts.length > 0 ? `${title} (${orgParts.join(" - ")})` : title;
      const channel = classifyChannel(`${title} ${rawSnippet}`);
      if (channel === null) continue;
      const fechaUrl = fechaNotaToUrl(n.fecha, dateStr);
      items.push({
        source: "DOF",
        source_url: `https://dof.gob.mx/nota_detalle.php?codigo=${codNota}&fecha=${fechaUrl}`,
        source_id: `dof_${codNota}`,
        title,
        raw_snippet: rawSnippet,
        channel_hint: channel,
        publishedAt: toPublishedAt(n.fecha),
      });
    }
  }

  return {
    items,
    error,
    httpStatus,
    rawCount,
    keptCount: items.length,
  };
}
