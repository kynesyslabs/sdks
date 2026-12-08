# TEN Integration issue

I’m getting the following error when I try to send a tx to the TEN testnet using `web3js` :

```ts
{
    reason: 'unable to decode EthCall Params - unexpected type supplied in `accessList` field',
    code: 402
}
```

Can you take a look at it before sending to the TEN guys? Just in case I’m missing something.

Pull the sdks repo to get the code.

```bash
git pull

yarn install

# yarn test:multichain only runs evm.spec. This runs the TEN case below.
yarn jest src/tests/multichain/ten.spec.ts -t "Sending a tx using web3js"
```

In the TEN test file (`src/tests/multichain/ten.spec.ts`), the `Sending a tx using web3js` test case (at the bottom) runs with that command.

The minimal code for reproducing the error:

```ts
import { Web3 } from "web3"

const rpc_url = "<YOUR_RPC_URL>"
const privateKey = process.env.TEN_PRIVATE_KEY

const web3 = new Web3(rpc_url)
const wallet = web3.eth.accounts.privateKeyToAccount(privateKey)

const feeData = await web3.eth.calculateFeeData()
const signedTx = await wallet.signTransaction({
    from: wallet.address,
    to: "0x4298A9D2A573dA64102255d11d6908b7e3d89b02",
    value: 100000,
    gasLimit: 21000,
    maxFeePerGas: feeData.maxFeePerGas,
    maxPriorityFeePerGas: feeData.maxPriorityFeePerGas,
    // nonce: 0,
    // chainId: 443,
})

console.log("signedTx: ", signedTx)

try {
    const res = await web3.eth.sendSignedTransaction(signedTx.rawTransaction)
    console.log(res)
} catch (error) {
    console.log(error)
}
```
