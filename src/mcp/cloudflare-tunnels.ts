import type { Env, RtdbAccount } from "../types";
import { setLocalMcpSecrets } from "../rtdb/account-store";
import { runGitHubSecretTool } from "./github-secrets";
import { syncAzureVariableGroupSecret } from "./azure-devops";
import type { CloudflareClient } from "./cloudflare-client";
import {
  assertDomainAllowed,
  normalizeHostname,
  validateHostname,
  validateSecretName,
  validateTunnelName,
  validateTunnelService,
} from "./cloudflare-guardrails";

export interface TunnelIngressRule {
  hostname?: string;
  path?: string;
  service: string;
  originRequest?: Record<string, unknown>;
}

interface CloudflareTunnelRecord {
  id: string;
  name: string;
  status?: string;
  created_at?: string;
  deleted_at?: string | null;
  remote_config?: boolean;
  connections?: Array<Record<string, unknown>>;
}

function randomBase64Secret(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let binary = "";
  for (let i = 0; i < buf.length; i++) binary += String.fromCharCode(buf[i]!);
  return btoa(binary);
}

function summarizeTunnel(t: CloudflareTunnelRecord) {
  return {
    id: t.id,
    name: t.name,
    status: t.status || "unknown",
    remote_config: t.remote_config ?? true,
    connections_count: Array.isArray(t.connections) ? t.connections.length : 0,
    created_at: t.created_at || null,
    deleted_at: t.deleted_at || null,
    cname_target: `${t.id}.cfargotunnel.com`,
  };
}

async function resolveTunnel(
  client: CloudflareClient,
  accountId: string,
  args: Record<string, unknown>
): Promise<CloudflareTunnelRecord> {
  const tunnelId = typeof args.tunnel_id === "string" ? args.tunnel_id.trim() : "";
  if (tunnelId) {
    const { result } = await client.request<CloudflareTunnelRecord>(
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}`
    );
    if (!result?.id) throw new Error(`Cloudflare Tunnel '${tunnelId}' was not found.`);
    return result;
  }
  const name = validateTunnelName(args.name ?? args.tunnel_name);
  const { result } = await client.request<CloudflareTunnelRecord[]>(
    `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?is_deleted=false&name=${encodeURIComponent(name)}`
  );
  const found = (Array.isArray(result) ? result : []).find((t) => t.name === name && !t.deleted_at);
  if (!found) throw new Error(`Cloudflare Tunnel named '${name}' was not found.`);
  return found;
}

async function getTunnelConfig(
  client: CloudflareClient,
  accountId: string,
  tunnelId: string
): Promise<{ ingress: TunnelIngressRule[]; version?: number }> {
  try {
    const { result } = await client.request<any>(
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`
    );
    return { ingress: Array.isArray(result?.config?.ingress) ? result.config.ingress : [], version: result?.version };
  } catch (err) {
    if (err instanceof Error && err.message.includes("HTTP 404")) return { ingress: [] };
    throw err;
  }
}

function normalizeIngressRules(rawRules: unknown, env: Env, zoneName?: string): TunnelIngressRule[] {
  if (!Array.isArray(rawRules)) throw new Error("ingress must be an array of ingress rule objects.");
  const rules: TunnelIngressRule[] = [];
  for (const item of rawRules) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Each ingress rule must be an object with at least a 'service' field.");
    }
    const obj = item as Record<string, unknown>;
    const rule: TunnelIngressRule = { service: validateTunnelService(obj.service) };
    if (obj.hostname !== undefined && String(obj.hostname).trim() !== "") {
      const host = validateHostname(obj.hostname, true);
      assertDomainAllowed(host, env, zoneName, "route via tunnel");
      rule.hostname = host;
    }
    if (typeof obj.path === "string" && obj.path.trim()) rule.path = obj.path.trim();
    if (obj.originRequest && typeof obj.originRequest === "object" && !Array.isArray(obj.originRequest)) {
      rule.originRequest = obj.originRequest as Record<string, unknown>;
    }
    rules.push(rule);
  }
  if (!rules.length || rules[rules.length - 1]?.hostname) {
    rules.push({ service: "http_status:404" });
  }
  return rules;
}

