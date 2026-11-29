import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  assertDomainAllowed,
  assertWorkerAllowed,
  redactCloudflareSecrets,
  validateDnsRecordType,
  validateHostname,
  validateTunnelService,
} from "../src/mcp/cloudflare-guardrails";
import { CloudflareClient } from "../src/mcp/cloudflare-client";
import { CLOUDFLARE_TOOLS, runCloudflareTool } from "../src/mcp/cloudflare-tools";
import type { Env, RtdbAccount } from "../src/types";

const baseEnv = {
  MCP_TOKEN: "test-mcp-token-1234567890",
  PUBLIC_ORIGIN: "https://github-mcp-proxy.o258p0515.dpdns.org",
  LOCALMCP_HUB_ORIGIN: "https://hub.o258p0515.dpdns.org",
  OAUTH_KV: {} as any,
  CACHE_KV: { get: vi.fn(), put: vi.fn(), delete: vi.fn() } as any,
  SSE_SESSIONS: {} as any,
} as Env;

const tokenAccount: RtdbAccount = {
  username: "o258p0515",
  token: "ghp_test_token",
  description: "personal",
  orgs: [],
  enabled: true,
  readonly: false,
  localmcpgo_secrets: {
    CF_API_TOKEN: "cf_secret_token_xyz",
    CF_DOMAIN: "o258p0515.dpdns.org",
  },
};

const globalKeyAccount: RtdbAccount = {
  ...tokenAccount,
  localmcpgo_secrets: {
    CF_API_EMAIL: "user@example.com",
    CF_API_KEY: "global_api_key_abc",
    CF_DOMAIN: "o258p0515.dpdns.org",
  },
};

