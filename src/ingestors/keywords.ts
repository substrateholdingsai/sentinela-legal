import type { Channel } from "../types";

const KEYWORDS: Record<Channel, RegExp[]> = {
  fiscal: [
    /sat\b/i,
    /impuesto/i,
    /deducci/i,
    /facturaci/i,
    /cfdi/i,
    /resoluci.n miscel/i,
    /69-?b/i,
    /declaraci/i,
    /buz.n tributario/i,
    /unidad de medida y actualizaci/i,
    /\bUMA\b/,
    /c.digo fiscal/i,
    /ley de ingresos/i,
    /precios al consumidor/i,
    /recargos/i,
  ],
  cobranza: [
    /condusef/i,
    /redeco/i,
    /284\s*bis/i,
    /nom-?184/i,
    /cobranza/i,
    /despacho.*cobranza/i,
    /reclamaci/i,
    /buro.*entidades/i,
    /suplantaci/i,
    /sipres/i,
    /cartera vencida/i,
  ],
  fintech_banca: [
    /cnbv/i,
    /banxico/i,
    /pld/i,
    /lavado/i,
    /fintech/i,
    /\bbanca\b/i,
    /comisi.n nacional bancaria/i,
    /spei/i,
    /circular\b/i,
    /ifpe/i,
    /capitalizaci/i,
    /medios de disposici/i,
  ],
  laboral: [
    /stps/i,
    /salarios? m.nimos?/i,
    /conasami/i,
    /comisi.n nacional de los salarios/i,
    /imss/i,
    /infonavit/i,
    /laboral/i,
    /trabajo/i,
    /repse/i,
    /subcontrataci/i,
    /utilidades|ptu/i,
    /seguro social/i,
  ],
};

export function classifyChannel(text: string): Channel | null {
  const scores: Record<Channel, number> = { fiscal: 0, cobranza: 0, fintech_banca: 0, laboral: 0 };
  for (const ch of Object.keys(KEYWORDS) as Channel[]) {
    for (const re of KEYWORDS[ch]) {
      if (re.test(text)) scores[ch]++;
    }
  }
  let best: Channel | null = null;
  let max = 0;
  for (const ch of Object.keys(scores) as Channel[]) {
    if (scores[ch] > max) {
      max = scores[ch];
      best = ch;
    }
  }
  return max > 0 ? best : null;
}

export function classifyDofTitle(title: string, orgDos?: string): Channel | null {
  const channel = classifyChannel(title);
  if (channel === null) return null;
  if (channel === "fintech_banca") {
    const otherFintechBancaPatterns = [
      /cnbv/i, /banxico/i, /pld/i, /lavado/i, /fintech/i, /\bbanca\b/i,
      /comisi.n nacional bancaria/i, /spei/i, /ifpe/i, /capitalizaci/i, /medios de disposici/i,
    ];
    const hasCircular = /circular\b/i.test(title);
    const hasOther = otherFintechBancaPatterns.some((re) => re.test(title));
    if (hasCircular && !hasOther) {
      if (orgDos && (/BANCO DE MEXICO/i.test(orgDos) || /COMISION NACIONAL BANCARIA/i.test(orgDos))) {
        return channel;
      }
      return null;
    }
  }
  return channel;
}
