import type { Elysia } from "elysia";
import { afterEach, expect, test } from "bun:test";
import { createXingchiKeyCreationRoutes, resetXingchiKeyCreationFlowsForTests, type XingchiKeyCreationDependencies } from "../../../src/console/quota/xingchi-key-creation";
import type { ProviderAccountResponse } from "../../../src/console/providers/catalog/contracts";

const token = `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now()/1000)+3600, email: "person@example.com" })).toString("base64url")}.synthetic-signature`;
const access = {
  id: "session-key",
  tenantId: "tenant-a",
  scopes: ["dashboard:read", "dashboard:write"] as const,
  admissionIdentity: "console-user-a",
};
const account = {
  id: "account-a", providerId: "xingchi", tenantId: "tenant-a", label: "New key",
  accountEmail: null, credentialKind: "api_key", status: "active", maxInflight: null,
  networkPoolId: null, bypassProxy: false,
  usageToday: { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  usageAllTime: { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  createdAt: new Date(0).toISOString(),
} satisfies ProviderAccountResponse;
const options = {
  categories: [{ id: "anthropic", groups: [{ id: "group-1", name: "Claude", platform: "claude", rateMultiplier: 1 }]}],
};

function harness(overrides: Partial<XingchiKeyCreationDependencies> = {}) {
  const calls: Array<{ url: string; method: string; body?: unknown; authorization?: string }> = [];
  const dependencies: XingchiKeyCreationDependencies = {
    accessResolver: () => access,
    resolvePeerAddress: () => "127.0.0.1",
    browserAvailable: true,
    browser: {
      start: async ({ onSession }) => {
        await onSession({ accessToken: token, refreshToken: null });
        return { cancel: async () => undefined };
      },
    },
    fetcher: Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}), ...(new Headers(init?.headers).get("authorization") ? { authorization: new Headers(init?.headers).get("authorization")! } : {}) });
      if (url.endsWith("/user/profile")) return Response.json({ code: 0, data: { email: "person@example.com", allowed_groups: {} } });
      if (url.endsWith("/groups/available")) return Response.json({ code: 0, data: options.categories[0]!.groups });
      if (url.endsWith("/groups/rates")) return Response.json({});
      if (method === "POST") return Response.json({ id: "vendor-key-id", name: "New key", key: "raw-generated-key" });
      if (method === "DELETE") return Response.json({ ok: true });
      return Response.json({ keys: [] });
    }, { preconnect: fetch.preconnect }),
    vendorSessions: { reconnect: async()=>null, delete: async()=>false, save: async () => ({id:"vendor-session",email:"person@example.com",status:"connected",connectedAt:new Date().toISOString()}), list: async () => [], tokens: async () => [{id:"vendor-session",email:"person@example.com",access:token,refresh:"",expiresAt:null}], usableToken: async (_tenant:string,id:string) => id === "vendor-session" ? {id,email:"person@example.com",access:token,refresh:"",expiresAt:null} : null },
    providerAccounts: {
      createAccount: async (_tenantId, _providerId, input) => {
        expect(input.secret).toBe("raw-generated-key");
        expect(input.vendorSessionId).toBe("vendor-session");
        expect(input).toMatchObject({ vendorKeyId: "vendor-key-id", vendorGroupId: "group-1", vendorGroupName: "Claude" });
        return account;
      },
    },
    auditRecorder: { record: async () => undefined },
    snapshotInvalidator: { invalidate: async () => 1 },
    ...overrides,
  };
  return { app: createXingchiKeyCreationRoutes(dependencies), calls };
}

async function ready(app: Elysia, flowId: string) {
  for (let n=0;n<20;n++) { const dto = await (await app.handle(flowRequest(`/${flowId}`))).json() as {status:string}; if(dto.status === "ready") return; await new Promise(resolve=>setTimeout(resolve,1)); }
  throw new Error("flow did not become ready");
}

async function json<T>(response: Response): Promise<T> { return await response.json() as T; }

function flowRequest(path: string, init?: RequestInit) {
  return new Request(`http://localhost/quota/xingchi-key-creation-flows${path}`, init);
}

afterEach(() => resetXingchiKeyCreationFlowsForTests());

test("flow creation requires dashboard:write and a loopback socket peer", async () => {
  const denied = harness({ accessResolver: () => ({ ...access, scopes: ["dashboard:read"] }) });
  expect((await denied.app.handle(flowRequest("", { method: "POST", body: "{}" }))).status).toBe(403);
  const remote = harness({ resolvePeerAddress: () => "203.0.113.9" });
  expect((await remote.app.handle(flowRequest("", { method: "POST", body: "{}" }))).status).toBe(403);
});

