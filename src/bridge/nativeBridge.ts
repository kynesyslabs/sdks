import { Cryptography, Hashing, uint8ArrayToHex } from "@/encryption"
import {
    BridgeOperation,
    BridgeOperationCompiled,
    NativeBridgeTxPayload,
    SupportedChain,
    SupportedEVMChain,
    SupportedStablecoin,
    supportedEVMChains,
    SupportedNonEVMChain,
    supportedNonEVMChains,
} from "./nativeBridgeTypes"
import { Transaction } from "@/types/blockchain/Transaction"
import { RPCRequest } from "@/types"
import { Demos } from "@/websdk"
import { resolveNonce } from "@/utils"

/** 20-byte EVM address. The `"0x..."` placeholder is not an address. */
const EVM_CONTRACT_ADDRESS = /^0x[0-9a-fA-F]{40}$/

function requireChainId(chainId: number): number {
    if (chainId === undefined || chainId === null) {
        throw new Error("chainId is required")
    }
    if (typeof chainId !== "number" || !Number.isSafeInteger(chainId) || chainId <= 0) {
        throw new Error(
            `chainId must be a positive safe integer, received ${String(chainId)}`,
        )
    }
    return chainId
}

function requireContractAddress(contractAddress: string): string {
    if (contractAddress === undefined || contractAddress === null) {
        throw new Error("contractAddress is required")
    }
    if (typeof contractAddress === "string" && contractAddress.toLowerCase() === "0x...") {
        throw new Error('contractAddress must not be the "0x..." placeholder')
    }
    if (typeof contractAddress !== "string" || !EVM_CONTRACT_ADDRESS.test(contractAddress)) {
        throw new Error(
            `contractAddress must be a non-empty valid address, received ${JSON.stringify(contractAddress)}`,
        )
    }
    return contractAddress
}

