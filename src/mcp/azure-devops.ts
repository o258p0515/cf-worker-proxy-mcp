import type { RtdbAccount } from "../types";
import { setLocalMcpCache } from "../rtdb/account-store";
import type { AuthContext } from "../types";
import { callHubTool, HUB_TOOL_PREFIX } from "./hub";
import {
  DEFAULT_AZURE_PIPELINE_NAME,
  DEFAULT_AZURE_YAML_PATH,
  appendRoutingTags,
  deriveCustomAzureYamlPath,
  isCustomAzureYamlPath,
  normalizeAzureYamlPath,
  validateAzureRunnerYaml
} from "./hub-workflow-utils";

const API = "7.1";
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_LOG_LINES = 500;
type AzureContext = { org: string; pat: string; headers: Headers };
type Project = { id: string; name: string; state?: string };
type Repository = { id: string; name: string; defaultBranch?: string; project?: Project };
type Pipeline = { id: number; name: string; folder?: string; url?: string };
type Discovery = { fingerprint: string; discovered_at: number; projects: Project[]; repositories: Record<string, Repository[]>; pipelines: Record<string, Pipeline[]> };

function secrets(account: RtdbAccount) { return account.localmcpgo_secrets || {}; }
const DEFAULT_HUB_URL = "https://hub.o258p0515.dpdns.org";
const OPTIONAL_TS_SECRETS = ["TS_TRUST_CREDS", "TS_TAGS", "TS_AUTHKEY"] as const;
function effectiveHubUrls(account: RtdbAccount, env: any) {
  const configured = String(secrets(account).HUB_URLS || "").trim();
  const runtimeDefault = String(env.LOCALMCP_HUB_ORIGIN || "").trim();
  const value = configured || runtimeDefault || DEFAULT_HUB_URL;
  const urls = value.split(",").map((item: string) => item.trim()).filter(Boolean);
  for (const item of urls) {
    const url = new URL(item);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) throw new Error("HUB_URLS must contain HTTPS Hub base URLs.");
    if (url.username || url.password || url.search || url.hash) throw new Error("HUB_URLS must contain clean base URLs.");
  }
  return { value: urls.join(","), source: configured ? "RTDB localmcpgo_secrets" : runtimeDefault ? "Proxy LOCALMCP_HUB_ORIGIN" : "built-in default" };
}
function context(account: RtdbAccount): AzureContext {
  const values = secrets(account);
  const pat = String(values.AZURE_DEVOPS_PAT || "").trim();
  const rawOrg = String(values.AZURE_DEVOPS_ORG_URL || "").trim();
  if (!pat || !rawOrg) throw new Error("Azure DevOps account requires AZURE_DEVOPS_PAT and AZURE_DEVOPS_ORG_URL in RTDB localmcpgo_secrets.");
  let url: URL;
  try { url = new URL(rawOrg); } catch { throw new Error("AZURE_DEVOPS_ORG_URL must be a valid Azure DevOps organization URL."); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("AZURE_DEVOPS_ORG_URL must be a clean HTTPS organization URL.");
  const match = url.hostname === "dev.azure.com" ? url.pathname.match(/^\/([A-Za-z0-9_.-]+)\/?$/) : url.hostname.endsWith(".visualstudio.com") ? [null, url.hostname.split(".")[0]] : null;
  if (!match?.[1]) throw new Error("AZURE_DEVOPS_ORG_URL must look like https://dev.azure.com/{organization}.");
  return { org: "https://dev.azure.com/" + encodeURIComponent(match[1]), pat, headers: new Headers({ Authorization: "Basic " + btoa(":" + pat), Accept: "application/json", "Content-Type": "application/json" }) };
}
function safeError(status: number, body: any, retryAfter?: string | null) {
  const message = typeof body?.message === "string" ? body.message : typeof body?.typeKey === "string" ? body.typeKey : "Azure DevOps request failed";
  const retry = retryAfter && /^\d+$/.test(retryAfter) ? " Retry after " + retryAfter + " seconds." : "";
  return new Error("Azure DevOps API returned HTTP " + status + ": " + message.replace(/(?:PAT|token|password)\s*[:=]\s*\S+/ig, "[REDACTED]").slice(0, 400) + retry);
}
async function request(ctx: AzureContext, path: string, init: RequestInit = {}, apiVersion = API): Promise<any> {
  const url = ctx.org + path + (path.includes("?") ? "&" : "?") + "api-version=" + apiVersion;
  const method = String(init.method || "GET").toUpperCase();
  const attempts = method === "GET" ? 2 : 1;
  let response: Response | undefined;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      response = await fetch(url, { ...init, headers: new Headers({ ...Object.fromEntries(ctx.headers), ...Object.fromEntries(new Headers(init.headers || {})) }), signal: AbortSignal.timeout(15000) });
    } catch (error) {
      if (attempt + 1 < attempts) { await new Promise(resolve => setTimeout(resolve, 200)); continue; }
      throw new Error("Azure DevOps network request failed: " + (error instanceof Error ? error.message : "network interruption") + ". Retry the operation; non-idempotent pipeline creation and queue requests are never retried automatically.");
    }
    if (attempt + 1 < attempts && [502, 503, 504].includes(response.status)) { await response.body?.cancel(); await new Promise(resolve => setTimeout(resolve, 200)); continue; }
    break;
  }
  if (!response) throw new Error("Azure DevOps returned no HTTP response.");
  const contentType = String(response.headers.get("Content-Type") || "").toLowerCase();
  if (response.status === 203 || contentType.includes("text/html")) {
    await response.body?.cancel();
    throw new Error("Azure DevOps returned an authentication redirect or HTML login page (HTTP " + response.status + "). Verify AZURE_DEVOPS_PAT, organization access, and PAT scopes; no response body or credential was logged.");
  }
  if (response.status === 204) return null;
  const raw = await response.text();
  let body: any = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { body = raw; }
  if (!response.ok) throw new Error("Azure DevOps " + method + " " + path + ": " + safeError(response.status, body, response.headers.get("Retry-After")).message);
  return body;
}
async function fingerprint(ctx: AzureContext) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ctx.org + "\n" + ctx.pat));
  return Array.from(new Uint8Array(digest)).map(v => v.toString(16).padStart(2, "0")).join("");
}
function projectName(value: unknown) { return typeof value === "string" ? value.trim() : ""; }
function chooseProject(projects: Project[], requested: unknown): Project {
  const name = projectName(requested);
  if (name) {
    const found = projects.find(p => p.name.toLowerCase() === name.toLowerCase() || p.id === name);
    if (!found) throw new Error("Azure DevOps project '" + name + "' was not found. Available projects: " + projects.map(p => p.name).join(", "));
    return found;
  }
  if (projects.length !== 1) throw new Error("Choose an Azure DevOps project explicitly. Available projects: " + projects.map(p => p.name).join(", "));
  return projects[0]!;
}
function chooseRepository(repositories: Repository[], requested: unknown): Repository {
  const name = projectName(requested);
  if (name) {
    const found = repositories.find(r => r.name.toLowerCase() === name.toLowerCase() || r.id === name);
    if (!found) throw new Error("Azure DevOps repository '" + name + "' was not found. Available repositories: " + repositories.map(r => r.name).join(", "));
    return found;
  }
  if (repositories.length !== 1) throw new Error("Choose an Azure DevOps repository explicitly. Available repositories: " + repositories.map(r => r.name).join(", "));
  return repositories[0]!;
}
async function discover(ctx: AzureContext, account: RtdbAccount, alias: string, env: any): Promise<Discovery> {
  const fp = await fingerprint(ctx);
  const cached = account.localmcpgo_cache?.azure_devops as Discovery | undefined;
  if (cached && cached.fingerprint === fp && Date.now() - Number(cached.discovered_at || 0) < CACHE_TTL_MS && Array.isArray(cached.projects)) return cached;
  const projectsData = await request(ctx, "/_apis/projects?$top=100&stateFilter=wellFormed");
  const projects: Project[] = (projectsData.value || []).map((p: any) => ({ id: String(p.id), name: String(p.name), state: p.state }));
  const value: Discovery = { fingerprint: fp, discovered_at: Date.now(), projects, repositories: {}, pipelines: {} };
  await setLocalMcpCache(env, alias, { ...(account.localmcpgo_cache || {}), azure_devops: value });
  return value;
}
async function ensureProjectResources(ctx: AzureContext, account: RtdbAccount, alias: string, env: any, discovery: Discovery, project: Project) {
  if (Array.isArray(discovery.repositories[project.id]) && Array.isArray(discovery.pipelines[project.id])) return;
  const [reposData, pipelinesData] = await Promise.all([
    request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/git/repositories"),
    request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/pipelines")
  ]);
  discovery.repositories[project.id] = (reposData.value || []).map((r: any) => ({ id: String(r.id), name: String(r.name), defaultBranch: String(r.defaultBranch || "refs/heads/main"), project }));
  discovery.pipelines[project.id] = (pipelinesData.value || []).map((p: any) => ({ id: Number(p.id), name: String(p.name), folder: p.folder, url: p.url }));
  await setLocalMcpCache(env, alias, { ...(account.localmcpgo_cache || {}), azure_devops: discovery });
}

