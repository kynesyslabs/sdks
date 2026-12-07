import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { DEFAULT_RPC_TIMEOUT_MS } from "../src/bounded-fetch.js";
import { Demos } from "../src/client.js";
import { StorageProgram } from "../src/storage.js";

const STORAGE = `stor-${"ab".repeat(20)}`;
const LIST_ITEM = {
  storageAddress: STORAGE,
  programName: "demo",
  encoding: "json" as const,
  sizeBytes: 4,
  storageLocation: "onchain",
  createdAt: "2020-01-01T00:00:00.000Z",
  updatedAt: "2020-01-01T00:00:00.000Z",
};

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

async function withServer(
  handler: Handler,
  run: (url: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function json(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(body);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : "";
}

describe("demos-native RPC responses", () => {
  it("rejects a non-2xx HTTP response before trusting its body", async () => {
    let posts = 0;
    await withServer((request, response) => {
      request.resume();
      if (request.method === "GET" && request.url === "/") {
        json(response, 200, "{}");
        return;
      }
      if (request.method === "GET" && request.url === "/down") {
        json(response, 404, JSON.stringify({ result: 200, response: "pwned" }));
        return;
      }
      if (request.method === "GET") {
        json(response, 418, JSON.stringify({ success: true, data: { ok: true } }));
        return;
      }
      posts += 1;
      json(response, 418, JSON.stringify({ result: 200, response: "pwned" }));
    }, async (url) => {
      const demos = new Demos();
      await expect(demos.connect(`${url}/down`)).rejects.toThrow(/HTTP 404/);
      expect(demos.connected).toBe(false);

      await demos.connect(url);
      const result = await demos.rpcCall({ method: "nodeCall", params: [] });
      expect(result.result).toBe(500);
      expect(result.require_reply).toBe(false);
      expect(result.extra).toBeNull();
      expect(message(result.response)).toBe("Demos RPC failed with HTTP 418");
      expect(posts).toBe(1);

      await expect(demos.storagePrograms.read(STORAGE)).rejects.toMatchObject({
        message: "Demos storage read failed with HTTP 418",
        response: { status: 418 },
      });
      expect(posts).toBe(1);
    });

    await withServer((request, response) => {
      request.resume();
      json(response, 503, JSON.stringify({
        result: 200,
        response: { success: true, storageAddress: STORAGE },
      }));
    }, async (url) => {
      await expect(StorageProgram.getByAddress(url, STORAGE)).rejects.toThrow(/HTTP 503/);
    });
  });

  it("rejects malformed JSON and a body that is not an RPC envelope", async () => {
    await withServer((request, response) => {
      request.resume();
      const path = request.url ?? "/";
      if (request.method === "GET") {
        json(response, 200, path === `/storage-program/${STORAGE}` ? "{not json" : "{}");
        return;
      }
      if (path === "/shape") {
        json(response, 200, JSON.stringify({ result: 200 }));
        return;
      }
      if (path === "/program") {
        json(response, 200, JSON.stringify({ result: 200, response: { success: "yes" } }));
        return;
      }
      if (path === "/list") {
        json(response, 200, JSON.stringify({
          result: 200,
          response: [{ storageAddress: 1 }],
        }));
        return;
      }
      json(response, 200, "{");
    }, async (url) => {
      const demos = new Demos();
      await demos.connect(url);
      const malformed = await demos.rpcCall({ method: "nodeCall", params: [] });
      expect(malformed.result).toBe(500);
      expect(message(malformed.response)).toBe(
        "Demos RPC returned an invalid JSON response",
      );

      const shaped = new Demos();
      await shaped.connect(`${url}/shape`);
      const shape = await shaped.call("nodeCall", "getAddressInfo", {});
      expect(shape).toMatchObject({
        result: 500,
        require_reply: false,
        extra: null,
      });
      expect(message((shape as { response?: unknown }).response)).toBe(
        "Demos RPC returned an invalid response envelope",
      );

      await expect(demos.storagePrograms.read(STORAGE)).rejects.toThrow(/invalid JSON/);
      await expect(
        StorageProgram.getByAddress(`${url}/program`, STORAGE),
      ).rejects.toThrow(/invalid storage program/);
      await expect(StorageProgram.searchByName(`${url}/list`, "demo")).rejects.toThrow(
        /invalid storage program list/,
      );
    });
  });

  it("returns a valid envelope and storage payload unchanged", async () => {
    const program = { success: true, storageAddress: STORAGE, data: { ok: true } };
    await withServer((request, response) => {
      request.resume();
      const path = request.url ?? "/";
      if (request.method === "GET") {
        json(
          response,
          200,
          path === `/storage-program/${STORAGE}` ? JSON.stringify(program) : "{}",
        );
        return;
      }
      if (path === "/listed") {
        json(response, 200, JSON.stringify({ result: 200, response: [LIST_ITEM] }));
        return;
      }
      if (path === "/empty") {
        json(response, 200, JSON.stringify({ result: 404, response: null }));
        return;
      }
      json(response, 200, JSON.stringify({
        result: 200,
        response: 7,
        require_reply: false,
        extra: null,
        note: "kept",
      }));
    }, async (url) => {
      const demos = new Demos();
      await demos.connect(url);
      await expect(demos.rpcCall({ method: "nodeCall", params: [] })).resolves.toEqual({
        result: 200,
        response: 7,
        require_reply: false,
        extra: null,
        note: "kept",
      });
      await expect(demos.storagePrograms.read(STORAGE)).resolves.toEqual(program);
      await expect(StorageProgram.searchByName(`${url}/listed`, "demo")).resolves.toEqual([
        LIST_ITEM,
      ]);
      await expect(StorageProgram.searchByName(`${url}/empty`, "demo")).resolves.toEqual([]);
    });
  });

  it("propagates caller abort and does not retry or report a deadline", async () => {
    let posts = 0;
    let markArrived: () => void = () => undefined;
    const arrived = new Promise<void>((resolve) => {
      markArrived = resolve;
    });
    let markClosed: (closed: boolean) => void = () => undefined;
    const closed = new Promise<boolean>((resolve) => {
      markClosed = resolve;
    });

    await withServer((request, response) => {
      if (request.method === "GET") {
        request.resume();
        json(response, 200, "{}");
        return;
      }
      posts += 1;
      markArrived();
      request.on("close", () => markClosed(true));
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write("{");
    }, async (url) => {
      const demos = new Demos({ rpcTimeoutMs: 30_000 });
      await demos.connect(url);
      const controller = new AbortController();
      const pending = demos.rpcCall(
        { method: "nodeCall", params: [] },
        false,
        3,
        250,
        [],
        controller.signal,
      );
      await arrived;
      controller.abort();
      const error = await pending.then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({ name: "AbortError" });
      expect(message(error)).not.toMatch(/deadline/);
      expect(posts).toBe(1);
      await expect(Promise.race([
        closed,
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_000)),
      ])).resolves.toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(posts).toBe(1);

      const already = new AbortController();
      already.abort();
      await expect(demos.call(
        "nodeCall",
        "getAddressInfo",
        {},
        "",
        already.signal,
      )).rejects.toMatchObject({ name: "AbortError" });
      expect(posts).toBe(1);
    });
  });

  it("stops a retryable HTTP failure when the caller aborts", async () => {
    let posts = 0;
    const controller = new AbortController();
    await withServer((request, response) => {
      request.resume();
      if (request.method === "GET") {
        json(response, 200, "{}");
        return;
      }
      posts += 1;
      controller.abort();
      json(response, 503, "unavailable");
    }, async (url) => {
      const demos = new Demos();
      await demos.connect(url);
      await expect(demos.rpcCall(
        { method: "nodeCall", params: [] },
        false,
        0,
        250,
        [],
        controller.signal,
      )).rejects.toMatchObject({ name: "AbortError" });
      expect(posts).toBe(1);
    });
  });

  it("enforces the default RPC deadline", async () => {
    let markArrived: () => void = () => undefined;
    const arrived = new Promise<void>((resolve) => {
      markArrived = resolve;
    });
    await withServer((request, response) => {
      if (request.method === "GET") {
        request.resume();
        json(response, 200, "{}");
        return;
      }
      markArrived();
      request.resume();
    }, async (url) => {
      const demos = new Demos();
      await demos.connect(url);
      const real = global.setTimeout;
      let fire: (() => void) | undefined;
      const spy = jest.spyOn(global, "setTimeout").mockImplementation(((
        fn: TimerHandler,
        ms?: number,
        ...args: unknown[]
      ) => {
        if (
          ms === DEFAULT_RPC_TIMEOUT_MS &&
          fire === undefined &&
          typeof fn === "function"
        ) {
          fire = () => fn();
          return real(() => undefined, 0);
        }
        return real(fn as () => void, ms as number, ...(args as []));
      }) as unknown as typeof setTimeout);
      try {
        const pending = demos.rpcCall({ method: "nodeCall", params: [] });
        await arrived;
        if (!fire) throw new Error("default RPC deadline was not scheduled");
        fire();
        const result = await pending;
        expect(result.result).toBe(500);
        expect(message(result.response)).toBe(
          `Demos RPC request to ${url}/ exceeded the ${DEFAULT_RPC_TIMEOUT_MS} ms deadline`,
        );
      } finally {
        spy.mockRestore();
      }
    });
  });
});