export const methods = {
    /**
     * Validates the chain
     * @param chain
     * @param chainType
     * @param isOrigin (useful for error messages)
     */
    validateChain (
        chain: string,
        chainType: string,
        isOrigin: boolean,
    ) {
        const chainTypeStr = isOrigin ? "origin" : "destination"
        if (chainType === "EVM") {
            if (!supportedEVMChains.includes(chain as SupportedEVMChain)) {
                throw new Error(
                    `Invalid ${chainTypeStr} chain: ${chain} is not a supported EVM`,
                )
            }
        } else {
            if (
                !supportedNonEVMChains.includes(
                    chain as SupportedNonEVMChain,
                )
            ) {
                throw new Error(
                    `Invalid ${chainTypeStr} chain: ${chain} is not a supported chain`,
                )
            }
        }
    },
    /**
     * Generates a new operation, ready to be sent to the node as a RPCRequest
     * TODO Implement the params
     * REVIEW Should we use the identity somehow or we keep using the private key?
     */
    generateOperation(
        privateKey: string,
        publicKey: string,
        originChainType: SupportedChain,
        originChain: SupportedEVMChain | SupportedNonEVMChain,
        destinationChainType: SupportedChain,
        destinationChain: SupportedEVMChain | SupportedNonEVMChain,
        originAddress: string,
        destinationAddress: string,
        amount: string,
        token: SupportedStablecoin,
    ): RPCRequest {
        // Ensuring the chains are valid: throw an error if not
        this.validateChain(originChain, originChainType, true)
        this.validateChain(destinationChain, destinationChainType, false)
        // Defining the operation
        const operation: BridgeOperation = {
            demoAddress: publicKey,
            originChainType: originChainType,
            originChain: originChain,
            destinationChainType: destinationChainType,
            destinationChain: destinationChain,
            originAddress: originAddress,
            destinationAddress: destinationAddress,
            amount: amount,
            token: token,
            txHash: "",
            status: "empty",
        }
        // REVIEW Sign the operation
        let opHash = Hashing.sha256(JSON.stringify(operation))
        let signature = Cryptography.sign(opHash, privateKey)
        // Hex, not UTF-8: signature bytes >= 0x80 are not text.
        let hexSignature = uint8ArrayToHex(signature)
        let nodeCallPayload: RPCRequest = {
            method: "nativeBridge",
            params: [operation, hexSignature],
        }
        return nodeCallPayload
    },

    /**
     * Generates a bridge transaction ready for client confirmation and broadcasting.
     * 
     * @param compiled - The compiled bridge operation from RPC
     * @param demos - Demos instance for signing (provides wallet and nonce)
     * @returns Signed transaction ready for demos.confirm() and demos.broadcast()
     */
    async generateOperationTx(
        compiled: BridgeOperationCompiled,
        demos: Demos,
        options?: { nonce?: number },
    ): Promise<Transaction> {
        // Extract addresses from the compiled operation
        const operation = compiled.content.operation
        const from = operation.originAddress      // Source chain address
        const to = operation.originAddress        // Same as from (reflexive transaction)
        const from_ed25519_address = operation.demoAddress  // Demos address that started operation

        // Get proper nonce from demos instance
        const nonce = await resolveNonce(
            options?.nonce,
            () => demos.getAddressNonce(from_ed25519_address),
            demos._nonceReserver(from_ed25519_address),
        )
        
        // Prepare the transaction structure with bridge ID
        const txPayload: NativeBridgeTxPayload = {
            operation: compiled,
            bridgeId: compiled.content.bridgeId
        }

        const tx: Transaction = {
            content: {
                type: "nativeBridge",
                data: ["nativeBridge", txPayload],
                from: from,
                to: to,
                from_ed25519_address: from_ed25519_address,
                amount: 0,  // Always 0 for bridge operations
                gcr_edits: [],  // Will be generated by demos.sign()
                nonce: nonce,
                timestamp: Date.now(),
                transaction_fee: {
                    network_fee: 0,
                    rpc_fee: 0,
                    additional_fee: 0,
                    rpc_address: null,
                },
            },
            signature: {
                type: "ed25519",
                data: "",
            },
            hash: "",
            status: "empty",
            blockNumber: 0,
            ed25519_signature: ""
        }
        
        // Use demos.sign() which handles GCR generation, hashing, and signing
        const signedTx = await demos.sign(tx)
        
        // NOTE: Client must call demos.confirm(signedTx) then demos.broadcast(validationData)
        // to complete the transaction flow, following the same pattern as pay() transactions
        return signedTx
    },

    /**
     * Generates gasless bridge operation signature for meta-transaction
     * @param userPrivateKey User's private key for signing gasless authorization
     * @param userPublicKey User's public key (address)
     * @param nonce User nonce for replay protection
     * @param originChain Origin chain name
     * @param destChain Destination chain name  
     * @param token Token contract address
     * @param recipient Recipient address
     * @param amount Amount to bridge
     * @param bridgeFeeBps Bridge fee in basis points (optional)
     * @returns Signature for gasless bridge operation authorization
     */
    generateGaslessBridgeSignature(
        userPrivateKey: string,
        userPublicKey: string,
        nonce: number,
        originChain: string,
        destChain: string,
        token: string,
        recipient: string,
        amount: string,
        bridgeFeeBps: number = 0
    ): string {
        // Create the same message format as used in smart contract and node validation
        const messageData = {
            action: "LIQUIDITY_TANK_BRIDGE",
            user: userPublicKey,
            nonce: nonce,
            originChain: originChain,
            destChain: destChain,
            token: token,
            recipient: recipient,
            amount: amount,
            bridgeFeeBps: bridgeFeeBps
        }
        
        const messageHash = Hashing.sha256(JSON.stringify(messageData))
        const signature = Cryptography.sign(messageHash, userPrivateKey)
        return uint8ArrayToHex(signature)
    },

    /**
     * Generates gasless deposit signature for USDC deposits
     * @param userPrivateKey User's private key for signing gasless authorization
     * @param userPublicKey User's public key (address) 
     * @param nonce User nonce for replay protection
     * @param usdcAddress USDC contract address
     * @param amount Amount to deposit
     * @param chainKey Chain key (e.g., "eth.sepolia")
     * @returns Signature for gasless deposit authorization
     */
    generateGaslessDepositSignature(
        userPrivateKey: string,
        userPublicKey: string,
        nonce: number,
        usdcAddress: string,
        amount: string,
        chainKey: string
    ): string {
        // Create the same message format as used in smart contract and node validation
        const messageData = {
            action: "LIQUIDITY_TANK_DEPOSIT",
            user: userPublicKey,
            nonce: nonce,
            usdcAddress: usdcAddress,
            amount: amount,
            chainKey: chainKey
        }
        
        const messageHash = Hashing.sha256(JSON.stringify(messageData))
        const signature = Cryptography.sign(messageHash, userPrivateKey)
        return uint8ArrayToHex(signature)
    },

    /**
     * Initiates a gasless bridge operation through Demos RPC
     * @param userPublicKey User's public key (address)
     * @param signature User's signature for gasless authorization
     * @param nonce User nonce for replay protection
     * @param originChain Origin chain name
     * @param destChain Destination chain name
     * @param token Token contract address
     * @param recipient Recipient address
     * @param amount Amount to bridge
     * @param bridgeFeeBps Bridge fee in basis points (optional)
     * @returns RPC request for gasless bridge initiation
     */
    generateGaslessBridgeOperation(
        userPublicKey: string,
        signature: string,
        nonce: number,
        originChain: string,
        destChain: string,
        token: string,
        recipient: string,
        amount: string,
        bridgeFeeBps: number = 0
    ): RPCRequest {
        const nodeCallPayload: RPCRequest = {
            method: "initiateGaslessBridge",
            params: [{
                user: userPublicKey,
                signature: signature,
                nonce: nonce,
                originChain: originChain,
                destChain: destChain,
                token: token,
                recipient: recipient,
                amount: amount,
                bridgeFeeBps: bridgeFeeBps
            }]
        }
        return nodeCallPayload
    },

    /**
     * Executes a gasless USDC deposit through Demos RPC
     * @param userPublicKey User's public key (address)
     * @param signature User's signature for gasless authorization
     * @param nonce User nonce for replay protection
     * @param chainKey Chain key (e.g., "eth.sepolia")
     * @param usdcAddress USDC contract address
     * @param amount Amount to deposit
     * @returns RPC request for gasless deposit execution
     */
    generateGaslessDepositOperation(
        userPublicKey: string,
        signature: string,
        nonce: number,
        chainKey: string,
        usdcAddress: string,
        amount: string
    ): RPCRequest {
        const nodeCallPayload: RPCRequest = {
            method: "executeGaslessDeposit",
            params: [{
                user: userPublicKey,
                signature: signature,
                nonce: nonce,
                chainKey: chainKey,
                usdcAddress: usdcAddress,
                amount: amount
            }]
        }
        return nodeCallPayload
    },

    /**
     * Complete gasless bridge flow helper - combines signature generation and operation creation
     * @param userPrivateKey User's private key for signing
     * @param userPublicKey User's public key (address)
     * @param nonce User nonce for replay protection
     * @param originChain Origin chain name  
     * @param destChain Destination chain name
     * @param token Token contract address
     * @param recipient Recipient address
     * @param amount Amount to bridge
     * @param bridgeFeeBps Bridge fee in basis points (optional)
     * @returns Object with signature and RPC request for gasless bridge
     */
    generateCompleteGaslessBridge(
        userPrivateKey: string,
        userPublicKey: string,
        nonce: number,
        originChain: string,
        destChain: string,
        token: string,
        recipient: string,
        amount: string,
        bridgeFeeBps: number = 0
    ): {
        signature: string
        bridgeOperation: RPCRequest
        depositOperation: RPCRequest
    } {
        // Generate signatures
        const bridgeSignature = this.generateGaslessBridgeSignature(
            userPrivateKey, userPublicKey, nonce, originChain, destChain,
            token, recipient, amount, bridgeFeeBps
        )
        
        const depositSignature = this.generateGaslessDepositSignature(
            userPrivateKey, userPublicKey, nonce + 1, token, amount, 
            `${originChain.toLowerCase()}.${process.env.NODE_ENV === 'production' ? 'mainnet' : 'sepolia'}`
        )

        // Generate operations
        const bridgeOperation = this.generateGaslessBridgeOperation(
            userPublicKey, bridgeSignature, nonce, originChain, destChain,
            token, recipient, amount, bridgeFeeBps
        )

        const depositOperation = this.generateGaslessDepositOperation(
            userPublicKey, depositSignature, nonce + 1,
            `${originChain.toLowerCase()}.${process.env.NODE_ENV === 'production' ? 'mainnet' : 'sepolia'}`,
            token, amount
        )

        return {
            signature: bridgeSignature,
            bridgeOperation,
            depositOperation
        }
    },

    /**
     * Generates atomic deposit and bridge signature for the new combined method
     * @param userPrivateKey User's private key for signing gasless authorization
     * @param userPublicKey User's public key (address)
     * @param nonce User nonce for replay protection
     * @param tokenName Human-readable token name (e.g., "usdc", "eth")
     * @param depositAmount Amount to deposit and bridge (must be equal)
     * @param destChain Destination chain name
     * @param recipient Recipient address
     * @param bridgeFeeBps Bridge fee in basis points (optional)
     * @param chainId Chain ID for signature verification
     * @param contractAddress Contract address for signature verification
     * @returns Signature for atomic deposit and bridge authorization
     */
    generateAtomicDepositAndBridgeSignature(
        userPrivateKey: string,
        userPublicKey: string,
        nonce: number,
        tokenName: string,
        depositAmount: string,
        destChain: string,
        recipient: string,
        bridgeFeeBps: number = 0,
        chainId: number,
        contractAddress: string
    ): string {
        const validatedChainId = requireChainId(chainId)
        const validatedContractAddress = requireContractAddress(contractAddress)
        // Create the same message format as used in smart contract verification
        const messageData = {
            action: "LIQUIDITY_TANK_DEPOSIT_AND_BRIDGE",
            user: userPublicKey,
            nonce: nonce,
            tokenName: tokenName,
            depositAmount: depositAmount,
            originChain: validatedChainId.toString(), // Automatically detected from block.chainid
            destChain: destChain,
            recipient: recipient,
            bridgeFeeBps: bridgeFeeBps,
            chainId: validatedChainId,
            contractAddress: validatedContractAddress
        }
        
        const messageHash = Hashing.sha256(JSON.stringify(messageData))
        const signature = Cryptography.sign(messageHash, userPrivateKey)
        return uint8ArrayToHex(signature)
    },

    /**
     * Executes atomic gasless deposit and bridge through Demos RPC
     * @param userPublicKey User's public key (address)
     * @param signature User's signature for gasless authorization
     * @param nonce User nonce for replay protection
     * @param chainKey Chain key (e.g., "eth.sepolia")
     * @param tokenName Human-readable token name (e.g., "usdc", "eth")
     * @param depositAmount Amount to deposit and bridge
     * @param destChain Destination chain name
     * @param recipient Recipient address
     * @param bridgeFeeBps Bridge fee in basis points
     * @returns RPC request for atomic deposit and bridge execution
     */
    generateAtomicDepositAndBridgeOperation(
        userPublicKey: string,
        signature: string,
        nonce: number,
        chainKey: string,
        tokenName: string,
        depositAmount: string,
        destChain: string,
        recipient: string,
        bridgeFeeBps: number = 0
    ): RPCRequest {
        const nodeCallPayload: RPCRequest = {
            method: "executeAtomicDepositAndBridge",
            params: [{
                user: userPublicKey,
                signature: signature,
                nonce: nonce,
                chainKey: chainKey,
                tokenName: tokenName,
                depositAmount: depositAmount,
                destChain: destChain,
                recipient: recipient,
                bridgeFeeBps: bridgeFeeBps
            }]
        }
        return nodeCallPayload
    },

    /**
     * RECOMMENDED: Complete atomic deposit and bridge flow helper
     * @param userPrivateKey User's private key for signing
     * @param userPublicKey User's public key (address)
     * @param nonce User nonce for replay protection
     * @param tokenName Human-readable token name (e.g., "usdc", "eth")
     * @param depositAmount Amount to deposit and bridge (equal values)
     * @param destChain Destination chain name (origin chain is automatic)
     * @param recipient Recipient address
     * @param bridgeFeeBps Bridge fee in basis points (optional)
     * @param chainId Chain ID for signature verification. Required positive safe integer.
     * @param contractAddress Contract address for signature verification. Required 20-byte 0x address.
     * @param chainKey Chain key format (e.g., "eth.sepolia")
     * @returns Object with signature and RPC request for atomic operation
     */
    generateAtomicDepositAndBridge(
        userPrivateKey: string,
        userPublicKey: string,
        nonce: number,
        tokenName: string,
        depositAmount: string,
        destChain: string,
        recipient: string,
        bridgeFeeBps: number = 0,
        chainId?: number,
        contractAddress?: string,
        chainKey: string = "eth.sepolia"
    ): {
        signature: string
        operation: RPCRequest
    } {
        const validatedChainId = requireChainId(chainId)
        const validatedContractAddress = requireContractAddress(contractAddress)
        // REVIEW: Generate signature for the atomic operation
        const signature = this.generateAtomicDepositAndBridgeSignature(
            userPrivateKey, userPublicKey, nonce, tokenName, depositAmount,
            destChain, recipient, bridgeFeeBps, validatedChainId, validatedContractAddress
        )
        
        // REVIEW: Generate the atomic operation RPC request
        const operation = this.generateAtomicDepositAndBridgeOperation(
            userPublicKey, signature, nonce, chainKey, tokenName,
            depositAmount, destChain, recipient, bridgeFeeBps
        )

        return {
            signature,
            operation
        }
    }
}
