import {describe,it,expect} from "vitest";
import {isValidRedirectUri,handleOAuthRequest} from "../src/auth/oauth-server";
import {sha256Base64Url} from "../src/utils/crypto";
function kv(){const m=new Map<string,string>();return {m,get:async(k:string)=>m.get(k)??null,put:async(k:string,v:string)=>m.set(k,v),delete:async(k:string)=>m.delete(k)} as any;}
describe("OAuth redirect validation and registration",()=>{
 it.each(["https://any.example/callback","http://localhost:8787/cb","cursor://oauth/callback","vscode://callback"])("accepts %s",x=>expect(isValidRedirectUri(x)).toBe(true));
 it.each(["javascript:alert(1)","data:text/html,x","https://host/cb#fragment","not a url"])("rejects %s",x=>expect(isValidRedirectUri(x)).toBe(false));
 it("stores only a hash of a DCR client secret",async()=>{const OAUTH_KV=kv(),env:any={OAUTH_KV};const r=await handleOAuthRequest(new Request("https://proxy/register",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({client_name:"test",redirect_uris:["cursor://cb"],token_endpoint_auth_method:"client_secret_post"})}),env);expect(r.status).toBe(201);const data:any=await r.json();const stored=OAUTH_KV.m.get("oauth:dcr:"+data.client_id);expect(stored).not.toContain(data.client_secret);expect(JSON.parse(stored).client_secret_hash).toBeTruthy();expect(JSON.parse(stored).redirect_uris).toEqual(["cursor://cb"]);});

 it("accepts any registered callback URI but rejects an unregistered redirect",async()=>{
  const OAUTH_KV=kv(),env:any={OAUTH_KV};
  const registration=await handleOAuthRequest(new Request("https://proxy/register",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({client_name:"test",redirect_uris:["https://client.example/callback","cursor://oauth/callback"],token_endpoint_auth_method:"none"})}),env);
  const client:any=await registration.json();
  const url=new URL("https://proxy/authorize");
  for(const [k,v] of Object.entries({response_type:"code",client_id:client.client_id,redirect_uri:"https://attacker.example/callback",code_challenge:"challenge",code_challenge_method:"S256"}))url.searchParams.set(k,v);
  expect((await handleOAuthRequest(new Request(url),env)).status).toBe(400);
  url.searchParams.set("redirect_uri","cursor://oauth/callback");
  expect((await handleOAuthRequest(new Request(url),env)).status).toBe(200);
 });
 it("completes static authorization code + PKCE + refresh rotation",async()=>{
  const OAUTH_KV=kv(),env:any={OAUTH_KV,MCP_TOKEN:"approval-secret",MCP_OAUTH_CLIENT_ID:"github-mcp-client",MCP_OAUTH_CLIENT_SECRET:"oauth-client-secret-long-enough",PUBLIC_ORIGIN:"https://proxy.example"};
  const verifier="verifier-string-with-sufficient-entropy-0123456789",challenge=await sha256Base64Url(verifier);
  const url=new URL("https://proxy.example/authorize");for(const [k,v] of Object.entries({response_type:"code",client_id:env.MCP_OAUTH_CLIENT_ID,redirect_uri:"https://client.example/callback",code_challenge:challenge,code_challenge_method:"S256",state:"state123"}))url.searchParams.set(k,v);
  const get=await handleOAuthRequest(new Request(url),env);expect(get.status).toBe(200);
  const cookie=(get.headers.get("Set-Cookie")||"").split(";")[0],html=await get.text(),csrf=/name="csrf" value="([^"]+)"/.exec(html)?.[1]||"";
  const body=new URLSearchParams({csrf,client_id:env.MCP_OAUTH_CLIENT_ID,redirect_uri:"https://client.example/callback",state:"state123",code_challenge:challenge,code_challenge_method:"S256",approval_token:env.MCP_TOKEN});
  const approve=await handleOAuthRequest(new Request("https://proxy.example/authorize",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Cookie:cookie||""},body}),env);
  expect(approve.status).toBe(302);const code=new URL(approve.headers.get("Location")!).searchParams.get("code")!;
  const tokenBody=new URLSearchParams({grant_type:"authorization_code",client_id:env.MCP_OAUTH_CLIENT_ID,client_secret:env.MCP_OAUTH_CLIENT_SECRET,redirect_uri:"https://client.example/callback",code,code_verifier:verifier});
  const tokenResponse=await handleOAuthRequest(new Request("https://proxy.example/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:tokenBody}),env);
  expect(tokenResponse.status).toBe(200);const tokens:any=await tokenResponse.json();expect(tokens.access_token).toMatch(/^mcp_at_/);expect(tokens.refresh_token).toMatch(/^mcp_rt_/);
  const refresh=await handleOAuthRequest(new Request("https://proxy.example/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({grant_type:"refresh_token",client_id:env.MCP_OAUTH_CLIENT_ID,client_secret:env.MCP_OAUTH_CLIENT_SECRET,refresh_token:tokens.refresh_token})}),env);
  const rotated:any=await refresh.json();expect(refresh.status).toBe(200);expect(rotated.refresh_token).not.toBe(tokens.refresh_token);
 });

 it("approves via single-use KV CSRF fallback when cookie is missing and trims approval_token",async()=>{
  const OAUTH_KV=kv(),env:any={OAUTH_KV,MCP_TOKEN:"approval-secret",MCP_OAUTH_CLIENT_ID:"github-mcp-client",MCP_OAUTH_CLIENT_SECRET:"oauth-client-secret-long-enough",PUBLIC_ORIGIN:"https://proxy.example"};
  const verifier="verifier-string-with-sufficient-entropy-0123456789",challenge=await sha256Base64Url(verifier);
  const url=new URL("https://proxy.example/authorize");for(const [k,v] of Object.entries({response_type:"code",client_id:env.MCP_OAUTH_CLIENT_ID,redirect_uri:"https://client.example/callback",code_challenge:challenge,code_challenge_method:"S256",state:"s1"}))url.searchParams.set(k,v);
  const get=await handleOAuthRequest(new Request(url),env);expect(get.status).toBe(200);
  const html=await get.text(),csrf=/name="csrf" value="([^"]+)"/.exec(html)?.[1]||"";
  const body=new URLSearchParams({csrf,client_id:env.MCP_OAUTH_CLIENT_ID,redirect_uri:"https://client.example/callback",state:"s1",code_challenge:challenge,code_challenge_method:"S256",approval_token:"  "+env.MCP_TOKEN+"\n"});
  // No Cookie header (e.g., isolated OAuth popup / WebView)
  const approve=await handleOAuthRequest(new Request("https://proxy.example/authorize",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body}),env);
  expect(approve.status).toBe(302);
  // Replaying same CSRF without cookie must fail (single-use)
  const replay=await handleOAuthRequest(new Request("https://proxy.example/authorize",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body}),env);
  expect(replay.status).toBe(403);
  expect(await replay.text()).toContain("CSRF");
 });
 it("returns distinct error when approval_token mismatches",async()=>{
  const OAUTH_KV=kv(),env:any={OAUTH_KV,MCP_TOKEN:"approval-secret",MCP_OAUTH_CLIENT_ID:"github-mcp-client",PUBLIC_ORIGIN:"https://proxy.example"};
  const url=new URL("https://proxy.example/authorize");for(const [k,v] of Object.entries({response_type:"code",client_id:env.MCP_OAUTH_CLIENT_ID,redirect_uri:"https://client.example/callback",code_challenge:"challenge123",code_challenge_method:"S256"}))url.searchParams.set(k,v);
  const get=await handleOAuthRequest(new Request(url),env);
  const cookie=(get.headers.get("Set-Cookie")||"").split(";")[0],html=await get.text(),csrf=/name="csrf" value="([^"]+)"/.exec(html)?.[1]||"";
  const body=new URLSearchParams({csrf,client_id:env.MCP_OAUTH_CLIENT_ID,redirect_uri:"https://client.example/callback",code_challenge:"challenge123",code_challenge_method:"S256",approval_token:"wrong-token"});
  const res=await handleOAuthRequest(new Request("https://proxy.example/authorize",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Cookie:cookie||""},body}),env);
  expect(res.status).toBe(403);
  expect(await res.text()).toContain("MCP_TOKEN mismatch");
 });

 it("fails closed with 503 when MCP_TOKEN is empty and blocks cookie CSRF replay",async()=>{
  const OAUTH_KV=kv(),envEmpty:any={OAUTH_KV,MCP_TOKEN:"   ",MCP_OAUTH_CLIENT_ID:"github-mcp-client",PUBLIC_ORIGIN:"https://proxy.example"};
  const failClosed=await handleOAuthRequest(new Request("https://proxy.example/authorize",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({csrf:"x",approval_token:""})}),envEmpty);
  expect(failClosed.status).toBe(503);

  const env:any={OAUTH_KV,MCP_TOKEN:"approval-secret",MCP_OAUTH_CLIENT_ID:"github-mcp-client",PUBLIC_ORIGIN:"https://proxy.example"};
  const url=new URL("https://proxy.example/authorize");for(const [k,v] of Object.entries({response_type:"code",client_id:env.MCP_OAUTH_CLIENT_ID,redirect_uri:"https://client.example/callback",code_challenge:"chal123",code_challenge_method:"S256"}))url.searchParams.set(k,v);
  const get=await handleOAuthRequest(new Request(url),env);
  expect(get.headers.get("Cache-Control")).toBe("no-store");
  expect(get.headers.get("X-Frame-Options")).toBe("DENY");
  const cookie=(get.headers.get("Set-Cookie")||"").split(";")[0],html=await get.text(),csrf=/name="csrf" value="([^"]+)"/.exec(html)?.[1]||"";
  const body=new URLSearchParams({csrf,client_id:env.MCP_OAUTH_CLIENT_ID,redirect_uri:"https://client.example/callback",code_challenge:"chal123",code_challenge_method:"S256",approval_token:env.MCP_TOKEN});
  const ok=await handleOAuthRequest(new Request("https://proxy.example/authorize",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Cookie:cookie||""},body}),env);
  expect(ok.status).toBe(302);
  expect(ok.headers.get("Set-Cookie")).toContain("Max-Age=0");
  // Replaying with the same cookie + csrf must fail (single-use enforced via KV)
  const replay=await handleOAuthRequest(new Request("https://proxy.example/authorize",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Cookie:cookie||""},body}),env);
  expect(replay.status).toBe(403);
 });
});
