import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp, createMetricsServer } from "../src/app.js";
import { identityFromRequest, resetAuthzMetrics } from "../src/identity.js";

const cert = (role, user) => encodeURIComponent(`Subject="OU=${role},CN=${user}"`);
const ADMIN = { "X-Forwarded-Tls-Client-Cert-Info": cert("admin", "alice") };
const MEMBER = { "X-Forwarded-Tls-Client-Cert-Info": cert("member", "bob") };

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startApp(t, env = { IDENTITY_REQUIRED: "true" }) {
  const directory = await mkdtemp(join(tmpdir(), "homelab-career-test-"));
  const server = createApp({ dbPath: join(directory, "career.sqlite"), env });
  const baseUrl = await listen(server, t);
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { server, baseUrl };
}

async function call(baseUrl, path, { method = "GET", headers = {}, body } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined
  });
  const type = response.headers.get("content-type") ?? "";
  return { status: response.status, body: type.includes("json") ? await response.json() : await response.text() };
}

test("identity: parses Traefik's header, rejects devices and look-alikes", () => {
  const env = { IDENTITY_REQUIRED: "true" };
  const req = (value) => ({ headers: value === undefined ? {} : { "x-forwarded-tls-client-cert-info": value } });
  assert.deepEqual(identityFromRequest(req(cert("admin", "alice")), env), { role: "admin", user: "alice" });
  assert.deepEqual(identityFromRequest(req(`${cert("member", "bob")}%3BIssuer%3D%22x%22`), env),
    { role: "member", user: "bob" });
  assert.equal(identityFromRequest(req(encodeURIComponent('Subject="CN=device1"')), env), null);
  assert.equal(identityFromRequest(req(cert("root", "alice")), env), null);
  assert.equal(identityFromRequest(req(cert("admin", "Alice")), env), null);
  assert.equal(identityFromRequest(req("%E0%A4%A"), env), null);
  assert.equal(identityFromRequest(req(undefined), env), null);
  // In the cluster DEV_IDENTITY is never used.
  assert.equal(identityFromRequest(req(undefined), { ...env, DEV_IDENTITY: "admin:alice" }), null);
  assert.deepEqual(identityFromRequest(req(undefined), { DEV_IDENTITY: "member:bob" }),
    { role: "member", user: "bob" });
});

test("page loads without identity, API does not", async (t) => {
  const { baseUrl } = await startApp(t);
  const page = await call(baseUrl, "/");
  assert.equal(page.status, 200);
  assert.match(page.body, /<script src="\/app.js" defer><\/script>/);
  assert.doesNotMatch(page.body, /<style>|<script>/, "CSP allows no inline style or script");
  assert.equal((await call(baseUrl, "/app.js")).status, 200);
  assert.equal((await call(baseUrl, "/styles.css")).status, 200);
  assert.equal((await call(baseUrl, "/healthz")).status, 200);
  const me = await call(baseUrl, "/api/me");
  assert.equal(me.status, 401);
  assert.match(me.body.error, /personal lab certificate/);
  assert.equal((await call(baseUrl, "/api/progress")).status, 401);
});

test("admin ticks and unticks, member reads only", async (t) => {
  const { baseUrl } = await startApp(t);
  assert.deepEqual((await call(baseUrl, "/api/me", { headers: ADMIN })).body,
    { role: "admin", user: "alice", canWrite: true });
  assert.deepEqual((await call(baseUrl, "/api/me", { headers: MEMBER })).body,
    { role: "member", user: "bob", canWrite: false });

  const tick = await call(baseUrl, "/api/progress", {
    method: "PUT", headers: ADMIN, body: { key: "Pass AZ-104.#1", checked: true }
  });
  assert.equal(tick.status, 200);
  assert.equal(tick.body.checked["Pass AZ-104.#1"].by, "alice");

  const denied = await call(baseUrl, "/api/progress", {
    method: "PUT", headers: MEMBER, body: { key: "Pass AZ-104.#1", checked: false }
  });
  assert.equal(denied.status, 403);
  const read = await call(baseUrl, "/api/progress", { headers: MEMBER });
  assert.ok(read.body.checked["Pass AZ-104.#1"]);

  const untick = await call(baseUrl, "/api/progress", {
    method: "PUT", headers: ADMIN, body: { key: "Pass AZ-104.#1", checked: false }
  });
  assert.deepEqual(untick.body.checked, {});
});

