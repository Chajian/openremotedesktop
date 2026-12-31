import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:https";
import type { TLSSocket } from "node:tls";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { CsrfProtection } from "../dashboard/csrf.js";
import { ownerSessionToken, type SessionRepository } from "../auth/session-repository.js";
import type { AuthInfo } from "@modelcontextprotocol/server";
import type { OAuthService } from "../oauth/authorization-server.js";
import type { DeviceRepository } from "../devices/device-repository.js";
import type { SupportService } from "../support/support-service.js";
import { actionList, callback, contractVersion, receipt, summary, type Binding, type Callback, type RequestArgs } from "./contract.js";
import { allowedPeer, SecretsFault, SecretsTransport, type Settings } from "./transport.js";

type Lease = {
  tokenId: string;
  scope: Binding;
  authRef: string;
  expiresAt: number;
  inputHash: string;
  requestId?: string;
  digest?: string;
};
type Authority = {
  oauth: OAuthService;
  devices: DeviceRepository;
  support: SupportService;
  sessions: SessionRepository;
};
const maximumRefs = 2048;
const nonce = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const browserStart = z.strictObject({ state: nonce, challenge: nonce });
const browserFinish = browserStart.extend({ csrf: z.string().min(1).max(128) });
const exchange = z.strictObject({ version: z.literal(contractVersion), state: nonce, code: nonce, verifier: nonce });
const webCheck = z.strictObject({ version: z.literal(contractVersion), ownerId: z.string().uuid(), webRef: z.string().max(128) });
const pkce = (message: string) => createHash("sha256").update(message).digest("base64url");
type BrowserCode = { ownerId: string; sessionId: string; expiresAt: number; challenge: string; state: string };
type WebRef = { ownerId: string; sessionId: string; expiresAt: number };
const notFound = () => new SecretsFault(404, "SECRETS_NOT_FOUND");

export class SecretsAdapter {
  private readonly boot = randomUUID();
  private readonly refs = new Map<string, Lease>();
  private readonly keys = new Map<string, string>();
  private readonly transport: SecretsTransport;
  private ready = false;
  private readonly browserCodes = new Map<string, BrowserCode>();
  private readonly browserRefs = new Map<string, WebRef>();
  private readonly csrf = new CsrfProtection();
  private readonly browserCallback: string;
  private readonly listener;