async function putTunnelConfig(
  client: CloudflareClient,
  accountId: string,
  tunnelId: string,
  ingress: TunnelIngressRule[]
) {
  const { result } = await client.request<any>(
    `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
    { method: "PUT", body: { config: { ingress } } }
  );
  return { version: result?.version ?? null, ingress: Array.isArray(result?.config?.ingress) ? result.config.ingress : ingress };
}

export async function runCloudflareTunnelTool(
  name: string,
  args: Record<string, unknown>,
  client: CloudflareClient,
  env: Env,
  alias: string,
  account: RtdbAccount,
  allAccounts?: Record<string, RtdbAccount>
): Promise<Record<string, unknown>> {
  const accountId = await client.resolveAccountId(args.account_id);

  if (name === "cf_tunnel_list") {
    const qs = new URLSearchParams();
    if (args.include_deleted !== true) qs.set("is_deleted", "false");
    if (typeof args.name === "string" && args.name.trim()) qs.set("name", args.name.trim());
    const { result } = await client.request<CloudflareTunnelRecord[]>(
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?${qs.toString()}`
    );
    const tunnels = (Array.isArray(result) ? result : []).map(summarizeTunnel);
    return { account_id: accountId, count: tunnels.length, tunnels };
  }

  if (name === "cf_tunnel_get") {
    const tunnel = await resolveTunnel(client, accountId, args);
    const config = await getTunnelConfig(client, accountId, tunnel.id);
    return { account_id: accountId, tunnel: summarizeTunnel(tunnel), config_version: config.version ?? null, ingress: config.ingress };
  }

  if (name === "cf_tunnel_upsert") {
    const tunnelName = validateTunnelName(args.name ?? args.tunnel_name);
    const { result: existingList } = await client.request<CloudflareTunnelRecord[]>(
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?is_deleted=false&name=${encodeURIComponent(tunnelName)}`
    );
    let tunnel = (Array.isArray(existingList) ? existingList : []).find((t) => t.name === tunnelName && !t.deleted_at);
    let action: "created" | "updated" = "updated";
    if (!tunnel) {
      const { result: created } = await client.request<CloudflareTunnelRecord>(
        `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel`,
        { method: "POST", body: { name: tunnelName, tunnel_secret: randomBase64Secret(32), config_src: "cloudflare" } }
      );
      tunnel = created;
      action = "created";
    }
    let updatedConfig: { version: unknown; ingress: TunnelIngressRule[] } | null = null;
    if (args.ingress !== undefined) {
      const ingress = normalizeIngressRules(args.ingress, env, client.configuredDomain);
      updatedConfig = await putTunnelConfig(client, accountId, tunnel.id, ingress);
    }
    return {
      account_id: accountId,
      action,
      tunnel: summarizeTunnel(tunnel),
      ...(updatedConfig ? { config_version: updatedConfig.version, ingress: updatedConfig.ingress } : {}),
    };
  }

  if (name === "cf_tunnel_sync_token") {
    const tunnel = await resolveTunnel(client, accountId, args);
    const { result: tokenRaw } = await client.request<string>(
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnel.id)}/token`
    );
    const tunnelToken = typeof tokenRaw === "string" ? tokenRaw.trim() : "";
    if (!tunnelToken) throw new Error(`Cloudflare did not return a valid run token for tunnel '${tunnel.name}'.`);

    const secretName = validateSecretName(args.secret_name, "CF_TUNNEL_TOKEN");
    const syncResults: Record<string, unknown> = {};

    if (args.github && typeof args.github === "object" && !Array.isArray(args.github)) {
      const gh = args.github as Record<string, unknown>;
      const ghTargetAlias = typeof gh.account_alias === "string" && gh.account_alias.trim() ? gh.account_alias.trim() : alias;
      const ghAccount = (allAccounts && allAccounts[ghTargetAlias]) || account;
      if (!ghAccount?.token) throw new Error(`Account '${ghTargetAlias}' has no GitHub token for syncing secret to GitHub Actions.`);
      const ghSecretName = validateSecretName(gh.secret_name, secretName);
      syncResults.github = await runGitHubSecretTool(
        "set_github_secret",
        { owner: gh.owner, repo: gh.repo, secret_name: ghSecretName, value: tunnelToken },
        ghAccount.token
      );
    }

    if (args.azure && typeof args.azure === "object" && !Array.isArray(args.azure)) {
      const az = args.azure as Record<string, unknown>;
      const azTargetAlias =
        typeof az.account_alias === "string" && az.account_alias.trim()
          ? az.account_alias.trim()
          : Object.entries(allAccounts || {}).find(
              ([, acc]) => acc?.enabled && acc.localmcpgo_secrets?.AZURE_DEVOPS_PAT && acc.localmcpgo_secrets?.AZURE_DEVOPS_ORG_URL
            )?.[0] || alias;
      const azAccount = (allAccounts && allAccounts[azTargetAlias]) || account;
      const azSecretName = validateSecretName(az.secret_name, secretName);
      syncResults.azure = await syncAzureVariableGroupSecret(azAccount, azTargetAlias, env, {
        project: typeof az.project === "string" ? az.project : undefined,
        secretName: azSecretName,
        value: tunnelToken,
        isSecret: true,
        pipelineId: typeof az.pipeline_id === "number" ? az.pipeline_id : undefined,
      });
    }

    if (args.rtdb === true || (args.rtdb && typeof args.rtdb === "object" && !Array.isArray(args.rtdb))) {
      const rtdbCfg = (typeof args.rtdb === "object" ? args.rtdb : {}) as Record<string, unknown>;
      const rtdbAlias = typeof rtdbCfg.account_alias === "string" && rtdbCfg.account_alias.trim() ? rtdbCfg.account_alias.trim() : alias;
      const rtdbSecretName = validateSecretName(rtdbCfg.secret_name, secretName);
      await setLocalMcpSecrets(env, rtdbAlias, { [rtdbSecretName]: tunnelToken }, false);
      syncResults.rtdb = { account_alias: rtdbAlias, secret_name: rtdbSecretName, updated: true, value_returned: false };
    }

    const returnToken = args.return_token === true;
    return {
      account_id: accountId,
      tunnel: summarizeTunnel(tunnel),
      secret_name: secretName,
      synced_targets: syncResults,
      token_returned: returnToken,
      ...(returnToken ? { token: tunnelToken } : {}),
    };
  }

  if (name === "cf_tunnel_delete") {
    const tunnel = await resolveTunnel(client, accountId, args);
    const config = await getTunnelConfig(client, accountId, tunnel.id);
    for (const rule of config.ingress) {
      if (rule.hostname) assertDomainAllowed(rule.hostname, env, client.configuredDomain, "delete tunnel serving");
    }
    if (args.force !== false) {
      try {
        await client.request(
          `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnel.id)}/connections`,
          { method: "DELETE" }
        );
      } catch { /* ignore */ }
    }
    await client.request(
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnel.id)}`,
      { method: "DELETE" }
    );
    return { account_id: accountId, tunnel_id: tunnel.id, name: tunnel.name, deleted: true };
  }

  if (name === "cf_expose_host") {
    const tunnel = await resolveTunnel(client, accountId, args);
    const hostname = validateHostname(args.hostname, false);
    const service = validateTunnelService(args.service);
    const zone = await client.resolveZone({ zoneId: args.zone_id, zoneName: args.zone_name, hostname });
    assertDomainAllowed(hostname, env, zone.name, "expose host");

    const path = typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined;
    const originRequest =
      args.origin_request && typeof args.origin_request === "object" && !Array.isArray(args.origin_request)
        ? (args.origin_request as Record<string, unknown>)
        : undefined;

    const current = await getTunnelConfig(client, accountId, tunnel.id);
    const nonCatchAll = current.ingress.filter((r) => !!r.hostname);
    const catchAll = current.ingress.find((r) => !r.hostname) || { service: "http_status:404" };
    const newRule: TunnelIngressRule = {
      hostname,
      ...(path ? { path } : {}),
      service,
      ...(originRequest ? { originRequest } : {}),
    };
    const matchIdx = nonCatchAll.findIndex(
      (r) => normalizeHostname(r.hostname || "") === hostname && (r.path || "") === (path || "")
    );
    if (matchIdx >= 0) nonCatchAll[matchIdx] = newRule;
    else nonCatchAll.push(newRule);

    const updatedConfig = await putTunnelConfig(client, accountId, tunnel.id, [...nonCatchAll, catchAll]);
    const cnameTarget = `${tunnel.id}.cfargotunnel.com`;
    const { result: existingRecords } = await client.request<any[]>(
      `/zones/${encodeURIComponent(zone.id)}/dns_records?name=${encodeURIComponent(hostname)}`
    );
    const existing = (Array.isArray(existingRecords) ? existingRecords : []).find(
      (r) => r.type === "CNAME" && normalizeHostname(r.name) === hostname
    );
    const dnsBody = { type: "CNAME", name: hostname, content: cnameTarget, proxied: args.proxied !== false, ttl: 1 };
    let dnsAction: "created" | "updated" = "created";
    let dnsRecord: any;
    if (existing?.id) {
      dnsAction = "updated";
      dnsRecord = (await client.request<any>(`/zones/${encodeURIComponent(zone.id)}/dns_records/${encodeURIComponent(existing.id)}`, { method: "PUT", body: dnsBody })).result;
    } else {
      dnsRecord = (await client.request<any>(`/zones/${encodeURIComponent(zone.id)}/dns_records`, { method: "POST", body: dnsBody })).result;
    }

    return {
      account_id: accountId,
      tunnel: summarizeTunnel(tunnel),
      hostname,
      url: `https://${hostname}${path || ""}`,
      service,
      config_version: updatedConfig.version,
      ingress_count: updatedConfig.ingress.length,
      dns: { action: dnsAction, zone_id: zone.id, zone_name: zone.name, record_id: dnsRecord?.id || null, type: "CNAME", content: cnameTarget, proxied: dnsBody.proxied },
    };
  }

  if (name === "cf_unexpose_host") {
    const tunnel = await resolveTunnel(client, accountId, args);
    const hostname = validateHostname(args.hostname, false);
    const zone = await client.resolveZone({ zoneId: args.zone_id, zoneName: args.zone_name, hostname });
    assertDomainAllowed(hostname, env, zone.name, "unexpose host");

    const path = typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined;
    const current = await getTunnelConfig(client, accountId, tunnel.id);
    const beforeCount = current.ingress.length;
    const filtered = current.ingress.filter((r) => {
      if (!r.hostname) return true;
      if (normalizeHostname(r.hostname) !== hostname) return true;
      if (path !== undefined) return (r.path || "") !== path;
      return false;
    });
    const removedIngress = beforeCount - filtered.length;
    let configVersion: unknown = current.version ?? null;
    if (removedIngress > 0) {
      const hasCatchAll = filtered.length > 0 && !filtered[filtered.length - 1]?.hostname;
      const finalRules = hasCatchAll ? filtered : [...filtered, { service: "http_status:404" }];
      configVersion = (await putTunnelConfig(client, accountId, tunnel.id, finalRules)).version;
    }

    let dnsDeleted = false;
    let deletedRecordId: string | null = null;
    if (args.delete_dns !== false) {
      const cnameTarget = `${tunnel.id}.cfargotunnel.com`;
      const { result: existingRecords } = await client.request<any[]>(
        `/zones/${encodeURIComponent(zone.id)}/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}`
      );
      const matching = (Array.isArray(existingRecords) ? existingRecords : []).find(
        (r) => normalizeHostname(r.name) === hostname && normalizeHostname(String(r.content || "")) === normalizeHostname(cnameTarget)
      );
      if (matching?.id) {
        await client.request(`/zones/${encodeURIComponent(zone.id)}/dns_records/${encodeURIComponent(matching.id)}`, { method: "DELETE" });
        dnsDeleted = true;
        deletedRecordId = matching.id;
      }
    }

    return {
      account_id: accountId,
      tunnel: summarizeTunnel(tunnel),
      hostname,
      ingress_removed: removedIngress,
      config_version: configVersion,
      dns_deleted: dnsDeleted,
      deleted_record_id: deletedRecordId,
    };
  }

  throw new Error(`Unsupported Cloudflare Tunnel tool: ${name}`);
}
