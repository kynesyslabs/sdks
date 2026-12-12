import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { once } from "node:events";
import { WebSocketServer } from "ws";

import { Demos } from "../src/client.js";
import { L2PSMessagingPeer } from "../src/messaging.js";

const MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const ADDRESS =
  "0x263af3be8487729727d99b35dcfdc61bf920a9164249ad117b292e6d3c7194f8";
const HASH = "ab".repeat(32);
const CHAIN_ID = 4242;
const SUBNET = "subnet_a";
const nodeKeys = generateKeyPairSync("ed25519");
const NODE_KEY =
  "0x" + Buffer.from(nodeKeys.publicKey.export({ format: "jwk" }).x as string, "base64url").toString("hex");
const SESSION = "5e".repeat(32);
const PEER_KEY = "22".repeat(32);

async function connectedDemos(): Promise<Demos> {
  const demos = new Demos();
  await demos.connectWallet(MNEMONIC);
  return demos;
}

describe("demos-native signMessage protocol preimage guard", () => {
  it("refuses bare hashes, transaction preimages and settlement authorizations unless raw: true", async () => {
    const demos = await connectedDemos();
    const preimages = [
      HASH,
      HASH.toUpperCase(),
      `demos-tx:v1:${CHAIN_ID}:${HASH}`,
      `demos-l2ps:v1:${CHAIN_ID}:${SUBNET}:${HASH}`,
      `demos-tx:v1:malformed`,
      `demos-l2ps:v1:malformed`,
      `l2ps-settlement:v1:${CHAIN_ID}:${SUBNET}:${HASH}`,
      `demos-web2:v1:github:someone:${ADDRESS}`,
      `dacs-domain:v1:example.com:${ADDRESS}`,
      `dacs-agreement:v1:${HASH}`,
      `dacs-binding:v1:${HASH}`,
      `dacs-channelmsg:v1:${HASH}`,
      `dacs-verifyresult:v1:${HASH}`,
      `dacs-vlei-attestation:v1:${HASH}`,
      "dw2p",
    ];
    for (const message of preimages) {
      await expect(demos.signMessage(message)).rejects.toThrow(
        /Refusing to sign/,
      );
      assert.match(
        await demos.signMessage(message, { raw: true }),
        /^[0-9a-f]{128}$/,
      );
    }
  });

  it("still signs a message that only contains the web2 proof word", async () => {
    const demos = await connectedDemos();
    assert.match(await demos.signMessage("dw2p proof"), /^[0-9a-f]{128}$/);
  });

  it("still signs ordinary messages byte-for-byte", async () => {
    const demos = await connectedDemos();
    assert.equal(
      await demos.signMessage("register:test:1"),
      "bcca9aaadc7124e565ea76566699198fb8120d559c5e00c58d4b3ad548f94a9052ef689240d010b1b9d5c579cfe6dadffc96f7aaff8cbbe59ab7bc3858a1c80a",
    );
  });

  it("still signs L2PS messaging register and history proofs through L2PSMessagingPeer", async () => {
    const demos = await connectedDemos();
    const signedMessages: string[] = [];
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");

    server.on("connection", (socket, request) => {
      const nonce = new URL(request.url ?? "/", "ws://node").searchParams.get("hello");
      const helloProof = Buffer.from(`l2ps-im:v2:hello:${NODE_KEY}:${SESSION}:${nonce}`);
      socket.send(JSON.stringify({
        type: "hello",
        payload: {
          nodeKey: NODE_KEY,
          session: SESSION,
          proofDomain: "l2ps-im:v2",
          signature: { type: "ed25519", data: cryptoSign(null, helloProof, nodeKeys.privateKey).toString("hex") },
        },
        timestamp: Date.now(),
      }));
      socket.on("message", (raw) => {
        const request = JSON.parse(raw.toString("utf8"));
        if (request.type === "register") {
          socket.send(JSON.stringify({
            type: "registered",
            requestId: request.requestId,
            timestamp: Date.now(),
            payload: {
              success: true,
              publicKey: ADDRESS.slice(2),
              l2psUid: SUBNET,
              onlinePeers: [],
            },
          }));
        } else if (request.type === "history") {
          socket.send(JSON.stringify({
            type: "history_response",
            requestId: request.requestId,
            timestamp: Date.now(),
            payload: { messages: [], hasMore: false },
          }));
        }
      });
    });

    const peer = new L2PSMessagingPeer({
      serverUrl: `ws://127.0.0.1:${(server.address() as { port: number }).port}`,
      publicKey: ADDRESS.slice(2),
      l2psUid: SUBNET,
      signFn: async (message) => {
        signedMessages.push(message);
        return await demos.signMessage(message);
      },
      maxReconnectAttempts: 0,
    });

    try {
      await peer.connect();
      await peer.history(PEER_KEY);
    } finally {
      peer.disconnect();
      for (const socket of server.clients) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    }

    assert.equal(signedMessages.length, 2);
    assert.match(signedMessages[0], /^l2ps-im:v2:register:/);
    assert.match(signedMessages[1], /^l2ps-im:v2:history:/);

    // Verify the proofs really are this wallet's Ed25519 signatures over the
    // exact l2ps-im:v2 strings, with no personal-message prefix added.
    const identity = await demos.crypto.getIdentity("ed25519");
    const keyObject = createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        Buffer.from(identity.publicKey.toString("hex"), "hex"),
      ]),
      format: "der",
      type: "spki",
    });
    for (const message of signedMessages) {
      const signature = Buffer.from(await demos.signMessage(message), "hex");
      assert.equal(
        cryptoVerify(
          null,
          Buffer.from(message, "utf8"),
          keyObject,
          signature,
        ),
        true,
      );
    }
  });
});