  constructor(private readonly settings: Settings, private readonly authority: Authority) {
    const callbackUrl = new URL("/integrations/core/callback", settings.browserOrigin);
    if (!/^(?:[0-9a-z.-]+|\[[0-9a-f:]+\])$/.test(callbackUrl.hostname)) {
      throw Error("Invalid Secrets callback hostname");
    }
    this.browserCallback = callbackUrl.href;
    this.transport = new SecretsTransport(settings);
    this.listener = createServer(settings.tls, async (request, response) => {
      const send = (status: number, value: object) => {
        if (response.destroyed || response.writableEnded) return;
        response.writeHead(status, { "cache-control": "no-store", "content-type": "application/json" })
          .end(JSON.stringify(value));
      };
      if (!allowedPeer(request.socket as TLSSocket, settings.peerPins)) return send(403, { code: "FORBIDDEN" });
      if (request.method !== "POST" || !["/internal/v1/credentials/check", "/internal/v1/secrets/exchange",
        "/internal/v1/credentials/web/check"].includes(request.url ?? "")) return send(404, { code: "NOT_FOUND" });
      if (request.headers["content-type"] !== "application/json") return send(400, { code: "INVALID_INPUT" });
      try {
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of request) {
          length += chunk.length;
          if (length > 4096) return send(400, { code: "INVALID_INPUT" });
          chunks.push(chunk as Buffer);
        }
        const data: unknown = JSON.parse(Buffer.concat(chunks).toString());
        if (request.url === "/internal/v1/secrets/exchange") {
          const input = exchange.safeParse(data);
          if (!input.success) return send(400, { code: "INVALID_INPUT" });
          const redeemed = this.browserExchange(input.data);
          return send(redeemed.status, redeemed.value);
        }
        if (request.url === "/internal/v1/credentials/web/check") {
          const input = webCheck.safeParse(data);
          if (!input.success) return send(400, { code: "INVALID_INPUT" });
          const checked = this.checkWeb(input.data);
          return send(checked.status, checked.value);
        }
        const parsed = callback.safeParse(data);
        if (!parsed.success) return send(400, { code: "INVALID_INPUT" });
        const checked = this.check(parsed.data);
        send(checked.status, checked.value);
      } catch {
        send(503, { code: "UNAVAILABLE" });
      }
    });
    this.listener.maxConnections = 32;
    this.listener.maxRequestsPerSocket = 20;
    this.listener.requestTimeout = 2000;
    this.listener.headersTimeout = 1500;
    this.listener.setTimeout(2000, socket => socket.destroy());
    this.listener.on("error", () => { this.ready = false; });
    this.listener.listen(settings.callbackPort, settings.callbackHost, () => { this.ready = true; });
  }

  close() {
    this.transport.close();
    this.listener.closeAllConnections();
    this.listener.close();
  }

  registerBrowser(app: FastifyInstance): void {
    const coreOrigin = new URL(this.authority.oauth.issuer).origin;
    const authenticate = (request: FastifyRequest) => {
      if (request.headers.host?.toLowerCase() !== new URL(coreOrigin).host.toLowerCase()) return;
      const token = ownerSessionToken(request);
      const session = token ? this.authority.sessions.secretsSessionReference(token) : null;
      return session && token ? { ...session, token } : undefined;
    };
    app.get("/integrations/secrets/authorize", async (request, reply) => {
      const session = authenticate(request);
      const params = browserStart.safeParse(request.query);
      reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer")
        .header("content-security-policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'");
      if (!session) return reply.code(401).type("text/html; charset=utf-8").send(
        '<!doctype html><meta charset="utf-8"><p><a href="/dashboard/login" target="_blank" rel="noopener">Sign in to OpenRemote</a>, then reload this page.</p>',
      );
      if (!params.success) return reply.code(400).send({ code: "INVALID_INPUT" });
      const state = params.data.state;
      const challenge = params.data.challenge;
      const csrf = this.csrf.tokenFor(session.token);
      // Preserve the form's Origin and allow Chromium to follow its redirect to the configured callback.
      return reply.header("referrer-policy", "strict-origin")
        .header("content-security-policy", "default-src 'none'; form-action 'self' " + this.browserCallback + "; frame-ancestors 'none'")
        .type("text/html; charset=utf-8").send(
        '<!doctype html><meta charset="utf-8"><title>Authorize OpenRemote Secrets</title>' +
        '<h1>Confirm your OpenRemote identity</h1><p>Allow the configured Secrets service to verify this signed-in account.</p>' +
        '<form method="post" action="/integrations/secrets/authorize">' +
        '<input type="hidden" name="state" value="' + state + '">' +
        '<input type="hidden" name="challenge" value="' + challenge + '">' +
        '<input type="hidden" name="csrf" value="' + csrf + '">' +
        '<button type="submit">Continue to Secrets</button></form>',
      );
    });
    app.post("/integrations/secrets/authorize", async (request, reply) => {
      reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
      const session = authenticate(request);
      const parsed = browserFinish.safeParse(request.body);
      if (!session || request.headers.origin !== coreOrigin || !parsed.success ||
          !this.csrf.verify(session.token, parsed.data.csrf)) return reply.code(403).send({ code: "FORBIDDEN" });
      const now = Date.now();
      for (const [key, saved] of this.browserCodes) if (saved.expiresAt <= now) this.browserCodes.delete(key);
      if (this.browserCodes.size >= 512) return reply.code(503).send({ code: "UNAVAILABLE" });
      const code = randomBytes(32).toString("base64url");
      this.browserCodes.set(pkce(code), { ownerId: session.ownerId, sessionId: session.id,
        expiresAt: now + 60_000, challenge: parsed.data.challenge, state: parsed.data.state });
      const target = new URL(this.browserCallback);
      target.searchParams.set("state", parsed.data.state);
      target.searchParams.set("code", code);
      return reply.redirect(target.toString(), 303);
    });
  }

  private browserExchange(input: z.infer<typeof exchange>) {
    const key = pkce(input.code);
    const entry = this.browserCodes.get(key);
    this.browserCodes.delete(key);
    const now = Date.now();
    if (!entry || entry.expiresAt <= now || input.state !== entry.state || pkce(input.verifier) !== entry.challenge) {
      return { status: 403, value: { code: "FORBIDDEN" } };
    }
    const active = this.authority.sessions.secretsSessionStillGranted(entry.sessionId, entry.ownerId);
    if (!active) return { status: 403, value: { code: "FORBIDDEN" } };
    for (const [ref, session] of this.browserRefs) if (session.expiresAt <= now) this.browserRefs.delete(ref);
    if (this.browserRefs.size >= 512) return { status: 503, value: { code: "UNAVAILABLE" } };
    const webRef = [this.settings.deployment, this.boot, randomUUID()].join(".");
    const expiresAt = Math.min(active.expiresAt, now + 8 * 3600_000);
    this.browserRefs.set(webRef, { ownerId: entry.ownerId, sessionId: entry.sessionId, expiresAt });
    return { status: 200, value: { issuer: this.authority.oauth.issuer, ownerId: entry.ownerId, webRef, expiresAt } };
  }

  private checkWeb(input: z.infer<typeof webCheck>) {
    if (input.webRef.split(".")[0] !== this.settings.deployment) return { status: 503, value: { code: "UNAVAILABLE" } };
    const entry = this.browserRefs.get(input.webRef);
    if (!entry || entry.expiresAt <= Date.now() || entry.ownerId !== input.ownerId ||
        !this.authority.sessions.secretsSessionStillGranted(entry.sessionId, entry.ownerId)) {
      return { status: 410, value: { code: "AUTH_CONTEXT_LOST" } };
    }
    return { status: 200, value: { expiresAt: entry.expiresAt } };
  }

  private actor(info: AuthInfo | undefined, deviceId: string | null) {
    const ownerId = info?.extra?.ownerId;
    if (!info || !info.resource || typeof ownerId !== "string") throw notFound();
    const row = this.authority.oauth.tokens.secretsAccessForToken(info.token, info.resource.toString());
    if (!row || row.ownerId !== ownerId || row.clientId !== info.clientId) throw notFound();
    if (deviceId && !this.deviceAllowed(ownerId, deviceId)) throw notFound();
    return { row, scope: { deployment: this.settings.deployment, ownerId, clientId: row.clientId,
      resource: row.resource, deviceId } };
  }

  private deviceAllowed(ownerId: string, deviceId: string): boolean {
    const device = this.authority.devices.findById(deviceId);
    return !!device && device.ownerId === ownerId && device.revokedAt === null &&
      !this.authority.support.listOwned(ownerId).some(session => session.deviceId === deviceId);
  }

  async actions(info: AuthInfo | undefined, args: { deviceId?: string | undefined; actionId?: string | undefined }) {
    const { scope } = this.actor(info, args.deviceId ?? null);
    return this.transport.call(scope.ownerId, "/internal/v1/actions", {
      version: contractVersion, binding: scope, ...(args.actionId ? { actionId: args.actionId } : {}),
    }, actionList);
  }

  async create(info: AuthInfo | undefined, args: RequestArgs) {
    if (!this.ready) throw new SecretsFault(503, "SECRETS_UNAVAILABLE");
    const { row, scope } = this.actor(info, args.deviceId ?? null);
    const { requestKey, actionId, targetRef, params } = args;
    const key = JSON.stringify([scope.ownerId, scope.clientId, scope.resource, requestKey]);
    const inputHash = createHash("sha256").update(JSON.stringify([scope.deviceId, actionId, targetRef, params])).digest("hex");
    const now = Date.now();
    for (const [ref, entry] of this.refs) if (entry.expiresAt <= now) this.refs.delete(ref);
    for (const [item, ref] of this.keys) if (!this.refs.has(ref)) this.keys.delete(item);
    const existingRef = this.keys.get(key);
    let entry = existingRef ? this.refs.get(existingRef) : undefined;
    if (entry && (entry.inputHash !== inputHash || entry.tokenId !== row.id)) throw new SecretsFault(409, "SECRETS_CONFLICT");
    if (!entry) {
      if (this.refs.size >= maximumRefs) throw new SecretsFault(503, "SECRETS_UNAVAILABLE");
      const ref = [this.settings.deployment, this.boot, randomUUID()].join(".");
      entry = { tokenId: row.id, scope, authRef: ref, expiresAt: Math.min(row.expiresAt, now + 600_000), inputHash };
      this.refs.set(ref, entry);
      this.keys.set(key, ref);
    }
    const result = await this.transport.call(scope.ownerId, "/internal/v1/requests", {
      version: contractVersion, binding: scope, authRef: entry.authRef, expiresAt: entry.expiresAt,
      requestKey, actionId, targetRef, params,
    }, receipt);
    if (entry.expiresAt <= Date.now() || (entry.requestId && (
      entry.requestId !== result.requestId || entry.digest !== result.digest
    ))) throw new SecretsFault(409, "SECRETS_CONFLICT");
    entry.requestId = result.requestId;
    entry.digest = result.digest;
    const approvalUrl = new URL("/requests/" + result.requestId, this.settings.browserOrigin).toString();
    return { requestId: result.requestId, state: result.state, expiresAt: result.expiresAt, approvalUrl };
  }

  async query(info: AuthInfo | undefined, requestId: string) {
    const { row, scope } = this.actor(info, null);
    const entry = [...this.refs.values()].find(item => item.requestId === requestId && item.tokenId === row.id);
    if (!entry?.digest || this.check({
      version: contractVersion, requestId, authRef: entry.authRef, digest: entry.digest, binding: entry.scope,
    }).status !== 200) throw notFound();
    return this.transport.call(scope.ownerId, "/internal/v1/requests/query", {
      version: contractVersion, requestId, authRef: entry.authRef, digest: entry.digest, binding: entry.scope,
    }, summary);
  }

  check(input: Callback): { status: number; value: object } {
    const [deployment, boot] = input.authRef.split(".");
    if (deployment !== this.settings.deployment || input.binding.deployment !== deployment) {
      return { status: 503, value: { code: "AUTH_REF_WRONG_INSTANCE" } };
    }
    const entry = this.refs.get(input.authRef);
    if (boot !== this.boot || !entry || entry.expiresAt <= Date.now()) {
      return { status: 410, value: { code: "AUTH_CONTEXT_LOST" } };
    }
    const sameScope = (Object.keys(entry.scope) as (keyof Binding)[]).every(key => entry.scope[key] === input.binding[key]);
    if (!sameScope) return { status: 404, value: { code: "NOT_FOUND" } };
    if (!entry.requestId || !entry.digest) return { status: 503, value: { code: "AUTH_REF_PENDING_ACK" } };
    if (entry.requestId !== input.requestId || entry.digest !== input.digest) return { status: 404, value: { code: "NOT_FOUND" } };
    const { ownerId, clientId, resource, deviceId } = entry.scope;
    if (!this.authority.oauth.tokens.secretsAccessStillGranted(entry.tokenId, ownerId, clientId, resource) ||
        deviceId && !this.deviceAllowed(ownerId, deviceId)) return { status: 410, value: { code: "AUTH_CONTEXT_LOST" } };
    return { status: 200, value: { expiresAt: entry.expiresAt } };
  }
}
