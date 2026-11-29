import type { Env } from "../types";
import type { CloudflareClient } from "./cloudflare-client";
import { assertDomainAllowed, assertWorkerAllowed, validateHostname } from "./cloudflare-guardrails";

async function attachWorkerCustomDomain(
  client: CloudflareClient,
  accountId: string,
  scriptName: string,
  hostname: string,
  env: Env,
  options: { zoneId?: unknown; zoneName?: unknown; environment?: string } = {}
) {
  const validHost = validateHostname(hostname, false);
  const zone = await client.resolveZone({ zoneId: options.zoneId, zoneName: options.zoneName, hostname: validHost });
  assertDomainAllowed(validHost, env, zone.name, "attach custom domain to Worker");

  const { result } = await client.request<any>(
    `/accounts/${encodeURIComponent(accountId)}/workers/domains`,
    {
      method: "PUT",
      body: { environment: options.environment || "production", hostname: validHost, service: scriptName, zone_id: zone.id },
    }
  );
  return {
    id: result?.id || null,
    hostname: validHost,
    url: `https://${validHost}`,
    service: scriptName,
    zone_id: zone.id,
    zone_name: zone.name,
    environment: options.environment || "production",
  };
}

export async function runCloudflareWorkerTool(
  name: string,
  args: Record<string, unknown>,
  client: CloudflareClient,
  env: Env
): Promise<Record<string, unknown>> {
  const accountId = await client.resolveAccountId(args.account_id);

  if (name === "cf_worker_list") {
    const { result } = await client.request<any[]>(`/accounts/${encodeURIComponent(accountId)}/workers/scripts`);
    const scripts = (Array.isArray(result) ? result : []).map((s: any) => ({
      id: s.id,
      created_on: s.created_on || null,
      modified_on: s.modified_on || null,
      compatibility_date: s.compatibility_date || null,
      usage_model: s.usage_model || null,
    }));
    let customDomains: any[] | undefined;
    if (args.include_domains === true) {
      const domRes = await client.request<any[]>(`/accounts/${encodeURIComponent(accountId)}/workers/domains`);
      customDomains = (Array.isArray(domRes.result) ? domRes.result : []).map((d: any) => ({
        id: d.id, hostname: d.hostname, service: d.service, zone_id: d.zone_id, zone_name: d.zone_name, environment: d.environment,
      }));
    }
    return { account_id: accountId, count: scripts.length, workers: scripts, ...(customDomains ? { custom_domains: customDomains } : {}) };
  }

  if (name === "cf_worker_deploy") {
    const scriptName = assertWorkerAllowed(String(args.script_name || ""), "deploy");
    const scriptCode = typeof args.script_code === "string" ? args.script_code : "";
    if (!scriptCode.trim()) throw new Error("script_code must be a non-empty ES Module JavaScript string.");
    const mainModule =
      typeof args.main_module === "string" && /^[A-Za-z0-9._-]+\.(?:mjs|js)$/.test(args.main_module.trim())
        ? args.main_module.trim()
        : "index.mjs";

    const bindings: Array<{ type: string; name: string; text?: string }> = [];
    if (args.vars && typeof args.vars === "object" && !Array.isArray(args.vars)) {
      for (const [k, v] of Object.entries(args.vars as Record<string, unknown>)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Invalid Worker var binding name '${k}'.`);
        bindings.push({ type: "plain_text", name: k, text: String(v ?? "") });
      }
    }

    const metadata: Record<string, unknown> = {
      main_module: mainModule,
      compatibility_date:
        typeof args.compatibility_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.compatibility_date.trim())
          ? args.compatibility_date.trim()
          : "2026-01-01",
      ...(Array.isArray(args.compatibility_flags) && args.compatibility_flags.length
        ? { compatibility_flags: args.compatibility_flags.map(String) }
        : {}),
      ...(bindings.length ? { bindings } : {}),
    };

    const formData = new FormData();
    formData.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }), "metadata.json");
    formData.append(mainModule, new Blob([scriptCode], { type: "application/javascript+module" }), mainModule);

    if (args.extra_modules && typeof args.extra_modules === "object" && !Array.isArray(args.extra_modules)) {
      for (const [modName, modCode] of Object.entries(args.extra_modules as Record<string, unknown>)) {
        if (!/^[A-Za-z0-9._/-]+\.(?:mjs|js)$/.test(modName) || modName.includes("..")) {
          throw new Error(`Invalid extra module filename '${modName}'.`);
        }
        formData.append(modName, new Blob([String(modCode ?? "")], { type: "application/javascript+module" }), modName);
      }
    }

    const { result: deployed } = await client.request<any>(
      `/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(scriptName)}`,
      { method: "PUT", formData }
    );

    let workersDevUrl: string | null = null;
    if (args.enable_workers_dev === true) {
      await client.request(
        `/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(scriptName)}/subdomain`,
        { method: "POST", body: { enabled: true } }
      );
      try {
        const sub = await client.request<{ subdomain?: string }>(`/accounts/${encodeURIComponent(accountId)}/workers/subdomain`);
        if (sub.result?.subdomain) workersDevUrl = `https://${scriptName}.${sub.result.subdomain}.workers.dev`;
      } catch { /* best-effort */ }
    }

    let customDomainResult: Record<string, unknown> | null = null;
    if (typeof args.custom_domain === "string" && args.custom_domain.trim()) {
      customDomainResult = await attachWorkerCustomDomain(client, accountId, scriptName, args.custom_domain, env, {
        zoneId: args.zone_id, zoneName: args.zone_name, environment: typeof args.environment === "string" ? args.environment : undefined,
      });
    }

    return {
      account_id: accountId,
      script_name: scriptName,
      deployed: true,
      id: deployed?.id || scriptName,
      etag: deployed?.etag || null,
      compatibility_date: metadata.compatibility_date,
      vars_count: bindings.length,
      ...(workersDevUrl ? { workers_dev_url: workersDevUrl } : {}),
      ...(customDomainResult ? { custom_domain: customDomainResult } : {}),
    };
  }

  if (name === "cf_worker_domain_attach") {
    const scriptName = assertWorkerAllowed(String(args.script_name || ""), "attach domain to");
    const attached = await attachWorkerCustomDomain(client, accountId, scriptName, typeof args.hostname === "string" ? args.hostname : "", env, {
      zoneId: args.zone_id, zoneName: args.zone_name, environment: typeof args.environment === "string" ? args.environment : undefined,
    });
    return { account_id: accountId, attached: true, ...attached };
  }

  if (name === "cf_worker_delete") {
    const scriptName = assertWorkerAllowed(String(args.script_name || ""), "delete");
    const qs = args.force === true ? "?force=true" : "";
    await client.request(`/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(scriptName)}${qs}`, { method: "DELETE" });
    return { account_id: accountId, script_name: scriptName, deleted: true };
  }

  throw new Error(`Unsupported Cloudflare Worker tool: ${name}`);
}