test("flow status and access are bound to initiating tenant and principal", async () => {
  const { app } = harness();
  const start = await json<{ flowId: string; status: string }>(await app.handle(flowRequest("", { method: "POST", body: "{}" })));
  expect(start.status).toBe("starting");
  const foreign = harness({ accessResolver: () => ({ ...access, admissionIdentity: "other-user" }) });
  expect((await foreign.app.handle(flowRequest(`/${start.flowId}`))).status).toBe(404);
  await ready(app, start.flowId);
  const response = await app.handle(flowRequest(`/${start.flowId}`));
  expect((await json<{ status: string; accountEmail?: string }>(response)).status).toBe("ready");
});

test("options use the captured Xingchi session and merge vendor rates", async () => {
  const { app, calls } = harness();
  const start = await json<{ flowId: string }>(await app.handle(flowRequest("", { method: "POST", body: "{}" })));
  await ready(app, start.flowId);
  const response = await app.handle(flowRequest(`/${start.flowId}/options`));
  expect(response.status).toBe(200);
  expect(calls.filter((call) => call.url.includes("/groups/")).map((call) => call.url)).toEqual([
    "https://xingchiapi.com/api/v1/groups/available", "https://xingchiapi.com/api/v1/groups/rates",
  ]);
  expect(calls.every((call) => call.authorization === `Bearer ${token}`)).toBe(true);
});

test("create saves generated key encrypted through provider store and never returns it", async () => {
  const { app, calls } = harness();
  const start = await json<{ flowId: string }>(await app.handle(flowRequest("", { method: "POST", body: "{}" })));
  await ready(app, start.flowId);
  const response = await app.handle(flowRequest(`/${start.flowId}/keys`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "New key", groupId: "group-1", category: "anthropic" }),
  }));
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).not.toContain("raw-generated-key");
  expect(body).not.toContain(token);
  expect(JSON.parse(body)).toMatchObject({ status: "complete", createdKeyName: "New key", account: { id: "account-a" } });
  expect(calls.some((call) => call.method === "POST" && call.url === "https://xingchiapi.com/api/v1/keys")).toBe(true);
});

test("invalid category/group membership is rejected before vendor mutation", async () => {
  const { app, calls } = harness();
  const start = await json<{ flowId: string }>(await app.handle(flowRequest("", { method: "POST", body: "{}" })));
  await ready(app, start.flowId);
  const response = await app.handle(flowRequest(`/${start.flowId}/keys`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "New key", groupId: "other-group", category: "anthropic" }),
  }));
  expect(response.status).toBe(400);
  expect(calls.every((call) => call.method !== "POST")).toBe(true);
});

test("created key is revoked by exact vendor id when encrypted account save fails", async () => {
  const { app, calls } = harness({ providerAccounts: {
    createAccount: async () => { throw new Error("save failed"); },
  }});
  const start = await json<{ flowId: string }>(await app.handle(flowRequest("", { method: "POST", body: "{}" })));
  await ready(app, start.flowId);
  const response = await app.handle(flowRequest(`/${start.flowId}/keys`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "New key", groupId: "group-1", category: "anthropic" }),
  }));
  expect(response.status).toBe(500);
  expect(calls.filter((call) => call.method === "DELETE").map((call) => call.url)).toEqual(["https://xingchiapi.com/api/v1/keys/vendor-key-id"]);
});

test("mismatched customKey is revoked and never saved", async () => {
  const { app, calls } = harness();
  const start = await json<{ flowId: string }>(await app.handle(flowRequest("", { method: "POST", body: "{}" })));
  await ready(app, start.flowId);
  const invalid = await app.handle(flowRequest(`/${start.flowId}/keys`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "New key", groupId: "group-1", category: "anthropic", customKey: "caller-secret" }),
  }));
  expect(invalid.status).toBe(502);
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
  expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
});

test("cancelling stops browser and terminal/expired flow identities cannot be reused", async () => {
  let cancels = 0;
  const { app } = harness({ browser: {
    start: async () => ({ cancel: async () => { cancels++; } }),
  }});
  const start = await json<{ flowId: string }>(await app.handle(flowRequest("", { method: "POST", body: "{}" })));
  const response = await app.handle(flowRequest(`/${start.flowId}`, { method: "DELETE" }));
  expect(await json(response)).toMatchObject({ flowId: start.flowId, status: "cancelled" });
  expect(cancels).toBe(1);
  expect((await app.handle(flowRequest(`/${start.flowId}/options`))).status).toBe(409);
});

