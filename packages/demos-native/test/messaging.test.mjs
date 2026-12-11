import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import test from "node:test";

import { WebSocketServer } from "ws";

import { L2PSMessagingPeer } from "../dist/messaging.js";

const BUYER = "11".repeat(32);
const SELLER = "22".repeat(32);
const SIGNATURE = "33".repeat(64);
const L2PS_UID = "rfq-test-subnet";
const CIPHERTEXT = Buffer.alloc(16, 4).toString("base64");
const NONCE = Buffer.alloc(12, 5).toString("base64");
const nodeKeys = generateKeyPairSync("ed25519");
const NODE_KEY = "0x" + Buffer.from(nodeKeys.publicKey.export({ format: "jwk" }).x, "base64url").toString("hex");
const SESSION = "5e".repeat(32);

/** The hello a node sends: signed over the client's nonce from the URL, unless `sign` changes it. */
function helloFrame(request, signHello = (nonce) => nonce) {
  const nonce = new URL(request.url, "ws://node").searchParams.get("hello");
  const signedNonce = signHello(nonce);
  const payload = { nodeKey: NODE_KEY, session: SESSION, proofDomain: "l2ps-im:v2" };
  if (signedNonce !== null) {
    const message = Buffer.from(`l2ps-im:v2:hello:${NODE_KEY}:${SESSION}:${signedNonce}`);
    payload.signature = { type: "ed25519", data: sign(null, message, nodeKeys.privateKey).toString("hex") };
  }
  return JSON.stringify({ type: "hello", payload, timestamp: Date.now() });
}

function response(socket, request, type, payload) {
  socket.send(JSON.stringify({
    type,
    payload,
    timestamp: Date.now(),
    requestId: request.requestId,
  }));
}

