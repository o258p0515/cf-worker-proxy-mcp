import type { Env, RtdbAccount } from "../types";
import { CloudflareClient } from "./cloudflare-client";
import { assertDomainAllowed, normalizeHostname, validateDnsRecordType, validateHostname } from "./cloudflare-guardrails";
import { runCloudflareTunnelTool } from "./cloudflare-tunnels";
import { runCloudflareWorkerTool } from "./cloudflare-workers";

export const CLOUDFLARE_READ_TOOLS = new Set([
  "cf_zone_list", "cf_dns_list", "cf_tunnel_list", "cf_tunnel_get", "cf_worker_list",
]);

export const CLOUDFLARE_MUTATING_TOOLS = new Set([
  "cf_dns_upsert", "cf_dns_delete", "cf_tunnel_upsert", "cf_tunnel_sync_token",
  "cf_tunnel_delete", "cf_expose_host", "cf_unexpose_host",
  "cf_worker_deploy", "cf_worker_domain_attach", "cf_worker_delete",
]);

export const CLOUDFLARE_TOOLS = new Set([...CLOUDFLARE_READ_TOOLS, ...CLOUDFLARE_MUTATING_TOOLS]);

const TUNNEL_TOOLS = new Set([
  "cf_tunnel_list", "cf_tunnel_get", "cf_tunnel_upsert", "cf_tunnel_sync_token",
  "cf_tunnel_delete", "cf_expose_host", "cf_unexpose_host",
]);

const WORKER_TOOLS = new Set([
  "cf_worker_list", "cf_worker_deploy", "cf_worker_domain_attach", "cf_worker_delete",
]);

function summarizeDnsRecord(r: any) {
  return {
    id: r.id, type: r.type, name: r.name, content: r.content, proxied: Boolean(r.proxied), ttl: r.ttl,
    ...(r.priority !== undefined ? { priority: r.priority } : {}),
    ...(r.comment ? { comment: r.comment } : {}),
    modified_on: r.modified_on || null,
  };
}

