import {
    AccountInfoRequest,
    Client,
    convertStringToHex,
    Transaction,
    Wallet,
    xrpToDrops,
} from 'xrpl'

import { DefaultChain, IPayOptions, required } from '@/multichain/core'
import { sign, verify } from 'ripple-keypairs'

/**
 * Get the last sequence number of an address
 * @param address The address
 * @returns The last sequence number
 */
export async function xrplGetLastSequence(provider: Client, address: string) {
    // INFO: Get user's current sequence
    // Code extracted from the xrpl library
    // By following this.provider.autofill
    const request: AccountInfoRequest = {
        command: 'account_info',
        account: address,
        ledger_index: 'current',
    }

    const account_info = await provider.request(request)
    const currentSequence = account_info.result.account_data.Sequence

    return currentSequence
}

export class XRPL extends DefaultChain {
    declare provider: Client
    declare wallet: Wallet

    private connectionListeners?: {
        connected: () => void
        disconnected?: (code: number) => void
        error: (errorCode: unknown, errorMessage: unknown, data?: unknown) => void
    }

    constructor(rpc_url: string) {
        super(rpc_url)
        this.name = 'xrpl'

        if (rpc_url) {
            this.setRpc(rpc_url)
        }
    }

    // SECTION: Providers

    // INFO Set of methods for connecting to an RPC while
    // retaining a granular control over the instance status
    override async setRpc(rpc_url: string) {
        this.rpc_url = rpc_url
        this.provider = new Client(rpc_url, {
            connectionTimeout: 10000,
        })
    }

    async connect(with_reconnect: boolean = true) {
        // INFO Connects to the provider with error handling
        const maxTrials = 3

        const providerConnect = async (): Promise<boolean> => {
            for (let trial = 0; trial < maxTrials; trial++) {
                try {
                    await this.provider.connect()
                    return true
                } catch {
                    if (trial === maxTrials - 1) {
                        // INFO: Return false if we failed to connect
                        return false
                    }
                }
            }

            return false
        }

        // Replace our own listeners. A second connect() used to stack another
        // connected/disconnected/error handler on the same client, so one
        // socket event reconnected more than once.
        this.replaceConnectionListeners(with_reconnect, providerConnect)

        // Finally, connect to the provider
        this.connected = await providerConnect()
        return this.connected
    }

    private replaceConnectionListeners(
        with_reconnect: boolean,
        providerConnect: () => Promise<boolean>,
    ) {
        this.removeConnectionListeners()

        const connected = () => {
            console.log('Successfully connected to XRPL.')
            this.connected = true
        }

        // INFO: with_reconnect = false is used to exit tests without open handles
        const disconnected = with_reconnect
            ? async (code: number) => {
                  // Handle the disconnection event (e.g., attempt to reconnect)
                  console.log(
                      `Disconnected from XRPL with code: ${code}, reconnecting: ${with_reconnect}`
                  )
                  this.connected = false
                  this.connected = await providerConnect()
              }
            : undefined

        const error = (errorCode: unknown, errorMessage: unknown) => {
            console.log(`XRPL Client Error: ${errorCode}, ${errorMessage}`)
            // Handle the error based on errorCode and errorMessage
        }

        this.provider.on('connected', connected)
        if (disconnected) {
            this.provider.on('disconnected', disconnected)
        }
        this.provider.on('error', error)
        this.connectionListeners = { connected, disconnected, error }
    }

    private removeConnectionListeners() {
        const current = this.connectionListeners
        if (!current) {
            return
        }

        this.provider.off('connected', current.connected)
        if (current.disconnected) {
            this.provider.off('disconnected', current.disconnected)
        }
        this.provider.off('error', current.error)
        this.connectionListeners = undefined
    }

    // SECTION: Wallets

    // INFO Connecting a wallet through a private key (string)
    async connectWallet(privateKey: string) {
        this.wallet = Wallet.fromSeed(privateKey)

        return this.wallet
    }

    getAddress() {
        return this.wallet.address
    }

    // SECTION: Reads

    // REVIEW: getBalance return type. Should it be a string or an object?
    async getBalance(address: string, multi: boolean = true) {
        let response = null
        if (multi) {
            response = await this.provider.getBalances(address)
        } else {
            response = await this.provider.getXrpBalance(address)
        }

        return response as string
    }

    override async signMessage(message: string, options?: { privateKey?: string }): Promise<string> {
        required(this.wallet || options?.privateKey, "Wallet not connected")
        const hexMessage = convertStringToHex(message);
        const privateKey = this.wallet.privateKey;
        let formattedPrivateKey = privateKey;
        if (privateKey.startsWith('0x')) {
            formattedPrivateKey = privateKey.slice(2);
        }

        const signedMessage = sign(hexMessage, formattedPrivateKey)
        
        return signedMessage;
    }

    override async verifyMessage(message: string, signature: string, publicKey: string): Promise<boolean> {
        const hexMessage = convertStringToHex(message);
        const isValid = verify(hexMessage, signature, publicKey)

        return isValid;
    }

    // SECTION: Writes

    // INFO Signing a transaction
    // with a private key or by using our stored wallet
    async signTransaction(
        transaction: Transaction,
        options?: {
            privateKey: string
        }
    ) {
        // INFO: Call signTransactions with a single transaction
        const txs = await this.signTransactions([transaction], options)

        return txs[0]
    }

    async signTransactions(
        transactions: Transaction[],
        options?: {
            privateKey: string
        }
    ) {
        // INFO: If a private key is provided, override the wallet
        // REVIEW: Should we assign the new wallet to this.wallet?
        if (options?.privateKey) {
            this.wallet = Wallet.fromSeed(options.privateKey)
        }

        // INFO: Check if wallet is connected
        required(this.wallet, 'Wallet not connected')

        let currentSequence = await xrplGetLastSequence(
            this.provider,
            this.getAddress()
        )
        return transactions.map((tx) => {
            tx.Sequence = currentSequence

            // INFO: Increment the sequence for the next transaction
            currentSequence++

            // NOTE: this.wallet.sign is not async
            return this.wallet.sign(tx)
        })
    }

    async preparePay(address: string, amount: number | string) {
        required(this.wallet, 'Wallet not connected')

        // INFO: Call preparePays with a single payment
        const txs = await this.preparePays([{ address, amount }])

        return txs[0]
    }

    async preparePays(payments: IPayOptions[]) {
        const base_tx = await this.getEmptyTransaction()

        const txs = payments.map((payment) => {
            // Copy the base tx
            const tx = {
                ...base_tx,

                // Set amount and destination
                Destination: payment.address,
                Amount: xrpToDrops(payment.amount),
                // INFO: Sequence number will be set by this.signTransactions
            }

            return tx
        })

        // INFO: Return a list of signed transactions
        return this.signTransactions(txs)
    }

    // SECTION: Utils

    // INFO Generic empty tx skeleton for this chain
    async getEmptyTransaction() {
        // INFO: Autofill the transaction
        const tx = await this.provider.autofill({
            TransactionType: 'Payment',
            Account: this.getAddress(),
            Amount: xrpToDrops(0),
            Destination: '',
            Sequence: 0,
        })

        return tx
    }

    override async disconnect() {
        await this.provider.disconnect()
        this.resetInstance()

        return !this.connected
    }
}