function yamlForRunner() {
  return `# LOCALMCP_HUB_RUNNER_TEMPLATE: v11
parameters:
  - name: os
    type: string
    default: linux
    values: [linux, windows]
  - name: runner_name
    type: string
    default: localmcp
  - name: runner_tags
    type: string
    default: go
  - name: duration_seconds
    type: number
    default: 3000
  - name: account_alias
    type: string
    default: default
  - name: source_ref
    type: string
    default: main
  - name: predecessor_id
    type: string
    default: none
  - name: generation
    type: number
    default: 1
  - name: handover_after
    type: number
    default: 0
  - name: idle_timeout
    type: number
    default: 0
  - name: sync_workspace
    type: string
    default: off
    values: [off, source, full]
variables:
  - group: LocalMCP-Hub-\${{ parameters.account_alias }}
  - name: vmImage
    value: \${{ iif(eq(parameters.os, 'windows'), 'windows-latest', 'ubuntu-latest') }}
jobs:
  - job: localmcp_runner
    displayName: LocalMCP Hub runner (\${{ parameters.os }})
    timeoutInMinutes: 60
    pool:
      vmImage: $(vmImage)
    steps:
      - checkout: self
      - bash: git clone --depth 1 --branch "\${{ parameters.source_ref }}" https://github.com/o258p0515/localmcpcoder-go.git "$(Agent.TempDirectory)/localmcpcoder-go"
        displayName: Checkout LocalMCP Go source
      - task: GoTool@0
        inputs:
          version: '1.23.0'
      - script: go test ./...
        workingDirectory: $(Agent.TempDirectory)/localmcpcoder-go/go
        displayName: Go tests
        condition: eq('\${{ parameters.os }}', 'linux')
      - script: go build -trimpath -o $(Agent.TempDirectory)/localmcpcoder-mcp ./cmd/mcp
        workingDirectory: $(Agent.TempDirectory)/localmcpcoder-go/go
        displayName: Build runner
        condition: eq('\${{ parameters.os }}', 'linux')
      - powershell: go build -trimpath -o $(Agent.TempDirectory)\\localmcpcoder-mcp.exe ./cmd/mcp
        workingDirectory: $(Agent.TempDirectory)/localmcpcoder-go/go
        displayName: Build Windows runner
        condition: eq('\${{ parameters.os }}', 'windows')
      - bash: |
          set -euo pipefail
          for ts_var in TS_TRUST_CREDS TS_TAGS TS_AUTHKEY; do
            case "\${!ts_var:-}" in ""|\$\(*) unset "$ts_var" ;; esac
          done
          RUNNER_ID=az-linux-$(Build.BuildId)
          TAGS="provider:azure,os:linux,account:\${{ parameters.account_alias }},run:$(Build.BuildId),name:\${{ parameters.runner_name }},gen:\${{ parameters.generation }},\${{ parameters.runner_tags }}"
          EXTRA_ARGS=(--duration-seconds "\${{ parameters.duration_seconds }}" --handover-after "\${{ parameters.handover_after }}" --idle-timeout "\${{ parameters.idle_timeout }}" --generation "\${{ parameters.generation }}" --sync-workspace "\${{ parameters.sync_workspace }}")
          PREDECESSOR_ID="\${{ parameters.predecessor_id }}"
          if [ -n "$PREDECESSOR_ID" ] && [ "$PREDECESSOR_ID" != "none" ]; then EXTRA_ARGS+=(--predecessor-id "$PREDECESSOR_ID"); fi
          STATUS=0
          trap 'echo runner-task-interrupted; exit 0' TERM INT
          timeout --signal=TERM --kill-after=20s "\${{ parameters.duration_seconds }}s" "$(Agent.TempDirectory)/localmcpcoder-mcp" --root "$(Agent.TempDirectory)/mcp-root-$(Build.BuildId)" --tunnel hub --hub-urls "$HUB_URLS" --runner-id "$RUNNER_ID" --runner-tags "$TAGS" "\${EXTRA_ARGS[@]}" || STATUS=$?
          if [ "$STATUS" -eq 124 ] || [ "$STATUS" -eq 143 ]; then exit 0; fi
          exit "$STATUS"
        displayName: Start Linux Hub runner
        condition: eq('\${{ parameters.os }}', 'linux')
        env:
          HUB_URLS: $(HUB_URLS)
          MCP_TOKEN: $(MCP_TOKEN)
          MCP_SHUTDOWN_TOKEN: $(MCP_SHUTDOWN_TOKEN)
          TS_TRUST_CREDS: $(TS_TRUST_CREDS)
          TS_TAGS: $(TS_TAGS)
          TS_AUTHKEY: $(TS_AUTHKEY)
      - powershell: |
          $ErrorActionPreference = 'Stop'
          foreach ($v in @('TS_TRUST_CREDS','TS_TAGS','TS_AUTHKEY')) {
            $val = [Environment]::GetEnvironmentVariable($v)
            if ([string]::IsNullOrWhiteSpace($val) -or $val.StartsWith('$(')) { [Environment]::SetEnvironmentVariable($v, $null) }
          }
          $runnerId = 'az-win-$(Build.BuildId)'
          $tags = 'provider:azure,os:windows,account:\${{ parameters.account_alias }},run:$(Build.BuildId),name:\${{ parameters.runner_name }},gen:\${{ parameters.generation }},\${{ parameters.runner_tags }}'
          $env:HUB_URLS = '$(HUB_URLS)'
          $env:MCP_TOKEN = '$(MCP_TOKEN)'
          $argList = @('--root', '$(Agent.TempDirectory)\\mcp-root-$(Build.BuildId)', '--tunnel', 'hub', '--hub-urls', $env:HUB_URLS, '--runner-id', $runnerId, '--runner-tags', $tags, '--duration-seconds', '\${{ parameters.duration_seconds }}', '--handover-after', '\${{ parameters.handover_after }}', '--idle-timeout', '\${{ parameters.idle_timeout }}', '--generation', '\${{ parameters.generation }}', '--sync-workspace', '\${{ parameters.sync_workspace }}')
          $pred = '\${{ parameters.predecessor_id }}'
          if (-not [string]::IsNullOrWhiteSpace($pred) -and $pred -ne 'none') { $argList += @('--predecessor-id', $pred) }
          $p = Start-Process -FilePath '$(Agent.TempDirectory)\\localmcpcoder-mcp.exe' -ArgumentList $argList -PassThru -NoNewWindow
          $deadline = (Get-Date).AddSeconds([int]'\${{ parameters.duration_seconds }}')
          while (-not $p.HasExited -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2; $p.Refresh() }
          if (-not $p.HasExited) { try { Invoke-RestMethod -Uri 'http://127.0.0.1:8787/internal/shutdown' -Method Post -Headers @{ Authorization = "Bearer $env:MCP_SHUTDOWN_TOKEN" } | Out-Null } catch { Write-Warning 'Graceful runner shutdown request failed.' }; if (-not $p.WaitForExit(35000)) { Stop-Process -Id $p.Id -Force; Write-Warning 'Runner did not drain before the shutdown deadline.' } }
          elseif ($null -ne $p.ExitCode -and $p.ExitCode -ne 0) { throw \"Runner exited with code $($p.ExitCode)\" } else { Write-Host \"Runner shutdown completed (exit code: $($p.ExitCode))\" }
        displayName: Start Windows Hub runner
        condition: eq('\${{ parameters.os }}', 'windows')
        env:
          HUB_URLS: $(HUB_URLS)
          MCP_TOKEN: $(MCP_TOKEN)
          MCP_SHUTDOWN_TOKEN: $(MCP_SHUTDOWN_TOKEN)
          TS_TRUST_CREDS: $(TS_TRUST_CREDS)
          TS_TAGS: $(TS_TAGS)
          TS_AUTHKEY: $(TS_AUTHKEY)
`;
}
async function ensureRunnerYaml(ctx: AzureContext, project: Project, repository: Repository) {
  const branch = (repository.defaultBranch || "refs/heads/main").replace("refs/heads/", "");
  const refs = await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/git/repositories/" + repository.id + "/refs?filter=heads/" + encodeURIComponent(branch));
  const ref = (refs.value || []).find((v: any) => v.name === "refs/heads/" + branch);
  if (!ref?.objectId) throw new Error("Could not resolve default branch '" + branch + "' for Azure Repos repository '" + repository.name + "'.");
  let existing: any = null;
  try {
    existing = await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/git/repositories/" + repository.id + "/items?path=%2Fazure-pipelines.yml&includeContent=true&versionDescriptor.version=" + encodeURIComponent(branch) + "&versionDescriptor.versionType=branch");
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("HTTP 404")) throw error;
  }
  const yaml = yamlForRunner();
  if (existing && (typeof existing.content !== "string" || !existing.content.includes("LOCALMCP_HUB_RUNNER_TEMPLATE: v1") && !existing.content.includes("LOCALMCP_HUB_RUNNER_TEMPLATE: v2") && !existing.content.includes("LOCALMCP_HUB_RUNNER_TEMPLATE: v3") && !existing.content.includes("LOCALMCP_HUB_RUNNER_TEMPLATE: v4") && !existing.content.includes("LOCALMCP_HUB_RUNNER_TEMPLATE: v5") && !existing.content.includes("LOCALMCP_HUB_RUNNER_TEMPLATE: v6") && !existing.content.includes("LOCALMCP_HUB_RUNNER_TEMPLATE: v7") && !existing.content.includes("LOCALMCP_HUB_RUNNER_TEMPLATE: v8") && !existing.content.includes("LOCALMCP_HUB_RUNNER_TEMPLATE: v9") && !existing.content.includes("LOCALMCP_HUB_RUNNER_TEMPLATE: v10") && !existing.content.includes("LOCALMCP_HUB_RUNNER_TEMPLATE: v11"))) {
    throw new Error("Azure Repos already contains /azure-pipelines.yml, but it is not managed by LocalMCP Hub. The file was not overwritten; choose another repository or integrate the runner YAML manually.");
  }
  if (existing?.content === yaml) return;
  await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/git/repositories/" + repository.id + "/pushes", {
    method: "POST",
    body: JSON.stringify({ refUpdates: [{ name: "refs/heads/" + branch, oldObjectId: ref.objectId }], commits: [{ comment: "ci: update LocalMCP Hub Azure Pipelines runner template v11", changes: [{ changeType: existing ? "edit" : "add", item: { path: "/azure-pipelines.yml" }, newContent: { content: yaml, contentType: "rawtext" } }] }] })
  });
}
async function bootstrap(ctx: AzureContext, project: Project, repository: Repository, alias: string, pipelineName = "LocalMCP Hub Runner"): Promise<Pipeline> {
  await ensureRunnerYaml(ctx, project, repository);
  const created = await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/pipelines", { method: "POST", body: JSON.stringify({ name: pipelineName, folder: "\\\\", configuration: { type: "yaml", path: "/azure-pipelines.yml", repository: { id: repository.id, name: repository.name, type: "azureReposGit" } } }) });
  return { id: Number(created.id), name: String(created.name), folder: created.folder, url: created.url };
}
async function validateRunnerPipeline(ctx: AzureContext, project: Project, pipeline: Pipeline, repository: Repository) {
  const detail = await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/pipelines/" + pipeline.id);
  const configuration = detail.configuration || {};
  if (configuration.type !== "yaml" || configuration.path !== "/azure-pipelines.yml" || String(configuration.repository?.id || "") !== repository.id) {
    throw new Error("Azure Pipeline '" + pipeline.name + "' already exists but is not the LocalMCP Hub runner pipeline for repository '" + repository.name + "'. Choose another pipeline name or repository; the existing pipeline was not modified.");
  }
  return pipeline;
}
async function refreshPipelines(ctx: AzureContext, account: RtdbAccount, alias: string, env: any, discovery: Discovery, project: Project): Promise<Pipeline[]> {
  const pipelinesData = await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/pipelines");
  const list: Pipeline[] = (pipelinesData.value || []).map((p: any) => ({ id: Number(p.id), name: String(p.name), folder: p.folder, url: p.url }));
  discovery.pipelines[project.id] = list;
  await setLocalMcpCache(env, alias, { ...(account.localmcpgo_cache || {}), azure_devops: discovery });
  return list;
}
async function getPipelineDetail(ctx: AzureContext, project: Project, pipelineId: number) {
  return request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/pipelines/" + pipelineId);
}
async function readAzureRepoFile(ctx: AzureContext, project: Project, repository: Repository, filePath: string): Promise<{ content: string; branch: string } | null> {
  const branch = (repository.defaultBranch || "refs/heads/main").replace("refs/heads/", "");
  try {
    const item = await request(
      ctx,
      "/" + encodeURIComponent(project.name) + "/_apis/git/repositories/" + repository.id +
      "/items?path=" + encodeURIComponent(filePath) +
      "&includeContent=true&versionDescriptor.version=" + encodeURIComponent(branch) +
      "&versionDescriptor.versionType=branch"
    );
    return { content: typeof item?.content === "string" ? item.content : "", branch };
  } catch (error) {
    if (error instanceof Error && error.message.includes("HTTP 404")) return null;
    throw error;
  }
}
async function pushAzureRepoFile(ctx: AzureContext, project: Project, repository: Repository, filePath: string, content: string, commitMessage: string): Promise<{ action: "created" | "updated"; branch: string }> {
  const branch = (repository.defaultBranch || "refs/heads/main").replace("refs/heads/", "");
  const refs = await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/git/repositories/" + repository.id + "/refs?filter=heads/" + encodeURIComponent(branch));
  const ref = (refs.value || []).find((v: any) => v.name === "refs/heads/" + branch);
  if (!ref?.objectId) throw new Error("Could not resolve default branch '" + branch + "' for Azure Repos repository '" + repository.name + "'.");
  const existing = await readAzureRepoFile(ctx, project, repository, filePath);
  await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/git/repositories/" + repository.id + "/pushes", {
    method: "POST",
    body: JSON.stringify({
      refUpdates: [{ name: "refs/heads/" + branch, oldObjectId: ref.objectId }],
      commits: [{
        comment: commitMessage,
        changes: [{
          changeType: existing ? "edit" : "add",
          item: { path: filePath },
          newContent: { content, contentType: "rawtext" }
        }]
      }]
    })
  });
  return { action: existing ? "updated" : "created", branch };
}
async function deleteAzureRepoFile(ctx: AzureContext, project: Project, repository: Repository, filePath: string, commitMessage: string): Promise<boolean> {
  const branch = (repository.defaultBranch || "refs/heads/main").replace("refs/heads/", "");
  const existing = await readAzureRepoFile(ctx, project, repository, filePath);
  if (!existing) return false;
  const refs = await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/git/repositories/" + repository.id + "/refs?filter=heads/" + encodeURIComponent(branch));
  const ref = (refs.value || []).find((v: any) => v.name === "refs/heads/" + branch);
  if (!ref?.objectId) throw new Error("Could not resolve default branch '" + branch + "' for Azure Repos repository '" + repository.name + "'.");
  await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/git/repositories/" + repository.id + "/pushes", {
    method: "POST",
    body: JSON.stringify({
      refUpdates: [{ name: "refs/heads/" + branch, oldObjectId: ref.objectId }],
      commits: [{
        comment: commitMessage,
        changes: [{
          changeType: "delete",
          item: { path: filePath }
        }]
      }]
    })
  });
  return true;
}