function jsonResp(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("Cloudflare MCP guardrails", () => {
  it("blocks protected core domains and apex zone", () => {
    expect(() => assertDomainAllowed("github-mcp-proxy.o258p0515.dpdns.org", baseEnv, "o258p0515.dpdns.org")).toThrow(/protected core domain/i);
    expect(() => assertDomainAllowed("hub.o258p0515.dpdns.org", baseEnv, "o258p0515.dpdns.org")).toThrow(/protected core domain/i);
    expect(() => assertDomainAllowed("o258p0515.dpdns.org", baseEnv, "o258p0515.dpdns.org")).toThrow(/protected core domain/i);
    expect(() => assertDomainAllowed("@", baseEnv, "o258p0515.dpdns.org")).toThrow(/apex domain/i);
    expect(assertDomainAllowed("demo.o258p0515.dpdns.org", baseEnv, "o258p0515.dpdns.org")).toBe("demo.o258p0515.dpdns.org");
  });

  it("blocks protected core Workers", () => {
    expect(() => assertWorkerAllowed("github-mcp-proxy")).toThrow(/protected core Worker/i);
    expect(() => assertWorkerAllowed("localmcp-hub")).toThrow(/protected core Worker/i);
    expect(() => assertWorkerAllowed("cf-worker-gitea-mcp")).toThrow(/protected core Worker/i);
    expect(assertWorkerAllowed("demo-e2e-worker")).toBe("demo-e2e-worker");
  });

  it("validates hostnames, DNS types, tunnel services, and redacts secrets", () => {
    expect(validateHostname("App.Example.COM.")).toBe("app.example.com");
    expect(() => validateHostname("*.example.com", false)).toThrow(/Wildcard/i);
    expect(validateHostname("*.example.com", true)).toBe("*.example.com");
    expect(validateDnsRecordType("cname")).toBe("CNAME");
    expect(() => validateDnsRecordType("INVALID")).toThrow(/Unsupported DNS/i);
    expect(validateTunnelService("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(validateTunnelService("http_status:404")).toBe("http_status:404");
    expect(() => validateTunnelService("ftp://bad")).toThrow(/Invalid tunnel service/i);
    const redacted = redactCloudflareSecrets("Bearer secretToken12345 X-Auth-Key=mykey123 eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def");
    expect(redacted).not.toContain("secretToken12345");
    expect(redacted).not.toContain("mykey123");
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
  });
});

describe("Cloudflare MCP tools", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("registers all 15 Cloudflare tools", () => {
    expect(CLOUDFLARE_TOOLS.size).toBe(15);
  });

  it("supports both CF_API_TOKEN and CF_API_EMAIL + CF_API_KEY auth modes", () => {
    expect(CloudflareClient.fromAccount(tokenAccount).authMode).toBe("api_token");
    expect(CloudflareClient.fromAccount(globalKeyAccount).authMode).toBe("global_key");
  });

  it("lists zones and upserts/deletes DNS records while blocking protected domains", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      if (url.includes("/zones?") && method === "GET") {
        return jsonResp({ success: true, result: [{ id: "zone-1", name: "o258p0515.dpdns.org", status: "active", account: { id: "acc-1", name: "main" } }] });
      }
      if (url.includes("/zones/zone-1/dns_records?") && method === "GET") {
        return jsonResp({ success: true, result: [] });
      }
      if (url.endsWith("/zones/zone-1/dns_records") && method === "POST") {
        const body = JSON.parse(String(init?.body || "{}"));
        return jsonResp({ success: true, result: { id: "rec-1", ...body } });
      }
      if (url.endsWith("/zones/zone-1/dns_records/rec-1") && method === "GET") {
        return jsonResp({ success: true, result: { id: "rec-1", type: "TXT", name: "test-e2e.o258p0515.dpdns.org", content: "hello" } });
      }
      if (url.endsWith("/zones/zone-1/dns_records/rec-1") && method === "DELETE") {
        return jsonResp({ success: true, result: { id: "rec-1" } });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    globalThis.fetch = fetchMock as any;

    const zones = await runCloudflareTool("cf_zone_list", {}, baseEnv, "personal", tokenAccount);
    expect(zones.count).toBe(1);

    const upserted = await runCloudflareTool(
      "cf_dns_upsert",
      { type: "TXT", name: "test-e2e.o258p0515.dpdns.org", content: "hello" },
      baseEnv,
      "personal",
      tokenAccount
    );
    expect(upserted.action).toBe("created");

    await expect(
      runCloudflareTool("cf_dns_upsert", { type: "CNAME", name: "hub.o258p0515.dpdns.org", content: "evil.com" }, baseEnv, "personal", tokenAccount)
    ).rejects.toThrow(/protected core domain/i);

    const deleted = await runCloudflareTool("cf_dns_delete", { record_id: "rec-1" }, baseEnv, "personal", tokenAccount);
    expect(deleted.deleted).toBe(true);
  });

  it("manages Cloudflare Tunnels (upsert, expose, sync token, unexpose, delete)", async () => {
    let ingressState: any[] = [{ service: "http_status:404" }];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      if (url.includes("/accounts?per_page=50")) {
        return jsonResp({ success: true, result: [{ id: "acc-1", name: "main" }] });
      }
      if (url.includes("/zones?")) {
        return jsonResp({ success: true, result: [{ id: "zone-1", name: "o258p0515.dpdns.org", status: "active" }] });
      }
      if (url.includes("/cfd_tunnel?is_deleted=false&name=e2e-tun") && method === "GET") {
        return jsonResp({ success: true, result: [] });
      }
      if (url.endsWith("/cfd_tunnel") && method === "POST") {
        return jsonResp({ success: true, result: { id: "tun-1", name: "e2e-tun", status: "inactive", remote_config: true } });
      }
      if (url.endsWith("/cfd_tunnel/tun-1") && method === "GET") {
        return jsonResp({ success: true, result: { id: "tun-1", name: "e2e-tun", status: "inactive", remote_config: true } });
      }
      if (url.endsWith("/cfd_tunnel/tun-1/configurations") && method === "GET") {
        return jsonResp({ success: true, result: { version: 1, config: { ingress: ingressState } } });
      }
      if (url.endsWith("/cfd_tunnel/tun-1/configurations") && method === "PUT") {
        const body = JSON.parse(String(init?.body || "{}"));
        ingressState = body.config.ingress;
        return jsonResp({ success: true, result: { version: 2, config: { ingress: ingressState } } });
      }
      if (url.endsWith("/cfd_tunnel/tun-1/token") && method === "GET") {
        return jsonResp({ success: true, result: "eyJ_mock_tunnel_token_value" });
      }
      if (url.includes("/dns_records?") && method === "GET") {
        return jsonResp({
          success: true,
          result: ingressState.some((r) => r.hostname === "app.o258p0515.dpdns.org")
            ? [{ id: "dns-1", type: "CNAME", name: "app.o258p0515.dpdns.org", content: "tun-1.cfargotunnel.com" }]
            : [],
        });
      }
      if (url.endsWith("/dns_records") && method === "POST") {
        return jsonResp({ success: true, result: { id: "dns-1", type: "CNAME", name: "app.o258p0515.dpdns.org", content: "tun-1.cfargotunnel.com" } });
      }
      if (url.endsWith("/dns_records/dns-1") && method === "PUT") {
        return jsonResp({ success: true, result: { id: "dns-1", type: "CNAME", name: "app.o258p0515.dpdns.org", content: "tun-1.cfargotunnel.com" } });
      }
      if (url.endsWith("/dns_records/dns-1") && method === "DELETE") {
        return jsonResp({ success: true, result: { id: "dns-1" } });
      }
      if (url.endsWith("/cfd_tunnel/tun-1/connections") && method === "DELETE") {
        return jsonResp({ success: true, result: null });
      }
      if (url.endsWith("/cfd_tunnel/tun-1") && method === "DELETE") {
        return jsonResp({ success: true, result: { id: "tun-1" } });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    globalThis.fetch = fetchMock as any;

    const created = await runCloudflareTool(
      "cf_tunnel_upsert",
      { name: "e2e-tun", ingress: [{ hostname: "app.o258p0515.dpdns.org", service: "http://127.0.0.1:8080" }] },
      baseEnv,
      "personal",
      tokenAccount
    );
    expect(created.action).toBe("created");
    expect((created.ingress as any[]).at(-1)).toEqual({ service: "http_status:404" });

    const syncedHidden = await runCloudflareTool("cf_tunnel_sync_token", { tunnel_id: "tun-1" }, baseEnv, "personal", tokenAccount);
    expect(syncedHidden.token_returned).toBe(false);
    expect(syncedHidden.token).toBeUndefined();

    const syncedVisible = await runCloudflareTool("cf_tunnel_sync_token", { tunnel_id: "tun-1", return_token: true }, baseEnv, "personal", tokenAccount);
    expect(syncedVisible.token_returned).toBe(true);
    expect(syncedVisible.token).toBe("eyJ_mock_tunnel_token_value");

    const exposed = await runCloudflareTool(
      "cf_expose_host",
      { tunnel_id: "tun-1", hostname: "app.o258p0515.dpdns.org", service: "http://127.0.0.1:9000" },
      baseEnv,
      "personal",
      tokenAccount
    );
    expect(exposed.url).toBe("https://app.o258p0515.dpdns.org");

    const unexposed = await runCloudflareTool(
      "cf_unexpose_host",
      { tunnel_id: "tun-1", hostname: "app.o258p0515.dpdns.org" },
      baseEnv,
      "personal",
      tokenAccount
    );
    expect(unexposed.ingress_removed).toBe(1);

    const deleted = await runCloudflareTool("cf_tunnel_delete", { tunnel_id: "tun-1" }, baseEnv, "personal", tokenAccount);
    expect(deleted.deleted).toBe(true);
  });

  it("deploys and deletes Workers via FormData while blocking protected core Workers", async () => {
    let capturedFormData: FormData | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      if (url.includes("/accounts?per_page=50")) return jsonResp({ success: true, result: [{ id: "acc-1" }] });
      if (url.includes("/zones?")) return jsonResp({ success: true, result: [{ id: "zone-1", name: "o258p0515.dpdns.org" }] });
      if (url.endsWith("/workers/scripts/e2e-demo") && method === "PUT") {
        capturedFormData = init?.body as FormData;
        return jsonResp({ success: true, result: { id: "e2e-demo", etag: "etag-1" } });
      }
      if (url.endsWith("/workers/scripts/e2e-demo/subdomain") && method === "POST") {
        return jsonResp({ success: true, result: { enabled: true } });
      }
      if (url.endsWith("/workers/subdomain") && method === "GET") {
        return jsonResp({ success: true, result: { subdomain: "my-sub" } });
      }
      if (url.endsWith("/workers/domains") && method === "PUT") {
        return jsonResp({ success: true, result: { id: "dom-1", hostname: "e2e-demo.o258p0515.dpdns.org" } });
      }
      if (url.endsWith("/workers/scripts/e2e-demo") && method === "DELETE") {
        return jsonResp({ success: true, result: null });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    globalThis.fetch = fetchMock as any;

    await expect(
      runCloudflareTool("cf_worker_deploy", { script_name: "github-mcp-proxy", script_code: "export default {}" }, baseEnv, "personal", tokenAccount)
    ).rejects.toThrow(/protected core Worker/i);

    const deployed = await runCloudflareTool(
      "cf_worker_deploy",
      {
        script_name: "e2e-demo",
        script_code: "export default { fetch() { return new Response('ok'); } };",
        vars: { MODE: "e2e" },
        enable_workers_dev: true,
        custom_domain: "e2e-demo.o258p0515.dpdns.org",
      },
      baseEnv,
      "personal",
      tokenAccount
    );
    expect(deployed.deployed).toBe(true);
    expect(deployed.workers_dev_url).toBe("https://e2e-demo.my-sub.workers.dev");
    expect((deployed.custom_domain as any).url).toBe("https://e2e-demo.o258p0515.dpdns.org");
    expect(capturedFormData).toBeInstanceOf(FormData);

    const deleted = await runCloudflareTool("cf_worker_delete", { script_name: "e2e-demo" }, baseEnv, "personal", tokenAccount);
    expect(deleted.deleted).toBe(true);
  });
});