test("WRITERS lets a member edit", async (t) => {
  const { baseUrl } = await startApp(t, { IDENTITY_REQUIRED: "true", WRITERS: "bob" });
  const tick = await call(baseUrl, "/api/progress", {
    method: "PUT", headers: MEMBER, body: { key: "x#1", checked: true }
  });
  assert.equal(tick.status, 200);
});

test("import only adds valid ticks and is admin-only", async (t) => {
  const { baseUrl } = await startApp(t);
  await call(baseUrl, "/api/progress", { method: "PUT", headers: ADMIN, body: { key: "a#1", checked: true } });
  const imported = await call(baseUrl, "/api/progress/import", {
    method: "POST", headers: ADMIN, body: { state: { "a#1": true, "b#1": true, "c#1": false } }
  });
  assert.equal(imported.status, 200);
  assert.equal(imported.body.added, 1);
  assert.deepEqual(Object.keys(imported.body.checked).sort(), ["a#1", "b#1"]);
  assert.equal((await call(baseUrl, "/api/progress/import", {
    method: "POST", headers: MEMBER, body: { state: { "d#1": true } }
  })).status, 403);
  assert.equal((await call(baseUrl, "/api/progress/import", {
    method: "POST", headers: ADMIN, body: { state: ["a#1"] }
  })).status, 400);
});

test("rejects bad input", async (t) => {
  const { baseUrl } = await startApp(t);
  assert.equal((await call(baseUrl, "/api/progress", {
    method: "PUT", headers: ADMIN, body: { key: "", checked: true }
  })).status, 400);
  assert.equal((await call(baseUrl, "/api/progress", {
    method: "PUT", headers: ADMIN, body: { key: "x".repeat(1001), checked: true }
  })).status, 400);
  const response = await fetch(`${baseUrl}/api/progress`, { method: "PUT", headers: ADMIN, body: "{}" });
  assert.equal(response.status, 415);
});

test("metrics: on the app port without METRICS_PORT, else only on the metrics server", async (t) => {
  const plain = await startApp(t, { IDENTITY_REQUIRED: "true" });
  assert.match((await call(plain.baseUrl, "/metrics")).body, /homelab_career_db_up 1/);

  const split = await startApp(t, { IDENTITY_REQUIRED: "true", METRICS_PORT: "9464" });
  assert.equal((await call(split.baseUrl, "/metrics")).status, 404);
  await call(split.baseUrl, "/api/me", { headers: MEMBER });
  const metricsUrl = await listen(createMetricsServer(split.server), t);
  const metrics = (await call(metricsUrl, "/metrics")).body;
  assert.match(metrics, /homelab_career_users\{role="member"\} 1/);
  assert.equal((await call(metricsUrl, "/api/me")).status, 404);
});

test("serves ROADMAP_FILE and picks up changes without a restart", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "homelab-career-roadmap-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const roadmap = join(directory, "index.html");
  await writeFile(roadmap, "<p>first version</p>");
  const { baseUrl } = await startApp(t, { IDENTITY_REQUIRED: "true", ROADMAP_FILE: roadmap });
  assert.match((await call(baseUrl, "/")).body, /first version/);
  await writeFile(roadmap, "<p>second, longer version</p>");
  const later = new Date(Date.now() + 5000);
  await utimes(roadmap, later, later);
  assert.match((await call(baseUrl, "/")).body, /second, longer version/);
});


test("refused requests are counted and logged for the authz alert", async (t) => {
  resetAuthzMetrics();
  const { baseUrl } = await startApp(t);
  await call(baseUrl, "/api/progress", { method: "PUT", headers: MEMBER, body: { key: "a#1", checked: true } });
  await call(baseUrl, "/api/progress/import", { method: "POST", headers: MEMBER, body: { state: {} } });
  await call(baseUrl, "/api/progress", {
    headers: { "X-Forwarded-Tls-Client-Cert-Info": encodeURIComponent('Subject="CN=device1"') }
  });
  await call(baseUrl, "/api/progress", { method: "PUT", headers: ADMIN, body: { key: "a#1", checked: true } });
  const metrics = (await call(baseUrl, "/metrics")).body;
  assert.match(metrics, /homelab_authz_denied_total\{reason="forbidden",action="progress.write",user="bob",role="member"\} 1/);
  assert.match(metrics, /homelab_authz_denied_total\{reason="forbidden",action="progress.import",user="bob",role="member"\} 1/);
  assert.match(metrics, /homelab_authz_denied_total\{reason="unauthenticated",action="progress.read",user="",role=""\} 1/);
  assert.doesNotMatch(metrics, /user="alice"/, "allowed actions are not counted");
});
