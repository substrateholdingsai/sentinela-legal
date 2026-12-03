import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
	SELF,
} from "cloudflare:test";
import { describe, it, expect, beforeAll, vi } from "vitest";
import worker from "../src/index";
import { generateId, hmacSha256Hex, sha256Hex } from "../src/lib/crypto";
import { classifyChannel, parseRssItems } from "../src/ingestors/keywords";
import { ingestDof } from "../src/ingestors/dof";
import { ingestCondusef } from "../src/ingestors/condusef";
import { ingestCnbv } from "../src/ingestors/cnbv";
import { ingestBanxico } from "../src/ingestors/banxico";
import { parseDofFeed } from "../src/ingestors/dof-feed";
import { issueJwt, verifyJwt, AuthNotConfiguredError } from "../src/lib/auth-sovereign";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

const adminEnv = { ...env, ADMIN_API_KEY: "test-admin-key" } as typeof env;

beforeAll(async () => {
	await env.DB.prepare(`CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL, api_key_hash TEXT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))`).run();
	await env.DB.prepare(`CREATE TABLE IF NOT EXISTS subscribers (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL DEFAULT 'default', name TEXT NOT NULL, email TEXT NOT NULL, channels TEXT NOT NULL, webhook_url TEXT, webhook_secret TEXT, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))`).run();
	await env.DB.prepare(`CREATE TABLE IF NOT EXISTS auth_users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, tenant_id TEXT NOT NULL DEFAULT 'default', created_at TEXT NOT NULL DEFAULT (datetime('now')))`).run();
	await env.DB.prepare(`CREATE TABLE IF NOT EXISTS auth_codes (id TEXT PRIMARY KEY, email TEXT NOT NULL, code TEXT NOT NULL, expires_at TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')))`).run();
	await env.DB.prepare(`CREATE TABLE IF NOT EXISTS auth_sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, refresh_token TEXT UNIQUE NOT NULL, expires_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')))`).run();
	await env.DB.prepare(`CREATE TABLE IF NOT EXISTS revoked_tokens (jti TEXT PRIMARY KEY, expires_at TEXT NOT NULL)`).run();
});

