# Demos SDK

[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/kynesyslabs/sdks)



![npm version](https://img.shields.io/npm/v/@kynesyslabs/demosdk)
![License](https://img.shields.io/badge/license-MIT-blue.svg)

A JavaScript/TypeScript SDK providing a unified interface for interacting with the Demos network and cross-chain operations.

Services that need only native DEM, Storage Programs, identity reads and DAHR
should use the separately packaged `@demosnetwork/demos-native` client under
[`packages/demos-native`](https://github.com/kynesyslabs/sdks/tree/main/packages/demos-native). Its independent manifest
does not install the multichain, PQC, bridge or TLSNotary dependency graph.

***IMPORTANT*** This SDK is built with bun and performs the best with bun

## Requirements

- Node.js 18.0 or higher
- TypeScript 5.0 or higher (for TypeScript projects)

## Installation

```sh
bun install @kynesyslabs/demosdk
```

or

```sh
npm install @kynesyslabs/demosdk
```

or

```sh
yarn add @kynesyslabs/demosdk
```

## Features

### Core Modules

- **WebSDK**: Browser-compatible SDK for web applications
- **Cross-chain Core**: Unified interface for multiple blockchain networks
- **DemosWork**: Workflow execution engine
- **Wallet**: Wallet management and cryptographic operations
- **Bridge**: Cross-chain asset bridging via Rubic protocol
- **Abstraction**: Chain-agnostic transaction and balance queries
- **Encryption**: Post-quantum cryptography and zero-knowledge proofs

### Supported Blockchains

- EVM-compatible: Ethereum, BSC, Polygon, Arbitrum, Optimism
- Non-EVM: Solana, Bitcoin, TON, Near, MultiversX, Cosmos IBC, XRP

## Usage

### Basic Import

```typescript
import { Demos, prepareXMPayload } from "@kynesyslabs/demosdk/websdk"
import { DemosWork } from "@kynesyslabs/demosdk/demoswork"
```

### Module Exports

The SDK provides multiple entry points:

- `@kynesyslabs/demosdk` - Main entry point
- `@kynesyslabs/demosdk/websdk` - Web SDK components
- `@kynesyslabs/demosdk/xm-websdk` - Cross-chain web SDK
- `@kynesyslabs/demosdk/xm-localsdk` - Cross-chain local SDK
- `@kynesyslabs/demosdk/xmcore` - Cross-chain core functionality
- `@kynesyslabs/demosdk/demoswork` - Workflow engine
- `@kynesyslabs/demosdk/wallet` - Wallet utilities
- `@kynesyslabs/demosdk/abstraction` - Chain abstraction layer
- `@kynesyslabs/demosdk/bridge` - Bridging functionality
- `@kynesyslabs/demosdk/encryption` - Cryptographic utilities
- `@kynesyslabs/demosdk/utils` - Common utilities
- `@kynesyslabs/demosdk/types` - TypeScript type definitions
- `@kynesyslabs/demosdk/l2ps` - Layer 2 payment solutions
- `@kynesyslabs/demosdk/d402` - HTTP 402 payments
- `@kynesyslabs/demosdk/keyserver` - Key server OAuth verification
- `@kynesyslabs/demosdk/tlsnotary` - TLSNotary attestations
- `@kynesyslabs/demosdk/identity` - Identity modules
- `@kynesyslabs/demosdk/storage` - Storage programs
- `@kynesyslabs/demosdk/instant-messaging` - Instant messaging

## Quick Start

### Initialize and Connect Wallet

```typescript
import { Demos } from "@kynesyslabs/demosdk/websdk"

// 1. Initialize Demos SDK (no parameters)
const demos = new Demos()

// 2. Connect to the network
const rpc = "https://demosnode.discus.sh"
await demos.connect(rpc)

// 3. Generate a new mnemonic or use existing one
const mnemonic = demos.newMnemonic() // Generates 12-word mnemonic
// const mnemonic = "your existing mnemonic phrase..." // Or use existing

// 4. Connect your wallet
await demos.connectWallet(mnemonic)

// 5. Get your wallet address
const address = demos.getAddress()
console.log("Wallet address:", address)
```

For new mnemonic wallets, use `connectWallet(mnemonic)` with the phrase string.
Converting the phrase to BIP39 seed bytes or a `DemosWebAuth` keypair derives a
different address. Existing wallets must keep their original derivation and input
type. See [mnemonic restoration and compatibility vectors](https://github.com/kynesyslabs/sdks/blob/main/documentation/websdk.md#connecting-a-wallet).

### Native Transaction Example

```typescript
// Send native DEM tokens
import { denomination } from "@kynesyslabs/demosdk"

const tx = await demos.transfer(
  "0x6690580a02d2da2fefa86e414e92a1146ad5357fd71d594cc561776576857ac5",
  denomination.demToOs(100) // 100 DEM -> OS bigint via the SDK helper (preferred since 3.0.0-rc.1; OS_PER_DEM = 10^9). A bare `number` is still accepted as legacy DEM.
)

// Confirm and broadcast transaction
const validityData = await demos.confirm(tx)
const result = await demos.broadcast(validityData)
```

### L2PS Settled Transfer

On a network with L2PS settlement (interface v1), every L2PS transfer carries
a Poseidon commitment to `(from, to, amount, fee, nonce, salt)` and the
sender's ed25519 signature over
`l2ps-settlement:v2:<chainId>:<l2psUid>:<commitment>`. Validators outside the
subnet check the signature and a batch proof against the commitment; only
subnet members see the receiver and the amount.

```typescript
import { Demos } from "@kynesyslabs/demosdk/websdk"
import { L2PS, buildSettledL2PSTransfer } from "@kynesyslabs/demosdk/l2ps"

const l2ps = await L2PS.create(subnetKey, subnetIv)
l2ps.setConfig({ uid: "my_subnet", config: { created_at_block: 0, known_rpcs: [rpc] } })

// Inner native send: amount in OS; fee, nonce and chain id come from the node
// unless given. data[1].settlement = { fee, salt, commitment, signature }.
const inner = await buildSettledL2PSTransfer(demos, {
  to: "0x6690580a02d2da2fefa86e414e92a1146ad5357fd71d594cc561776576857ac5",
  amount: 5_000_000_000n,
  l2psUid: "my_subnet",
})

const encrypted = await l2ps.encryptTx(inner)

// The public envelope: a fresh l2psEncryptedTx signed by the sender, carrying
// the ciphertext. Its `to` is the sender, so the receiver stays private.
const outer = await demos.tx.prepare()
outer.content.type = "l2psEncryptedTx"
outer.content.to = encrypted.content.to
outer.content.amount = 0
outer.content.data = encrypted.content.data
outer.content.nonce = inner.content.nonce
outer.content.timestamp = Date.now()
const signed = await demos.sign(outer)

const validity = await demos.confirm(signed)
await demos.broadcast(validity)
```

- `fee` defaults to the fee the SDK stamps on a native send for the connected
  node (`network_fee + rpc_fee + additional_fee`); the sender pays
  `amount + fee`. A given fee below that is refused, as settlement would.
- For a settled transfer, `nonce` defaults to the sender's next nonce in
  `l2psUid`. With auto-nonce enabled, the SDK reserves nonces separately for
  each subnet. L1 transactions use an independent sequence.
- `settle: false` builds the old transfer, without a commitment, for networks
  that have not activated settlement. This mode uses the sender's L1 nonce.
- `innerSignatureDomain` picks what the inner transaction's own signature
  covers, in either mode. `"l1"` (the default) is the L1 transaction preimage
  `demos.sign` uses. `"l2ps"` signs the inner transaction under its own
  domain, `demos-l2ps:v1:<chainId>:<l2psUid>:<hash>`
  (`l2psTxSignaturePreimage`), and that signature is valid for this subnet
  only. Use `"l2ps"` only
  against nodes that accept the L2PS signature domain (past the
  `signatureDomain` fork); other nodes refuse such a transfer.
- `l2ps.decryptTx(encrypted, { chainId })` opens inner transactions signed
  under either domain.
- The pure helpers `l2psSettlementCommitment`, `l2psSettlementMessage`,
  `l2psAccountLimbs` and `l2psSettlementSalt` mirror the node's encoding byte
  for byte.

### Cross-chain Transaction Example

```typescript
import { 
  prepareXMPayload, 
  prepareXMScript 
} from "@kynesyslabs/demosdk/websdk"
import { EVM } from "@kynesyslabs/demosdk/xm-websdk"

// 1. Create cross-chain payload (e.g., Ethereum Sepolia)
const evm = await EVM.create("https://rpc.ankr.com/eth_sepolia")
await evm.connectWallet("your_ethereum_private_key")

const evmTx = await evm.preparePay(
  "0xRecipientAddress",
  "0.001" // 0.001 ETH
)

// 2. Create XMScript
const xmscript = prepareXMScript({
  chain: "eth",
  subchain: "sepolia", 
  signedPayloads: [evmTx],
  type: "pay"
})

// 3. Convert to Demos transaction
const tx = await prepareXMPayload(xmscript, demos)

// 4. Confirm and broadcast
const validityData = await demos.confirm(tx)
const result = await demos.broadcast(validityData)
```

## Development

### Building from Source

```sh
# Install dependencies first
bun install  # or npm install, or yarn install

# Then build
bun run build  # or npm run build, or yarn build
```

### Local Development

To use the SDK from a local source:

```sh
# Build the SDK
bun run build  # or yarn build, or npm run build

# In your project
bun add file:../path/to/sdks  # or yarn/npm add file:../path/to/sdks
```

### Testing

Run specific test suites (works with both bun and yarn):

```sh
bun test:multichain    # Cross-chain SDK payload generation
bun test:tx           # Cross-chain transaction tests
bun test:demoswork    # DemosWork operations
bun test:native       # Native payment transactions
bun test:identities   # Identity management
bun test:web2         # Web2 proxy functionality
bun run test:rubic-service  # Bridge service tests
bun test:btc          # Bitcoin-specific tests
bun test:evm          # EVM chain tests
bun test:pqc          # Post-quantum cryptography

# Or with yarn/npm:
yarn test:multichain
npm run test:multichain
```

### Automatic Build Validation

The repository includes a pre-commit hook that automatically validates the build before allowing commits. This hook is installed automatically when you run `bun install` (or npm/yarn install).

#### Features
- Automatically runs `build` command before each commit
- Works with bun, npm, or yarn (auto-detects available package manager)
- Prevents commits if the build fails
- Installs automatically on `bun/npm/yarn install`

#### Bypassing the Check
For debugging or temporary commits, you can skip the build check:
1. Start your commit message with 'DEBUG' or 'TEMP'
2. Use `git commit --no-verify`
3. Use `GIT_SKIP_BUILD=true git commit`

## Publishing

The SDK is automatically published to NPM when:

1. The version in `package.json` is incremented
2. Changes are committed on `main` with a message starting with "release"
3. The commit is pushed to `main` on GitHub

Release commits pushed to any other branch start no workflow and publish nothing.

Example:
```sh
git checkout main
git commit -m "release v4.0.25"
git push origin main
```

For simplicity, a `publish` script is included (and `publish-cli.sh` for non-interactive use). Both refuse to run off `main`. By default it will ask to forward the version, but you can re-publish the same version number with `./publish -r`.

Releases publish one at a time, in push order. Both scripts also refuse to release while a previous publish is running or queued (they check with the GitHub CLI, `gh`), since a release pushed then could replace the queued one before it publishes.

## Documentation

- **API Reference**: [https://kynesyslabs.github.io/demosdk-api-ref/](https://kynesyslabs.github.io/demosdk-api-ref/)
- **Developer Guides**: [https://docs.kynesys.xyz/](https://docs.kynesys.xyz/)

## Contributing

We welcome contributions to the Demos SDK. Please ensure:

1. All tests pass before submitting a PR
2. Code follows the existing style and conventions
3. New features include appropriate test coverage
4. Documentation is updated for API changes

## Support

- **Issues**: [GitHub Issues](https://github.com/kynesyslabs/sdks/issues)
- **Discussions**: [GitHub Discussions](https://github.com/kynesyslabs/sdks/discussions)
- **Security**: For security issues, please email security@kynesys.xyz

## License

MIT
