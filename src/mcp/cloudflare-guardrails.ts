import type { Env } from "../types";

export const PROTECTED_WORKERS = new Set([
  "github-mcp-proxy",
  "localmcp-hub",
  "cf-worker-gitea-mcp",
]);

const ALLOWED_DNS_TYPES = new Set([
  "A",
  "AAAA",
  "CNAME",
  "TXT",
  "MX",
  "NS",
  "SRV",
  "CAA",
  "PTR",
  "HTTPS",
  "SVCB",
  "TLSA",
]);

const HOSTNAME_RE =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const WORKER_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TUNNEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]{0,99}$/;

function extractOriginHostname(origin?: string): string | null {
  if (!origin || typeof origin !== "string") return null;
  const trimmed = origin.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed.includes("://") ? trimmed : "https://" + trimmed);
    return parsed.hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return null;
  }
}

export function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/, "");
}

export function getProtectedDomains(env?: Partial<Env>, zoneName?: string): Set<string> {
  const out = new Set<string>();
  const pub = extractOriginHostname(env?.PUBLIC_ORIGIN);
  if (pub) out.add(pub);
  const hub = extractOriginHostname(env?.LOCALMCP_HUB_ORIGIN);
  if (hub) out.add(hub);
  if (zoneName && zoneName.trim()) {
    out.add(normalizeHostname(zoneName));
  }
  return out;
}

export function assertDomainAllowed(
  hostname: string,
  env?: Partial<Env>,
  zoneName?: string,
  action = "modify"
): string {
  const normalized = normalizeHostname(hostname);
  if (!normalized || normalized === "@") {
    throw new Error(`Refusing to ${action} apex domain '${hostname}': core apex records are protected by guardrail.`);
  }
  const protectedSet = getProtectedDomains(env, zoneName);
  if (protectedSet.has(normalized)) {
    throw new Error(
      `Refusing to ${action} protected core domain '${normalized}' (PUBLIC_ORIGIN, LOCALMCP_HUB_ORIGIN, and apex zone are protected by guardrail).`
    );
  }
  return normalized;
}

export function assertWorkerAllowed(scriptName: string, action = "modify"): string {
  const normalized = validateWorkerName(scriptName);
  if (PROTECTED_WORKERS.has(normalized)) {
    throw new Error(
      `Refusing to ${action} protected core Worker '${normalized}' (protected: ${Array.from(PROTECTED_WORKERS).join(", ")}).`
    );
  }
  return normalized;
}

export function validateHostname(raw: unknown, allowWildcard = false): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("hostname must be a non-empty FQDN string.");
  }
  const normalized = normalizeHostname(raw);
  if (normalized.length > 253) {
    throw new Error("hostname exceeds maximum length of 253 characters.");
  }
  if (!allowWildcard && normalized.startsWith("*.")) {
    throw new Error("Wildcard hostnames are not permitted for this operation.");
  }
  if (!HOSTNAME_RE.test(normalized)) {
    throw new Error(`Invalid hostname '${raw}'. Expected a valid domain name (e.g. app.example.com).`);
  }
  return normalized;
}

export function validateDnsRecordType(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("DNS record type is required.");
  }
  const upper = raw.trim().toUpperCase();
  if (!ALLOWED_DNS_TYPES.has(upper)) {
    throw new Error(
      `Unsupported DNS record type '${raw}'. Allowed types: ${Array.from(ALLOWED_DNS_TYPES).join(", ")}.`
    );
  }
  return upper;
}

export function validateTunnelName(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("Tunnel name must be a non-empty string.");
  }
  const name = raw.trim();
  if (!TUNNEL_NAME_RE.test(name)) {
    throw new Error(
      `Invalid tunnel name '${raw}'. Use 1-64 characters: letters, digits, dot, underscore, or hyphen.`
    );
  }
  return name;
}

export function validateTunnelService(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("Tunnel ingress service must be a non-empty string.");
  }
  const service = raw.trim();
  if (service === "hello_world" || /^http_status:[1-5][0-9]{2}$/.test(service)) {
    return service;
  }
  if (/^(?:https?|wss?|tcp|ssh|rdp|smb):\/\/[^\s]+$/i.test(service) || /^unix(?:\+tls)?:\/[^\s]+$/i.test(service)) {
    return service;
  }
  throw new Error(
    `Invalid tunnel service '${service}'. Expected http://, https://, tcp://, ssh://, ws://, wss://, unix:/..., hello_world, or http_status:NNN.`
  );
}

export function validateWorkerName(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("Worker script_name must be a non-empty string.");
  }
  const name = raw.trim().toLowerCase();
  if (!WORKER_NAME_RE.test(name)) {
    throw new Error(
      `Invalid Worker script_name '${raw}'. Use lowercase letters, digits, and hyphens (1-63 characters, cannot start/end with hyphen).`
    );
  }
  return name;
}

export function validateSecretName(raw: unknown, fallback = "CF_TUNNEL_TOKEN"): string {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const name = String(raw).trim();
  if (!SECRET_NAME_RE.test(name)) {
    throw new Error("secret_name must use uppercase letters, digits, and underscores (1-100 characters).");
  }
  return name;
}

export function redactCloudflareSecrets(text: string): string {
  return String(text || "")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/((?:X-Auth-Key|CF_API_KEY|CF_API_TOKEN|CF_TUNNEL_TOKEN[A-Z0-9_]*|token|api_key|secret)\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{20,}\.?[A-Za-z0-9_-]*\.?[A-Za-z0-9_-]*\b/g, "[REDACTED_TOKEN]");
}
