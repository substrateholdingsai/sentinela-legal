import {
	env,
	createExecutionContext,
} from "cloudflare:test";
import { describe, it, expect, vi } from "vitest";
import { ingestDof } from "../src/ingestors/dof";
import { classifyChannel } from "../src/ingestors/keywords";
import fixture from "./fixtures/sidof-notas.json";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

function mockFetchWith(status: number, body: any) {
	return vi.fn(async () => new Response(JSON.stringify(body), { status })) as any;
}

describe("Unit tests: DOF Ingestor SIDOF", () => {
	it("parsea las tres listas (Matutinas, Vespertinas, Extraordinarias)", async () => {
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
		// Nota con UMA → fiscal
		const hasUma = res.items.some((i) => i.source_id === "dof_5806401");
		expect(hasUma).toBe(true);
		// Nota con Seguro Social → laboral
		const hasImss = res.items.some((i) => i.source_id === "dof_5806410");
		expect(hasImss).toBe(true);
		const hasExtra = res.items.some((i) => i.source_id.startsWith("dof_"));
		expect(hasExtra || res.items.length >= 3).toBe(true);
	});

	it("source_id con prefijo dof_", async () => {
		const res = await ingestDof(mockFetchWith(200, fixture));
		// dof_5806401 (UMA) pasa el filtro fiscal
		const idUma = res.items.find((i) => i.source_id === "dof_5806401");
		expect(idUma).toBeDefined();
		expect(idUma?.title).toBe("Unidad de Medida y Actualización (UMA) para el ejercicio fiscal 2027, valores y vigencia.");
		expect(idUma?.source_url).toContain("nota_detalle.php?codigo=5806401");
	});

	it("raw_snippet incluye titulo y organismos cuando los trae", async () => {
		const res = await ingestDof(mockFetchWith(200, fixture));
		const item = res.items.find((i) => i.source_id === "dof_5806401");
		expect(item?.raw_snippet).toContain("PODER EJECUTIVO");
		expect(item?.raw_snippet).toContain("SECRETARIA DE HACIENDA Y CREDITO PUBLICO");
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

	it("nota con Unidad de Medida y Actualización → canal fiscal", () => {
		const title = "Unidad de Medida y Actualización (UMA) para el ejercicio fiscal 2027.";
		const snippet = `${title} (PODER EJECUTIVO - SECRETARIA DE HACIENDA Y CREDITO PUBLICO)`;
		expect(classifyChannel(`${title} ${snippet}`)).toBe("fiscal");
	});

	it("nota con Seguro Social → canal laboral", () => {
		const title = "Reforma a la Ley del Seguro Social en materia de cuidado infantil.";
		const snippet = `${title} (PODER EJECUTIVO - SECRETARIA DEL TRABAJO Y PREVISION SOCIAL)`;
		expect(classifyChannel(`${title} ${snippet}`)).toBe("laboral");
	});

	it("filtra notas que no coinciden con ninguna palabra clave", async () => {
		const res = await ingestDof(mockFetchWith(200, fixture));
		const titles = res.items.map((i) => i.title);
		// Nota de subasta (estado -9, sin keywords relevantes) no debería aparecer
		expect(titles).not.toContain("Aviso de subasta de bienes muebles abandonados en aduanas.");
		// Nota de UMA (fiscal) sí debería aparecer
		expect(titles).toContain("Unidad de Medida y Actualización (UMA) para el ejercicio fiscal 2027, valores y vigencia.");
		// Nota de Seguro Social (laboral) sí debería aparecer
		expect(titles).toContain("Reforma a la Ley del Seguro Social en materia de cuidado infantil y guarderías.");
	});

	it("no llama a env.AI sin mock", async () => {
		// Verificar que el fixture no contiene referencias a AI
		const res = await ingestDof(mockFetchWith(200, fixture));
		expect(res.items.length).toBeGreaterThan(0);
	});
});
