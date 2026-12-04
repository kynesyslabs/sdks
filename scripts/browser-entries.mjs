/**
 * The package entries that get a browser bundle (scripts/build-browser.mjs),
 * with the Node build file each is bundled from. Entries left out run only
 * under Node: the local XM SDK, the d402 server, the TLSNotary service and
 * its webpack helper, and the Rubic bridge, whose SDK loads AWS credential
 * providers that read the filesystem.
 */
export const BROWSER_ENTRIES = [
    { subpath: ".", source: "build/index.js" },
    { subpath: "./types", source: "build/types/index.js" },
    { subpath: "./websdk", source: "build/websdk/index.js" },
    { subpath: "./demoswork", source: "build/demoswork/index.js" },
    { subpath: "./xmcore", source: "build/multichain/core/index.js" },
    { subpath: "./xmcore/evm", source: "build/multichain/core/evm.js" },
    { subpath: "./xmcore/ibc", source: "build/multichain/core/ibc.js" },
    { subpath: "./xmcore/multiversx", source: "build/multichain/core/multiversx.js" },
    { subpath: "./xmcore/solana", source: "build/multichain/core/solana.js" },
    { subpath: "./xmcore/ton", source: "build/multichain/core/ton.js" },
    { subpath: "./xmcore/xrpl", source: "build/multichain/core/xrp.js" },
    { subpath: "./xmcore/btc", source: "build/multichain/core/btc.js" },
    { subpath: "./xmcore/aptos", source: "build/multichain/core/aptos.js" },
    { subpath: "./xmcore/near", source: "build/multichain/core/near.js" },
    { subpath: "./xmcore/tron", source: "build/multichain/core/tron.js" },
    { subpath: "./xm-websdk", source: "build/multichain/websdk/index.js" },
    { subpath: "./wallet", source: "build/wallet/index.js" },
    { subpath: "./abstraction", source: "build/abstraction/index.js" },
    { subpath: "./instant-messaging", source: "build/instant_messaging/index.js" },
    { subpath: "./l2ps", source: "build/l2ps/index.js" },
    { subpath: "./utils", source: "build/utils/index.js" },
    { subpath: "./encryption", source: "build/encryption/index.js" },
    { subpath: "./bridge", source: "build/bridge/index.js" },
    { subpath: "./storage", source: "build/storage/index.js" },
    { subpath: "./d402", source: "build/d402/index.js" },
    { subpath: "./d402/client", source: "build/d402/client/index.js" },
    { subpath: "./keyserver", source: "build/keyserver/index.js" },
    { subpath: "./tlsnotary", source: "build/tlsnotary/index.js" },
    { subpath: "./tlsnotary/auto-init", source: "build/tlsnotary/auto-init.js" },
    { subpath: "./identity", source: "build/identity/index.js" },
    { subpath: "./identity/cci", source: "build/identity/cci/index.js" },
    { subpath: "./identity/vlei", source: "build/identity/vlei/index.js" },
]

/** The bundle file of an entry, flat in build/browser so every module resolves "./wasm/" and the worker next to it. */
export function browserFile(subpath) {
    return subpath === "." ? "index.js" : `${subpath.slice(2).replaceAll("/", "-")}.js`
}