export async function runCloudflareTool(
  name: string,
  args: Record<string, unknown>,
  env: Env,
  alias: string,
  account: RtdbAccount,
  allAccounts?: Record<string, RtdbAccount>
): Promise<Record<string, unknown>> {
  const client = CloudflareClient.fromAccount(account, allAccounts);
  if (TUNNEL_TOOLS.has(name)) return runCloudflareTunnelTool(name, args, client, env, alias, account, allAccounts);
  if (WORKER_TOOLS.has(name)) return runCloudflareWorkerTool(name, args, client, env);

  if (name === "cf_zone_list") {
    const zones = await client.listZones({
      name: typeof args.name === "string" ? args.name : undefined,
      status: typeof args.status === "string" ? args.status : undefined,
      perPage: typeof args.per_page === "number" ? args.per_page : undefined,
    });
    return {
      auth_mode: client.authMode,
      count: zones.length,
      zones: zones.map((z) => ({ id: z.id, name: z.name, status: z.status || "unknown", account_id: z.account?.id || null, account_name: z.account?.name || null })),
    };
  }

  if (name === "cf_dns_list") {
    const zone = await client.resolveZone({ zoneId: args.zone_id, zoneName: args.zone_name, hostname: typeof args.name === "string" ? args.name : undefined });
    const qs = new URLSearchParams();
    if (typeof args.name === "string" && args.name.trim()) qs.set("name", normalizeHostname(args.name));
    if (typeof args.type === "string" && args.type.trim()) qs.set("type", validateDnsRecordType(args.type));
    if (typeof args.content === "string" && args.content.trim()) qs.set("content", args.content.trim());
    qs.set("per_page", String(Math.min(100, Math.max(1, Number(args.per_page) || 100))));
    const { result } = await client.request<any[]>(`/zones/${encodeURIComponent(zone.id)}/dns_records?${qs.toString()}`);
    const records = (Array.isArray(result) ? result : []).map(summarizeDnsRecord);
    return { zone_id: zone.id, zone_name: zone.name, count: records.length, records };
  }

  if (name === "cf_dns_upsert") {
    const type = validateDnsRecordType(args.type);
    const hostname = validateHostname(args.name, true);
    const content = typeof args.content === "string" ? args.content.trim() : "";
    if (!content) throw new Error("DNS record content must be a non-empty string.");
    const zone = await client.resolveZone({ zoneId: args.zone_id, zoneName: args.zone_name, hostname });
    assertDomainAllowed(hostname, env, zone.name, "upsert DNS record for");

    const payload: Record<string, unknown> = {
      type, name: hostname, content,
      ttl: typeof args.ttl === "number" && args.ttl >= 1 ? Math.floor(args.ttl) : 1,
      ...(typeof args.proxied === "boolean" ? { proxied: args.proxied } : {}),
      ...(typeof args.priority === "number" ? { priority: args.priority } : {}),
      ...(typeof args.comment === "string" ? { comment: args.comment.slice(0, 100) } : {}),
    };

    let targetId = typeof args.record_id === "string" ? args.record_id.trim() : "";
    if (!targetId) {
      const { result: existing } = await client.request<any[]>(
        `/zones/${encodeURIComponent(zone.id)}/dns_records?type=${encodeURIComponent(type)}&name=${encodeURIComponent(hostname)}`
      );
      const found = (Array.isArray(existing) ? existing : []).find((r) => r.type === type && normalizeHostname(r.name) === hostname);
      if (found?.id) targetId = found.id;
    }

    if (targetId) {
      const { result: updated } = await client.request<any>(`/zones/${encodeURIComponent(zone.id)}/dns_records/${encodeURIComponent(targetId)}`, { method: "PUT", body: payload });
      return { zone_id: zone.id, zone_name: zone.name, action: "updated", record: summarizeDnsRecord(updated) };
    }
    const { result: created } = await client.request<any>(`/zones/${encodeURIComponent(zone.id)}/dns_records`, { method: "POST", body: payload });
    return { zone_id: zone.id, zone_name: zone.name, action: "created", record: summarizeDnsRecord(created) };
  }

  if (name === "cf_dns_delete") {
    const zone = await client.resolveZone({ zoneId: args.zone_id, zoneName: args.zone_name, hostname: typeof args.name === "string" ? args.name : undefined });
    let record: any = null;
    const recordId = typeof args.record_id === "string" ? args.record_id.trim() : "";
    if (recordId) {
      record = (await client.request<any>(`/zones/${encodeURIComponent(zone.id)}/dns_records/${encodeURIComponent(recordId)}`)).result;
    } else {
      const hostname = validateHostname(args.name, true);
      const type = args.type ? validateDnsRecordType(args.type) : undefined;
      const qs = new URLSearchParams({ name: hostname });
      if (type) qs.set("type", type);
      const { result } = await client.request<any[]>(`/zones/${encodeURIComponent(zone.id)}/dns_records?${qs.toString()}`);
      const matches = (Array.isArray(result) ? result : []).filter((r) => normalizeHostname(r.name) === hostname && (!type || r.type === type));
      if (matches.length === 0) throw new Error(`DNS record '${hostname}'${type ? ` (${type})` : ""} was not found in zone '${zone.name}'.`);
      if (matches.length > 1) throw new Error(`Multiple DNS records matched '${hostname}'. Specify type or record_id explicitly.`);
      record = matches[0];
    }
    if (!record?.id) throw new Error("Target DNS record could not be resolved for deletion.");
    assertDomainAllowed(String(record.name || ""), env, zone.name, "delete DNS record for");
    await client.request(`/zones/${encodeURIComponent(zone.id)}/dns_records/${encodeURIComponent(record.id)}`, { method: "DELETE" });
    return { zone_id: zone.id, zone_name: zone.name, deleted: true, record_id: record.id, name: record.name, type: record.type };
  }

  throw new Error(`Unsupported Cloudflare tool: ${name}`);
}
