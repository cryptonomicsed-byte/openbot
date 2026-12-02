import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DynamicToolCallParams } from "../protocol";
import { CredentialProxy, PROXY_PLACEHOLDER } from "./credential-proxy";
import { handleRunWithKeys } from "./key-runner";

const KEY = "test-openai-key-not-real-0001";

let folder = "";
let upstream: Server;
let origin = "";
const seen: { path: string; headers: IncomingHttpHeaders }[] = [];

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "key-proxy-"));
  await writeFile(join(folder, "openai.txt"), `${KEY}\n`);
  seen.length = 0;
  upstream = createServer((request, response) => {
    seen.push({ path: request.url ?? "", headers: request.headers });
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"data":["model-a"]}');
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("The test upstream has no port.");
  origin = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  await rm(folder, { recursive: true, force: true });
});

const proxyFor = () => new CredentialProxy({ upstream: () => ({ request: httpRequest, origin }) });

function get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sent = httpRequest(url, { headers }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        body += chunk;
      });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    sent.on("error", reject);
    sent.end();
  });
}

const call = (args: unknown): DynamicToolCallParams => ({
  threadId: "thread-1",
  turnId: "turn-1",
  callId: "call-1",
  namespace: "openbot",
  tool: "run_with_keys",
  arguments: args,
});

describe("credential proxy", () => {
  it("adds the saved key upstream and replaces the program's own auth header", async () => {
    const proxy = proxyFor();
    const grant = await proxy.grant("agent-1", "OPENAI_API_KEY", join(folder, "openai.txt"));
    expect(grant?.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/g\/[0-9a-f]{48}\/v1$/u);
    const reply = await get(`${grant?.baseUrl}/models`, { authorization: "Bearer stolen", cookie: "c=1" });
    expect(reply).toEqual({ status: 200, body: '{"data":["model-a"]}' });
    expect(seen[0]?.path).toBe("/v1/models");
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(seen[0]?.headers.cookie).toBeUndefined();

    grant?.revoke();
    expect((await get(`${grant?.baseUrl}/models`)).status).toBe(403);
    expect(seen).toHaveLength(1);
    await proxy.close();
  });

  it("refuses unknown grants and keys with no allow-listed host", async () => {
    const proxy = proxyFor();
    expect(await proxy.grant("agent-1", "SOME_OTHER_KEY", join(folder, "openai.txt"))).toBeNull();
    const grant = await proxy.grant("agent-1", "OPENAI_API_KEY", join(folder, "openai.txt"));
    const base = grant?.baseUrl.replace(/\/g\/[0-9a-f]+/u, `/g/${"0".repeat(48)}`) ?? "";
    expect((await get(`${base}/models`)).status).toBe(403);
    const port = new URL(grant?.baseUrl ?? "").port;
    expect((await get(`http://127.0.0.1:${port}/elsewhere`)).status).toBe(403);
    expect(seen).toEqual([]);
    await proxy.close();
  });

  it("runs a program that never holds the key, and ends the grant when it exits", async () => {
    const proxy = proxyFor();
    const script = [
      "const base = process.env.OPENAI_BASE_URL;",
      "fetch(base + '/models').then(r => r.text()).then(body => {",
      "  console.log(JSON.stringify({ placeholder: process.env.OPENAI_API_KEY === process.argv[1], body, local: base.startsWith('http://127.0.0.1:') }));",
      "});",
    ].join("\n");
    const result = await Effect.runPromise(
      handleRunWithKeys(
        call({ argv: [process.execPath, "-e", script, PROXY_PLACEHOLDER], keys: ["OPENAI_API_KEY"] }),
        "agent-1",
        {
          listKeys: () => Effect.succeed([{ name: "OPENAI_API_KEY", path: join(folder, "openai.txt") }]),
          workspace: () => folder,
          proxy,
        },
      ),
    );
    const text = result.contentItems.map((item) => item.text).join("");
    const output = JSON.parse(JSON.parse(text).stdout);
    expect(output).toEqual({ placeholder: true, body: '{"data":["model-a"]}', local: true });
    expect(text).not.toContain(KEY);
    expect(JSON.parse(text).proxied).toEqual(["OPENAI_API_KEY"]);
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(proxy.activeGrants).toBe(0);
    await proxy.close();
  });

  it("sets the value itself only when the agent asks for env mode", async () => {
    const proxy = proxyFor();
    const result = await Effect.runPromise(
      handleRunWithKeys(
        call({ argv: ["printenv", "OPENAI_API_KEY"], keys: ["OPENAI_API_KEY"], mode: "env" }),
        "agent-1",
        {
          listKeys: () => Effect.succeed([{ name: "OPENAI_API_KEY", path: join(folder, "openai.txt") }]),
          workspace: () => folder,
          proxy,
        },
      ),
    );
    const text = result.contentItems.map((item) => item.text).join("");
    expect(text).toContain("[redacted]");
    expect(text).not.toContain(KEY);
    expect(proxy.activeGrants).toBe(0);
    await proxy.close();
  });
});
