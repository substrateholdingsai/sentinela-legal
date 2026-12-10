import {
	env,
	createExecutionContext,
} from "cloudflare:test";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ingestDof } from "../src/ingestors/dof";
import { classifyChannel, classifyDofTitle } from "../src/ingestors/keywords";
import fixture from "./fixtures/sidof-notas-02-12-2026.raw.json";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

function mockFetchWith(status: number, body: any) {
	return vi.fn(async () => new Response(JSON.stringify(body), { status })) as any;
}

function mockFetchFixture(fix: any) {
	return vi.fn(async (url: string) => {
		if (url.includes("02-12-2026")) {
			return new Response(JSON.stringify(fix), { status: 200 });
		}
		return new Response(
			JSON.stringify({ messageCode: 200, response: "OK", NotasMatutinas: [], NotasVespertinas: [], NotasExtraordinarias: [] }),
			{ status: 200 },
		);
	}) as any;
}

const EXPECTED_RETAINED = ["5806324", "5806331", "5806347", "5806348", "5806355"].sort();

describe("Unit tests: DOF Ingestor SIDOF", () => {
	let originalDate: Date;

	beforeEach(() => {
		originalDate = global.Date;
		vi.setSystemTime(new Date("2026-12-03T01:00:00Z"));
	});

	afterEach(() => {
		global.Date = originalDate;
		vi.useRealTimers();
	});

	it("E3a: conjunto exacto de codNota retenidos con el fixture real", async () => {
		const res = await ingestDof(mockFetchFixture(fixture));
		const retained = res.items.map((i) => i.source_id.replace(/^dof_/, "")).sort();
		expect(retained).toEqual(EXPECTED_RETAINED);
	});

	it("E3a: lista de codNota retenidos con títulos (para revisión manual)", async () => {
		const res = await ingestDof(mockFetchFixture(fixture));
		const titlesByCod: Record<string, string> = {};
		for (const item of res.items) {
			titlesByCod[item.source_id.replace(/^dof_/, "")] = item.title;
		}
		for (const cod of EXPECTED_RETAINED) {
			expect(titlesByCod[cod]).toBeDefined();
		}
		// eslint-disable-next-line no-console
		console.log("Retained codNotas y títulos:");
		for (const cod of EXPECTED_RETAINED) {
			// eslint-disable-next-line no-console
			console.log(`  ${cod} | ${titlesByCod[cod]}`);
		}
	});

	it("E3b: rawCount=95, excludedCount=20, skippedNoTitle=14, keptCount=5", async () => {
		const res = await ingestDof(mockFetchFixture(fixture));
		expect(res.rawCount).toBe(95);
		expect(res.excludedCount).toBe(20);
		expect(res.skippedNoTitle).toBe(14);
		expect(res.keptCount).toBe(5);
	});

	it("E3b: source_url usa la fecha de cada nota (DD/MM/YYYY)", async () => {
		const res = await ingestDof(mockFetchFixture(fixture));
		const item324 = res.items.find((i) => i.source_id === "dof_5806324");
		expect(item324).toBeDefined();
		expect(item324!.source_url).toContain("fecha=02/12/2026");
	});

	it("E3b: publishedAt se deriva de n.fecha (no es null)", async () => {
		const res = await ingestDof(mockFetchFixture(fixture));
		const item324 = res.items.find((i) => i.source_id === "dof_5806324");
		expect(item324).toBeDefined();
		expect(item324!.publishedAt).toBe("2026-12-02T00:00:00.000Z");
	});

	it("E1: nota sin título cuenta en rawCount pero no se retiene (skippedNoTitle)", async () => {
		const res = await ingestDof(mockFetchFixture(fixture));
		expect(res.skippedNoTitle).toBe(14);
		for (const item of res.items) {
			expect(item.title.trim()).not.toBe("");
		}
	});

	it("E1: notas con CONVOCATORIAS en nombreCodOrgaUno se excluyen (excludedCount)", async () => {
		const res = await ingestDof(mockFetchFixture(fixture));
		expect(res.excludedCount).toBe(20);
		const convCodNotas = [
			"5806399", "5806397", "5806398", "5806402", "5806401", "5806400",
			"5806416", "5806415", "5806414", "5806412", "5806411", "5806410",
			"5806409", "5806408", "5806407", "5806406", "5806405", "5806404",
			"5806403", "5806413",
		];
		const retainedCodNotas = res.items.map((i) => i.source_id.replace(/^dof_/, ""));
		for (const cod of convCodNotas) {
			expect(retainedCodNotas).not.toContain(cod);
		}
	});

	it("E1 corregida: circular con orgDos BANCO DE MEXICO se retiene (5806355)", async () => {
		const res = await ingestDof(mockFetchFixture(fixture));
		const retainedCodNotas = res.items.map((i) => i.source_id.replace(/^dof_/, ""));
		expect(retainedCodNotas).toContain("5806355");
	});

	it("E1 corregida: circular con orgDos SECRETARIA ANTICORRUPCION se descarta (5806335)", async () => {
		const res = await ingestDof(mockFetchFixture(fixture));
		const retainedCodNotas = res.items.map((i) => i.source_id.replace(/^dof_/, ""));
		expect(retainedCodNotas).not.toContain("5806335");
	});

	it("E3c D6: hoy 500, ayer 200 → httpStatus 500 y error con 'HTTP 500'", async () => {
		const calls: string[] = [];
		const mockFetch = vi.fn(async (url: string) => {
			calls.push(url);
			if (url.includes("02-12-2026")) {
				return new Response("Server Error", { status: 500 });
			}
			return new Response(JSON.stringify({ messageCode: 200, response: "OK", NotasMatutinas: [], NotasVespertinas: [], NotasExtraordinarias: [] }), { status: 200 });
		}) as any;
		const res = await ingestDof(mockFetch);
		expect(res.httpStatus).toBe(500);
		expect(res.error).toContain("HTTP 500");
		expect(calls.length).toBe(2);
	});

	it("E3c D6: hoy 200, ayer 500 → httpStatus 500 y error con 'HTTP 500'", async () => {
		const calls: string[] = [];
		const mockFetch = vi.fn(async (url: string) => {
			calls.push(url);
			if (url.includes("01-12-2026")) {
				return new Response("Server Error", { status: 500 });
			}
			return new Response(JSON.stringify({ messageCode: 200, response: "OK", NotasMatutinas: [], NotasVespertinas: [], NotasExtraordinarias: [] }), { status: 200 });
		}) as any;
		const res = await ingestDof(mockFetch);
		expect(res.httpStatus).toBe(500);
		expect(res.error).toContain("HTTP 500");
		expect(calls.length).toBe(2);
	});

	it("E2: red caída en primera consulta → se conserva el primer error (no se sobrescribe)", async () => {
		const mockFetch = vi.fn(async (url: string) => {
			if (url.includes("02-12-2026")) {
				throw new Error("Network error hoy");
			}
			return new Response(JSON.stringify({ messageCode: 200, response: "OK", NotasMatutinas: [], NotasVespertinas: [], NotasExtraordinarias: [] }), { status: 200 });
		}) as any;
		const res = await ingestDof(mockFetch);
		expect(res.error).toContain("Network error hoy");
	});

	it("E2: JSON inválido en primera consulta → se conserva el primer error", async () => {
		const mockFetch = vi.fn(async (url: string) => {
			if (url.includes("02-12-2026")) {
				return new Response("no-es-json", { status: 200 });
			}
			return new Response(JSON.stringify({ messageCode: 200, response: "OK", NotasMatutinas: [], NotasVespertinas: [], NotasExtraordinarias: [] }), { status: 200 });
		}) as any;
		const res = await ingestDof(mockFetch);
		expect(res.error).toContain("JSON invalido");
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

	it("SIDOF no solicita application/json en las consultas de hoy y ayer", async () => {
		const requests: Array<{ url: string; init?: RequestInit }> = [];
		const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
			requests.push({ url, init });
			return new Response(JSON.stringify({ messageCode: 200, response: "OK", NotasMatutinas: [], NotasVespertinas: [], NotasExtraordinarias: [] }), { status: 200 });
		}) as any;
		await ingestDof(mockFetch);

		expect(requests.map((request) => request.url)).toEqual([
			"https://sidof.segob.gob.mx/dof/sidof/notas/02-12-2026",
			"https://sidof.segob.gob.mx/dof/sidof/notas/01-12-2026",
		]);
		for (const request of requests) {
			const headers = request.init?.headers as Record<string, string> | undefined;
			expect(headers?.["Accept"]).toBeUndefined();
			expect(Object.values(headers ?? {})).not.toContain("application/json");
		}
	});

	it("vi.setSystemTime en 2026-12-10T18:00:00Z → fetch con .../notas/10-12-2026 y .../notas/09-12-2026 (sin fixture del 02-12)", async () => {
		vi.setSystemTime(new Date("2026-12-10T18:00:00Z"));
		const urls: string[] = [];
		const mockFetch = vi.fn(async (url: string) => {
			urls.push(url);
			return new Response(JSON.stringify({ messageCode: 200, response: "OK", NotasMatutinas: [], NotasVespertinas: [], NotasExtraordinarias: [] }), { status: 200 });
		}) as any;
		await ingestDof(mockFetch);
		expect(urls).toEqual([
			"https://sidof.segob.gob.mx/dof/sidof/notas/10-12-2026",
			"https://sidof.segob.gob.mx/dof/sidof/notas/09-12-2026",
		]);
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
		const res = await ingestDof(mockFetchFixture(syntheticFixture));
		const item = res.items.find((i) => i.source_id === "dof_9999999");
		expect(item).toBeDefined();
		expect(item!.source_url).toContain("fecha=01/12/2026");
		expect(item!.publishedAt).toBe("2026-12-01T00:00:00.000Z");
	});

	it("E3d SINTÉTICO: no es una publicación real — Unidad de Medida y Actualización → canal fiscal", () => {
		const title = "Unidad de Medida y Actualización (UMA) para el ejercicio fiscal 2027.";
		expect(classifyDofTitle(title)).toBe("fiscal");
	});

	it("E3d SINTÉTICO: no es una publicación real — Seguro Social → canal laboral", () => {
		const title = "Reforma a la Ley del Seguro Social en materia de cuidado infantil.";
		expect(classifyDofTitle(title)).toBe("laboral");
	});

	it("E3d SINTÉTICO: no es una publicación real — Circular con orgDos BANCO DE MEXICO → retenida", () => {
		const title = "Circular 99/2026 sobre pagos con tarjetas";
		expect(classifyDofTitle(title, "BANCO DE MEXICO")).toBe("fintech_banca");
	});

	it("E3d SINTÉTICO: no es una publicación real — Circular con orgDos SECRETARIA ANTICORRUPCION → descartada", () => {
		const title = "Circular 99/2026 sobre pagos con tarjetas";
		expect(classifyDofTitle(title, "SECRETARIA ANTICORRUPCION Y BUEN GOBIERNO")).toBeNull();
	});

	it("E3e: ingestDof no toca env.AI", async () => {
		let aiTouched = false;
		const throwingAI = new Proxy({}, {
			get() {
				aiTouched = true;
				throw new Error("env.AI no debe usarse en ingestDof");
			},
		});
		const originalAI = env.AI;
		env.AI = throwingAI as any;
		try {
			const res = await ingestDof(mockFetchFixture(fixture));
			expect(aiTouched).toBe(false);
			expect(res.items.length).toBeGreaterThan(0);
		} finally {
			env.AI = originalAI;
		}
	});
});

