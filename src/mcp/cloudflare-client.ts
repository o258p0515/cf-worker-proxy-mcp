import type { RtdbAccount } from "../types";
import { normalizeHostname, redactCloudflareSecrets } from "./cloudflare-guardrails";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";

export interface CloudflareZone {
  id: string;
  name: string;
  status?: string;
  account?: { id?: string; name?: string };
}

export interface CloudflareAuth {
  mode: "api_token" | "global_key";
  headers: Record<string, string>;
  configuredAccountId?: string;
  configuredDomain?: string;
}

export class CloudflareClient {
  private readonly auth: CloudflareAuth;
  private cachedAccountId?: string;
  private cachedZones?: CloudflareZone[];

  constructor(auth: CloudflareAuth) {
    this.auth = auth;
    this.cachedAccountId = auth.configuredAccountId;
  }

  get authMode(): "api_token" | "global_key" {
    return this.auth.mode;
  }

  get configuredDomain(): string | undefined {
    return this.auth.configuredDomain;
  }

  static fromAccount(account: RtdbAccount, allAccounts?: Record<string, RtdbAccount>): CloudflareClient {
    const candidates: Array<Record<string, string>> = [];
    if (account.localmcpgo_secrets) candidates.push(account.localmcpgo_secrets);
    if (allAccounts) {
      for (const acc of Object.values(allAccounts)) {
        if (acc?.enabled && acc.localmcpgo_secrets && acc.localmcpgo_secrets !== account.localmcpgo_secrets) {
          candidates.push(acc.localmcpgo_secrets);
        }
      }
    }

    for (const sec of candidates) {
      const token = String(sec.CF_API_TOKEN || "").trim();
      const email = String(sec.CF_API_EMAIL || "").trim();
      const apiKey = String(sec.CF_API_KEY || "").trim();
      const accountId = String(sec.CF_ACCOUNT_ID || "").trim() || undefined;
      const domain = String(sec.CF_DOMAIN || "").trim() || undefined;

      if (token) {
        return new CloudflareClient({
          mode: "api_token",
          headers: { Authorization: `Bearer ${token}` },
          configuredAccountId: accountId,
          configuredDomain: domain,
        });
      }
      if (email && apiKey) {
        return new CloudflareClient({
          mode: "global_key",
          headers: { "X-Auth-Email": email, "X-Auth-Key": apiKey },
          configuredAccountId: accountId,
          configuredDomain: domain,
        });
      }
    }

    throw new Error(
      "Cloudflare credentials are not configured in RTDB localmcpgo_secrets. Configure either CF_API_TOKEN or CF_API_EMAIL + CF_API_KEY via localmcp_configure_secrets."
    );
  }