describe("Sentinela worker", () => {
	it("health endpoint responds", async () => {
		const request = new IncomingRequest("http://example.com/");
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
		const json: any = await response.json();
		expect(json.name).toBe("sentinela");
	});

	it("integration health", async () => {
		const response = await SELF.fetch("https://example.com/");
		expect(response.status).toBe(200);
	});

	it("serves the public DOF landing widget when Accept includes text/html or at /landing", async () => {
		const request = new IncomingRequest("http://example.com/", {
			headers: { Accept: "text/html,application/xhtml+xml" },
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("text/html");
		const html = await response.text();
		expect(html).toContain("pavel@arksystems.site");
		expect(html).toContain("dof-feed-list");
		expect(html).not.toContain("<canvas");
		expect(html).toContain("SENTINELA");
	});

	it("serves recent DOF feed items and caches the result briefly", async () => {
		const cacheKey = "public:dof:latest:v1";
		await env.KV.delete(cacheKey);
		const mockFetch = vi.fn(async () => new Response(`
			<rss><channel><item>
				<title><![CDATA[Acuerdo del DOF &amp; actualización]]></title>
				<link>https://dof.gob.mx/nota_detalle.php?codigo=123</link>
				<description><![CDATA[Publicación oficial reciente.]]></description>
				<pubDate>Tue, 27 Oct 2026 12:00:00 GMT</pubDate>
			</item></channel></rss>
		`, { status: 200 }));
		vi.stubGlobal("fetch", mockFetch);

		try {
			const first = await worker.fetch(new IncomingRequest("http://example.com/api/public/dof/latest"), env, createExecutionContext());
			expect(first.status).toBe(200);
			expect(first.headers.get("Cache-Control")).toContain("max-age=300");
			const payload = await first.json() as { items: Array<{ title: string }>; updatedAt: string };
			expect(payload.items[0].title).toBe("Acuerdo del DOF & actualización");
			expect(payload.items).toHaveLength(1);
			expect(payload.updatedAt).toBeTruthy();

			const second = await worker.fetch(new IncomingRequest("http://example.com/api/public/dof/latest"), env, createExecutionContext());
			expect(second.status).toBe(200);
			expect(mockFetch).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
			await env.KV.delete(cacheKey);
		}
	});

	it("returns an explicit error when the official DOF feed is unavailable", async () => {
		const cacheKey = "public:dof:latest:v1";
		await env.KV.delete(cacheKey);
		vi.stubGlobal("fetch", vi.fn(async () => new Response("Unavailable", { status: 503 })));

		try {
			const response = await worker.fetch(new IncomingRequest("http://example.com/api/public/dof/latest"), env, createExecutionContext());
			expect(response.status).toBe(502);
			expect(await response.json()).toMatchObject({ error: expect.any(String) });
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("rejects unauthorized access to /api/v1/run", async () => {
		const request = new IncomingRequest("http://example.com/api/v1/run", {
			method: "POST",
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, adminEnv, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(401);
		const json: any = await response.json();
		expect(json.error).toContain("Unauthorized");
	});

	it("rejects unauthorized access to /api/v1/subscribers", async () => {
		const request = new IncomingRequest("http://example.com/api/v1/subscribers", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: "Test", email: "test@example.com", channels: ["fiscal"] }),
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, adminEnv, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(401);
	});

	it("authorizes /api/v1/subscribers with Bearer token", async () => {
		const request = new IncomingRequest("http://example.com/api/v1/subscribers", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${adminEnv.ADMIN_API_KEY}`,
			},
			body: JSON.stringify({}),
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, adminEnv, ctx);
		await waitOnExecutionContext(ctx);
		// Body validation fails with 400, proving auth passed
		expect(response.status).toBe(400);
	});

	it("authorizes /api/v1/subscribers with x-api-key header", async () => {
		const request = new IncomingRequest("http://example.com/api/v1/subscribers", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-api-key": adminEnv.ADMIN_API_KEY as string,
			},
			body: JSON.stringify({}),
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, adminEnv, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(400);
	});
});

describe("Fail-closed authentication (S0.1)", () => {
	it("returns 503 when neither ADMIN_API_KEY nor ADMIN_KEY is configured", async () => {
		const noAdminEnv = { ...env, ADMIN_API_KEY: undefined, ADMIN_KEY: undefined } as typeof env;
		const request = new IncomingRequest("http://example.com/api/v1/events");
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, noAdminEnv, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(503);
	});

	it("returns 401 when admin key is configured but the presented key is wrong", async () => {
		const request = new IncomingRequest("http://example.com/api/v1/events", {
			headers: { "x-api-key": "wrong-key" },
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, adminEnv, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(401);
	});

	it("passes auth when the correct key is presented", async () => {
		const request = new IncomingRequest("http://example.com/api/v1/subscribers", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-api-key": adminEnv.ADMIN_API_KEY as string,
			},
			body: JSON.stringify({}),
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, adminEnv, ctx);
		await waitOnExecutionContext(ctx);
		// Body validation fails with 400, proving auth passed (not 401/503)
		expect(response.status).toBe(400);
	});

	it("does not sign or verify a JWT when JWT_SECRET is missing", async () => {
		const noSecretEnv = { ...env, JWT_SECRET: undefined } as unknown as Env;
		await expect(issueJwt(noSecretEnv, "usr_1", "a@b.co")).rejects.toBeInstanceOf(AuthNotConfiguredError);
		await expect(verifyJwt(noSecretEnv, "a.b.c")).rejects.toBeInstanceOf(AuthNotConfiguredError);
	});

	it("signs and verifies a JWT when JWT_SECRET is present", async () => {
		const secretEnv = { ...env, JWT_SECRET: "unit-test-secret-value" } as unknown as Env;
		const token = await issueJwt(secretEnv, "usr_1", "a@b.co");
		const payload = await verifyJwt(secretEnv, token);
		expect(payload).toMatchObject({ sub: "usr_1", email: "a@b.co" });
	});

	it("rejects a JWT signed with dev-jwt-secret when the real secret differs", async () => {
		const devEnv = { ...env, JWT_SECRET: "dev-jwt-secret" } as unknown as Env;
		const realEnv = { ...env, JWT_SECRET: "a-different-real-secret" } as unknown as Env;
		const token = await issueJwt(devEnv, "usr_1", "a@b.co");
		const payload = await verifyJwt(realEnv, token);
		expect(payload).toBeNull();
	});
});

describe("Unit tests: Crypto module", () => {
	it("generates IDs with expected prefix", () => {
		const id = generateId("reg");
		expect(id.startsWith("reg_")).toBe(true);
		expect(id.length).toBeGreaterThan(10);
	});

	it("computes deterministic SHA-256 hex digest", async () => {
		const hash = await sha256Hex("hello world");
		expect(hash).toBe("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9");
	});

	it("computes valid HMAC-SHA-256 signature", async () => {
		const sig = await hmacSha256Hex("secret-key", "test payload");
		expect(typeof sig).toBe("string");
		expect(sig.length).toBe(64);
	});
});

describe("Unit tests: Keywords and Classification", () => {
	it("classifies fiscal texts correctly", () => {
		expect(classifyChannel("Nueva resolucion miscelanea fiscal del SAT sobre CFDI")).toBe("fiscal");
	});

	it("classifies cobranza texts correctly", () => {
		expect(classifyChannel("Normativa CONDUSEF sobre despacho de cobranza y REDECO")).toBe("cobranza");
	});

	it("classifies fintech_banca texts correctly", () => {
		expect(classifyChannel("Disposicion de CNBV y BANXICO para prevencion de lavado de dinero PLD")).toBe("fintech_banca");
	});

	it("classifies laboral texts correctly", () => {
		expect(classifyChannel("Decreto STPS sobre aumento al salario minimo e IMSS")).toBe("laboral");
	});

	it("returns null for irrelevant text", () => {
		expect(classifyChannel("Receta de cocina para pastel de tres leches")).toBeNull();
	});

	it("parses RSS XML items filtering by keywords", () => {
		const xml = `
			<rss><channel>
				<item>
					<title><![CDATA[Reglas del SAT para devolucion de impuestos]]></title>
					<link>https://dof.gob.mx/nota_detalle.php?codigo=123</link>
					<description><![CDATA[Nuevos requisitos para facturacion electronica]]></description>
					<guid>dof-123</guid>
				</item>
				<item>
					<title>Aviso no relacionado sobre clima</title>
					<link>https://dof.gob.mx/nota_detalle.php?codigo=456</link>
					<description>Pronostico del tiempo</description>
				</item>
			</channel></rss>
		`;
		const items = parseRssItems(xml, "DOF");
		expect(items.length).toBe(1);
		expect(items[0].source_id).toBe("dof-123");
		expect(items[0].channel_hint).toBe("fiscal");
		expect(items[0].title).toBe("Reglas del SAT para devolucion de impuestos");
	});
});

describe("Unit tests: DOF Ingestor", () => {
	it("parses official recent DOF feed items and rejects off-domain links", () => {
		const items = parseDofFeed(`
			<rss><channel>
				<item>
					<title><![CDATA[Acuerdo &amp; lineamientos]]></title>
					<link>https://dof.gob.mx/nota_detalle.php?codigo=123</link>
					<description><![CDATA[<p>Texto oficial &amp; resumen</p>]]></description>
					<pubDate>Tue, 27 Oct 2026 12:00:00 GMT</pubDate>
				</item>
				<item>
					<title>Noticia externa</title>
					<link>https://example.com/noticia</link>
				</item>
			</channel></rss>
		`);

		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			title: "Acuerdo & lineamientos",
			url: "https://dof.gob.mx/nota_detalle.php?codigo=123",
			summary: "Texto oficial & resumen",
			publishedAt: "2026-10-27T12:00:00.000Z",
		});
	});

	it("handles mock fetch response and parses items", async () => {
		const mockXml = `
			<rss><channel>
				<item>
					<title>Acuerdo STPS en materia laboral</title>
					<link>https://dof.gob.mx/test</link>
					<description>Lineamientos laborales</description>
				</item>
			</channel></rss>
		`;
		const mockFetch = (async () => new Response(mockXml, { status: 200 })) as any;
		const res = await ingestDof(mockFetch);
		const items = res.items;
		expect(items.length).toBe(1);
		expect(items[0].channel_hint).toBe("laboral");
	});

	it("returns empty array on network failure", async () => {
		const mockFetch = (async () => { throw new Error("Network error"); }) as any;
		const res = await ingestDof(mockFetch);
		const items = res.items;
		expect(items).toEqual([]);
	});
});

describe("Unit tests: CONDUSEF Ingestor", () => {
	it("parses gob.mx CONDUSEF articles and identifies cobranza channel", async () => {
		const mockHtml = `
			<div>
				<article>
					<time datetime="2026-10-26 10:00:00">26 de octubre de 2026</time>
					<h2>Sanciones a despachos de cobranza en REDECO por llamadas fuera de horario</h2>
					<a class="small-link" href="/condusef/prensa/sanciones-despachos-cobranza-redeco-2026?idiom=es">Continuar leyendo</a>
				</article>
				<article>
					<time datetime="2026-10-25 09:00:00">25 de octubre de 2026</time>
					<h2>Alerta por suplantacion de SOFOM entidad financiera</h2>
					<a class="small-link" href="/condusef/prensa/alerta-suplantacion-sofom-2026?idiom=es">Continuar leyendo</a>
				</article>
			</div>
		`;
		const mockFetch = (async () => new Response(mockHtml, { status: 200 })) as any;
		const res = await ingestCondusef(mockFetch);
		const items = res.items;
		expect(items.length).toBe(2);
		expect(items[0].source).toBe("CONDUSEF");
		expect(items[0].source_id).toBe("condusef_sanciones-despachos-cobranza-redeco-2026");
		expect(items[0].source_url).toContain("https://www.gob.mx/condusef/prensa/sanciones-despachos-cobranza-redeco-2026");
		expect(items[0].channel_hint).toBe("cobranza");
	});

	it("returns empty array on network failure", async () => {
		const mockFetch = (async () => { throw new Error("Connection failed"); }) as any;
		const res = await ingestCondusef(mockFetch);
		const items = res.items;
		expect(items).toEqual([]);
	});
});

describe("Unit tests: CNBV Ingestor", () => {
	it("parses gob.mx CNBV articles and identifies fintech_banca channel", async () => {
		const mockHtml = `
			<div>
				<article>
					<time datetime="2026-10-19 11:00:00">19 de octubre de 2026</time>
					<h2>Indice de Capitalizacion de la banca multiple y disposiciones a Fintech IFPE</h2>
					<a class="small-link" href="/cnbv/prensa/indice-capitalizacion-banca-multiple-ifpe?idiom=es">Continuar leyendo</a>
				</article>
			</div>
		`;
		const mockFetch = (async () => new Response(mockHtml, { status: 200 })) as any;
		const res = await ingestCnbv(mockFetch);
		const items = res.items;
		expect(items.length).toBe(1);
		expect(items[0].source).toBe("CNBV");
		expect(items[0].source_id).toBe("cnbv_indice-capitalizacion-banca-multiple-ifpe");
		expect(items[0].source_url).toContain("https://www.gob.mx/cnbv/prensa/indice-capitalizacion-banca-multiple-ifpe");
		expect(items[0].channel_hint).toBe("fintech_banca");
	});

	it("returns empty array on network failure", async () => {
		const mockFetch = (async () => { throw new Error("Connection failed"); }) as any;
		const res = await ingestCnbv(mockFetch);
		const items = res.items;
		expect(items).toEqual([]);
	});
});

describe("Unit tests: BANXICO Ingestor", () => {
	it("parses Banxico circulars table and formats regulatory items", async () => {
		const mockHtml = `
			<table class="table table-striped">
				<tbody>
					<tr>
						<th>Numero</th>
						<th>Asunto</th>
					</tr>
					<tr>
						<td><a href="/marco-normativo/circular-14-2017/sistema-pagos-spei.html" title="SPEI">14/2017</a></td>
						<td>Modifica la Circular 14/2017 relativa a las reglas del sistema de pagos SPEI</td>
					</tr>
					<tr>
						<td><a href="/marco-normativo/circular-3-2012/operaciones-credito.html" title="Credito">3/2012</a></td>
						<td>Modifica la Circular 3/2012 operaciones instituciones de credito</td>
					</tr>
				</tbody>
			</table>
		`;
		const mockFetch = (async () => new Response(mockHtml, { status: 200 })) as any;
		const res = await ingestBanxico(mockFetch);
		const items = res.items;
		expect(items.length).toBe(2);
		expect(items[0].source).toBe("BANXICO");
		expect(items[0].source_id).toBe("banxico_circ_14_2017");
		expect(items[0].source_url).toBe("https://www.banxico.org.mx/marco-normativo/circular-14-2017/sistema-pagos-spei.html");
		expect(items[0].title).toContain("Circular 14/2017");
		expect(items[0].channel_hint).toBe("fintech_banca");
	});

	it("returns empty array on network failure", async () => {
		const mockFetch = (async () => { throw new Error("Connection failed"); }) as any;
		const res = await ingestBanxico(mockFetch);
		const items = res.items;
		expect(items).toEqual([]);
	});
});

describe("Auth preflight: JWT_SECRET checked before consuming state", () => {
	const noSecretEnv = { ...env, JWT_SECRET: undefined } as unknown as Env;
	const secretEnv = { ...env, JWT_SECRET: "preflight-test-secret" } as unknown as Env;

	async function post(path: string, body: unknown, e: Env): Promise<Response> {
		const request = new IncomingRequest(`http://example.com${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, e, ctx);
		await waitOnExecutionContext(ctx);
		return response;
	}

	it("/auth/verify returns 503 without JWT_SECRET and leaves the code unused", async () => {
		const email = "preflight-verify@sentinela.test";
		const code = "123456";
		const id = generateId("code");
		const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString();
		await env.DB.prepare("INSERT INTO auth_codes (id, email, code, expires_at) VALUES (?, ?, ?, ?)").bind(id, email, code, expires).run();

		const res = await post("/auth/verify", { email, code }, noSecretEnv);
		expect(res.status).toBe(503);

		const row = await env.DB.prepare("SELECT used FROM auth_codes WHERE id = ?").bind(id).first<{ used: number }>();
		expect(row?.used).toBe(0);
		const user = await env.DB.prepare("SELECT 1 FROM auth_users WHERE email = ?").bind(email).first();
		expect(user).toBeNull();

		// The same code still works once the secret is configured.
		const ok = await post("/auth/verify", { email, code }, secretEnv);
		expect(ok.status).toBe(200);
	});

	it("/auth/refresh returns 503 without JWT_SECRET and leaves the session unrevoked", async () => {
		const userId = generateId("usr");
		await env.DB.prepare("INSERT INTO auth_users (id, email) VALUES (?, ?)").bind(userId, "preflight-refresh@sentinela.test").run();
		const refreshToken = generateId("ref") + generateId("ref");
		const sessionId = generateId("ses");
		const expires = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
		await env.DB.prepare("INSERT INTO auth_sessions (id, user_id, refresh_token, expires_at) VALUES (?, ?, ?, ?)")
			.bind(sessionId, userId, await sha256Hex(refreshToken), expires).run();

		const res = await post("/auth/refresh", { refresh_token: refreshToken }, noSecretEnv);
		expect(res.status).toBe(503);

		const row = await env.DB.prepare("SELECT revoked FROM auth_sessions WHERE id = ?").bind(sessionId).first<{ revoked: number }>();
		expect(row?.revoked).toBe(0);
		const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id = ?").bind(userId).first<{ n: number }>();
		expect(count?.n).toBe(1);

		// The same refresh token still works once the secret is configured.
		const ok = await post("/auth/refresh", { refresh_token: refreshToken }, secretEnv);
		expect(ok.status).toBe(200);
	});
});

describe("Auth Soberano Passwordless Flow", () => {
	it("completes full auth lifecycle: request-code -> verify -> refresh -> logout", async () => {
		const email = "vigilante@sentinela.test";
		const secretEnv = { ...env, JWT_SECRET: "lifecycle-test-secret" } as unknown as Env;

		// 1. Request code
		const reqCode = new IncomingRequest("http://example.com/auth/request-code", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email }),
		});
		const ctx1 = createExecutionContext();
		const resCode = await worker.fetch(reqCode, secretEnv, ctx1);
		await waitOnExecutionContext(ctx1);
		expect(resCode.status).toBe(200);
		const jsonCode: any = await resCode.json();
		expect(jsonCode.ok).toBe(true);

		// Extract code from D1 test DB
		const codeRow = await env.DB.prepare(
			"SELECT code FROM auth_codes WHERE email = ? ORDER BY created_at DESC LIMIT 1"
		).bind(email).first<{ code: string }>();
		expect(codeRow?.code).toBeDefined();

		// 2. Verify invalid code -> 401
		const reqBad = new IncomingRequest("http://example.com/auth/verify", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email, code: "000000" }),
		});
		const ctxBad = createExecutionContext();
		const resBad = await worker.fetch(reqBad, secretEnv, ctxBad);
		await waitOnExecutionContext(ctxBad);
		expect(resBad.status).toBe(401);

		// 3. Verify valid code -> JWT + Refresh
		const reqVerify = new IncomingRequest("http://example.com/auth/verify", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email, code: codeRow!.code }),
		});
		const ctx2 = createExecutionContext();
		const resVerify = await worker.fetch(reqVerify, secretEnv, ctx2);
		await waitOnExecutionContext(ctx2);
		expect(resVerify.status).toBe(200);
		const jsonVerify: any = await resVerify.json();
		expect(jsonVerify.token).toBeDefined();
		expect(jsonVerify.refresh_token).toBeDefined();

		// 4. Refresh token rotation
		const reqRefresh = new IncomingRequest("http://example.com/auth/refresh", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ refresh_token: jsonVerify.refresh_token }),
		});
		const ctx3 = createExecutionContext();
		const resRefresh = await worker.fetch(reqRefresh, secretEnv, ctx3);
		await waitOnExecutionContext(ctx3);
		expect(resRefresh.status).toBe(200);
		const jsonRefresh: any = await resRefresh.json();
		expect(jsonRefresh.token).toBeDefined();
		expect(jsonRefresh.refresh_token).not.toBe(jsonVerify.refresh_token);

		// 5. Logout and revoke JWT
		const reqLogout = new IncomingRequest("http://example.com/auth/logout", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${jsonRefresh.token}`,
			},
		});
		const ctx4 = createExecutionContext();
		const resLogout = await worker.fetch(reqLogout, secretEnv, ctx4);
		await waitOnExecutionContext(ctx4);
		expect(resLogout.status).toBe(200);
		const jsonLogout: any = await resLogout.json();
		expect(jsonLogout.ok).toBe(true);
	});
});