async function deriveShutdownToken(token: string, alias: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("localmcp-runner-shutdown:" + alias));
  return Array.from(new Uint8Array(signature)).map(value => value.toString(16).padStart(2, "0")).join("");
}
async function ensureVariableGroup(ctx: AzureContext, project: Project, alias: string, hubUrls: string, token: string, pipelineId: number, optionalSecrets: Record<string, string> = {}) {
  const groupName = "LocalMCP-Hub-" + alias.replace(/[^A-Za-z0-9_.-]/g, "-");
  const query = await request(ctx, "/" + encodeURIComponent(project.id) + "/_apis/distributedtask/variablegroups?groupName=" + encodeURIComponent(groupName), {}, "7.1");
  let group = (query.value || []).find((v: any) => v.name === groupName);
  const variables: Record<string, { value?: string | null; isSecret: boolean }> = {};
  if (group?.variables && typeof group.variables === "object") {
    for (const [k, v] of Object.entries(group.variables as Record<string, any>)) {
      if (/^CF_TUNNEL_TOKEN(?:_[A-Z0-9_]+)?$/.test(k)) {
        variables[k] = v?.isSecret ? { isSecret: true } : { value: String(v?.value ?? ""), isSecret: false };
      }
    }
  }
  variables.HUB_URLS = { value: hubUrls, isSecret: true };
  variables.MCP_TOKEN = { value: token, isSecret: true };
  variables.MCP_SHUTDOWN_TOKEN = { value: await deriveShutdownToken(token, alias), isSecret: true };
  for (const key of OPTIONAL_TS_SECRETS) {
    const val = String(optionalSecrets[key] || "").trim();
    if (val) variables[key] = { value: val, isSecret: key !== "TS_TAGS" };
  }
  for (const [key, rawVal] of Object.entries(optionalSecrets)) {
    if (/^CF_TUNNEL_TOKEN(?:_[A-Z0-9_]+)?$/.test(key)) {
      const val = String(rawVal || "").trim();
      if (val) variables[key] = { value: val, isSecret: true };
    }
  }
  const payload = { name: groupName, type: "Vsts", description: "LocalMCP Hub runtime credentials for account " + alias, variables, variableGroupProjectReferences: [{ name: groupName, projectReference: { id: project.id, name: project.name } }] };
  if (group) group = await request(ctx, "/_apis/distributedtask/variablegroups/" + group.id, { method: "PUT", body: JSON.stringify({ ...group, ...payload }) }, "7.1");
  else group = await request(ctx, "/_apis/distributedtask/variablegroups", { method: "POST", body: JSON.stringify(payload) }, "7.1");
  await request(ctx, "/" + encodeURIComponent(project.id) + "/_apis/pipelines/pipelinepermissions/variablegroup/" + group.id, { method: "PATCH", body: JSON.stringify({ pipelines: [{ id: pipelineId, authorized: true }] }) }, "7.1-preview.1");
  return { id: Number(group.id), name: groupName, secret_values_returned: false, authorized: true, pipeline_id: pipelineId };
}

