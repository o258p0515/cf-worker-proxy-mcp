const endpoint = String(process.env.TARGET_DOMAIN || process.env.PREVIEW_DOMAIN || "").replace(/\/$/, "") + "/mcp";
const token = String(process.env.MCP_TOKEN || "");
const ghAlias = "personal";

if (!endpoint.startsWith("https://") || token.length < 16) {
  throw new Error("TARGET_DOMAIN/PREVIEW_DOMAIN or MCP_TOKEN is not configured.");
}

let rpcId = 0;
async function rpc(method, params = {}) {
  const response = await fetch(endpoint, {
    method: "POST",
    signal: AbortSignal.timeout(30000),
    headers: { "X-API-Key": token, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params })
  });
  const raw = await response.text();
  let message;
  try { message = raw ? JSON.parse(raw) : {}; } catch { throw new Error(method + " returned non-JSON HTTP " + response.status); }
  if (!response.ok || message.error) {
    throw new Error(method + " failed (HTTP " + response.status + "): " + String(message.error?.message || raw).slice(0, 1200));
  }
  return message.result;
}

async function call(name, args = {}) {
  const res = await rpc("tools/call", { name, arguments: args });
  const text = res?.content?.find((item) => item.type === "text")?.text;
  if (res?.isError) {
    throw new Error(name + " returned error: " + String(text || "").slice(0, 1200));
  }
  if (typeof text === "string") {
    try { return JSON.parse(text); } catch { return text; }
  }
  return res;
}

async function expectFailure(label, fn) {
  let failed = false;
  try {
    await fn();
  } catch (err) {
    failed = true;
    console.log(`[PASS guardrail] ${label}: ${err instanceof Error ? err.message.slice(0, 160) : String(err)}`);
  }
  if (!failed) throw new Error(`Expected guardrail failure for: ${label}`);
}

const CF_TOOLS = [
  "cf_zone_list", "cf_dns_list", "cf_dns_upsert", "cf_dns_delete",
  "cf_tunnel_list", "cf_tunnel_get", "cf_tunnel_upsert", "cf_tunnel_sync_token", "cf_tunnel_delete", "cf_expose_host", "cf_unexpose_host",
  "cf_worker_list", "cf_worker_deploy", "cf_worker_domain_attach", "cf_worker_delete"
];

console.log("=== 1. Verify tools/list exposes all 15 Cloudflare MCP tools ===");
await call("select_github_account", { alias: ghAlias });
const listedTools = await rpc("tools/list", {});
const toolNames = (listedTools.tools || []).map((t) => t.name);
const missingTools = CF_TOOLS.filter((t) => !toolNames.includes(t));
if (missingTools.length) throw new Error("Missing Cloudflare tools in tools/list: " + missingTools.join(", "));
if ((listedTools.tools || []).some((t) => t.inputSchema?.properties?.account)) {
  throw new Error("Non-admin tools/list must not expose 'account' property.");
}
console.log(`[PASS] tools/list exposes all 15 Cloudflare MCP tools without 'account' field`);

console.log("\n=== 2. Verify Zones & Guardrails ===");
let zonesRes;
try {
  zonesRes = await call("cf_zone_list", {});
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes("Cloudflare credentials are not configured in RTDB") && process.env.CF_API_EMAIL && process.env.CF_API_KEY) {
    console.log("[INFO] Seeding Cloudflare credentials into RTDB localmcpgo_secrets via localmcp_configure_secrets...");
    const seed = {
      CF_API_EMAIL: process.env.CF_API_EMAIL,
      CF_API_KEY: process.env.CF_API_KEY,
      ...(process.env.CF_DOMAIN ? { CF_DOMAIN: process.env.CF_DOMAIN } : {})
    };
    await call("localmcp_configure_secrets", { secrets: seed, replace_existing: false });
    zonesRes = await call("cf_zone_list", {});
  } else {
    throw err;
  }
}
if (!zonesRes.count || !Array.isArray(zonesRes.zones)) throw new Error("No Cloudflare zones returned");
const preferredDomain = String(process.env.CF_DOMAIN || "").trim().toLowerCase();
const zone = (preferredDomain && zonesRes.zones.find((z) => String(z.name || "").toLowerCase() === preferredDomain)) || zonesRes.zones[0];
console.log(`[PASS] cf_zone_list: auth_mode=${zonesRes.auth_mode}, zones=${zonesRes.count}, target zone=${zone.name} (${zone.id})`);

// Best-effort cleanup of any leftover E2E TXT record on non-primary zones from an earlier failed run
for (const otherZone of zonesRes.zones) {
  if (otherZone.id === zone.id) continue;
  try {
    const stray = await call("cf_dns_list", { zone_id: otherZone.id, type: "TXT", name: `hub.${otherZone.name}` });
    for (const r of stray.records || []) {
      if (r.content === "blocked" || r.content === '"blocked"') {
        await call("cf_dns_delete", { zone_id: otherZone.id, record_id: r.id });
        console.log(`[CLEANUP] Removed stray TXT record ${r.name} (${r.id})`);
      }
    }
  } catch { /* ignore */ }
}

