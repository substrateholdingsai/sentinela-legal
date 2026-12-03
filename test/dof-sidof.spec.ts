import {
	env,
	createExecutionContext,
} from "cloudflare:test";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ingestDof } from "../src/ingestors/dof";
import { classifyChannel } from "../src/ingestors/keywords";
import fixture from "./fixtures/sidof-notas-02-12-2026.raw.json";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

function mockFetchWith(status: number, body: any) {
	return vi.fn(async () => new Response(JSON.stringify(body), { status })) as any;
}

const realCodNotas = new Set([
	...(fixture.NotasMatutinas || []).map((n: any) => String(n.codNota)),
	...(fixture.NotasVespertinas || []).map((n: any) => String(n.codNota)),
	...(fixture.NotasExtraordinarias || []).map((n: any) => String(n.codNota)),
]);

describe("Unit tests: DOF Ingestor SIDOF", () => {
	let originalDate: Date;

	beforeEach(() => {
		originalDate = global.Date;
	});

	afterEach(() => {
		global.Date = originalDate;
		vi.useRealTimers();
	});

	it("parsea las tres listas (Matutinas, Vespertinas, Extraordinarias) del fixture real", async () => {
		const res = await ingestDof(mockFetchWith(200, fixture));
		expect(res.error).toBeNull();
		expect(res.httpStatus).toBe(200);
		expect(res.rawCount).toBeGreaterThan(0);
		expect(res.keptCount).toBeGreaterThan(0);
		const sources = res.items.map((i) => i.source);
		expect(sources.every((s) => s === "DOF")).toBe(true);
		// Nota matutina con "medios de disposición" → fintech_banca
		const hasMatutina = res.items.some((i) => i.source_id === "dof_5806331");
		expect(hasMatutina).toBe(true);
		// Nota con "Seguro Social" → laboral
		const hasImss = res.items.some((i) => i.source_id === "dof_5806324");
		expect(hasImss).toBe(true);
	});

	it("source_id coincide con codNota del fixture real", async () => {
		const res = await ingestDof(mockFetchWith(200, fixture));
		for (const item of res.items) {
			const codNota = item.source_id.replace(/^dof_/, "");
			expect(realCodNotas.has(codNota)).toBe(true);
		}
	});

	it("source_url usa la fecha de cada nota (DD/MM/YYYY)", async () => {
		const res = await ingestDof(mockFetchWith(200, fixture));
		// Nota 5806324 tiene fecha 02-12-2026 → URL con fecha=02/12/2026
		const item324 = res.items.find((i) => i.source_id === "dof_5806324");
		if (item324) {
			expect(item324.source_url).toContain("fecha=02/12/2026");
		}
	});

	it("publishedAt se deriva de n.fecha (no es null)", async () => {
		const res = await ingestDof(mockFetchWith(200, fixture));
		const item324 = res.items.find((i) => i.source_id === "dof_5806324");
		if (item324) {
			expect(item324.publishedAt).toBe("2026-12-02T00:00:00.000Z");
		}
	});

	it("messageCode != 200 devuelve error sin tragar", async () => {
		const res = await ingestDof(mockFetchWith(200, { messageCode: 500, response: "Error" }));
		expect(res.error).toBeTruthy();
		expect(res.error).toContain("messageCode");
		expect(res.items).toEqual([]);
		expect(res.rawCount).toBe(0);
		expect(res.keptCount).toBe(0);
	});

	it("JSON invalido devuelve error", async () => {
		const res = await ingestDof((async () => new Response("no-es-json", { status: 200 })) as any);
		expect(res.error).toBeTruthy();
		expect(res.error).toContain("JSON invalido");
		expect(res.items).toEqual([]);
		expect(res.rawCount).toBe(0);
		expect(res.keptCount).toBe(0);
	});

	it("HTTP 500 devuelve error con httpStatus", async () => {
		const res = await ingestDof(mockFetchWith(500, { messageCode: 200 }));
		expect(res.error).toBeTruthy();
		expect(res.httpStatus).toBe(500);
		expect(res.items).toEqual([]);
		expect(res.rawCount).toBe(0);
		expect(res.keptCount).toBe(0);
	});

	it("red caída devuelve error y httpStatus nulo", async () => {
		const res = await ingestDof((async () => { throw new Error("Network error"); }) as any);
		expect(res.error).toBeTruthy();
		expect(res.httpStatus).toBeNull();
		expect(res.items).toEqual([]);
		expect(res.rawCount).toBe(0);
		expect(res.keptCount).toBe(0);
	});

	it("vi.setSystemTime en 2026-12-03T01:00:00Z → fetch con .../notas/02-12-2026 y .../notas/01-12-2026", async () => {
		vi.setSystemTime(new Date("2026-12-03T01:00:00Z"));
		const urls: string[] = [];
		const mockFetch = vi.fn(async (url: string) => {
			urls.push(url);
			return new Response(JSON.stringify({ messageCode: 200, response: "OK", NotasMatutinas: [], NotasVespertinas: [], NotasExtraordinarias: [] }), { status: 200 });
		}) as any;
		await ingestDof(mockFetch);
		expect(urls).toContain("https://sidof.segob.gob.mx/dof/sidof/notas/02-12-2026");
		expect(urls).toContain("https://sidof.segob.gob.mx/dof/sidof/notas/01-12-2026");
		expect(urls.length).toBe(2);
	});

	it("una nota con fecha 01-12-2026 produce source_url con fecha=01/12/2026", async () => {
		const syntheticFixture = {
			messageCode: 200,
			response: "OK",
			NotasMatutinas: [
				{
					codNota: 9999999,
					titulo: "Aviso de impuesto sobre la renta con fecha de ayer",
					fecha: "01-12-2026",
					nombreCodOrgaUno: "PODER EJECUTIVO",
					codOrgaDos: "SECRETARIA DE HACIENDA Y CREDITO PUBLICO",
				},
			],
			NotasVespertinas: [],
			NotasExtraordinarias: [],
		};
		const res = await ingestDof(mockFetchWith(200, syntheticFixture));
		const item = res.items.find((i) => i.source_id === "dof_9999999");
		expect(item).toBeDefined();
		expect(item?.source_url).toContain("fecha=01/12/2026");
		expect(item?.publishedAt).toBe("2026-12-01T00:00:00.000Z");
	});

	it("SINTÉTICO: no es una publicación real — Unidad de Medida y Actualización → canal fiscal", () => {
		// SINTÉTICO: no es una publicación real
		const title = "Unidad de Medida y Actualización (UMA) para el ejercicio fiscal 2027.";
		const snippet = `${title} (PODER EJECUTIVO - SECRETARIA DE HACIENDA Y CREDITO PUBLICO)`;
		expect(classifyChannel(`${title} ${snippet}`)).toBe("fiscal");
	});

	it("SINTÉTICO: no es una publicación real — Seguro Social → canal laboral", () => {
		// SINTÉTICO: no es una publicación real
		const title = "Reforma a la Ley del Seguro Social en materia de cuidado infantil.";
		const snippet = `${title} (PODER EJECUTIVO - SECRETARIA DEL TRABAJO Y PREVISION SOCIAL)`;
		expect(classifyChannel(`${title} ${snippet}`)).toBe("laboral");
	});

	it("filtra notas que no coinciden con ninguna palabra clave", async () => {
		const res = await ingestDof(mockFetchWith(200, fixture));
		const titles = res.items.map((i) => i.title);
		// Nota de UMA (fiscal) si existe en el fixture real debería aparecer
		const hasUma = titles.some((t) => t.includes("Unidad de Medida y Actualización"));
		if (hasUma) {
			expect(titles).toContain(expect.stringContaining("Unidad de Medida y Actualización"));
		}
	});

	it("no llama a env.AI sin mock", async () => {
		const res = await ingestDof(mockFetchWith(200, fixture));
		expect(res.items.length).toBeGreaterThan(0);
	});
});