function pipelineStatus(run: any) {
  const rawStatus = String(run.status || run.state || "unknown").toLowerCase();
  const state = rawStatus === "notstarted" ? "queued" : rawStatus === "inprogress" ? "running" : rawStatus === "canceling" || rawStatus === "cancelling" ? "cancelling" : rawStatus;
  const result = String(run.result || "").toLowerCase();
  let templateParameters = run.templateParameters;
  if (!templateParameters && typeof run.parameters === "string") {
    try {
      const parsed = JSON.parse(run.parameters);
      templateParameters = parsed?.templateParameters || parsed;
    } catch { templateParameters = undefined; }
  } else if (!templateParameters && run.parameters && typeof run.parameters === "object") {
    templateParameters = run.parameters.templateParameters || run.parameters;
  }
  return { id: Number(run.id), name: run.buildNumber || run.name || run.definition?.name, state, result: result || null, status: state === "completed" ? (result || "completed") : state, created_at: run.queueTime || run.createdDate, started_at: run.startTime || run.startedDate, finished_at: run.finishTime || run.finishedDate, templateParameters, url: run._links?.web?.href || run.url };
}
async function findHubRunner(account: RtdbAccount, env: any, authContext: AuthContext, runnerId: string) {
  try {
    const hub = await callHubTool(HUB_TOOL_PREFIX + "list_runners", {}, account, authContext, String(secrets(account).MCP_TOKEN || env.MCP_TOKEN || ""), env.LOCALMCP_HUB, env.LOCALMCP_HUB_ORIGIN);
    let parsed: any = hub;
    if (Array.isArray(hub?.content)) {
      const text = hub.content.find((item: any) => item.type === "text")?.text;
      if (typeof text === "string") { try { parsed = JSON.parse(text); } catch { parsed = {}; } }
    }
    const runners = Array.isArray(parsed?.runners) ? parsed.runners : Array.isArray(parsed) ? parsed : [];
    const runner = runners.find((item: any) => item.runner_id === runnerId) || null;
    return { online: !!runner && String(runner.status || "").toLowerCase() === "online", runner, error: undefined as string | undefined };
  } catch (error) {
    return { online: null as boolean | null, runner: null, error: error instanceof Error ? error.message : "Hub status unavailable" };
  }
}