  async request<T = any>(
    path: string,
    init: {
      method?: string;
      body?: unknown;
      formData?: FormData;
      headers?: Record<string, string>;
      timeoutMs?: number;
    } = {}
  ): Promise<{ result: T; result_info?: Record<string, unknown> }> {
    const method = (init.method || "GET").toUpperCase();
    const url = path.startsWith("http") ? path : CF_API_BASE + (path.startsWith("/") ? path : "/" + path);
    const headers = new Headers(this.auth.headers);
    if (init.headers) {
      for (const [k, v] of Object.entries(init.headers)) {
        headers.set(k, v);
      }
    }

    let body: BodyInit | undefined;
    if (init.formData) {
      body = init.formData;
      headers.delete("Content-Type");
    } else if (init.body !== undefined) {
      if (typeof init.body === "string") {
        body = init.body;
        if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
      } else {
        body = JSON.stringify(init.body);
        headers.set("Content-Type", "application/json");
      }
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(init.timeoutMs ?? 20_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Cloudflare API ${method} ${path} network error: ${redactCloudflareSecrets(msg)}`);
    }

    const raw = await response.text();
    let parsed: any = null;
    try {
      parsed = raw ? JSON.parse(raw) : {};
    } catch {
      parsed = null;
    }

    if (!response.ok || (parsed && parsed.success === false)) {
      const errors = Array.isArray(parsed?.errors)
        ? parsed.errors
            .map((e: any) => (e?.code ? `[${e.code}] ` : "") + String(e?.message || "Unknown error"))
            .join("; ")
        : raw.trim().slice(0, 400) || `HTTP ${response.status}`;
      throw new Error(
        `Cloudflare API ${method} ${path} failed (HTTP ${response.status}): ${redactCloudflareSecrets(errors)}`
      );
    }

    return {
      result: (parsed && "result" in parsed ? parsed.result : parsed) as T,
      ...(parsed?.result_info ? { result_info: parsed.result_info } : {}),
    };
  }

  async listZones(params: { name?: string; status?: string; perPage?: number } = {}): Promise<CloudflareZone[]> {
    const qs = new URLSearchParams();
    if (params.name) qs.set("name", normalizeHostname(params.name));
    if (params.status) qs.set("status", params.status.trim());
    qs.set("per_page", String(Math.min(50, Math.max(1, params.perPage || 50))));
    const { result } = await this.request<CloudflareZone[]>(`/zones?${qs.toString()}`);
    const zones = Array.isArray(result) ? result : [];
    if (!params.name && !params.status) {
      this.cachedZones = zones;
    }
    return zones;
  }

  async resolveAccountId(explicitAccountId?: unknown): Promise<string> {
    if (typeof explicitAccountId === "string" && explicitAccountId.trim()) {
      return explicitAccountId.trim();
    }
    if (this.cachedAccountId) return this.cachedAccountId;

    const { result } = await this.request<Array<{ id: string; name?: string }>>("/accounts?per_page=50");
    const accounts = Array.isArray(result) ? result : [];
    if (accounts.length === 1 && accounts[0]?.id) {
      this.cachedAccountId = accounts[0].id;
      return this.cachedAccountId;
    }
    if (accounts.length > 1) {
      if (this.auth.configuredDomain) {
        const zones = await this.listZones({ name: this.auth.configuredDomain });
        const zoneAccountId = zones[0]?.account?.id;
        if (zoneAccountId) {
          this.cachedAccountId = zoneAccountId;
          return zoneAccountId;
        }
      }
      throw new Error(
        `Multiple Cloudflare accounts found (${accounts.map((a) => `${a.name || "unnamed"}:${a.id}`).join(", ")}). Specify account_id explicitly or configure CF_ACCOUNT_ID in RTDB.`
      );
    }
    throw new Error("Could not resolve Cloudflare account_id. Specify account_id explicitly or verify API permissions.");
  }

  async resolveZone(options: {
    zoneId?: unknown;
    zoneName?: unknown;
    hostname?: string;
  } = {}): Promise<CloudflareZone> {
    const explicitId = typeof options.zoneId === "string" ? options.zoneId.trim() : "";
    if (explicitId) {
      const { result } = await this.request<CloudflareZone>(`/zones/${encodeURIComponent(explicitId)}`);
      if (!result?.id) throw new Error(`Cloudflare zone '${explicitId}' was not found.`);
      return result;
    }

    const zones = this.cachedZones || (await this.listZones());
    const explicitName = typeof options.zoneName === "string" && options.zoneName.trim()
      ? normalizeHostname(options.zoneName)
      : "";
    if (explicitName) {
      const found = zones.find((z) => normalizeHostname(z.name) === explicitName);
      if (!found) {
        throw new Error(
          `Cloudflare zone '${explicitName}' was not found. Available zones: ${zones.map((z) => z.name).join(", ") || "none"}.`
        );
      }
      return found;
    }

    if (options.hostname) {
      const host = normalizeHostname(options.hostname);
      const matches = zones
        .filter((z) => {
          const zn = normalizeHostname(z.name);
          return host === zn || host.endsWith("." + zn);
        })
        .sort((a, b) => b.name.length - a.name.length);
      if (matches[0]) return matches[0];
    }

    if (this.auth.configuredDomain) {
      const cfg = normalizeHostname(this.auth.configuredDomain);
      const found = zones.find((z) => normalizeHostname(z.name) === cfg || cfg.endsWith("." + normalizeHostname(z.name)));
      if (found) return found;
    }

    if (zones.length === 1 && zones[0]) {
      return zones[0];
    }

    throw new Error(
      `Could not resolve Cloudflare zone. Specify zone_id or zone_name. Available zones: ${zones.map((z) => z.name).join(", ") || "none"}.`
    );
  }
}
