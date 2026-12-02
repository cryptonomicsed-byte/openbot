// A credential-injecting egress proxy for run_with_keys. The idea comes from NanoClaw (MIT,
// https://github.com/qwibitai/nanoclaw); no NanoClaw code is copied here.
//
// The program gets a base URL on 127.0.0.1 and a placeholder in place of the key. Each grant is a
// random token bound to one agent, one saved key and one allow-listed host, and it ends when the
// program exits. The proxy reads the key file for each request, sets the provider's auth header
// and forwards the request over HTTPS to that host only. The key value never enters the program.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { createOpenBotLogger, registerSecretValue } from "@openbot/logging";

const logger = createOpenBotLogger("credential-proxy");

export interface CredentialRoute {
  /** The saved key name, as the program would read it. */
  readonly key: string;
  /** The only host this key is sent to. */
  readonly host: string;
  readonly header: string;
  readonly scheme: "bearer" | "raw";
  /** Environment variable the provider's SDK and CLI read for the base URL. */
  readonly baseUrlEnv: string;
  /** Path the SDK expects at the end of its base URL, such as "v1". */
  readonly basePath: string;
}

export const DEFAULT_CREDENTIAL_ROUTES: readonly CredentialRoute[] = [
  {
    key: "OPENAI_API_KEY",
    host: "api.openai.com",
    header: "authorization",
    scheme: "bearer",
    baseUrlEnv: "OPENAI_BASE_URL",
    basePath: "v1",
  },
  {
    key: "ANTHROPIC_API_KEY",
    host: "api.anthropic.com",
    header: "x-api-key",
    scheme: "raw",
    baseUrlEnv: "ANTHROPIC_BASE_URL",
    basePath: "",
  },
  {
    key: "CARTESIA_API_KEY",
    host: "api.cartesia.ai",
    header: "x-api-key",
    scheme: "raw",
    baseUrlEnv: "CARTESIA_BASE_URL",
    basePath: "",
  },
  {
    key: "GROQ_API_KEY",
    host: "api.groq.com",
    header: "authorization",
    scheme: "bearer",
    baseUrlEnv: "GROQ_BASE_URL",
    basePath: "",
  },
  {
    key: "XAI_API_KEY",
    host: "api.x.ai",
    header: "authorization",
    scheme: "bearer",
    baseUrlEnv: "XAI_BASE_URL",
    basePath: "v1",
  },
  {
    key: "ELEVENLABS_API_KEY",
    host: "api.elevenlabs.io",
    header: "xi-api-key",
    scheme: "raw",
    baseUrlEnv: "ELEVENLABS_BASE_URL",
    basePath: "",
  },
  {
    key: "GITHUB_TOKEN",
    host: "api.github.com",
    header: "authorization",
    scheme: "bearer",
    baseUrlEnv: "GITHUB_API_URL",
    basePath: "",
  },
];

/** Set in place of the key, for SDKs that refuse to start without one. */
export const PROXY_PLACEHOLDER = "openbot-proxy-injects-this-key";

/** Headers the program may not send upstream: OpenBot sets auth, and hop headers stay local. */
const DROPPED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "xi-api-key",
  "proxy-authorization",
  "cookie",
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
]);

export interface ProxyGrant {
  readonly route: CredentialRoute;
  /** Base URL for the program, ending in the route's basePath. */
  readonly baseUrl: string;
  revoke(): void;
}

interface GrantState {
  readonly token: Buffer;
  readonly agentId: string;
  readonly route: CredentialRoute;
  readonly keyPath: string;
}

export interface CredentialProxyOptions {
  routes?: readonly CredentialRoute[];
  readKey?: (path: string) => Promise<string>;
  /** Tests only: where a route's host is served. Production is always https://<host>. */
  upstream?: (host: string) => { request: typeof httpsRequest; origin: string };
}