await expectFailure("block apex DNS upsert", () =>
  call("cf_dns_upsert", { zone_id: zone.id, type: "TXT", name: zone.name, content: "blocked" })
);
await expectFailure("block hub core domain DNS upsert", () =>
  call("cf_dns_upsert", { zone_id: zone.id, type: "TXT", name: `hub.${zone.name}`, content: "blocked" })
);
await expectFailure("block protected core Worker deploy", () =>
  call("cf_worker_deploy", { script_name: "github-mcp-proxy", script_code: "export default {}" })
);
await expectFailure("block protected core Worker delete", () =>
  call("cf_worker_delete", { script_name: "localmcp-hub" })
);

const suffix = Date.now().toString(36);
const testTxtHost = `cf-e2e-txt-${suffix}.${zone.name}`;
const testTunnelName = `cf-e2e-tun-${suffix}`;
const testExposeHost = `cf-e2e-app-${suffix}.${zone.name}`;
const testWorkerName = `cf-e2e-worker-${suffix}`;

console.log("\n=== 3. DNS Upsert -> List -> Delete E2E ===");
let createdDnsId = null;
try {
  const up = await call("cf_dns_upsert", { zone_id: zone.id, type: "TXT", name: testTxtHost, content: "e2e-v1" });
  createdDnsId = up.record?.id || null;
  if (!createdDnsId || up.action !== "created") throw new Error("Unexpected DNS create: " + JSON.stringify(up));
  const up2 = await call("cf_dns_upsert", { zone_id: zone.id, type: "TXT", name: testTxtHost, content: "e2e-v2" });
  if (up2.action !== "updated") throw new Error("Expected idempotent DNS update: " + JSON.stringify(up2));
  const listed = await call("cf_dns_list", { zone_id: zone.id, name: testTxtHost, type: "TXT" });
  if (!listed.records?.some((r) => r.id === createdDnsId && r.content.includes("e2e-v2"))) {
    throw new Error("Updated DNS record not found in cf_dns_list");
  }
  console.log(`[PASS] DNS upsert/update/list verified for ${testTxtHost}`);
} finally {
  if (createdDnsId) {
    await call("cf_dns_delete", { zone_id: zone.id, record_id: createdDnsId });
    console.log(`[CLEANUP] Deleted DNS record ${createdDnsId}`);
  }
}

console.log("\n=== 4. Tunnel Upsert -> Expose -> Sync Token -> Unexpose -> Delete E2E ===");
let tunnelId = null;
try {
  const tun = await call("cf_tunnel_upsert", { name: testTunnelName });
  tunnelId = tun.tunnel?.id || null;
  if (!tunnelId || tun.action !== "created") throw new Error("Unexpected tunnel create: " + JSON.stringify(tun));
  const got = await call("cf_tunnel_get", { tunnel_id: tunnelId });
  if (got.tunnel?.id !== tunnelId) throw new Error("cf_tunnel_get mismatch");
  const exposed = await call("cf_expose_host", {
    tunnel_id: tunnelId,
    hostname: testExposeHost,
    service: "http://127.0.0.1:8080",
    zone_id: zone.id
  });
  if (!exposed.dns?.record_id) throw new Error("cf_expose_host did not create DNS record");
  const synced = await call("cf_tunnel_sync_token", { tunnel_id: tunnelId });
  if (synced.token_returned !== false || synced.token !== undefined) {
    throw new Error("cf_tunnel_sync_token leaked token when return_token was not true");
  }
  const unexposed = await call("cf_unexpose_host", { tunnel_id: tunnelId, hostname: testExposeHost, zone_id: zone.id });
  if (!unexposed.dns_deleted || unexposed.ingress_removed < 1) {
    throw new Error("cf_unexpose_host did not clean up ingress/DNS: " + JSON.stringify(unexposed));
  }
  console.log(`[PASS] Tunnel lifecycle verified for ${testTunnelName} (${tunnelId})`);
} finally {
  if (tunnelId) {
    await call("cf_tunnel_delete", { tunnel_id: tunnelId, force: true });
    console.log(`[CLEANUP] Deleted tunnel ${tunnelId}`);
  }
}

console.log("\n=== 5. Worker Deploy -> List -> Delete E2E ===");
let workerDeployed = false;
try {
  const dep = await call("cf_worker_deploy", {
    script_name: testWorkerName,
    script_code: "export default { fetch(req, env) { return Response.json({ ok: true, mode: env.MODE }); } };",
    vars: { MODE: "cloudflare-mcp-e2e" }
  });
  if (!dep.deployed) throw new Error("Worker deploy failed: " + JSON.stringify(dep));
  workerDeployed = true;
  const listW = await call("cf_worker_list", {});
  if (!listW.workers?.some((w) => w.id === testWorkerName)) {
    throw new Error("Deployed Worker not found in cf_worker_list");
  }
  console.log(`[PASS] Worker deploy/list verified for ${testWorkerName}`);
} finally {
  if (workerDeployed) {
    await call("cf_worker_delete", { script_name: testWorkerName, force: true });
    console.log(`[CLEANUP] Deleted Worker ${testWorkerName}`);
  }
}

console.log("\n=== ALL CLOUDFLARE MCP E2E CHECKS PASSED ===");