function postKey(id: string, extra: Record<string, unknown> = {}) {
  return flowRequest(`/${id}/keys`, {method: "POST", headers: {"content-type":"application/json"}, body: JSON.stringify({name:"New key", groupId:"group-1", category:"anthropic", ...extra})});
}
async function startReady(app: Elysia) {
  const start = await json<{flowId:string}>(await app.handle(flowRequest("", {method:"POST",body:"{}"})));
  await ready(app, start.flowId);
  return start.flowId;
}
test("browser flow creation requires dashboard write and either loopback or explicit remote opt-in", async () => {
  const denied = harness({ accessResolver: () => ({ ...access, scopes: ["dashboard:read"] }) });
  expect((await denied.app.handle(flowRequest("", { method: "POST", body: JSON.stringify({ mode: "login" }) }))).status).toBe(403);
  for (const peer of [null, "198.51.100.1"]) {
    const { app } = harness({ resolvePeerAddress: () => peer });
    const response = await app.handle(flowRequest("", { method: "POST", headers: { "x-forwarded-for": "127.0.0.1", host: "localhost" }, body: JSON.stringify({ mode: "login" }) }));
    expect(response.status).toBe(403);
  }
  for (const peer of ["127.1.2.3", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1"]) {
    expect((await harness({ resolvePeerAddress: () => peer, accessResolver: () => ({ ...access, admissionIdentity: `console-${peer}` }) }).app.handle(flowRequest("", { method: "POST", body: JSON.stringify({ mode: "login" }) }))).status).toBe(201);
  }
});
test("concurrent create and completed retry issue exactly one vendor POST", async () => {
  const {app,calls}=harness(); const id=await startReady(app);
  const [a,b]=await Promise.all([app.handle(postKey(id)),app.handle(postKey(id))]);
  expect(a.status).toBe(200); expect(b.status).toBe(200);
  expect(await a.json()).toEqual(await b.json());
  expect((await app.handle(postKey(id))).status).toBe(200);
  expect(calls.filter(c=>c.method==="POST")).toHaveLength(1);
});
test("expiry and tenant ownership protect every flow operation", async () => {
  let now=Date.now(); const {app}=harness({now:()=>now}); const id=await startReady(app);
  const foreign=harness({accessResolver:()=>({...access,tenantId:"foreign"})});
  for(const request of [flowRequest(`/${id}`), flowRequest(`/${id}/options`), postKey(id), flowRequest(`/${id}`,{method:"DELETE"})]) expect((await foreign.app.handle(request)).status).toBe(404);
  now+=16*60_000;
  expect(await (await app.handle(flowRequest(`/${id}`))).json()).toMatchObject({status:"expired"});
  expect((await app.handle(postKey(id))).status).toBe(409);
});
test("numeric vendor group and key IDs normalize and exact custom secret is sent", async()=>{
  const saved:string[]=[]; const bodies:unknown[]=[];
  const fetcher=Object.assign(async(input:Parameters<typeof fetch>[0],init?:Parameters<typeof fetch>[1])=>{
    const url=String(input);
    if(url.endsWith("/user/profile")) return Response.json({code:0,data:{email:"person@example.com",allowed_groups:{}}});
    if(url.endsWith("/groups/available")) return Response.json({code:0,data:[{id:6,name:"Official",platform:"claude",rate_multiplier:0.5}]});
    if(init?.method==="POST"){bodies.push(JSON.parse(String(init.body))); return Response.json({code:0,data:{id:123,key:"custom-synthetic"}});}
    return Response.json({code:0,data:{items:[]}});
  },{preconnect:fetch.preconnect});
  const {app}=harness({fetcher,providerAccounts:{createAccount:async(_t,_p,input)=>{saved.push(input.secret);return account;}}});
  const id=await startReady(app); const response=await app.handle(postKey(id,{groupId:"6",customKey:"custom-synthetic",quotaUsd:2,rateLimit5hUsd:1,expiresInDays:1}));
  expect(response.status).toBe(200); expect(saved).toEqual(["custom-synthetic"]);
  expect(bodies).toEqual([{name:"New key",group_id:6,custom_key:"custom-synthetic",quota:2,rate_limit_5h:1,expires_in_days:1}]);
  expect(await response.text()).not.toContain("custom-synthetic");
});
test("network ambiguous POST reconciles unique new ID and never revokes baseline same-name key",async()=>{
  let lists=0;let posts=0;const deletes:string[]=[];
  const fetcher=Object.assign(async(input:Parameters<typeof fetch>[0],init?:Parameters<typeof fetch>[1])=>{
    const url=String(input);
    if(url.endsWith("/user/profile"))return Response.json({code:0,data:{email:"person@example.com"}});
    if(url.endsWith("/groups/available"))return Response.json({code:0,data:[{id:"group-1",name:"Claude",platform:"claude"}]});
    if(init?.method==="POST"){posts++;throw new Error("synthetic transport loss");}
    if(init?.method==="DELETE"){deletes.push(url);return Response.json({code:0});}
    lists++;return Response.json({code:0,data:{items:lists===1?[{id:1,name:"New key"}]:[{id:1,name:"New key"},{id:2,name:"New key"}]}});
  },{preconnect:fetch.preconnect});
  const {app}=harness({fetcher});const id=await startReady(app);
  expect((await app.handle(postKey(id))).status).toBe(502);expect(posts).toBe(1);
  expect(deletes).toEqual(["https://xingchiapi.com/api/v1/keys/2"]);
  expect((await app.handle(postKey(id))).status).toBe(409);expect(posts).toBe(1);
});

test("registration starts once and only validated identity is persisted before ready", async()=>{
  let starts=0;let saves=0;
  const {app}=harness({browser:{start:async({registration,onSession,onStatus})=>{
    starts++; expect(registration?.email).toBe("person@example.com");
    onStatus("verification_required");
    await onSession({accessToken:token,refreshToken:null});
    return {cancel:async()=>undefined};
  }},vendorSessions:{reconnect:async()=>null,delete:async()=>false,save:async(tenant,session)=>{saves++;expect(tenant).toBe("tenant-a");expect(session.email).toBe("person@example.com");return {id:"identity-a",email:session.email,status:"connected",connectedAt:new Date().toISOString()};},list:async()=>[],tokens:async()=>[],usableToken:async()=>null}});
  const response=await app.handle(flowRequest("",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({mode:"register",registration:{email:"person@example.com",password:"synthetic-password",confirmPassword:"synthetic-password"}})}));
  expect(response.status).toBe(201);const start=await response.json() as {flowId:string};await ready(app,start.flowId);
  const dto=await(await app.handle(flowRequest(`/${start.flowId}`))).text();expect(dto).toContain('"vendorSession"');expect(dto).not.toContain("synthetic-password");expect(dto).not.toContain(token);expect(starts).toBe(1);expect(saves).toBe(1);
});
test("registration rejects referral overrides and mismatched confirmation before browser launch",async()=>{
  let starts=0;const {app}=harness({browser:{start:async()=>{starts++;return {cancel:async()=>undefined}}}});
  for(const payload of [{mode:"register",aff_code:"attacker",registration:{email:"a@example.com",password:"abcdef",confirmPassword:"abcdef"}},{mode:"register",registration:{email:"a@example.com",password:"abcdef",confirmPassword:"different"}},{mode:"register",registration:{email:"a@example.com",password:"abcdef",confirmPassword:"abcdef",invitation_code:"attacker"}}]) {
    expect((await app.handle(flowRequest("",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload)}))).status).toBe(400);
  }expect(starts).toBe(0);
});
test("malformed captured JWT cannot create a connected identity",async()=>{
  let saves=0;const {app}=harness({browser:{start:async({onSession})=>{await onSession({accessToken:"malformed",refreshToken:null});return {cancel:async()=>undefined}}},vendorSessions:{reconnect:async()=>null,delete:async()=>false,save:async()=>{saves++;throw new Error("must not persist");},list:async()=>[],tokens:async()=>[],usableToken:async()=>null}});
  const start=await(await app.handle(flowRequest("",{method:"POST",body:"{}"}))).json() as {flowId:string};
  const dto=await(await app.handle(flowRequest(`/${start.flowId}`))).json();expect(dto).toMatchObject({status:"failed"});expect(saves).toBe(0);
});
test("saved-session selection never reuses a foreign tenant identity",async()=>{
  const {app}=harness({vendorSessions:{reconnect:async()=>null,delete:async()=>false,save:async()=>{throw new Error("unexpected")},list:async()=>[],tokens:async()=>[],usableToken:async()=>null}});
  const start=await(await app.handle(flowRequest("",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({mode:"saved_session",vendorSessionId:"foreign"})}))).json() as {flowId:string};
  await new Promise(resolve=>setTimeout(resolve,1));
  expect(await(await app.handle(flowRequest(`/${start.flowId}`))).json()).toMatchObject({status:"failed",errorCode:"vendor_session_not_found"});
});