async function createMessagingServer(signHello, afterHello = () => {}) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const connections = new Map();
  const identities = new WeakMap();
  const messages = [];
  let sendCount = 0;

  server.on("connection", (socket, request) => {
    socket.send(helloFrame(request, signHello));
    afterHello(socket, request);
    socket.on("message", (raw) => {
      const request = JSON.parse(raw.toString("utf8"));
      if (request.type === "register") {
        const key = request.payload.publicKey;
        identities.set(socket, key);
        connections.set(key, socket);
        response(socket, request, "registered", {
          success: true,
          publicKey: key,
          l2psUid: request.payload.l2psUid,
          onlinePeers: [...connections.keys()].filter((candidate) => candidate !== key),
        });
        return;
      }

      const from = identities.get(socket);
      if (request.type === "send") {
        sendCount += 1;
        const stored = {
          id: `message-${sendCount}`,
          from,
          to: request.payload.to,
          messageHash: request.payload.messageHash,
          encrypted: request.payload.encrypted,
          l2psUid: L2PS_UID,
          l2psTxHash: null,
          timestamp: Date.now(),
          status: "delivered",
        };
        messages.push(stored);
        const recipient = connections.get(request.payload.to);
        if (recipient) {
          recipient.send(JSON.stringify({
            type: "message",
            payload: {
              from,
              encrypted: stored.encrypted,
              messageHash: stored.messageHash,
            },
            timestamp: Date.now(),
          }));
          response(socket, request, "message_sent", {
            messageHash: stored.messageHash,
            l2psStatus: "submitted",
          });
        } else {
          stored.status = "queued";
          response(socket, request, "message_queued", {
            messageHash: stored.messageHash,
            status: "queued",
          });
        }
        return;
      }

      if (request.type === "history") {
        const peer = request.payload.peerKey;
        const page = messages.filter((message) =>
          (message.from === from && message.to === peer) ||
          (message.from === peer && message.to === from));
        response(socket, request, "history_response", {
          messages: page,
          hasMore: false,
        });
        return;
      }

      if (request.type === "discover") {
        response(socket, request, "discover_response", {
          peers: [...connections.keys()].filter((candidate) => candidate !== from),
        });
        return;
      }

      if (request.type === "request_public_key") {
        response(socket, request, "public_key_response", {
          targetId: request.payload.targetId,
          publicKey: connections.has(request.payload.targetId)
            ? request.payload.targetId
            : null,
        });
      }
    });
    socket.on("close", () => {
      const key = identities.get(socket);
      if (key && connections.get(key) === socket) connections.delete(key);
    });
  });

  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    url: `ws://127.0.0.1:${address.port}`,
    sendCount: () => sendCount,
    addStoredMessage(message) {
      messages.push(message);
    },
    sendFrame(publicKey, type, payload) {
      const socket = connections.get(publicKey);
      assert.ok(socket, `connection for ${publicKey} must exist`);
      socket.send(JSON.stringify({ type, payload, timestamp: Date.now() }));
    },
    async close() {
      for (const socket of connections.values()) socket.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function peer(serverUrl, publicKey, options = {}) {
  return new L2PSMessagingPeer({
    serverUrl,
    publicKey,
    l2psUid: L2PS_UID,
    signFn: () => SIGNATURE,
    requestTimeoutMs: 1_000,
    connectTimeoutMs: 1_000,
    maxReconnectAttempts: 0,
    ...options,
  });
}

test("proofs name the node, its session and the subnet from the hello", async (t) => {
  const server = await createMessagingServer();
  const signed = [];
  const buyer = peer(server.url, BUYER, {
    signFn: (message) => {
      signed.push(message);
      return SIGNATURE;
    },
  });
  t.after(async () => {
    buyer.disconnect();
    await server.close();
  });
  await buyer.connect();
  await buyer.history(SELLER);
  assert.equal(signed.length, 2);
  assert.match(
    signed[0],
    new RegExp(`^l2ps-im:v2:register:${NODE_KEY}:${SESSION}:${L2PS_UID}:${BUYER}:\\d+$`),
  );
  assert.match(
    signed[1],
    new RegExp(`^l2ps-im:v2:history:${NODE_KEY}:${SESSION}:${L2PS_UID}:${SELLER}:\\d+$`),
  );
});

test("registration is refused on a node that is not the configured one", async (t) => {
  const server = await createMessagingServer();
  const signed = [];
  const buyer = peer(server.url, BUYER, {
    nodeKey: "dd".repeat(32),
    signFn: (message) => {
      signed.push(message);
      return SIGNATURE;
    },
  });
  t.after(async () => {
    buyer.disconnect();
    await server.close();
  });
  await assert.rejects(buyer.connect(), /is not the configured node key/);
  assert.deepEqual(signed, []);
  assert.equal(buyer.isConnected, false);
  const pinned = peer(server.url, SELLER, { nodeKey: NODE_KEY.slice(2).toUpperCase() });
  t.after(() => pinned.disconnect());
  await pinned.connect();
});

for (const [label, signHello] of [
  ["unsigned", () => null],
  ["signed over another nonce", () => "0".repeat(32)],
]) {
  test(`registration is refused on a hello ${label}`, async (t) => {
    const server = await createMessagingServer(signHello);
    const signed = [];
    const buyer = peer(server.url, BUYER, {
      signFn: (message) => {
        signed.push(message);
        return SIGNATURE;
      },
    });
    t.after(async () => {
      buyer.disconnect();
      await server.close();
    });
    await assert.rejects(buyer.connect(), /not signed by the node key it names/);
    assert.deepEqual(signed, []);
    assert.equal(buyer.isConnected, false);
  });
}

test("a later hello on the same socket does not change what proofs name", async (t) => {
  const otherKeys = generateKeyPairSync("ed25519");
  const otherKey = Buffer.from(otherKeys.publicKey.export({ format: "jwk" }).x, "base64url").toString("hex");
  const otherSession = "6f".repeat(32);
  const server = await createMessagingServer(undefined, (socket, request) => {
    const nonce = new URL(request.url, "ws://node").searchParams.get("hello");
    const message = Buffer.from(`l2ps-im:v2:hello:${otherKey}:${otherSession}:${nonce}`);
    socket.send(JSON.stringify({
      type: "hello",
      payload: {
        nodeKey: otherKey,
        session: otherSession,
        proofDomain: "l2ps-im:v2",
        signature: { type: "ed25519", data: sign(null, message, otherKeys.privateKey).toString("hex") },
      },
      timestamp: Date.now(),
    }));
  });
  const signed = [];
  const buyer = peer(server.url, BUYER, {
    signFn: (message) => {
      signed.push(message);
      return SIGNATURE;
    },
  });
  t.after(async () => {
    buyer.disconnect();
    await server.close();
  });
  await buyer.connect();
  await buyer.history(SELLER);
  assert.equal(signed.length, 2);
  for (const message of signed) assert.ok(message.includes(`:${NODE_KEY}:${SESSION}:`), message);
});

test("a node that sends no hello is closed and not retried by connect", async (t) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const sockets = [];
  server.on("connection", (socket) => sockets.push(socket));
  const url = `ws://127.0.0.1:${server.address().port}`;
  const buyer = peer(url, BUYER, { connectTimeoutMs: 200, maxReconnectAttempts: 3, baseReconnectDelayMs: 10 });
  t.after(async () => {
    buyer.disconnect();
    await new Promise((resolve) => server.close(resolve));
  });

  await assert.rejects(buyer.connect(), /sent no hello/);
  assert.equal(buyer.isConnected, false);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].readyState, sockets[0].CLOSED);
});