async function requestRunnerShutdown(account: RtdbAccount, env: any, authContext: AuthContext, runnerId: string, os: "linux" | "windows") {
  const hubState = await findHubRunner(account, env, authContext, runnerId);
  if (!hubState.online) return false;
  const command = os === "windows"
    ? `Start-Sleep -Seconds 1; Invoke-RestMethod -Uri http://127.0.0.1:8787/internal/shutdown -Method Post -Headers @{ Authorization = "Bearer $env:MCP_SHUTDOWN_TOKEN" }`
    : `sleep 1; curl -fsS -X POST -H "Authorization: Bearer $MCP_SHUTDOWN_TOKEN" http://127.0.0.1:8787/internal/shutdown`;
  await callHubTool(HUB_TOOL_PREFIX + "bash", { command, runner_id: runnerId, timeout_ms: 10000 }, account, authContext, String(secrets(account).MCP_TOKEN || env.MCP_TOKEN || ""), env.LOCALMCP_HUB, env.LOCALMCP_HUB_ORIGIN);
  return true;
}
async function timelineRecords(ctx: AzureContext, project: Project, runId: number) {
  try {
    const timeline = await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/build/builds/" + runId + "/timeline");
    return Array.isArray(timeline.records) ? timeline.records : [];
  } catch { return []; }
}
function timelineSummary(records: any[]) {
  return records.filter(record => ["Job", "Task"].includes(String(record.type))).map(record => ({
    id: record.id, parent_id: record.parentId, type: record.type, name: record.name,
    state: record.state, result: record.result, log_id: record.log?.id,
    error_count: record.errorCount || 0,
    errors: Array.isArray(record.issues) ? record.issues.filter((issue: any) => issue.type === "error").map((issue: any) => String(issue.message || "").slice(0, 500)) : []
  }));
}

