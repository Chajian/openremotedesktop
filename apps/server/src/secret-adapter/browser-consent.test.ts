import { execFileSync } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { OwnerRepository } from "../auth/owner-repository.js";
import { SessionRepository } from "../auth/session-repository.js";
import { createDatabase } from "../db/database.js";

const origin = "https://core.example.test";
const browserOrigin = "https://secrets.example.test";
const route = "/integrations/secrets/authorize";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

async function availablePort() {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No test listener address");
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}

async function fixture(enabled: boolean, callbackOrigin = browserOrigin) {
  const db = createDatabase(":memory:");
  cleanups.push(() => { db.close(); });
  const owner = new OwnerRepository(db).findOrCreateGitHubUser("101", "synthetic-owner");
  const session = new SessionRepository(db).createOwnerSession(owner.id);
  let secretsConfigPath: string | undefined;
  if (enabled) {
    const dir = mkdtempSync(join(tmpdir(), "odr-secrets-consent-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const keyFile = join(dir, "loopback.key");
    const certificateFile = join(dir, "loopback.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj",
      "/CN=localhost", "-keyout", keyFile, "-out", certificateFile], { stdio: "ignore" });
    const cert = new X509Certificate(readFileSync(certificateFile));
    secretsConfigPath = join(dir, "secrets.json");
    writeFileSync(secretsConfigPath, JSON.stringify({
      deployment: "consent-test", origin: "https://127.0.0.1:1", browserOrigin: callbackOrigin,
      callbackHost: "127.0.0.1", callbackPort: await availablePort(),
      caFile: certificateFile, keyFile, certificateFile,
      peerPins: [createHash("sha256").update(cert.raw).digest("hex")],
    }));
  }
  const app = buildApp({ db, config: { databasePath: ":memory:", publicBaseUrl: new URL(origin),
    environment: "test", ...(secretsConfigPath ? { secretsConfigPath } : {}) } });
  cleanups.push(() => app.close());
  return { app, headers: { host: new URL(origin).host, cookie: "odr_session=" + session } };
}

it("sets the consent document's referrer policy and preserves exact-origin POST authorization", async () => {
  const { app, headers } = await fixture(true);
  const state = randomBytes(32).toString("base64url");
  const challenge = randomBytes(32).toString("base64url");
  const url = route + "?" + new URLSearchParams({ state, challenge });
  const invalid = await app.inject({ url: route + "?" + new URLSearchParams({ state: "invalid", challenge }), headers });
  expect(invalid.statusCode).toBe(400);
  expect(invalid.headers["referrer-policy"]).toBe("no-referrer");
  expect(invalid.headers["content-security-policy"]).toBe("default-src 'none'; form-action 'self'; frame-ancestors 'none'");
  const signedOut = await app.inject({ url, headers: { host: headers.host } });
  expect(signedOut.statusCode).toBe(401);
  expect(signedOut.headers["referrer-policy"]).toBe("no-referrer");
  expect((await app.inject({ url, headers: { ...headers, host: "other.example.test" } })).statusCode).toBe(401);
  const consent = await app.inject({ url, headers });
  expect(consent.statusCode).toBe(200);
  expect(consent.headers["referrer-policy"]).toBe("strict-origin");
  expect(consent.headers["cache-control"]).toBe("no-store");
  expect(consent.headers["content-security-policy"]).toBe(
    "default-src 'none'; form-action 'self' " + browserOrigin + "/integrations/core/callback; frame-ancestors 'none'",
  );
  const csrf = /name="csrf" value="([^"]+)"/.exec(consent.body)?.[1];
  expect(csrf).toBeTruthy();
  const post = (requestOrigin?: string, proof = csrf) => app.inject({
    method: "POST", url: route, headers: { ...headers, ...(requestOrigin ? { origin: requestOrigin } : {}) },
    payload: { state, challenge, csrf: proof },
  });
  for (const denied of [await post(), await post("null"), await post("https://other.example.test"), await post(origin, "bad")]) {
    expect(denied.statusCode).toBe(403);
    expect(denied.headers["referrer-policy"]).toBe("no-referrer");
    expect(denied.headers.location).toBeUndefined();
  }
  const confirmed = await post(origin);
  expect(confirmed.statusCode).toBe(303);
  expect(confirmed.headers["referrer-policy"]).toBe("no-referrer");
  const callback = new URL(confirmed.headers.location ?? "");
  expect(callback.origin).toBe(browserOrigin);
  expect(callback.pathname).toBe("/integrations/core/callback");
  expect(callback.searchParams.get("state") === state).toBe(true);
  expect(callback.searchParams.has("code")).toBe(true);
});

it("does not register browser consent when the Secrets adapter is disabled", async () => {
  const { app, headers } = await fixture(false);
  expect((await app.inject({ url: route, headers })).statusCode).toBe(404);
});

it.each(["https://*.example.test", "https://a;b.example.test"])(
  "disables the optional consent route when %s is not a literal CSP host",
  async callbackOrigin => {
    const { app, headers } = await fixture(true, callbackOrigin);
    expect((await app.inject({ url: route, headers })).statusCode).toBe(404);
  },
);