test("tenant session list never exposes bearer tokens and promo redirect is fixed/private",async()=>{
  const {app}=harness({vendorSessions:{reconnect:async()=>null,delete:async()=>false,save:async()=>({id:"identity-a",email:"person@example.com",status:"connected",connectedAt:new Date().toISOString()}),list:async()=>[{id:"identity-a",email:"person@example.com",status:"connected",connectedAt:"2026-01-01T00:00:00.000Z"}],tokens:async()=>[],usableToken:async()=>null}});
  const response=await app.handle(new Request("http://localhost/quota/xingchi-vendor-sessions"));
  expect(response.status).toBe(200);
  const listed=await response.text();expect(listed).toContain("identity-a");expect(listed).not.toContain(token);
  const redirect=await app.handle(new Request("http://localhost/quota/xingchi-promo/telegram?url=https://evil.example"));
  expect(redirect.status).toBe(302);expect(new URL(redirect.headers.get("location")!).hostname).toBe("t.me");
  expect(redirect.headers.get("cache-control")).toBe("no-store");expect(redirect.headers.get("referrer-policy")).toBe("no-referrer");
});

test("reconnect preserves selected tenant session identity and rejects a different signed-in email",async()=>{
  let saved=0;let reconnected=0;
  const sessions={
    save:async()=>{saved++;return {id:"new-row",email:"person@example.com",status:"connected" as const,connectedAt:new Date().toISOString()}},
    reconnect:async(_tenant:string,id:string,session:{email:string})=>{reconnected++;return {id,email:session.email,status:"connected" as const,connectedAt:new Date().toISOString()}},
    delete:async()=>true,
    list:async()=>[{id:"identity-a",email:"person@example.com",status:"needs_login" as const,connectedAt:new Date().toISOString()}],
    tokens:async()=>[],
    usableToken:async()=>null,
  };
  const {app}=harness({vendorSessions:sessions,browser:{start:async({onSession})=>{await onSession({accessToken:token,refreshToken:null});return {cancel:async()=>undefined}}}});
  const start=await(await app.handle(flowRequest("",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({mode:"reconnect",vendorSessionId:"identity-a"})}))).json() as {flowId:string};
  await new Promise(resolve=>setTimeout(resolve,1));expect(await(await app.handle(flowRequest(`/${start.flowId}`))).json()).toMatchObject({status:"complete",vendorSession:{id:"identity-a",email:"person@example.com"}});expect(reconnected).toBe(1);expect(saved).toBe(0);
  await app.handle(flowRequest(`/${start.flowId}`,{method:"DELETE"}));
  const mismatch=token;
  const second=harness({vendorSessions:{...sessions,list:async()=>[{id:"identity-a",email:"other@example.com",status:"needs_login" as const,connectedAt:new Date().toISOString()}]},browser:{start:async({onSession})=>{await onSession({accessToken:mismatch,refreshToken:null});return {cancel:async()=>undefined}}}});
  const start2=await(await second.app.handle(flowRequest("",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({mode:"reconnect",vendorSessionId:"identity-a"})}))).json() as {flowId:string};
  await new Promise(resolve=>setTimeout(resolve,1));
  const dto=await(await second.app.handle(flowRequest(`/${start2.flowId}`))).json();expect(dto).toMatchObject({status:"failed",errorCode:"identity_mismatch"});expect(saved).toBe(0);
});
test("deleting a vendor session keeps provider API keys and rejects foreign identity",async()=>{
  let deleted=0;
  const sessions={save:async()=>account as never,reconnect:async()=>account as never,delete:async(tenant:string,id:string)=>{if(tenant!=="tenant-a"||id!=="identity-a")return false;deleted++;return true},list:async()=>[{id:"identity-a",email:"person@example.com",status:"connected" as const,connectedAt:new Date().toISOString()}],tokens:async()=>[],usableToken:async()=>null};
  const {app}=harness({vendorSessions:sessions});
  const deletedResponse=await app.handle(new Request("http://localhost/quota/xingchi-vendor-sessions/identity-a",{method:"DELETE"}));expect(deletedResponse.status).toBe(200);expect(await deletedResponse.json()).toEqual({sessionId:"identity-a",status:"deleted"});expect(deleted).toBe(1);
  const foreign=harness({accessResolver:()=>({...access,tenantId:"tenant-b"}),vendorSessions:sessions});expect((await foreign.app.handle(new Request("http://localhost/quota/xingchi-vendor-sessions/identity-a",{method:"DELETE"}))).status).toBe(404);expect(deleted).toBe(1);
});


