## General layout of the multichain SDKs

The crosschain SDKs provide methods for reading blockchain state, creating and signing transactions on supported blockchains.

SDKs can be imported from `@kynesyslabs/demosdk/xm-websdk` (browser) or `@kynesyslabs/demosdk/xm-localsdk` (node).

```ts
import { EVM, XRPL, MULTIVERSX, IBC } from '@kynesyslabs/demosdk/xm-websdk'

// For Node, use this import instead:
// import { EVM, XRPL, MULTIVERSX, IBC } from '@kynesyslabs/demosdk/xm-localsdk'
```

### Creating an instance

Create an SDK instance to interact with the chain.

```ts
const instance = await EVM.create(rpc_url)

// create() attempts to connect. Check the result before using the instance.
if (!instance.connected) throw new Error("Could not connect to the RPC")
```

### Changing the RPC url

```ts
instance.setRpc("<new_rpc_url>")
await instance.connect()
```

### Connecting a wallet

Connect a private key to the sdk instance

```ts
await instance.connectWallet(privateKey)
```

> [!TIP]
> The input of `.connectWallet` (and some other methods) depends on the chain. For example, on IBC, when connecting the wallet you need to specify the chain prefix and the denomination to use. Please refer to the specific chain sdk for details.

### Getting the wallet address

After you have connected a wallet, you can get its address:

```ts
const address = instance.getAddress()
```

### Payments

You can create and sign a transaction to transfer the _default chain currency_ to an address using `preparePay`.

```ts
const signedTx = await instance.preparePay(address, "1")
```

You can create multiple transfers using `preparePays`.

```ts
const transfers = [
    {
        address: "<address>",
        amount: "1",
    },
    {
        address: "<another address>",
        amount: "0.25",
    },
]

const signedTxs = await instance.preparePays(transfers)
```

`prepareTransfer` and `prepareTransfers` are aliases of the above methods.

### Cleaning up

When you no longer need the instance, disconnect the rpc and your wallet.

```ts
await instance.disconnect()
```