test("two peers send, receive and reconcile history after restart", async (t) => {
  const server = await createMessagingServer();
  const buyer = peer(server.url, BUYER);
  const seller = peer(server.url, SELLER);
  t.after(async () => {
    buyer.disconnect();
    seller.disconnect();
    await server.close();
  });

  await buyer.connect();
  await seller.connect();
  assert.deepEqual(await buyer.discover(), [SELLER]);

  const messageHash = "44".repeat(32);
  const inbound = new Promise((resolve) => seller.onMessage(resolve));
  const result = await buyer.send(
    SELLER,
    { ciphertext: CIPHERTEXT, nonce: NONCE },
    messageHash,
  );
  assert.deepEqual(result, { messageHash, l2psStatus: "submitted" });
  assert.deepEqual(await inbound, {
    from: BUYER,
    encrypted: { ciphertext: CIPHERTEXT, nonce: NONCE },
    messageHash,
  });
  assert.equal(server.sendCount(), 1);

  buyer.disconnect();
  const recoveredBuyer = peer(server.url, BUYER);
  t.after(() => recoveredBuyer.disconnect());
  await recoveredBuyer.connect();
  const history = await recoveredBuyer.history(SELLER, { limit: 100 });
  assert.equal(history.hasMore, false);
  assert.equal(history.messages.length, 1);
  assert.equal(history.messages[0].messageHash, messageHash);
  assert.equal(server.sendCount(), 1, "history reconciliation must not resend");
});

test("configuration and effect identifiers fail closed", async () => {
  assert.throws(
    () => peer("https://example.com", BUYER),
    /serverUrl must use ws: or wss:/,
  );
  assert.throws(
    () => peer("ws://example.com", BUYER),
    /remote L2PS servers must use authenticated wss:/,
  );
  const server = await createMessagingServer();
  const buyer = peer(server.url, BUYER);
  try {
    await buyer.connect();
    await assert.rejects(
      buyer.send(SELLER, { ciphertext: "x", nonce: "y" }, "not-a-hash"),
      /messageHash must be 32-byte lowercase hex/,
    );
    await assert.rejects(
      buyer.send(SELLER, { ciphertext: CIPHERTEXT, nonce: "bm9uY2U=" }, "44".repeat(32)),
      /encrypted payload must use canonical AES-GCM wire encoding/,
    );
    assert.equal(server.sendCount(), 0);
  } finally {
    buyer.disconnect();
    await server.close();
  }
});

test("malformed incoming payloads reach onError, not application handlers", async (t) => {
  const server = await createMessagingServer();
  const buyer = peer(server.url, BUYER);
  t.after(async () => {
    buyer.disconnect();
    await server.close();
  });
  await buyer.connect();

  let delivered = false;
  buyer.onMessage(() => { delivered = true; });
  const rejected = new Promise((resolve) => buyer.onError(resolve));
  server.sendFrame(BUYER, "message", {
    from: BUYER,
    encrypted: { ciphertext: "not@base64", nonce: NONCE },
    messageHash: "44".repeat(32),
  });

  assert.deepEqual(await rejected, {
    code: "INVALID_MESSAGE",
    message: "Invalid L2PS message payload",
  });
  assert.equal(delivered, false);
});

test("malformed history records never reach reconciliation callers", async (t) => {
  const server = await createMessagingServer();
  const buyer = peer(server.url, BUYER);
  t.after(async () => {
    buyer.disconnect();
    await server.close();
  });
  server.addStoredMessage({
    id: "malformed-history-record",
    from: SELLER,
    to: BUYER,
    messageHash: "44".repeat(32),
    encrypted: { ciphertext: "ciphertext", nonce: "nonce" },
    l2psUid: L2PS_UID,
    l2psTxHash: null,
    timestamp: "not-an-integer",
    status: "delivered",
  });
  await buyer.connect();
  await assert.rejects(
    buyer.history(SELLER),
    /Invalid history entry from L2PS messaging server/,
  );
});