test("foreign reconnect never launches browser and pending reconnect blocks local deletion",async()=>{
 let launches=0;let deletes=0;
 const {app}=harness({vendorSessions:{save:async()=>account as never,reconnect:async()=>null,delete:async()=>{deletes++;return true},list:async()=>[{id:"identity-a",email:"person@example.com",status:"connected",connectedAt:new Date().toISOString()}],tokens:async()=>[],usableToken:async()=>null},browser:{start:async()=>{launches++;return {cancel:async()=>undefined}}}});
 const start=await(await app.handle(flowRequest("",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({mode:"reconnect",vendorSessionId:"foreign"})}))).json() as {flowId:string};
 await new Promise(resolve=>setTimeout(resolve,1));expect(await(await app.handle(flowRequest(`/${start.flowId}`))).json()).toMatchObject({status:"failed",errorCode:"vendor_session_not_found"});expect(launches).toBe(0);
 await app.handle(flowRequest("",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({mode:"reconnect",vendorSessionId:"identity-a"})}));
 await new Promise(resolve=>setTimeout(resolve,1));expect(launches).toBe(1);
 const response=await app.handle(new Request("http://localhost/quota/xingchi-vendor-sessions/identity-a",{method:"DELETE"}));expect(response.status).toBe(409);expect(deletes).toBe(0);
});


