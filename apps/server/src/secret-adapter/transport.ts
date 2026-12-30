import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Agent, request, type ServerOptions } from "node:https";
import { isIP } from "node:net";
import { checkServerIdentity, type TLSSocket } from "node:tls";
import { z } from "zod";

const pin = z.string().regex(/^[a-f0-9]{64}$/);
const endpoint = z.string().refine(value => {
  try { const url = new URL(value); return url.protocol === "https:" && url.origin === value; } catch { return false; }
});
const configSchema = z.strictObject({
  deployment: z.string().regex(/^[0-9a-z-]{1,48}$/),
  origin: endpoint,
  browserOrigin: endpoint,
  callbackHost: z.string().refine(value => isIP(value) !== 0),
  callbackPort: z.number().int().min(1).max(65535),
  caFile: z.string().min(1),
  keyFile: z.string().min(1),
  certificateFile: z.string().min(1),
  peerPins: z.array(pin).min(1).max(2),
});

export type Settings = Pick<z.infer<typeof configSchema>, "deployment" | "origin" | "browserOrigin" | "callbackHost" | "callbackPort" | "peerPins"> & {
  tls: ServerOptions;
};

export function readSettings(path: string): Settings {
  const { caFile, keyFile, certificateFile, ...settings } = configSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  return { ...settings, tls: { ca: readFileSync(caFile), key: readFileSync(keyFile), cert: readFileSync(certificateFile),
    minVersion: "TLSv1.2", rejectUnauthorized: true, requestCert: true } };
}

export function allowedPeer(socket: TLSSocket, pins: string[]): boolean {
  const certificate = socket.getPeerCertificate();
  return socket.authorized && Boolean(certificate.raw && pins.includes(createHash("sha256").update(certificate.raw).digest("hex")));
}

export class SecretsFault extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export class SecretsTransport {
  private readonly agent: Agent;
  private readonly inUse = new Map<string, number>();
  private active = 0;
  private faults = 0;
  private retryAt = 0;
  private probing = false;

  constructor(private readonly settings: Settings, private readonly now = Date.now) {
    this.agent = new Agent({
      ca: settings.tls.ca, key: settings.tls.key, cert: settings.tls.cert,
      keepAlive: true, maxSockets: 10, maxFreeSockets: 2, minVersion: "TLSv1.2", rejectUnauthorized: true,
      checkServerIdentity: (hostname, cert) => checkServerIdentity(hostname, cert) ??
        (settings.peerPins.includes(createHash("sha256").update(cert.raw).digest("hex")) ?
          undefined : new Error("Untrusted Secrets peer")),
    });
  }

  close(): void { this.agent.destroy(); }

  async call<T>(ownerId: string, path: string, input: object, schema: z.ZodType<T>): Promise<T> {
    const unavailable = new SecretsFault(503, "SECRETS_UNAVAILABLE");
    const now = this.now();
    if (this.retryAt > now || this.probing || this.active >= 10 || (this.inUse.get(ownerId) ?? 0) >= 2) throw unavailable;
    const probe = this.retryAt !== 0;
    if (probe) this.probing = true;
    this.active++;
    this.inUse.set(ownerId, (this.inUse.get(ownerId) ?? 0) + 1);
    try {
      const { status, value } = await this.exchange(path, input);
      if (status >= 500 || status === 429) throw unavailable;
      if (status < 200 || status >= 300) {
        const errors: Record<number, string> = {
          400: "SECRETS_INVALID_INPUT", 401: "SECRETS_FORBIDDEN", 403: "SECRETS_FORBIDDEN",
          404: "SECRETS_NOT_FOUND", 409: "SECRETS_CONFLICT", 410: "SECRETS_AUTHORIZATION_EXPIRED",
        };
        throw new SecretsFault(status, errors[status] ?? "SECRETS_REJECTED");
      }
      const parsed = schema.safeParse(value);
      if (!parsed.success) throw unavailable;
      if (probe || !this.retryAt) { this.faults = 0; this.retryAt = 0; }
      return parsed.data;
    } catch (error) {
      if (error instanceof SecretsFault && error.status < 500) {
        if (probe) { this.faults = 0; this.retryAt = 0; }
        throw error;
      }
      if (probe || (!this.retryAt && ++this.faults >= 3)) this.retryAt = this.now() + 30_000;
      throw unavailable;
    } finally {
      if (probe) this.probing = false;
      this.active--;
      const remaining = (this.inUse.get(ownerId) ?? 1) - 1;
      if (remaining) this.inUse.set(ownerId, remaining);
      else this.inUse.delete(ownerId);
    }
  }

  private exchange(path: string, input: object): Promise<{ status: number; value: unknown }> {
    const json = JSON.stringify(input);
    return new Promise((resolve, reject) => {
      const origin = new URL(this.settings.origin);
      const req = request(new URL(path, origin), {
        agent: this.agent,
        method: "POST",
        signal: AbortSignal.timeout(1800),
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(json) },
      }, res => {
        let length = 0;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > 8192) {
            req.destroy();
            reject(new Error("Secrets response too long"));
          } else chunks.push(chunk);
        });
        res.once("aborted", reject).once("error", reject).once("end", () => {
          try {
            resolve({ status: res.statusCode ?? 503, value: JSON.parse(Buffer.concat(chunks).toString()) });
          } catch (error) { reject(error); }
        });
      });
      req.once("socket", socket => {
        if (!socket.connecting) return;
        const connectDeadline = setTimeout(() => req.destroy(new Error("Secrets connection deadline")), 500);
        connectDeadline.unref();
        const clear = () => clearTimeout(connectDeadline);
        socket.once("secureConnect", clear);
        req.once("close", clear);
      });
      req.once("error", reject);
      req.end(json);
    });
  }
}