export class CredentialProxy {
  readonly #routes: readonly CredentialRoute[];
  readonly #readKey: (path: string) => Promise<string>;
  readonly #upstream: (host: string) => { request: typeof httpsRequest; origin: string };
  readonly #grants = new Map<string, GrantState>();
  #server: Server | null = null;
  #port: Promise<number> | null = null;

  constructor(options: CredentialProxyOptions = {}) {
    this.#routes = options.routes ?? DEFAULT_CREDENTIAL_ROUTES;
    this.#readKey = options.readKey ?? ((path) => readFile(path, "utf8"));
    this.#upstream = options.upstream ?? ((host) => ({ request: httpsRequest, origin: `https://${host}` }));
  }

  routeFor(keyName: string): CredentialRoute | null {
    return this.#routes.find((route) => route.key === keyName) ?? null;
  }

  #listen(): Promise<number> {
    this.#port ??= new Promise<number>((resolve, reject) => {
      const server = createServer((request, response) => {
        void this.#handle(request, response);
      });
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.unref();
        this.#server = server;
        const address = server.address();
        if (address && typeof address !== "string") resolve(address.port);
        else reject(new Error("The key proxy has no port."));
      });
    });
    return this.#port;
  }

  /** A grant for one agent's saved key, or null when no allow-listed host takes that key. */
  async grant(agentId: string, keyName: string, keyPath: string): Promise<ProxyGrant | null> {
    const route = this.routeFor(keyName);
    if (!route) return null;
    const port = await this.#listen();
    const token = randomBytes(24);
    const id = token.toString("hex");
    this.#grants.set(id, { token, agentId, route, keyPath });
    const base = `http://127.0.0.1:${port}/g/${id}`;
    return {
      route,
      baseUrl: route.basePath ? `${base}/${route.basePath}` : base,
      revoke: () => {
        this.#grants.delete(id);
      },
    };
  }

  get activeGrants(): number {
    return this.#grants.size;
  }

  #find(id: string): GrantState | null {
    if (!/^[0-9a-f]{48}$/u.test(id)) return null;
    const given = Buffer.from(id, "hex");
    for (const grant of this.#grants.values())
      if (grant.token.length === given.length && timingSafeEqual(grant.token, given)) return grant;
    return null;
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const refuse = (status: number, message: string) => {
      if (!response.headersSent) response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: message }));
      request.resume();
    };
    const match = /^\/g\/([^/?#]+)(\/[^#]*)?$/u.exec(request.url ?? "");
    const grant = match ? this.#find(match[1] ?? "") : null;
    if (!match || !grant) return refuse(403, "No OpenBot key grant for this request.");
    const rest = match[2] ?? "/";
    const { request: send, origin } = this.#upstream(grant.route.host);
    let target: URL;
    try {
      target = new URL(`${origin}${rest.startsWith("/") ? rest : `/${rest}`}`);
    } catch {
      return refuse(400, "Bad path.");
    }
    // The path cannot change the host: an allow-listed host only.
    if (target.origin !== new URL(origin).origin) return refuse(403, "That host is not allowed for this key.");
    let value: string;
    try {
      value = (await this.#readKey(grant.keyPath)).trim();
    } catch {
      return refuse(502, `OpenBot could not read the saved key ${grant.route.key}.`);
    }
    if (!value) return refuse(502, `The saved key ${grant.route.key} is empty.`);
    registerSecretValue(value);
    const headers: Record<string, string | string[]> = {};
    for (const [name, header] of Object.entries(request.headers))
      if (header !== undefined && !DROPPED_HEADERS.has(name.toLowerCase())) headers[name] = header;
    headers[grant.route.header] = grant.route.scheme === "bearer" ? `Bearer ${value}` : value;
    const upstream = send(target, { method: request.method ?? "GET", headers }, (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
    });
    upstream.on("error", (error) => {
      logger.warn("A proxied key request failed.", { host: grant.route.host, error: error.message });
      refuse(502, `The request to ${grant.route.host} failed.`);
    });
    request.pipe(upstream);
  }

  async close(): Promise<void> {
    this.#grants.clear();
    const server = this.#server;
    this.#server = null;
    this.#port = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