test("public tenant-owned saved session actions stay available while browser flows fail closed", async () => {
  let deletes = 0;
  const sessions = {
    save: async () => account as never,
    reconnect: async () => null,
    delete: async (tenantId: string, id: string) => {
      if (tenantId !== "tenant-a" || id !== "identity-a") return false;
      deletes++;
      return true;
    },
    list: async () => [{ id: "identity-a", email: "person@example.com", status: "connected" as const, connectedAt: "2026-01-01T00:00:00.000Z" }],
    tokens: async () => [],
    usableToken: async () => null,
  };
  const { app, calls } = harness({ resolvePeerAddress: () => "203.0.113.9", browserAvailable: false, vendorSessions: sessions });
  const listed = await app.handle(new Request("http://localhost/quota/xingchi-vendor-sessions"));
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual({ sessions: [{ id: "identity-a", email: "person@example.com", status: "connected", connectedAt: "2026-01-01T00:00:00.000Z" }] });
  const capability = await app.handle(new Request("http://localhost/quota/xingchi-key-creation-flows/capabilities"));
  expect(capability.status).toBe(200);
  expect(await capability.json()).toEqual({ browserAvailable: false, localOnly: true, remoteBrowserEnabled: false });
  const browserFlow = await app.handle(flowRequest("", { method: "POST", body: JSON.stringify({ mode: "login" }) }));
  expect(browserFlow.status).toBe(403);
  const removed = await app.handle(new Request("http://localhost/quota/xingchi-vendor-sessions/identity-a", { method: "DELETE" }));
  expect(removed.status).toBe(200);
  expect(deletes).toBe(1);
  expect(calls).toHaveLength(0);
});
test("remote manual browser flow is opt-in, tenant-bound, bounded, and never returns a session", async () => {
  const actions: unknown[] = [];
  const remote = harness({
    allowRemoteBrowser: true,
    resolvePeerAddress: () => "203.0.113.9",
    browser: {
      start: async ({ onStatus }) => {
        onStatus("waiting_for_login");
        return {
          cancel: async () => undefined,
          frame: async () => ({ imageBase64: "c3ludGhldGljLWZyYW1l", width: 640, height: 480 }),
          input: async (action) => { actions.push(action); },
        };
      },
    },
  });
  const capability = await remote.app.handle(new Request("http://localhost/quota/xingchi-key-creation-flows/capabilities"));
  expect(await capability.json()).toEqual({ browserAvailable: true, localOnly: false, remoteBrowserEnabled: true });
  const started = await json<{ flowId: string }>(await remote.app.handle(flowRequest("", { method: "POST", body: JSON.stringify({ mode: "login" }) })));
  const frameResponse = await remote.app.handle(flowRequest(`/${started.flowId}/browser/frame`));
  expect(frameResponse.headers.get("cache-control")).toContain("no-store");
  expect(await frameResponse.json()).toEqual({ imageBase64: "c3ludGhldGljLWZyYW1l", width: 640, height: 480 });
  const input = (action: unknown) => remote.app.handle(flowRequest(`/${started.flowId}/browser/input`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(action),
  }));
  expect((await input({ type: "click", x: 12, y: 24 })).status).toBe(200);
  expect((await input({ type: "text", text: "private text" })).status).toBe(200);
  expect((await input({ type: "key", key: "Enter" })).status).toBe(200);
  expect((await input({ type: "click", x: -1, y: 24 })).status).toBe(400);
  expect((await input({ type: "text", text: "x".repeat(1025) })).status).toBe(400);
  expect((await input({ type: "key", key: "F12" })).status).toBe(400);
  expect(actions).toHaveLength(3);

  const foreign = harness({
    allowRemoteBrowser: true,
    resolvePeerAddress: () => "203.0.113.9",
    accessResolver: () => ({ ...access, admissionIdentity: "other-user" }),
  });
  expect((await foreign.app.handle(flowRequest(`/${started.flowId}/browser/frame`))).status).toBe(404);
  const readOnly = harness({ allowRemoteBrowser: true, resolvePeerAddress: () => "203.0.113.9", accessResolver: () => ({ ...access, scopes: ["dashboard:read"] }) });
  expect((await readOnly.app.handle(flowRequest("", { method: "POST", body: JSON.stringify({ mode: "login" }) }))).status).toBe(403);
  const unauthenticated = harness({ allowRemoteBrowser: true, resolvePeerAddress: () => "203.0.113.9", accessResolver: () => undefined });
  expect((await unauthenticated.app.handle(new Request("http://localhost/quota/xingchi-key-creation-flows/capabilities"))).status).toBe(401);
});
test("remote capability hides an installed browser unless remote opt-in is enabled", async () => {
  const disabled = harness({ browserAvailable: true, resolvePeerAddress: () => "203.0.113.9" });
  const disabledCapability = await disabled.app.handle(new Request("http://localhost/quota/xingchi-key-creation-flows/capabilities"));
  expect(await disabledCapability.json()).toEqual({ browserAvailable: false, localOnly: true, remoteBrowserEnabled: false });
  const enabled = harness({ browserAvailable: true, allowRemoteBrowser: true, resolvePeerAddress: () => "203.0.113.9" });
  const enabledCapability = await enabled.app.handle(new Request("http://localhost/quota/xingchi-key-creation-flows/capabilities"));
  expect(await enabledCapability.json()).toEqual({ browserAvailable: true, localOnly: false, remoteBrowserEnabled: true });
  const defaultLocal = harness({ browserAvailable: true, resolvePeerAddress: () => "127.0.0.1" });
  expect(await (await defaultLocal.app.handle(new Request("http://localhost/quota/xingchi-key-creation-flows/capabilities"))).json()).toEqual({ browserAvailable: true, localOnly: true, remoteBrowserEnabled: false });
  const proxiedOptIn = harness({ browserAvailable: true, allowRemoteBrowser: true, resolvePeerAddress: () => "127.0.0.1" });
  expect(await (await proxiedOptIn.app.handle(new Request("http://localhost/quota/xingchi-key-creation-flows/capabilities"))).json()).toEqual({ browserAvailable: true, localOnly: false, remoteBrowserEnabled: true });
  const proxiedFlow = await proxiedOptIn.app.handle(flowRequest("", { method: "POST", body: JSON.stringify({ mode: "login" }) }));
  expect(proxiedFlow.status).toBe(201);
});

