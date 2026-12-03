import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
} from "cloudflare:test";
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import worker from "../src/index";
import { ingestDof } from "../src/ingestors/dof";
import { runPipeline, allocateQuota, AI_CACHE_TTL } from "../src/pipeline";
import { getEventBySourceId } from "../src/lib/db";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

const adminEnv = { ...env, ADMIN_API_KEY: "test-admin-key" } as typeof env;

beforeAll(async () => {
	await env.DB.prepare(`CREATE TABLE IF NOT EXISTS regulatory_events (id TEXT PRIMARY KEY, source TEXT NOT NULL, source_url TEXT NOT NULL, source_id TEXT UNIQUE NOT NULL, channel TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, severity TEXT NOT NULL, effective_date TEXT, laws_affected TEXT, raw_snippet TEXT, action_required TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`).run();
});

afterEach(async () => {
	vi.unstubAllGlobals();
	await env.KV.delete("pipeline:last_run");
	// clear seen keys
	const keys = await env.KV.list({ prefix: "seen:" });
	for (const k of keys.keys) await env.KV.delete(k.name);
	await env.DB.prepare("DELETE FROM regulatory_events").run();
});

describe("S1.6 pipeline observability — ingestores", () => {
	it("fetch 500 → error y httpStatus 500 con el cuerpo recortado", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response("Service Unavailable", { status: 500 })));
		try {
			const res = await ingestDof();
			expect(res.error).toBeTruthy();
			expect(res.httpStatus).toBe(500);
			expect(res.items).toEqual([]);
			expect(res.rawCount).toBe(0);
			expect(res.keptCount).toBe(0);
			expect(res.error).toContain("500");
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("red caída → error y httpStatus nulo", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => {
			throw new Error("Network error");
		}));
		try {
			const res = await ingestDof();
			expect(res.error).toBeTruthy();
			expect(res.httpStatus).toBeNull();
			expect(res.items).toEqual([]);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("S1.6 pipeline observability — deduplicación y cuota", () => {
	it("allocateQuota aplica cuota y reparte sobrante sin dejar sin lugar a otra fuente", () => {
		const r1 = allocateQuota({ DOF: 30, SAT: 0, CONDUSEF: 0, CNBV: 0, BANXICO: 0 }, 25, 8);
		expect(r1.DOF).toBe(25);
		expect(r1.SAT).toBe(0);
		expect(r1.CONDUSEF).toBe(0);
		expect(r1.CNBV).toBe(0);
		expect(r1.BANXICO).toBe(0);

		const r2 = allocateQuota({ DOF: 20, SAT: 20, CONDUSEF: 0, CNBV: 0, BANXICO: 0 }, 25, 8);
		expect(r2.DOF + r2.SAT).toBe(25);
		expect(r2.DOF).toBeGreaterThanOrEqual(8);
		expect(r2.SAT).toBeGreaterThanOrEqual(8);
		expect(r2.CONDUSEF).toBe(0);
		expect(r2.CNBV).toBe(0);
		expect(r2.BANXICO).toBe(0);

		const r3 = allocateQuota({ DOF: 10, SAT: 10, CONDUSEF: 10, CNBV: 10, BANXICO: 10 }, 25, 8);
		expect(r3.DOF + r3.SAT + r3.CONDUSEF + r3.CNBV + r3.BANXICO).toBe(25);
		expect(r3.DOF).toBeGreaterThanOrEqual(1);
		expect(r3.SAT).toBeGreaterThanOrEqual(1);
		expect(r3.CONDUSEF).toBeGreaterThanOrEqual(1);
		expect(r3.CNBV).toBeGreaterThanOrEqual(1);
		expect(r3.BANXICO).toBeGreaterThanOrEqual(1);
		for (const s of Object.keys(r3) as (keyof typeof r3)[]) {
			expect(r3[s]).toBeLessThanOrEqual(8);
		}
	});
	it("getEventBySourceId considera (source, source_id) — scoping por fuente", async () => {
		await env.DB.prepare(`INSERT INTO regulatory_events (id, source, source_url, source_id, channel, title, summary, severity, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`)
			.bind("e1", "DOF", "https://dof.gob.mx/x", "id-1", "fiscal", "t", "s", "MEDIUM").run();
		await env.DB.prepare(`INSERT INTO regulatory_events (id, source, source_url, source_id, channel, title, summary, severity, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`)
			.bind("e2", "CNBV", "https://www.gob.mx/cnbv/y", "id-2", "fintech_banca", "t2", "s2", "MEDIUM").run();

		const a = await getEventBySourceId(env.DB, "DOF", "id-1");
		const b = await getEventBySourceId(env.DB, "CNBV", "id-2");
		const cross = await getEventBySourceId(env.DB, "DOF", "id-2");
		expect(a?.id).toBe("e1");
		expect(b?.id).toBe("e2");
		expect(cross).toBeNull();
		expect(a?.source).toBe("DOF");
		expect(b?.source).toBe("CNBV");
	});

	it("inanición: una fuente con 30 ítems ya vistos no deja fuera a otra", async () => {
		for (let i = 0; i < 30; i++) {
			await env.KV.put(`seen:DOF:dof_seen-item-${i}`, "1", { expirationTtl: AI_CACHE_TTL });
		}

		const originalAI = env.AI;
		env.AI = { run: vi.fn(async () => ({ response: JSON.stringify({ channel: "fiscal", severity: "MEDIUM", summary: "s", effective_date: null, laws_affected: [], action_required: "revisar" }) }) ) } as any;

		vi.stubGlobal("fetch", vi.fn(async (url: any) => {
			const u = String(url);
			if (u.includes("sidof.segob.gob.mx/dof/sidof/notas")) {
				const notas = Array.from({ length: 30 }, (_, i) => ({
					codNota: `seen-item-${i}`,
					titulo: `Nuevo impuesto sobre la renta ${i}`,
					fecha: "02-12-2026",
					nombreCodOrgaUno: "PODER EJECUTIVO",
					codOrgaDos: "SECRETARIA DE HACIENDA Y CREDITO PUBLICO",
				}));
				return new Response(JSON.stringify({ messageCode: 200, response: "OK", NotasMatutinas: notas, NotasVespertinas: [], NotasExtraordinarias: [] }), { status: 200 });
			}
			if (u.includes("sat.gob.mx")) {
				const links = Array.from({ length: 5 }, (_, i) =>
					`<a href="/tramite/${i}" >Tramite SAT ${i} con descripcion larga suficiente</a>`,
				).join("");
				return new Response(`<html>${links}</html>`, { status: 200 });
			}
			return new Response("", { status: 404 });
		}));
		try {
			const result = await runPipeline(env as any);
			const raw = await env.KV.get("pipeline:last_run");
			expect(raw).toBeTruthy();
			const summary = JSON.parse(raw!);
			expect(summary.sources.DOF.skipped).toBe(40);
			expect(summary.truncatedCount).toBe(20);
			expect(summary.sources.SAT.processed).toBeGreaterThan(0);
			expect(result.processed).toBeGreaterThan(0);
		} finally {
			vi.unstubAllGlobals();
			env.AI = originalAI;
		}
	}, 30000);
});

describe("S1.6 pipeline observability — endpoint de estado", () => {
	it("GET /api/v1/pipeline/status → 401 sin llave", async () => {
		const res = await worker.fetch(new IncomingRequest("http://example.com/api/v1/pipeline/status"), adminEnv, createExecutionContext());
		expect(res.status).toBe(401);
	});

	it("GET /api/v1/pipeline/status → 200 con llave (o 404 si no hay corrida)", async () => {
		await env.KV.put("pipeline:last_run", JSON.stringify({ sources: {}, totalProcessed: 0, totalSkipped: 0, totalFailed: 0, totalDispatchFailures: 0, runAt: new Date().toISOString() }));
		const res = await worker.fetch(new IncomingRequest("http://example.com/api/v1/pipeline/status", {
			headers: { "x-api-key": "test-admin-key" },
		}), adminEnv, createExecutionContext());
		expect(res.status).toBe(200);
		const json = await res.json();
		expect(json.totalProcessed).toBe(0);
	});
});
