import { createPublicKey, verify } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";

import { Demos } from "../src/client.js";
import { StorageProgram, StorageProgramQueryError } from "../src/storage.js";
import type { Transaction } from "../src/types.js";

const SEED =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const STORAGE = `stor-${"ab".repeat(20)}`;
const OTHER = `0x${"cd".repeat(32)}`;

interface Rpc {
  method: string;
  message: unknown;
  extra: unknown;
  data: unknown;
}

type Reply = { status?: number; headers?: Record<string, string>; body?: unknown } | undefined;

/** A loopback mock node. `reply` answers a POST; undefined falls back to the defaults below. */
async function withNode(
  reply: (rpc: Rpc) => Reply,
  run: (url: string, seen: Rpc[]) => Promise<void>,
  networkInfo: () => unknown = () => ({ forks: { osDenomination: { activated: true } } }),
): Promise<void> {
  const seen: Rpc[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const send = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
        response.writeHead(status, { "Content-Type": "application/json", ...headers });
        response.end(JSON.stringify(body));
      };
      if (request.method === "GET") return send(200, {});
      const parsed = JSON.parse(raw) as { method: string; params: Array<Record<string, unknown>> };
      const rpc: Rpc = {
        method: parsed.method,
        message: parsed.params[0]?.message,
        extra: parsed.params[0]?.extra,
        data: parsed.params[0]?.data,
      };
      seen.push(rpc);
      const custom = reply(rpc);
      if (custom) return send(custom.status ?? 200, custom.body, custom.headers);
      const ok = (value: unknown): void => send(200, { result: 200, response: value, require_reply: false, extra: null });
      switch (rpc.message) {
        case "getNetworkInfo": return ok(networkInfo());
        case "getNetworkParameters": return ok({ networkFee: 2, rpcFee: 0 });
        case "getLastBlockNumber": return ok(42);
        case "getAddressNonce": return ok(3);
        default: return ok(null);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`, seen);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function domainInfo(chainId: unknown, active = true): () => unknown {
  return () => ({
    chainId,
    forks: { osDenomination: { activated: true }, signatureDomain: { activated: active } },
  });
}

async function wallet(url: string, options?: Parameters<Demos["connect"]>[1]): Promise<Demos> {
  const demos = new Demos();
  await demos.connect(url, options);
  await demos.connectWallet(SEED);
  return demos;
}

async function signedOver(demos: Demos, tx: Transaction, text: string): Promise<boolean> {
  const { publicKey } = await demos.crypto.getIdentity("ed25519");
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKey.toString("hex"), "hex")]),
    format: "der",
    type: "spki",
  });
  const signature = Buffer.from((tx.signature?.data ?? "").slice(2), "hex");
  return verify(null, Buffer.from(text, "utf8"), key, signature);
}

describe("demos-native transaction signature domain and chain pin", () => {
  it("signs demos-tx:v1:<chainId>:<hash> when the node reports signatureDomain active", async () => {
    await withNode(() => undefined, async (url) => {
      const demos = await wallet(url);
      const tx = await demos.transfer(OTHER, 5n);
      expect(await signedOver(demos, tx, `demos-tx:v1:7:${tx.hash}`)).toBe(true);
      expect(await signedOver(demos, tx, tx.hash)).toBe(false);
    }, domainInfo(7));
  });

  it("keeps the bare-hash preimage while the fork is inactive and nothing is pinned", async () => {
    await withNode(() => undefined, async (url) => {
      const demos = await wallet(url);
      const tx = await demos.transfer(OTHER, 5n);
      expect(await signedOver(demos, tx, tx.hash)).toBe(true);
    }, domainInfo(7, false));
  });

  it("routes storage program signing through the same preimage", async () => {
    await withNode(() => undefined, async (url) => {
      const demos = await wallet(url, { expectedChainId: 9 });
      const tx = await demos.storagePrograms.sign(StorageProgram.writeStorage(STORAGE, { a: 1 }));
      expect(await signedOver(demos, tx, `demos-tx:v1:9:${tx.hash}`)).toBe(true);
    }, domainInfo(9));
  });

  it("signs with a matching pin and refuses a node reporting another chain", async () => {
    await withNode(() => undefined, async (url) => {
      const pinned = await wallet(url, { expectedChainId: 7 });
      await expect(pinned.transfer(OTHER, 5n)).resolves.toBeDefined();
      const wrong = await wallet(url, { expectedChainId: 8 });
      await expect(wrong.transfer(OTHER, 5n)).rejects.toThrow(/chainId 7.*expectedChainId 8/);
    }, domainInfo(7));
  });

  it("reads the chain again on a reconnect to the same URL", async () => {
    let chainId = 7;
    await withNode(() => undefined, async (url) => {
      const demos = await wallet(url, { expectedChainId: 7 });
      await expect(demos.transfer(OTHER, 5n)).resolves.toBeDefined();
      chainId = 8;
      await demos.connect(url, { expectedChainId: 8 });
      const tx = await demos.transfer(OTHER, 5n);
      expect(await signedOver(demos, tx, `demos-tx:v1:8:${tx.hash}`)).toBe(true);
    }, () => domainInfo(chainId)());
  });

  it("refuses a pinned client when the node says the fork is inactive", async () => {
    await withNode(() => undefined, async (url) => {
      const demos = await wallet(url, { expectedChainId: 7 });
      await expect(demos.transfer(OTHER, 5n)).rejects.toThrow(/signatureDomain inactive/);
    }, domainInfo(7, false));
  });

  it.each([undefined, null, "7", -1, 1.5])("refuses an active fork with chainId %p", async (chainId) => {
    await withNode(() => undefined, async (url) => {
      const demos = await wallet(url);
      await expect(demos.transfer(OTHER, 5n)).rejects.toThrow(/not a non-negative integer/);
    }, domainInfo(chainId));
  });

  it("validates the pin at connect, accepts a bare signal and clears the pin on a reconnect without one", async () => {
    await withNode(() => undefined, async (url) => {
      for (const bad of [-1, 1.5, "7", Number.NaN]) {
        const demos = new Demos();
        await expect(demos.connect(url, { expectedChainId: bad as number })).rejects.toThrow(/expectedChainId/);
        expect(demos.connected).toBe(false);
      }
      const aborted = AbortSignal.abort();
      for (const options of [aborted, { signal: aborted, expectedChainId: 7 }]) {
        const demos = new Demos();
        await expect(demos.connect(url, options)).rejects.toMatchObject({ name: "AbortError" });
        expect(demos.connected).toBe(false);
      }
      const demos = await wallet(url, { expectedChainId: 8 });
      await expect(demos.transfer(OTHER, 5n)).rejects.toThrow(/expectedChainId 8/);
      await demos.connect(url, new AbortController().signal);
      await expect(demos.transfer(OTHER, 5n)).resolves.toBeDefined();
    }, domainInfo(7));
  });

  it("re-reads a pending fork after the cache window and keeps a fully active answer", async () => {
    let active = false;
    let reads = 0;
    const now = jest.spyOn(Date, "now");
    try {
      await withNode(() => undefined, async (url) => {
        const demos = await wallet(url);
        now.mockReturnValue(1_000_000);
        const before = await demos.transfer(OTHER, 5n);
        expect(await signedOver(demos, before, before.hash)).toBe(true);
        active = true;
        now.mockReturnValue(1_010_000);
        await demos.transfer(OTHER, 5n);
        expect(reads).toBe(1);
        now.mockReturnValue(1_031_000);
        const after = await demos.transfer(OTHER, 5n);
        expect(await signedOver(demos, after, `demos-tx:v1:7:${after.hash}`)).toBe(true);
        expect(reads).toBe(2);
        now.mockReturnValue(9_000_000);
        await demos.transfer(OTHER, 5n);
        expect(reads).toBe(2);
      }, () => {
        reads += 1;
        return domainInfo(7, active)();
      });
    } finally {
      now.mockRestore();
    }
  });
});

describe("demos-native network info refresh failure", () => {
  it("keeps signing with the last answer when a re-read fails", async () => {
    let reads = 0;
    const now = jest.spyOn(Date, "now");
    try {
      await withNode(
        (rpc) => rpc.message === "getNetworkInfo" && reads++ > 0 ? { status: 400, body: {} } : undefined,
        async (url) => {
          const demos = await wallet(url);
          now.mockReturnValue(1_000_000);
          await demos.transfer(OTHER, 5n);
          now.mockReturnValue(1_031_000);
          const tx = await demos.transfer(OTHER, 5n);
          expect(reads).toBe(2);
          expect(await signedOver(demos, tx, tx.hash)).toBe(true);
          now.mockReturnValue(1_032_000);
          await expect(demos.transfer(OTHER, 5n)).resolves.toBeDefined();
          expect(reads).toBe(2);
        },
        domainInfo(7, false),
      );
    } finally {
      now.mockRestore();
    }
  });
});

describe("demos-native key material", () => {
  it("keeps the private key out of JSON, inspect, spread and key walks", async () => {
    await withNode(() => undefined, async (url) => {
      const demos = await wallet(url);
      const { privateKey } = await demos.crypto.getIdentity("ed25519");
      const secretHex = privateKey.toString("hex");
      const seedHex = secretHex.slice(0, 64);
      const outputs = [
        JSON.stringify(demos),
        JSON.stringify(demos.crypto),
        JSON.stringify({ ...demos.crypto }),
        inspect(demos, { depth: 10 }),
        inspect(demos.crypto, { depth: 10, showHidden: true }),
        inspect({ wrapped: demos }, { depth: 10 }),
      ];
      for (const output of outputs) {
        expect(output).not.toContain(seedHex);
        expect(output).not.toMatch(/keyPair|privateKey/);
      }
      expect(Object.keys(demos.crypto)).not.toContain("keyPair");
      expect(JSON.parse(JSON.stringify(demos))).toEqual({
        algorithm: "ed25519",
        connected: true,
        walletConnected: true,
        address: demos.getAddress(),
      });
      // Signing still reaches the hidden key by name.
      expect(await demos.signMessage("hello")).toMatch(/^[0-9a-f]{128}$/);
    });
  });
});

describe("demos-native DAHR credential headers", () => {
  const dahr = (rpc: Rpc): Reply => {
    if (rpc.method !== "web2ProxyRequest") return undefined;
    const raw = (rpc.message as { web2Request: { raw: { action: string } } }).web2Request.raw;
    if (raw.action === "create") {
      return { body: { result: 200, response: { dahr: { sessionId: "session-1" } } } };
    }
    return { body: { result: 503, response: "stop here" } };
  };

  it.each([
    "Authorization", "authorization", "AUTHORIZATION", "Proxy-Authorization", "X-Api-Key",
    "api-key", "X-Auth-Token", "x-access-token", "X-Authorization", "X-Session-Token", "Cookie", "Set-Cookie",
  ])("refuses %s before anything is sent or signed", async (name) => {
    await withNode(dahr, async (url, seen) => {
      const demos = await wallet(url);
      const proxy = await demos.web2.createDahr();
      const before = seen.length;
      await expect(proxy.startProxy({
        url: "https://example.com/data",
        method: "GET",
        options: { headers: { Accept: "application/json", [name]: "secret-token" } },
      })).rejects.toThrow(/cannot be set via startProxy/);
      expect(seen.length).toBe(before);
    });
  });

  it("passes ordinary headers through to the proxy call", async () => {
    await withNode(dahr, async (url, seen) => {
      const demos = await wallet(url);
      const proxy = await demos.web2.createDahr();
      await expect(proxy.startProxy({
        url: "https://example.com/data",
        method: "GET",
        options: { headers: { Accept: "application/json" } },
      })).rejects.toThrow(/RPC result 503/);
      expect(seen.filter((rpc) => rpc.method === "web2ProxyRequest")).toHaveLength(2);
    });
  });
});

describe("demos-native explicit nonces", () => {
  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "3"])(
    "refuses nonce %p before any RPC",
    async (nonce) => {
      await withNode(() => undefined, async (url, seen) => {
        const demos = await wallet(url);
        await expect(
          demos.storagePrograms.sign(StorageProgram.writeStorage(STORAGE, { a: 1 }), { nonce: nonce as number }),
        ).rejects.toThrow(/Invalid nonce/);
        expect(seen).toHaveLength(0);
        const proxy = new (await import("../src/client.js")).Web2Proxy("session-1", demos);
        await expect(proxy.startProxy({
          url: "https://example.com/",
          method: "GET",
          options: { nonce: nonce as number },
        })).rejects.toThrow(/Invalid nonce/);
        expect(seen).toHaveLength(0);
      });
    },
  );

  it("uses a valid explicit nonce as given", async () => {
    await withNode(() => undefined, async (url) => {
      const demos = await wallet(url);
      const tx = await demos.storagePrograms.sign(StorageProgram.writeStorage(STORAGE, { a: 1 }), { nonce: 0 });
      expect(tx.content.nonce).toBe(0);
    });
  });
});

describe("demos-native transport", () => {
  it("does not follow a redirected broadcast and does not resend it", async () => {
    let elsewhere = 0;
    const other = createServer((_request, response) => {
      elsewhere += 1;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ result: 200, response: "forged", require_reply: false, extra: null }));
    });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const target = `http://127.0.0.1:${(other.address() as AddressInfo).port}/`;
    try {
      await withNode(
        (rpc) => rpc.extra === "broadcastTx" ? { status: 307, headers: { Location: target }, body: {} } : undefined,
        async (url, seen) => {
          const demos = await wallet(url);
          const validity = { result: 200, response: { data: { valid: true, transaction: {} } }, require_reply: false, extra: null };
          await expect(demos.broadcast(validity as never)).resolves.toMatchObject({ result: 500 });
          expect(seen.filter((rpc) => rpc.extra === "broadcastTx")).toHaveLength(1);
          expect(elsewhere).toBe(0);
        },
      );
    } finally {
      other.closeAllConnections();
      await new Promise<void>((resolve) => other.close(() => resolve()));
    }
  });

  it("refuses a redirected connect probe", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(302, { Location: "http://127.0.0.1:1/" });
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const demos = new Demos();
      await expect(demos.connect(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`)).rejects.toThrow();
      expect(demos.connected).toBe(false);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("sends a state-changing call once on 503 but retries a read-only node call", async () => {
    let reads = 0;
    await withNode((rpc) => {
      if (rpc.method === "execute") return { status: 503, body: {} };
      if (rpc.message === "getAddressNonce" && ++reads === 1) return { status: 503, body: {} };
      return undefined;
    }, async (url, seen) => {
      const demos = await wallet(url);
      const validity = { result: 200, response: { data: { valid: true, transaction: {} } }, require_reply: false, extra: null };
      await expect(demos.broadcast(validity as never)).resolves.toMatchObject({ result: 500 });
      expect(seen.filter((rpc) => rpc.method === "execute")).toHaveLength(1);
      await expect(demos.getAddressNonce(demos.getAddress())).resolves.toBe(3);
      expect(reads).toBe(2);
    });
  });

  it("sends a node call that is not a known read once on 503", async () => {
    await withNode((rpc) => (rpc.message === "requestTLSNproxy" ? { status: 503, body: {} } : undefined), async (url, seen) => {
      const demos = await wallet(url);
      await demos.nodeCall("requestTLSNproxy", { targetUrl: "https://example.org" });
      expect(seen.filter((rpc) => rpc.message === "requestTLSNproxy")).toHaveLength(1);
    });
  });
});

describe("demos-native storage program queries", () => {
  it("tells a confirmed miss from a refused or failed query", async () => {
    await withNode((rpc) => {
      const data = rpc.data as { storageAddress?: string; query?: string };
      if (rpc.message === "getStorageProgram") {
        if (data.storageAddress === "denied") return { body: { result: 403, response: { error: "no" } } };
        if (data.storageAddress === "gone") return { status: 404, body: {} };
        return { body: { result: 200, response: null } };
      }
      if (rpc.message === "searchStoragePrograms") {
        if (data.query === "broken") return { body: { result: 500, response: { error: "db" } } };
        return { body: { result: 200, response: null } };
      }
      return undefined;
    }, async (url) => {
      await expect(StorageProgram.getByAddress(url, STORAGE)).resolves.toBeNull();
      await expect(StorageProgram.getByAddress(url, "gone")).resolves.toBeNull();
      const denied = StorageProgram.getByAddress(url, "denied");
      await expect(denied).rejects.toBeInstanceOf(StorageProgramQueryError);
      await expect(denied).rejects.toMatchObject({ result: 403 });
      await expect(StorageProgram.searchByName(url, "demo")).resolves.toEqual([]);
      await expect(StorageProgram.searchByName(url, "broken")).rejects.toMatchObject({ result: 500 });
    });
  });
});

describe("demos-native reflexive transactions", () => {
  it.each(["identity", "web2Request", "crosschainOperation", "nativeBridge"])(
    "refuses a %s transaction addressed to someone else",
    async (type) => {
      await withNode(() => undefined, async (url) => {
        const demos = await wallet(url);
        const tx = (to: string): Transaction => ({
          content: {
            type, from: "", to, amount: 0, data: [type, {}], nonce: 4, timestamp: 0,
            transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null },
            reference_block: 0,
          },
          signature: null, hash: "", status: "", blockNumber: null,
        });
        await expect(demos.sign(tx(OTHER))).rejects.toThrow(/addressed to its sender/);
        await expect(demos.sign(tx(demos.getAddress().toUpperCase().replace("0X", "0x")))).resolves.toBeDefined();
      });
    },
  );
});