describe("titulos del catalogo fiscal", () => {
	it("salarios minimos 2026 (DOF 09/12/2025, codNota 5775534) → laboral", () => {
		const title =
			"Resolución del H. Consejo de Representantes de la Comisión Nacional de los Salarios Mínimos que fija los salarios mínimos generales y profesionales que habrán de regir a partir del 1 de enero de 2026.";
		expect(classifyDofTitle(title)).toBe("laboral");
	});

	it("salarios minimos 2027 → laboral", () => {
		const title =
			"Resolución del H. Consejo de Representantes de la Comisión Nacional de los Salarios Mínimos que fija los salarios mínimos generales y profesionales que habrán de regir a partir del 1 de enero de 2027.";
		expect(classifyDofTitle(title)).toBe("laboral");
	});

	it("UMA 2027 → fiscal (guardia)", () => {
		expect(classifyDofTitle("Valor de la Unidad de Medida y Actualización para 2027.")).toBe("fiscal");
	});

	it("RMF 2027 → fiscal (guardia)", () => {
		expect(classifyDofTitle("Resolución Miscelánea Fiscal para 2027 y sus anexos 1, 1-A, 8 y 19.")).toBe("fiscal");
	});

	it("INPC → fiscal (guardia)", () => {
		expect(classifyDofTitle("Índice Nacional de Precios al Consumidor.")).toBe("fiscal");
	});

	it("tabulador de salarios SEMAR → null (guardia del plural)", () => {
		expect(
			classifyDofTitle(
				"Acuerdo por el que se da a conocer el tabulador de salarios de los servidores públicos de la Secretaría de Marina.",
			),
		).toBeNull();
	});

	it("TIIE interbancarias → null (fuera de fintech_banca)", () => {
		expect(classifyDofTitle("Tasas de interés interbancarias de equilibrio.")).toBeNull();
	});

	it("TIIE de fondeo bancario → null (fuera de fintech_banca)", () => {
		expect(
			classifyDofTitle("Tasa de interés interbancaria de equilibrio de fondeo a un día hábil bancario."),
		).toBeNull();
	});

	it("banca múltiple → fintech_banca", () => {
		expect(
			classifyDofTitle("Disposiciones de carácter general aplicables a las instituciones de banca múltiple."),
		).toBe("fintech_banca");
	});

	it("SINTÉTICO: CNBV por nombre completo → fintech_banca", () => {
		expect(
			classifyDofTitle(
				"Resolución que modifica las disposiciones de carácter general aplicables a las instituciones de crédito, emitida por la Comisión Nacional Bancaria y de Valores.",
			),
		).toBe("fintech_banca");
	});
});