test("headless remote browser enables capabilities, login, and reconnect only with opt-in", async () => {
  let browserStarts = 0;
  const starts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const browser = {
    start: async () => {
      starts[browserStarts++]?.resolve();
      return { cancel: async () => undefined };
    },
  };
  const remote = harness({
    browserAvailable: false,
    allowRemoteBrowser: true,
    resolvePeerAddress: () => "203.0.113.9",
    browser,
    vendorSessions: {
      save: async () => account as never,
      reconnect: async () => account as never,
      delete: async () => false,
      list: async () => [{ id: "identity-a", email: "person@example.com", status: "connected" as const, connectedAt: "2026-01-01T00:00:00.000Z" }],
      tokens: async () => [],
      usableToken: async () => null,
    },
  });
  const capability = await remote.app.handle(new Request("http://localhost/quota/xingchi-key-creation-flows/capabilities"));
  expect(await capability.json()).toEqual({ browserAvailable: true, localOnly: false, remoteBrowserEnabled: true });

  const loginResponse = await remote.app.handle(flowRequest("", { method: "POST", body: JSON.stringify({ mode: "login" }) }));
  expect(loginResponse.status).toBe(201);
  await starts[0]!.promise;

  resetXingchiKeyCreationFlowsForTests();
  const reconnectResponse = await remote.app.handle(flowRequest("", {
    method: "POST",
    body: JSON.stringify({ mode: "reconnect", vendorSessionId: "identity-a" }),
  }));
  expect(reconnectResponse.status).toBe(201);
  await starts[1]!.promise;

  const disabled = harness({ browserAvailable: false, resolvePeerAddress: () => "203.0.113.9" });
  const disabledCapability = await disabled.app.handle(new Request("http://localhost/quota/xingchi-key-creation-flows/capabilities"));
  expect(await disabledCapability.json()).toEqual({ browserAvailable: false, localOnly: true, remoteBrowserEnabled: false });
  expect((await disabled.app.handle(flowRequest("", { method: "POST", body: JSON.stringify({ mode: "login" }) }))).status).toBe(403);
});

