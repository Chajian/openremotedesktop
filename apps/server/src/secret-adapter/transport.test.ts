import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { SecretsTransport } from "./transport.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()?.(); });

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "odr-secrets-transport-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const keyFile = join(dir, "loopback.key");
  const certFile = join(dir, "loopback.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj",
    "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", keyFile, "-out", certFile],
  { stdio: "ignore" });
  const cert = readFileSync(certFile);
  const key = readFileSync(keyFile);
  const tls = { key, cert, ca: cert, requestCert: true, rejectUnauthorized: true };
  let requests = 0;
  let status = 200;
  let hold = false;
  const server = createServer(tls, (_, reply) => {
    requests++;
    if (hold) return;
    reply.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ code: "temporary" }));
  });
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  cleanups.push(() => new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const bound = server.address();
  if (!bound || typeof bound === "string") throw Error("No TLS test address");
  const origin = "https://127.0.0.1:" + bound.port;
  const peerPins = [createHash("sha256").update(new X509Certificate(cert).raw).digest("hex")];
  let now = 100_000;
  const transport = new SecretsTransport({
    tls, peerPins, deployment: "loopback", origin, browserOrigin: origin, callbackHost: "127.0.0.1", callbackPort: 1,
  }, () => now);
  cleanups.push(() => transport.close());
  return {
    transport, requests: () => requests,
    change: (value: number) => { status = value; },
    hold: () => { hold = true; },
    advance: () => { now += 30_001; },
  };
}

const shape = z.strictObject({ code: z.string() });

it("isolates overload, certificate-authenticated 429/5xx, circuit and half-open probe", async () => {
  const service = await fixture();
  const invoke = () => service.transport.call("fixture-owner", "/internal/v1/actions", {}, shape);
  service.change(429);
  await expect(invoke()).rejects.toMatchObject({ code: "SECRETS_UNAVAILABLE" });
  service.change(503);
  await expect(invoke()).rejects.toMatchObject({ code: "SECRETS_UNAVAILABLE" });
  await expect(invoke()).rejects.toMatchObject({ code: "SECRETS_UNAVAILABLE" });
  await expect(invoke()).rejects.toMatchObject({ code: "SECRETS_UNAVAILABLE" });
  expect(service.requests()).toBe(3);
  service.advance();
  service.change(200);
  const probe = invoke();
  await expect(invoke()).rejects.toMatchObject({ code: "SECRETS_UNAVAILABLE" });
  await expect(probe).resolves.toEqual({ code: "temporary" });
  expect(service.requests()).toBe(4);
  service.hold();
  const pending = Promise.allSettled([invoke(), invoke()]);
  await setTimeout(150);
  await expect(invoke()).rejects.toMatchObject({ code: "SECRETS_UNAVAILABLE" });
  expect(service.requests()).toBe(6);
  expect((await pending).map(result => result.status)).toEqual(["rejected", "rejected"]);
}, 6000);