async function runAzureHubToolInternal(name: string, args: Record<string, unknown>, account: RtdbAccount, alias: string, env: any, authContext: AuthContext) {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(alias)) throw new Error("Azure account alias must contain only letters, digits, dot, underscore or hyphen (maximum 64 characters) so it can be used safely as a Variable Group name.");
  const ctx = context(account);
  const discovery = await discover(ctx, account, alias, env);
  const project = chooseProject(discovery.projects, args.project);
  await ensureProjectResources(ctx, account, alias, env, discovery, project);
  const repositories = discovery.repositories[project.id] || [];
  if (name === "localmcp_hub_check_secrets") {
    const hubUrlConfig = effectiveHubUrls(account, env);
    const hubUrls = hubUrlConfig.value;
    const hubToken = String(secrets(account).MCP_TOKEN || env.MCP_TOKEN || "").trim();
    const optionalConfigured = [
      ...OPTIONAL_TS_SECRETS.filter(key => !!String(secrets(account)[key] || "").trim()),
      ...Object.keys(secrets(account)).filter(key => /^CF_TUNNEL_TOKEN(?:_[A-Z0-9_]+)?$/.test(key) && !!String(secrets(account)[key] || "").trim())
    ];
    return { provider: "azure", account: alias, organization: ctx.org, projects: discovery.projects.map(p => p.name), selected_project: project.name, repositories: repositories.map(r => r.name), pipelines: (discovery.pipelines[project.id] || []).map(p => ({ id: p.id, name: p.name })), credential_validated: true, hub_credentials_ready: !!hubUrls && hubToken.length >= 16, optional_configured_names: optionalConfigured, hub_urls_source: hubUrlConfig.source, missing_hub_secrets: [!hubUrls ? "HUB_URLS" : null, hubToken.length < 16 ? "MCP_TOKEN" : null].filter(Boolean), token_source: secrets(account).MCP_TOKEN ? "RTDB localmcpgo_secrets" : hubToken ? "Proxy runtime MCP_TOKEN" : null, credential_values_returned: false, cache: { discovered_at: new Date(discovery.discovered_at).toISOString(), ttl_seconds: CACHE_TTL_MS / 1000 } };
  }
  if (name === "localmcp_hub_list_workflows") {
    const pipelineList = await refreshPipelines(ctx, account, alias, env, discovery, project);
    const details = await Promise.all(pipelineList.map(async (p) => {
      try {
        const detail = await getPipelineDetail(ctx, project, p.id);
        const cfg = detail?.configuration || {};
        const yamlPath = typeof cfg.path === "string" ? cfg.path : null;
        return {
          id: p.id,
          name: p.name,
          type: cfg.type || "unknown",
          yaml_path: yamlPath,
          repository: cfg.repository?.name || null,
          is_default: p.name === DEFAULT_AZURE_PIPELINE_NAME || yamlPath === DEFAULT_AZURE_YAML_PATH,
          is_custom_managed: typeof yamlPath === "string" && isCustomAzureYamlPath(yamlPath),
          url: detail?._links?.web?.href || p.url || null
        };
      } catch {
        return {
          id: p.id,
          name: p.name,
          type: "unknown",
          yaml_path: null,
          repository: null,
          is_default: p.name === DEFAULT_AZURE_PIPELINE_NAME,
          is_custom_managed: false,
          url: p.url || null
        };
      }
    }));
    return {
      provider: "azure",
      account: alias,
      project: project.name,
      default_pipeline: DEFAULT_AZURE_PIPELINE_NAME,
      default_yaml_path: DEFAULT_AZURE_YAML_PATH,
      pipelines: details
    };
  }
  if (name === "localmcp_hub_get_workflow") {
    let pipelineList = discovery.pipelines[project.id] || [];
    const requestedPipelineName = typeof args.pipeline === "string" && args.pipeline.trim() ? args.pipeline.trim() : "";
    const requestedPipelineId = args.pipeline_id ? Number(args.pipeline_id) : 0;
    let pipeline = requestedPipelineId
      ? pipelineList.find(p => p.id === requestedPipelineId)
      : pipelineList.find(p => p.name === (requestedPipelineName || DEFAULT_AZURE_PIPELINE_NAME));
    if (!pipeline && (requestedPipelineId || requestedPipelineName)) {
      pipelineList = await refreshPipelines(ctx, account, alias, env, discovery, project);
      pipeline = requestedPipelineId
        ? pipelineList.find(p => p.id === requestedPipelineId)
        : pipelineList.find(p => p.name === requestedPipelineName);
    }
    let repo = chooseRepository(repositories, args.repository);
    let yamlPath = typeof args.yaml_path === "string" && args.yaml_path.trim()
      ? normalizeAzureYamlPath(args.yaml_path)
      : DEFAULT_AZURE_YAML_PATH;
    if (pipeline) {
      const detail = await getPipelineDetail(ctx, project, pipeline.id);
      const cfg = detail?.configuration || {};
      if (typeof cfg.path === "string" && cfg.path) yamlPath = cfg.path;
      const boundRepo = repositories.find(r => r.id === String(cfg.repository?.id || ""));
      if (boundRepo) repo = boundRepo;
    } else if (requestedPipelineId || requestedPipelineName) {
      throw new Error("Azure Pipeline '" + (requestedPipelineName || requestedPipelineId) + "' was not found in project '" + project.name + "'.");
    }
    const file = await readAzureRepoFile(ctx, project, repo, yamlPath);
    if (!file) throw new Error("YAML file '" + yamlPath + "' was not found in Azure Repos repository '" + repo.name + "'.");
    const validation = validateAzureRunnerYaml(file.content);
    return {
      provider: "azure",
      account: alias,
      project: project.name,
      repository: repo.name,
      pipeline: pipeline ? { id: pipeline.id, name: pipeline.name } : null,
      yaml_path: yamlPath,
      branch: file.branch,
      is_default: yamlPath === DEFAULT_AZURE_YAML_PATH || pipeline?.name === DEFAULT_AZURE_PIPELINE_NAME,
      is_custom_managed: isCustomAzureYamlPath(yamlPath),
      handover_compatible: validation.valid,
      validation_errors: validation.errors,
      yaml_content: file.content
    };
  }
  if (name === "localmcp_hub_upsert_workflow") {
    const pipelineName = typeof args.pipeline === "string" ? args.pipeline.trim() : "";
    if (!pipelineName) throw new Error("pipeline name is required for Azure DevOps custom workflow creation/update.");
    if (pipelineName === DEFAULT_AZURE_PIPELINE_NAME) {
      throw new Error("Cannot overwrite default pipeline '" + DEFAULT_AZURE_PIPELINE_NAME + "'. Choose a custom pipeline name.");
    }
    const yamlPath = typeof args.yaml_path === "string" && args.yaml_path.trim()
      ? normalizeAzureYamlPath(args.yaml_path)
      : deriveCustomAzureYamlPath(pipelineName);
    if (!isCustomAzureYamlPath(yamlPath)) {
      throw new Error("Custom Azure yaml_path must match '/pipelines/hub-runner-<name>.yml' or '/azure-pipelines-<name>.yml' (cannot overwrite '/azure-pipelines.yml').");
    }
    const yamlContent = typeof args.yaml_content === "string" ? args.yaml_content : "";
    const validation = validateAzureRunnerYaml(yamlContent);
    if (!validation.valid) {
      throw new Error("Raw Azure Pipeline YAML failed LocalMCP Hub handover validation: " + validation.errors.join(" "));
    }
    const repo = chooseRepository(repositories, args.repository);
    const commitMessage = typeof args.commit_message === "string" && args.commit_message.trim()
      ? args.commit_message.trim().slice(0, 200)
      : "ci: upsert custom LocalMCP Hub Azure pipeline " + yamlPath;
    const pushRes = await pushAzureRepoFile(ctx, project, repo, yamlPath, yamlContent, commitMessage);
    const pipelineList = await refreshPipelines(ctx, account, alias, env, discovery, project);
    let pipeline = pipelineList.find(p => p.name === pipelineName);
    let pipelineAction: "created" | "existing" = "existing";
    if (!pipeline) {
      const created = await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/pipelines", {
        method: "POST",
        body: JSON.stringify({
          name: pipelineName,
          folder: "\\",
          configuration: {
            type: "yaml",
            path: yamlPath,
            repository: { id: repo.id, name: repo.name, type: "azureReposGit" }
          }
        })
      });
      pipeline = { id: Number(created.id), name: String(created.name), folder: created.folder, url: created.url };
      pipelineAction = "created";
      discovery.pipelines[project.id] = [...pipelineList, pipeline];
      await setLocalMcpCache(env, alias, { ...(account.localmcpgo_cache || {}), azure_devops: discovery });
    } else {
      const detail = await getPipelineDetail(ctx, project, pipeline.id);
      const cfg = detail?.configuration || {};
      if (cfg.type !== "yaml" || cfg.path !== yamlPath || String(cfg.repository?.id || "") !== repo.id) {
        throw new Error("Azure Pipeline '" + pipelineName + "' already exists with a different YAML path (" + String(cfg.path || "unknown") + ") or repository. Choose another pipeline name.");
      }
    }
    const hubUrls = effectiveHubUrls(account, env).value;
    const token = String(secrets(account).MCP_TOKEN || env.MCP_TOKEN || "").trim();
    const variableGroup = hubUrls && token.length >= 16
      ? await ensureVariableGroup(ctx, project, alias, hubUrls, token, pipeline.id, secrets(account))
      : null;
    return {
      provider: "azure",
      account: alias,
      project: project.name,
      repository: repo.name,
      pipeline: { id: pipeline.id, name: pipeline.name },
      yaml_path: yamlPath,
      branch: pushRes.branch,
      file_action: pushRes.action,
      pipeline_action: pipelineAction,
      variable_group: variableGroup,
      handover_compatible: true
    };
  }
  if (name === "localmcp_hub_delete_workflow") {
    const requestedPipelineId = args.pipeline_id ? Number(args.pipeline_id) : 0;
    const requestedPipelineName = typeof args.pipeline === "string" ? args.pipeline.trim() : "";
    if (!requestedPipelineId && !requestedPipelineName) {
      throw new Error("pipeline or pipeline_id is required to delete a custom Azure pipeline.");
    }
    const pipelineList = await refreshPipelines(ctx, account, alias, env, discovery, project);
    const pipeline = requestedPipelineId
      ? pipelineList.find(p => p.id === requestedPipelineId)
      : pipelineList.find(p => p.name === requestedPipelineName);
    if (!pipeline) throw new Error("Azure Pipeline '" + (requestedPipelineName || requestedPipelineId) + "' was not found.");
    if (pipeline.name === DEFAULT_AZURE_PIPELINE_NAME) {
      throw new Error("Refusing to delete default pipeline '" + DEFAULT_AZURE_PIPELINE_NAME + "'.");
    }
    const detail = await getPipelineDetail(ctx, project, pipeline.id);
    const cfg = detail?.configuration || {};
    const yamlPath = typeof cfg.path === "string" ? cfg.path : "";
    if (!yamlPath || yamlPath === DEFAULT_AZURE_YAML_PATH || !isCustomAzureYamlPath(yamlPath)) {
      throw new Error("Refusing to delete pipeline '" + pipeline.name + "': its YAML path ('" + (yamlPath || "unknown") + "') is not a custom Hub runner path.");
    }
    await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/build/definitions/" + pipeline.id, { method: "DELETE" });
    let fileDeleted = false;
    if (args.delete_file !== false) {
      const boundRepo = repositories.find(r => r.id === String(cfg.repository?.id || "")) || chooseRepository(repositories, args.repository);
      const commitMessage = typeof args.commit_message === "string" && args.commit_message.trim()
        ? args.commit_message.trim().slice(0, 200)
        : "ci: delete custom LocalMCP Hub Azure pipeline " + yamlPath;
      fileDeleted = await deleteAzureRepoFile(ctx, project, boundRepo, yamlPath, commitMessage);
    }
    discovery.pipelines[project.id] = pipelineList.filter(p => p.id !== pipeline.id);
    await setLocalMcpCache(env, alias, { ...(account.localmcpgo_cache || {}), azure_devops: discovery });
    return {
      provider: "azure",
      account: alias,
      project: project.name,
      pipeline_id: pipeline.id,
      pipeline_name: pipeline.name,
      yaml_path: yamlPath,
      pipeline_deleted: true,
      file_deleted: fileDeleted
    };
  }
  if (name === "localmcp_hub_start") {
    let repo = chooseRepository(repositories, args.repository);
    let pipelineList = discovery.pipelines[project.id] || [];
    const pipelineName = typeof args.pipeline === "string" && args.pipeline.trim() ? args.pipeline.trim() : DEFAULT_AZURE_PIPELINE_NAME;
    const isDefaultPipeline = !args.pipeline_id && pipelineName === DEFAULT_AZURE_PIPELINE_NAME;
    let pipeline = args.pipeline_id ? pipelineList.find(p => p.id === Number(args.pipeline_id)) : pipelineList.find(p => p.name === pipelineName);
    let pipelineYamlPath = DEFAULT_AZURE_YAML_PATH;
    if (isDefaultPipeline) {
      if (!pipeline) {
        pipeline = await bootstrap(ctx, project, repo, alias, pipelineName);
        await validateRunnerPipeline(ctx, project, pipeline, repo);
        discovery.pipelines[project.id] = [...pipelineList, pipeline];
        await setLocalMcpCache(env, alias, { ...(account.localmcpgo_cache || {}), azure_devops: discovery });
      } else await validateRunnerPipeline(ctx, project, pipeline, repo);
      await ensureRunnerYaml(ctx, project, repo);
    } else {
      if (!pipeline) {
        pipelineList = await refreshPipelines(ctx, account, alias, env, discovery, project);
        pipeline = args.pipeline_id ? pipelineList.find(p => p.id === Number(args.pipeline_id)) : pipelineList.find(p => p.name === pipelineName);
      }
      if (!pipeline) {
        throw new Error("Custom Azure Pipeline '" + (args.pipeline_id || pipelineName) + "' was not found. Use localmcp_hub_upsert_workflow to create it first.");
      }
      const detail = await getPipelineDetail(ctx, project, pipeline.id);
      const cfg = detail?.configuration || {};
      if (cfg.type !== "yaml" || typeof cfg.path !== "string" || !cfg.path) {
        throw new Error("Azure Pipeline '" + pipeline.name + "' is not a YAML pipeline.");
      }
      pipelineYamlPath = cfg.path;
      const boundRepo = repositories.find(r => r.id === String(cfg.repository?.id || ""));
      if (boundRepo) repo = boundRepo;
    }
    const os = args.os === "windows" ? "windows" : "linux";
    const requestedDuration = Number(args.duration_seconds ?? 3000);
    if (!Number.isInteger(requestedDuration) || requestedDuration < 60) throw new Error("duration_seconds must be an integer of at least 60 seconds.");
    const duration = Math.min(3300, requestedDuration);
    const runnerName = typeof args.runner_name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(args.runner_name) ? args.runner_name : "localmcp";
    const baseRunnerTags = typeof args.runner_tags === "string" && /^[A-Za-z0-9_:.,-]{1,300}$/.test(args.runner_tags) ? args.runner_tags : "go";
    const routingTags: string[] = [];
    if (!isDefaultPipeline) {
      routingTags.push("pipeline_id:" + pipeline.id);
      if (/^[A-Za-z0-9_.-]{1,64}$/.test(project.name)) routingTags.push("project:" + project.name);
      if (/^[A-Za-z0-9_.-]{1,64}$/.test(repo.name)) routingTags.push("azrepo:" + repo.name);
    }
    const runnerTags = routingTags.length ? appendRoutingTags(baseRunnerTags, routingTags) : baseRunnerTags;
    const hubUrlConfig = effectiveHubUrls(account, env);
    const hubUrls = hubUrlConfig.value;
    const token = String(secrets(account).MCP_TOKEN || env.MCP_TOKEN || "").trim();
    if (!hubUrls || token.length < 16) throw new Error("Azure runner requires an effective Hub URL and MCP_TOKEN in RTDB or Proxy runtime.");
    const variableGroup = await ensureVariableGroup(ctx, project, alias, hubUrls, token, pipeline.id, secrets(account));
    const predecessorId = typeof args.predecessor_id === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(args.predecessor_id.trim()) ? args.predecessor_id.trim() : "none";
    const generationRaw = args.generation === undefined ? 1 : Number(args.generation);
    const generation = Number.isInteger(generationRaw) && generationRaw >= 1 ? generationRaw : 1;
    const handoverAfterRaw = args.handover_after === undefined ? 0 : Number(args.handover_after);
    const handoverAfter = Number.isInteger(handoverAfterRaw) ? handoverAfterRaw : 0;
    const idleTimeoutRaw = args.idle_timeout === undefined ? 0 : Number(args.idle_timeout);
    const idleTimeout = Number.isInteger(idleTimeoutRaw) && idleTimeoutRaw >= 0 ? idleTimeoutRaw : 0;
    const rawSyncWorkspace = typeof args.sync_workspace === "string" ? args.sync_workspace.trim().toLowerCase() : "off";
    const syncWorkspace = rawSyncWorkspace === "source" || rawSyncWorkspace === "full" ? rawSyncWorkspace : "off";
    const run = await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/pipelines/" + pipeline.id + "/runs", { method: "POST", body: JSON.stringify({ resources: { repositories: { self: { refName: repo.defaultBranch || "refs/heads/main" } } }, templateParameters: { os, runner_name: runnerName, runner_tags: runnerTags, duration_seconds: duration, account_alias: alias, source_ref: typeof args.source_ref === "string" && /^[A-Za-z0-9_./-]{1,128}$/.test(args.source_ref) ? args.source_ref : "main", predecessor_id: predecessorId, generation, handover_after: handoverAfter, idle_timeout: idleTimeout, ...(isDefaultPipeline || syncWorkspace !== "off" ? { sync_workspace: syncWorkspace } : {}) } }) });
    const runId = Number(run.id);
    const runnerId = (os === "windows" ? "az-win-" : "az-linux-") + runId;
    const build = await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/build/builds/" + runId);
    const hubState = await findHubRunner(account, env, authContext, runnerId);
    const runStatus = pipelineStatus(build);
    return { provider: "azure", account: alias, project: project.name, repository: repo.name, pipeline: { id: pipeline.id, name: pipeline.name, yaml_path: pipelineYamlPath }, variable_group: variableGroup, run_id: runId, runner_id: runnerId, os, runner_name: runnerName, runner_tags: ["provider:azure", "os:" + os, "account:" + alias, "run:" + runId, "name:" + runnerName, ...runnerTags.split(",")], duration_seconds: duration, ...runStatus, status: runStatus.state === "running" && !hubState.online ? "starting" : runStatus.status, runner_online: hubState.online, hub_runner: hubState.runner, ...(hubState.error ? { hub_error: hubState.error } : {}), workflow_url: build._links?.web?.href || build.url };
  }
  const pipelineList = discovery.pipelines[project.id] || [];
  const pipeline = args.pipeline_id
    ? pipelineList.find(p => p.id === Number(args.pipeline_id))
    : pipelineList.find(p => p.name === (typeof args.pipeline === "string" ? args.pipeline : "LocalMCP Hub Runner"));
  if (!pipeline && name !== "localmcp_hub_runs") throw new Error("LocalMCP Hub Azure Pipeline was not found. Start a runner with a selected repository to bootstrap it.");
  if (name === "localmcp_hub_runs") {
    const selected = pipeline ? [pipeline] : pipelineList;
    const values = await Promise.all(selected.map(async p => {
      const data = await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/build/builds?definitions=" + p.id + "&$top=20");
      return (data.value || []).map((run: any) => ({ pipeline_id: p.id, pipeline_name: p.name, ...pipelineStatus(run) }));
    }));
    return { provider: "azure", account: alias, project: project.name, runs: values.flat() };
  }
  const runId = Number(args.run_id);
  if (!Number.isSafeInteger(runId) || runId <= 0) throw new Error("run_id must be a positive Azure Pipeline run ID.");
  if (name === "localmcp_hub_status") {
    const run = await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/build/builds/" + runId);
    const runnerId = typeof args.runner_id === "string" && /^az-(?:linux|win)-[A-Za-z0-9-]+$/.test(args.runner_id)
      ? args.runner_id
      : (String(run.templateParameters?.os || "linux") === "windows" ? "az-win-" : "az-linux-") + runId;
    const hubState = await findHubRunner(account, env, authContext, runnerId);
    const runStatus = pipelineStatus(run);
    const effectiveStatus = runStatus.state === "running" && !hubState.online ? "starting" : runStatus.status;
    const records = await timelineRecords(ctx, project, runId);
    return { provider: "azure", account: alias, project: project.name, pipeline_id: pipeline!.id, run_id: runId, runner_id: runnerId, ...runStatus, status: effectiveStatus, runner_online: hubState.online, runner_never_connected: runStatus.state === "completed" && !hubState.runner, hub_runner: hubState.runner, timeline: timelineSummary(records), ...(hubState.error ? { hub_error: hubState.error } : {}), note: "Azure Pipeline state and Hub runner registration are joined at read time; only a registered online Hub runner is ready for MCP execution." };
  }
  if (name === "localmcp_hub_stop") {
    const run = await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/build/builds/" + runId);
    if (String(run.status || run.state).toLowerCase() === "completed") return { provider: "azure", run_id: runId, cancel_requested: false, reason: "Pipeline run is already completed." };
    const os = String(run.templateParameters?.os || "linux") === "windows" ? "windows" : "linux";
    const runnerId = typeof args.runner_id === "string" && /^az-(?:linux|win)-[A-Za-z0-9-]+$/.test(args.runner_id) ? args.runner_id : (os === "windows" ? "az-win-" : "az-linux-") + runId;
    try {
      if (await requestRunnerShutdown(account, env, authContext, runnerId, os)) return { provider: "azure", run_id: runId, runner_id: runnerId, graceful_shutdown_requested: true, cancel_requested: false };
    } catch { /* Fall back to Azure cancellation if the runner cannot be reached. */ }
    await request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/build/builds/" + runId, { method: "PATCH", body: JSON.stringify({ status: "cancelling" }) });
    return { provider: "azure", run_id: runId, runner_id: runnerId, graceful_shutdown_requested: false, cancel_requested: true };
  }
  if (name === "localmcp_hub_logs") {
    const logId = Number(args.log_id);
    if (!Number.isSafeInteger(logId) || logId <= 0) {
      const [logs, records] = await Promise.all([
        request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/build/builds/" + runId + "/logs"),
        timelineRecords(ctx, project, runId)
      ]);
      return { provider: "azure", account: alias, project: project.name, pipeline_id: pipeline!.id, run_id: runId, logs: logs.value || [], timeline: timelineSummary(records), note: "Supply log_id to read log content. Logs are fetched statelessly in bounded line ranges; timeline entries identify the job and step associated with each log." };
    }
    const startLine = Math.max(1, Math.floor(Number(args.start_line || 1)));
    const endLine = Math.min(startLine + MAX_LOG_LINES - 1, Math.max(startLine, Math.floor(Number(args.end_line || startLine + MAX_LOG_LINES - 1))));
    const [content, records] = await Promise.all([
      request(ctx, "/" + encodeURIComponent(project.name) + "/_apis/build/builds/" + runId + "/logs/" + logId + "?startLine=" + startLine + "&endLine=" + endLine, { headers: { Accept: "text/plain" } }),
      timelineRecords(ctx, project, runId)
    ]);
    const text = typeof content === "string" ? content : JSON.stringify(content);
    const lines = text.replace(/\r?\n$/, "").split(/\r?\n/).filter((line: string) => line.length > 0);
    const requestedLines = endLine - startLine + 1;
    const hasMore = lines.length >= requestedLines;
    const record = records.find((item: any) => Number(item.log?.id) === logId);
    const parent = record?.parentId ? records.find((item: any) => item.id === record.parentId) : undefined;
    return { provider: "azure", account: alias, project: project.name, pipeline_id: pipeline!.id, run_id: runId, log_id: logId, job_id: parent?.id || (record?.type === "Job" ? record.id : null), job_name: parent?.name || (record?.type === "Job" ? record.name : null), step_name: record?.type === "Task" ? record.name : null, step_result: record?.result || null, errors: Array.isArray(record?.issues) ? record.issues.filter((issue: any) => issue.type === "error").map((issue: any) => String(issue.message || "").slice(0, 500)) : [], start_line: startLine, end_line: endLine, lines, nextStartLine: hasMore ? endLine + 1 : null, next_start_line: hasMore ? endLine + 1 : null, complete: !hasMore };
  }
  throw new Error("Unsupported Azure DevOps Hub operation: " + name);
}