test("remote browser frames stop after a flow becomes ready and are disabled by default", async () => {
  const disabled = harness({ resolvePeerAddress: () => "203.0.113.9", browserAvailable: true });
  expect(await (await disabled.app.handle(new Request("http://localhost/quota/xingchi-key-creation-flows/capabilities"))).json()).toEqual({ browserAvailable: false, localOnly: true, remoteBrowserEnabled: false });
  expect((await disabled.app.handle(flowRequest("", { method: "POST", body: JSON.stringify({ mode: "login" }) }))).status).toBe(403);

  const readyRemote = harness({
    allowRemoteBrowser: true,
    resolvePeerAddress: () => "203.0.113.9",
    browser: { start: async ({ onSession }) => { await onSession({ accessToken: token, refreshToken: null }); return { cancel: async () => undefined, frame: async () => ({ imageBase64: "", width: 1, height: 1 }), input: async () => undefined }; } },
  });
  const started = await json<{ flowId: string }>(await readyRemote.app.handle(flowRequest("", { method: "POST", body: JSON.stringify({ mode: "login" }) })));
  await ready(readyRemote.app, started.flowId);
  expect((await readyRemote.app.handle(flowRequest(`/${started.flowId}/browser/frame`))).status).toBe(409);
  let now = 1_000;
  let cancelled = 0;
  let peer = "203.0.113.9";
  const expiring = harness({
    accessResolver: () => ({ ...access, admissionIdentity: "expiry-test-user" }),
    allowRemoteBrowser: true,
    resolvePeerAddress: () => peer,
    now: () => now,
    browser: { start: async ({ onStatus }) => { onStatus("waiting_for_login"); return { cancel: async () => { cancelled++; }, frame: async () => ({ imageBase64: "frame", width: 8, height: 8 }), input: async () => undefined }; } },
  });
  const expiringStart = await json<{ flowId: string }>(await expiring.app.handle(flowRequest("", { method: "POST", body: JSON.stringify({ mode: "login" }) })));
  now += 16 * 60_000;
  peer = "127.0.0.1";
  expect((await expiring.app.handle(flowRequest(`/${expiringStart.flowId}/browser/frame`))).status).toBe(409);
  expect(cancelled).toBe(1);
  expect((await expiring.app.handle(flowRequest(`/${expiringStart.flowId}/browser/input`, { method: "POST", body: JSON.stringify({ type: "key", key: "Enter" }) }))).status).toBe(409);
});


test("official creation uses the internal metadata persistence boundary when available", async () => {
  let saved: unknown;
  const { app } = harness({ providerAccounts: {
    createAccount: async () => { throw new Error("public account path forbidden"); },
    createXingchiKeyAccount: async (_tenant, input) => { saved = input; return account; },
  } });
  const id = await startReady(app);
  const response = await app.handle(postKey(id));
  expect(response.status).toBe(200);
  expect(saved).toMatchObject({ vendorSessionId: "vendor-session", vendorKeyId: "vendor-key-id", vendorGroupId: "group-1", vendorGroupName: "Claude" });
});

test("deleting a vendor session invalidates cached restricted routing evidence", async () => {
  let invalidations = 0;
  const { app } = harness({
    vendorSessions: { delete: async () => true } as unknown as XingchiKeyCreationDependencies["vendorSessions"],
    snapshotInvalidator: { invalidate: async () => ++invalidations },
  });
  expect((await app.handle(new Request("http://localhost/quota/xingchi-vendor-sessions/session-delete", { method: "DELETE" }))).status).toBe(200);
  expect(invalidations).toBe(1);
});