export async function runAzureHubTool(name: string, args: Record<string, unknown>, account: RtdbAccount, alias: string, env: any, authContext: AuthContext = { method: "static_token", subject: "azure-hub-control" }) {
  try {
    return await runAzureHubToolInternal(name, args, account, alias, env, authContext);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/HTTP (401|403|404)\b/.test(message)) {
      try { await setLocalMcpCache(env, alias, { ...(account.localmcpgo_cache || {}), azure_devops: null }); } catch { /* Preserve the original Azure API error. */ }
    }
    throw error;
  }
}

export async function syncAzureVariableGroupSecret(
  account: RtdbAccount,
  alias: string,
  env: any,
  options: { project?: string; secretName: string; value: string; isSecret?: boolean; pipelineId?: number }
) {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(alias)) {
    throw new Error("Azure account alias must contain only letters, digits, dot, underscore or hyphen (maximum 64 characters).");
  }
  const secretName = String(options.secretName || "").trim();
  if (!/^[A-Z_][A-Z0-9_]{0,99}$/.test(secretName)) {
    throw new Error("secretName must use uppercase letters, digits, and underscores (1-100 characters).");
  }
  const value = String(options.value || "");
  if (!value) throw new Error("Secret value must be non-empty.");

  const ctx = context(account);
  const discovery = await discover(ctx, account, alias, env);
  const project = chooseProject(discovery.projects, options.project);
  const groupName = "LocalMCP-Hub-" + alias.replace(/[^A-Za-z0-9_.-]/g, "-");
  const query = await request(
    ctx,
    "/" + encodeURIComponent(project.id) + "/_apis/distributedtask/variablegroups?groupName=" + encodeURIComponent(groupName),
    {},
    "7.1"
  );
  let group = (query.value || []).find((v: any) => v.name === groupName);
  const variables: Record<string, { value?: string | null; isSecret: boolean }> = {};
  if (group?.variables && typeof group.variables === "object") {
    for (const [k, v] of Object.entries(group.variables as Record<string, any>)) {
      variables[k] = v?.isSecret ? { isSecret: true } : { value: String(v?.value ?? ""), isSecret: false };
    }
  }
  variables[secretName] = { value, isSecret: options.isSecret !== false };
  const payload = {
    name: groupName,
    type: "Vsts",
    description: "LocalMCP Hub runtime credentials for account " + alias,
    variables,
    variableGroupProjectReferences: [{ name: groupName, projectReference: { id: project.id, name: project.name } }]
  };
  if (group) {
    group = await request(ctx, "/_apis/distributedtask/variablegroups/" + group.id, { method: "PUT", body: JSON.stringify({ ...group, ...payload }) }, "7.1");
  } else {
    group = await request(ctx, "/_apis/distributedtask/variablegroups", { method: "POST", body: JSON.stringify(payload) }, "7.1");
  }
  if (options.pipelineId && Number.isSafeInteger(options.pipelineId) && options.pipelineId > 0) {
    await request(
      ctx,
      "/" + encodeURIComponent(project.id) + "/_apis/pipelines/pipelinepermissions/variablegroup/" + group.id,
      { method: "PATCH", body: JSON.stringify({ pipelines: [{ id: options.pipelineId, authorized: true }] }) },
      "7.1-preview.1"
    );
  }
  return {
    group_id: Number(group.id),
    group_name: groupName,
    project: project.name,
    secret_name: secretName,
    updated: true,
    value_returned: false
  };
}
