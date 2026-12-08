/**
 * RFC-004 offline conformance spike.
 *
 * Oracle for docs/rfcs/rfc-004-fail-closed-multichain-contract.md.
 * Pure functions only: no chain SDK imports, no sockets, no jest mocks.
 * A passing preparePay result is a validated intent, never a fake signature.
 */

import { createHash } from "crypto"

const CHAINS = [
    "evm",
    "solana",
    "btc",
    "near",
    "ton",
    "multiversx",
    "aptos",
    "xrpl",
    "ibc",
    "ten",
    "tron",
] as const

type ChainId = (typeof CHAINS)[number]
type Operation = "connect" | "preparePay" | "getBalance" | "readRpc"
type FailureCode =
    | "PROVIDER_NOT_READY"
    | "WALLET_NOT_CONNECTED"
    | "EMPTY_ADDRESS"
    | "ZERO_ADDRESS"
    | "INVALID_ADDRESS"
    | "NON_POSITIVE_AMOUNT"
    | "AMOUNT_NOT_FINITE"
    | "INVALID_AMOUNT"
    | "AMOUNT_OVERFLOW"
    | "MALFORMED_RPC"
    | "RPC_UNAVAILABLE"

type ChainFailure = {
    ok: false
    code: FailureCode
    chain: ChainId
    operation: Operation
    message: string
}

type ChainSuccess<T> = {
    ok: true
    chain: ChainId
    operation: Operation
    value: T
}

type ChainResult<T> = ChainSuccess<T> | ChainFailure

type PaymentIntent = {
    destination: string
    amount: string
}

type ProviderState = {
    chain: ChainId
    connected: boolean
    providerPresent: boolean
    walletPresent: boolean
}

type CaseId =
    | "empty-address"
    | "zero-address"
    | "negative-amount"
    | "nan-amount"
    | "overflow-amount"
    | "disconnected"
    | "malformed-rpc"

const EXPECTED: Record<CaseId, FailureCode> = {
    "empty-address": "EMPTY_ADDRESS",
    "zero-address": "ZERO_ADDRESS",
    "negative-amount": "NON_POSITIVE_AMOUNT",
    "nan-amount": "AMOUNT_NOT_FINITE",
    "overflow-amount": "AMOUNT_OVERFLOW",
    "disconnected": "PROVIDER_NOT_READY",
    "malformed-rpc": "MALFORMED_RPC",
}

const CASE_OPERATION: Record<CaseId, Operation> = {
    "empty-address": "preparePay",
    "zero-address": "preparePay",
    "negative-amount": "preparePay",
    "nan-amount": "preparePay",
    "overflow-amount": "preparePay",
    "disconnected": "preparePay",
    "malformed-rpc": "connect",
}

const UINT256 = (1n << 256n) - 1n
const UINT128 = (1n << 128n) - 1n
const UINT120 = (1n << 120n) - 1n
const UINT64 = (1n << 64n) - 1n

const MAX_BASE_UNITS: Record<ChainId, bigint> = {
    evm: UINT256,
    ten: UINT256,
    multiversx: UINT256,
    ibc: UINT256,
    solana: UINT64,
    aptos: UINT64,
    tron: UINT64,
    near: UINT128,
    ton: UINT120,
    btc: 2_100_000_000_000_000n,
    xrpl: 100_000_000_000_000_000n,
}

const ZERO_ADDRESS: Record<ChainId, string> = {
    evm: "0x" + "0".repeat(40),
    ten: "0x" + "0".repeat(40),
    solana: "1".repeat(32),
    btc: "0",
    near: "0".repeat(64),
    ton: "EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c",
    multiversx: "erd1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq6gq4hu",
    aptos: "0x0",
    xrpl: "rrrrrrrrrrrrrrrrrrrrrhoLvTp",
    ibc: "cosmos1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqnrql8a",
    tron: "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb",
}

const VALID_ADDRESS: Record<ChainId, string> = {
    evm: "0x1111111111111111111111111111111111111111",
    ten: "0x2222222222222222222222222222222222222222",
    solana: "So11111111111111111111111111111111111111112",
    btc: "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
    near: "alice.near",
    ton: "0:" + "11".repeat(32),
    multiversx: "erd1qyqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqquwsrdr",
    aptos: "0x" + "1".repeat(64),
    xrpl: "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh",
    ibc: "cosmos1qyqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq2j8al7",
    tron: "TA4VgFW3ZuMegiesf8N2VSwUM5dMHPvHeK",
}

const TON_ZERO_FRIENDLY = new Set([
    "EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c",
    "UQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJKZ",
])

const HEALTHY_RPC: Record<ChainId, unknown> = {
    evm: { chainId: 1 },
    ten: { chainId: 1 },
    solana: { "feature-set": 1 },
    btc: { tipHeight: 800_000 },
    near: { chain_id: "mainnet", protocol_version: 70 },
    ton: { last: { seqno: 1 } },
    multiversx: { ChainID: "1" },
    aptos: { chain_id: 1, ledger_version: "1" },
    xrpl: { status: "connected", networkId: 0 },
    ibc: { chainId: "cosmoshub-4" },
    tron: { block_header: { raw_data: { number: 1 } } },
}

// Each body is truthy in the shape the adapter checks today, and still
// fails the readiness schema. BTC !!data, NEAR !!status, TON !!info,
// TRON !!block_header, TEN typeof NaN === "number".
const MALFORMED_RPC: Record<ChainId, unknown> = {
    evm: { chainId: 0 },
    ten: { chainId: Number.NaN },
    solana: { "feature-set": 1.5 },
    btc: { data: 800_000 },
    near: { status: { sync_info: true } },
    ton: { last: {} },
    multiversx: { ChainID: "" },
    aptos: { chain_id: 1 },
    xrpl: { status: "closed", networkId: 0 },
    ibc: { chainId: "" },
    tron: { block_header: {} },
}

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

function failure(
    chain: ChainId,
    operation: Operation,
    code: FailureCode,
    message: string,
): ChainFailure {
    return {
        ok: false,
        chain,
        operation,
        code,
        message: `${chain}: ${message}`,
    }
}

function success<T>(chain: ChainId, operation: Operation, value: T): ChainSuccess<T> {
    return { ok: true, chain, operation, value }
}

function ready(chain: ChainId, walletPresent = true): ProviderState {
    return {
        chain,
        connected: true,
        providerPresent: true,
        walletPresent,
    }
}

function hrpExpand(hrp: string): number[] {
    const expanded: number[] = []
    for (const char of hrp) expanded.push(char.charCodeAt(0) >> 5)
    expanded.push(0)
    for (const char of hrp) expanded.push(char.charCodeAt(0) & 31)
    return expanded
}

function polymod(values: number[]): number {
    const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]
    let chk = 1
    for (const value of values) {
        const top = chk >> 25
        chk = ((chk & 0x1ffffff) << 5) ^ value
        for (let bit = 0; bit < 5; bit++) {
            if ((top >> bit) & 1) chk ^= generators[bit]
        }
    }
    return chk
}

function convertBits(
    data: number[],
    from: number,
    to: number,
    pad: boolean,
): number[] | null {
    let acc = 0
    let bits = 0
    const ret: number[] = []
    const maxv = (1 << to) - 1
    for (const value of data) {
        if (value < 0 || value >> from !== 0) return null
        acc = (acc << from) | value
        bits += from
        while (bits >= to) {
            bits -= to
            ret.push((acc >> bits) & maxv)
        }
    }
    if (pad) {
        if (bits > 0) ret.push((acc << (to - bits)) & maxv)
    } else if (bits >= from || ((acc << (to - bits)) & maxv) !== 0) {
        return null
    }
    return ret
}

function encodeBech32(hrp: string, bytes: number[]): string {
    const data = convertBits(bytes, 8, 5, true)
    if (!data) throw new Error("bech32 convert failed")
    const staged = hrpExpand(hrp).concat(data, [0, 0, 0, 0, 0, 0])
    const mod = polymod(staged) ^ 1
    const checksum: number[] = []
    for (let place = 0; place < 6; place++) {
        checksum.push((mod >> (5 * (5 - place))) & 31)
    }
    return hrp + "1" + data.concat(checksum).map(index => BECH32_CHARSET[index]).join("")
}

function decodeBech32(addr: string): { hrp: string; bytes: number[] } | null {
    if (addr !== addr.toLowerCase()) return null
    const sep = addr.lastIndexOf("1")
    if (sep < 1 || sep + 7 > addr.length) return null
    const hrp = addr.slice(0, sep)
    if (!/^[a-z0-9]+$/.test(hrp)) return null
    const values: number[] = []
    for (const char of addr.slice(sep + 1)) {
        const index = BECH32_CHARSET.indexOf(char)
        if (index < 0) return null
        values.push(index)
    }
    if (polymod(hrpExpand(hrp).concat(values)) !== 1) return null
    const bytes = convertBits(values.slice(0, -6), 5, 8, false)
    if (!bytes) return null
    return { hrp, bytes }
}

function encodeBase58(payload: Buffer): string {
    let zeros = 0
    while (zeros < payload.length && payload[zeros] === 0) zeros++
    const digits = [0]
    for (let i = zeros; i < payload.length; i++) {
        let carry = payload[i]
        for (let j = 0; j < digits.length; j++) {
            carry += digits[j] << 8
            digits[j] = carry % 58
            carry = (carry / 58) | 0
        }
        while (carry > 0) {
            digits.push(carry % 58)
            carry = (carry / 58) | 0
        }
    }
    let out = "1".repeat(zeros)
    for (let i = digits.length - 1; i >= 0; i--) out += BASE58_ALPHABET[digits[i]]
    return out
}

function tronBase58Check(payload: Buffer): string {
    const checksum = createHash("sha256")
        .update(createHash("sha256").update(payload).digest())
        .digest()
        .subarray(0, 4)
    return encodeBase58(Buffer.concat([payload, checksum]))
}

function crc16Xmodem(data: Buffer): number {
    let crc = 0
    for (const byte of data) {
        crc ^= byte << 8
        for (let bit = 0; bit < 8; bit++) {
            if (crc & 0x8000) crc = ((crc << 1) ^ 0x1021) & 0xffff
            else crc = (crc << 1) & 0xffff
        }
    }
    return crc
}

function tonFriendly(tag: number, workchain: number, hash: Buffer): string {
    const body = Buffer.alloc(34)
    body[0] = tag
    body[1] = workchain & 0xff
    hash.copy(body, 2)
    const crc = crc16Xmodem(body)
    const full = Buffer.alloc(36)
    body.copy(full, 0)
    full[34] = (crc >> 8) & 0xff
    full[35] = crc & 0xff
    return full.toString("base64").replace(/\+/g, "-").replace(/\//g, "_")
}

type AddressClass =
    | { kind: "ok"; normalized: string }
    | { kind: "zero" }
    | { kind: "invalid" }

function classifyEvm(raw: string): AddressClass {
    if (!/^0x[0-9a-fA-F]{40}$/i.test(raw)) return { kind: "invalid" }
    if (/^0x0{40}$/i.test(raw)) return { kind: "zero" }
    return { kind: "ok", normalized: raw.toLowerCase() }
}

function classifySolana(raw: string): AddressClass {
    if (raw === ZERO_ADDRESS.solana) return { kind: "zero" }
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw)) return { kind: "invalid" }
    return { kind: "ok", normalized: raw }
}

function classifyBtc(raw: string): AddressClass {
    if (/^0+$/.test(raw)) return { kind: "zero" }
    const base58 = /^[13mn2][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(raw)
    const bech32 = /^(bc1|tb1)[02-9ac-hj-np-z]{11,71}$/.test(raw)
    if (base58 || bech32) return { kind: "ok", normalized: raw }
    return { kind: "invalid" }
}

function classifyNear(raw: string): AddressClass {
    if (/^[0-9a-f]{64}$/.test(raw)) {
        if (/^0+$/.test(raw)) return { kind: "zero" }
        return { kind: "ok", normalized: raw }
    }
    if (raw.length < 2 || raw.length > 64) return { kind: "invalid" }
    const named = /^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/.test(raw)
    if (!named) return { kind: "invalid" }
    return { kind: "ok", normalized: raw }
}

function classifyTon(raw: string): AddressClass {
    if (TON_ZERO_FRIENDLY.has(raw)) return { kind: "zero" }
    if (/^-?[0-9]+:[0-9a-fA-F]{64}$/.test(raw)) {
        const hash = raw.split(":")[1]
        if (/^0{64}$/i.test(hash)) return { kind: "zero" }
        return { kind: "ok", normalized: raw.toLowerCase() }
    }
    if (/^[EU]Q[A-Za-z0-9_-]{46}$/.test(raw)) return { kind: "ok", normalized: raw }
    return { kind: "invalid" }
}

function classifyBech32(raw: string, hrp: string | null, widths: number[]): AddressClass {
    const decoded = decodeBech32(raw)
    if (!decoded) return { kind: "invalid" }
    if (hrp && decoded.hrp !== hrp) return { kind: "invalid" }
    if (!widths.includes(decoded.bytes.length)) return { kind: "invalid" }
    if (decoded.bytes.every(byte => byte === 0)) return { kind: "zero" }
    return { kind: "ok", normalized: raw.toLowerCase() }
}

function classifyAptos(raw: string): AddressClass {
    if (!/^0x[0-9a-fA-F]{1,64}$/i.test(raw)) return { kind: "invalid" }
    const hex = raw.slice(2)
    if (/^0+$/i.test(hex)) return { kind: "zero" }
    return { kind: "ok", normalized: "0x" + hex.toLowerCase() }
}

function classifyXrpl(raw: string): AddressClass {
    if (raw === ZERO_ADDRESS.xrpl) return { kind: "zero" }
    if (!/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(raw)) return { kind: "invalid" }
    return { kind: "ok", normalized: raw }
}

function classifyTron(raw: string): AddressClass {
    if (raw === ZERO_ADDRESS.tron) return { kind: "zero" }
    if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(raw)) return { kind: "invalid" }
    return { kind: "ok", normalized: raw }
}

function classifyAddress(chain: ChainId, raw: string): AddressClass {
    switch (chain) {
        case "evm":
        case "ten":
            return classifyEvm(raw)
        case "solana":
            return classifySolana(raw)
        case "btc":
            return classifyBtc(raw)
        case "near":
            return classifyNear(raw)
        case "ton":
            return classifyTon(raw)
        case "multiversx":
            return classifyBech32(raw, "erd", [32])
        case "aptos":
            return classifyAptos(raw)
        case "xrpl":
            return classifyXrpl(raw)
        case "ibc":
            return classifyBech32(raw, null, [20, 32])
        case "tron":
            return classifyTron(raw)
        default:
            return { kind: "invalid" }
    }
}

function validateDestination(
    chain: ChainId,
    operation: Operation,
    raw: unknown,
): ChainResult<string> {
    if (typeof raw !== "string" || raw.trim().length === 0) {
        return failure(chain, operation, "EMPTY_ADDRESS", "destination is empty")
    }
    if (raw !== raw.trim()) {
        return failure(chain, operation, "INVALID_ADDRESS", "destination has surrounding whitespace")
    }
    const classified = classifyAddress(chain, raw)
    if (classified.kind === "zero") {
        return failure(chain, operation, "ZERO_ADDRESS", "destination is the chain zero address")
    }
    if (classified.kind === "invalid") {
        return failure(chain, operation, "INVALID_ADDRESS", "destination failed the chain format gate")
    }
    return success(chain, operation, classified.normalized)
}

function boundAmount(chain: ChainId, value: bigint): ChainResult<bigint> {
    if (value <= 0n) {
        return failure(chain, "preparePay", "NON_POSITIVE_AMOUNT", "amount must be positive")
    }
    if (value > MAX_BASE_UNITS[chain]) {
        return failure(chain, "preparePay", "AMOUNT_OVERFLOW", "amount exceeds the chain maximum")
    }
    return success(chain, "preparePay", value)
}

function parsePayAmount(chain: ChainId, raw: unknown): ChainResult<bigint> {
    if (typeof raw === "bigint") return boundAmount(chain, raw)
    if (typeof raw === "number") {
        if (!Number.isFinite(raw)) {
            return failure(chain, "preparePay", "AMOUNT_NOT_FINITE", "amount is not finite")
        }
        if (!Number.isSafeInteger(raw)) {
            return failure(chain, "preparePay", "INVALID_AMOUNT", "numeric amount is not a safe integer")
        }
        return boundAmount(chain, BigInt(raw))
    }
    if (typeof raw !== "string") {
        return failure(chain, "preparePay", "INVALID_AMOUNT", "amount must be a base-unit integer string")
    }
    if (raw === "NaN" || raw === "Infinity" || raw === "-Infinity") {
        return failure(chain, "preparePay", "AMOUNT_NOT_FINITE", "amount is not finite")
    }
    if (!/^-?[0-9]+$/.test(raw)) {
        return failure(chain, "preparePay", "INVALID_AMOUNT", "amount is not a canonical integer string")
    }
    if (/^-?0[0-9]+$/.test(raw)) {
        return failure(chain, "preparePay", "INVALID_AMOUNT", "amount has leading zeros")
    }
    return boundAmount(chain, BigInt(raw))
}

function parseObservedBalance(chain: ChainId, raw: unknown): ChainResult<bigint> {
    if (typeof raw === "number") {
        if (!Number.isFinite(raw) || !Number.isSafeInteger(raw) || raw < 0) {
            return failure(chain, "getBalance", "MALFORMED_RPC", "balance payload is not a non-negative integer")
        }
        return success(chain, "getBalance", BigInt(raw))
    }
    if (typeof raw === "string" && /^(0|[1-9][0-9]*)$/.test(raw)) {
        const value = BigInt(raw)
        if (value > UINT256) {
            return failure(chain, "getBalance", "MALFORMED_RPC", "balance payload exceeds uint256")
        }
        return success(chain, "getBalance", value)
    }
    return failure(chain, "getBalance", "MALFORMED_RPC", "balance payload is malformed")
}

function assertReady(
    state: ProviderState,
    operation: Operation,
    needsWallet: boolean,
): ChainResult<true> {
    if (!state.connected || !state.providerPresent) {
        return failure(state.chain, operation, "PROVIDER_NOT_READY", "provider is not ready")
    }
    if (needsWallet && !state.walletPresent) {
        return failure(state.chain, operation, "WALLET_NOT_CONNECTED", "wallet is not connected")
    }
    return success(state.chain, operation, true)
}

function asRecord(payload: unknown): Record<string, unknown> | null {
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null
    return payload as Record<string, unknown>
}

function integerAtLeast(value: unknown, min: number): boolean {
    return typeof value === "number" && Number.isInteger(value) && value >= min
}

function isRpcUnavailable(payload: unknown): boolean {
    const record = asRecord(payload)
    if (!record) return false
    if ("error" in record) return true
    return record.ok === false
}

function readinessNetworkId(chain: ChainId, payload: unknown): string | null {
    const record = asRecord(payload)
    if (!record) return null
    switch (chain) {
        case "evm":
        case "ten":
            return integerAtLeast(record.chainId, 1) ? String(record.chainId) : null
        case "solana":
            return integerAtLeast(record["feature-set"], 0) ? String(record["feature-set"]) : null
        case "btc":
            return integerAtLeast(record.tipHeight, 0) ? String(record.tipHeight) : null
        case "near":
            if (typeof record.chain_id !== "string" || record.chain_id.length === 0) return null
            if (!integerAtLeast(record.protocol_version, 0)) return null
            return record.chain_id
        case "ton": {
            const last = asRecord(record.last)
            if (!last || !integerAtLeast(last.seqno, 0)) return null
            return String(last.seqno)
        }
        case "multiversx":
            return typeof record.ChainID === "string" && record.ChainID.length > 0
                ? record.ChainID
                : null
        case "aptos":
            if (!integerAtLeast(record.chain_id, 1)) return null
            if (typeof record.ledger_version !== "string") return null
            if (!/^(0|[1-9][0-9]*)$/.test(record.ledger_version)) return null
            return String(record.chain_id)
        case "xrpl":
            if (record.status !== "connected") return null
            if (!integerAtLeast(record.networkId, 0)) return null
            return String(record.networkId)
        case "ibc":
            return typeof record.chainId === "string" && /^[a-z][a-z0-9]*-[1-9][0-9]*$/.test(record.chainId)
                ? record.chainId
                : null
        case "tron": {
            const header = asRecord(record.block_header)
            const raw = header ? asRecord(header.raw_data) : null
            if (!raw || !integerAtLeast(raw.number, 0)) return null
            return String(raw.number)
        }
        default:
            return null
    }
}

function acceptRpc(chain: ChainId, payload: unknown): ChainResult<{ networkId: string }> {
    if (isRpcUnavailable(payload)) {
        return failure(chain, "connect", "RPC_UNAVAILABLE", "RPC reported an error")
    }
    const networkId = readinessNetworkId(chain, payload)
    if (networkId === null) {
        return failure(chain, "connect", "MALFORMED_RPC", "RPC payload failed the readiness schema")
    }
    return success(chain, "connect", { networkId })
}

function preparePay(
    state: ProviderState,
    destination: unknown,
    amount: unknown,
): ChainResult<PaymentIntent> {
    const readiness = assertReady(state, "preparePay", true)
    if (readiness.ok === false) return readiness
    const dest = validateDestination(state.chain, "preparePay", destination)
    if (dest.ok === false) return dest
    const parsed = parsePayAmount(state.chain, amount)
    if (parsed.ok === false) return parsed
    return success(state.chain, "preparePay", {
        destination: dest.value,
        amount: parsed.value.toString(),
    })
}

function readBalance(
    state: ProviderState,
    account: unknown,
    observed: unknown,
): ChainResult<{ account: string; balance: string }> {
    const readiness = assertReady(state, "getBalance", false)
    if (readiness.ok === false) return readiness
    const dest = validateDestination(state.chain, "getBalance", account)
    if (dest.ok === false) return dest
    const balance = parseObservedBalance(state.chain, observed)
    if (balance.ok === false) return balance
    return success(state.chain, "getBalance", {
        account: dest.value,
        balance: balance.value.toString(),
    })
}

function feeEstimate(chain: ChainId, payload: unknown): ChainResult<{ fee: string }> {
    const rpc = acceptRpc(chain, payload)
    if (rpc.ok === false) return rpc
    return success(chain, "readRpc", { fee: "2" })
}

function matrixCell(chain: ChainId, caseId: CaseId): ChainResult<unknown> {
    const state = ready(chain)
    switch (caseId) {
        case "empty-address":
            return preparePay(state, "", "1")
        case "zero-address":
            return preparePay(state, ZERO_ADDRESS[chain], "1")
        case "negative-amount":
            return preparePay(state, VALID_ADDRESS[chain], "-1")
        case "nan-amount":
            return preparePay(state, VALID_ADDRESS[chain], Number.NaN)
        case "overflow-amount":
            return preparePay(state, VALID_ADDRESS[chain], (MAX_BASE_UNITS[chain] + 1n).toString())
        case "disconnected":
            return preparePay({ ...state, connected: false }, VALID_ADDRESS[chain], "1")
        case "malformed-rpc":
            return acceptRpc(chain, MALFORMED_RPC[chain])
        default:
            return failure(chain, "preparePay", "MALFORMED_RPC", "unknown conformance cell")
    }
}

function expectFailure(result: ChainResult<unknown>, code: FailureCode, chain: ChainId): void {
    expect(result.ok).toBe(false)
    if (result.ok === true) return
    expect(result.code).toBe(code)
    expect(result.chain).toBe(chain)
    expect(result.message.length).toBeGreaterThan(0)
    expect(result).not.toHaveProperty("value")
    expect(JSON.parse(JSON.stringify(result))).toEqual(result)
}

const CHAIN_LIST: ChainId[] = [...CHAINS]
const WIDE_CHAINS = CHAIN_LIST.filter(chain => MAX_BASE_UNITS[chain] >= (1n << 53n) + 3n)

describe("RFC-004 fail-closed multichain contract", () => {
    test("names the eleven core chains", () => {
        expect(CHAIN_LIST).toEqual([
            "evm",
            "solana",
            "btc",
            "near",
            "ton",
            "multiversx",
            "aptos",
            "xrpl",
            "ibc",
            "ten",
            "tron",
        ])
    })

    test("conformance matrix covers every chain and failure class", () => {
        const caseIds = Object.keys(EXPECTED) as CaseId[]
        expect(caseIds).toHaveLength(7)
        for (const chain of CHAIN_LIST) {
            for (const caseId of caseIds) {
                const result = matrixCell(chain, caseId)
                expectFailure(result, EXPECTED[caseId], chain)
                if (result.ok === false) expect(result.operation).toBe(CASE_OPERATION[caseId])
            }
        }
    })

    test.each(CHAIN_LIST)("rejects an empty destination on %s", chain => {
        expectFailure(preparePay(ready(chain), "", "1"), "EMPTY_ADDRESS", chain)
        expectFailure(preparePay(ready(chain), "   ", "1"), "EMPTY_ADDRESS", chain)
        expectFailure(preparePay(ready(chain), null, "1"), "EMPTY_ADDRESS", chain)
    })

    test.each(CHAIN_LIST)("rejects the zero destination on %s", chain => {
        expectFailure(preparePay(ready(chain), ZERO_ADDRESS[chain], "1"), "ZERO_ADDRESS", chain)
    })

    test("rejects zero-address aliases", () => {
        const aliases: Array<[ChainId, string]> = [
            ["evm", "0X" + "0".repeat(40)],
            ["ten", "0X" + "0".repeat(40)],
            ["aptos", "0x" + "0".repeat(64)],
            ["aptos", "0x0000"],
            ["ton", "0:" + "0".repeat(64)],
            ["ton", "-1:" + "0".repeat(64)],
            ["ton", "UQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJKZ"],
            ["btc", "0000"],
        ]
        for (const [chain, address] of aliases) {
            expectFailure(preparePay(ready(chain), address, "1"), "ZERO_ADDRESS", chain)
        }
    })

    test.each(CHAIN_LIST)("rejects a garbage destination on %s", chain => {
        expectFailure(preparePay(ready(chain), "###", "1"), "INVALID_ADDRESS", chain)
    })

    test("does not trim a padded destination into a valid one", () => {
        const padded = ` ${VALID_ADDRESS.evm}`
        expectFailure(preparePay(ready("evm"), padded, "1"), "INVALID_ADDRESS", "evm")
    })

    test("a corrupted IBC checksum is invalid, not a zero address", () => {
        const broken = ZERO_ADDRESS.ibc.slice(0, -1) + "p"
        expectFailure(preparePay(ready("ibc"), broken, "1"), "INVALID_ADDRESS", "ibc")
    })

    test.each(CHAIN_LIST)("rejects a zero amount on %s", chain => {
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], "0"), "NON_POSITIVE_AMOUNT", chain)
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], 0), "NON_POSITIVE_AMOUNT", chain)
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], 0n), "NON_POSITIVE_AMOUNT", chain)
    })

    test.each(CHAIN_LIST)("rejects a negative amount on %s", chain => {
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], "-1"), "NON_POSITIVE_AMOUNT", chain)
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], -1), "NON_POSITIVE_AMOUNT", chain)
    })

    test.each(CHAIN_LIST)("rejects NaN and Infinity amounts on %s", chain => {
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], Number.NaN), "AMOUNT_NOT_FINITE", chain)
        expectFailure(
            preparePay(ready(chain), VALID_ADDRESS[chain], Number.POSITIVE_INFINITY),
            "AMOUNT_NOT_FINITE",
            chain,
        )
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], "NaN"), "AMOUNT_NOT_FINITE", chain)
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], "Infinity"), "AMOUNT_NOT_FINITE", chain)
    })

    test.each(CHAIN_LIST)("rejects non-canonical amounts on %s", chain => {
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], "1.5"), "INVALID_AMOUNT", chain)
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], "1e2"), "INVALID_AMOUNT", chain)
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], "+1"), "INVALID_AMOUNT", chain)
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], "00"), "INVALID_AMOUNT", chain)
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], " 1"), "INVALID_AMOUNT", chain)
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], true), "INVALID_AMOUNT", chain)
    })

    test.each(CHAIN_LIST)("rejects a number above the safe integer range on %s", chain => {
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], 2 ** 53), "INVALID_AMOUNT", chain)
    })

    test.each(CHAIN_LIST)("rejects an amount one past the chain maximum on %s", chain => {
        const overflow = (MAX_BASE_UNITS[chain] + 1n).toString()
        expectFailure(preparePay(ready(chain), VALID_ADDRESS[chain], overflow), "AMOUNT_OVERFLOW", chain)
    })

    test.each(CHAIN_LIST)("accepts the chain maximum amount on %s", chain => {
        const amount = MAX_BASE_UNITS[chain].toString()
        const result = preparePay(ready(chain), VALID_ADDRESS[chain], amount)
        const classified = classifyAddress(chain, VALID_ADDRESS[chain])
        expect(result.ok).toBe(true)
        expect(classified.kind).toBe("ok")
        if (!result.ok || classified.kind !== "ok") return
        expect(result.value).toEqual({
            destination: classified.normalized,
            amount,
        })
        expect(Object.keys(result.value).sort()).toEqual(["amount", "destination"])
    })

    test.each(WIDE_CHAINS)("preserves base units above MAX_SAFE_INTEGER on %s", chain => {
        const amount = ((1n << 53n) + 3n).toString()
        const result = preparePay(ready(chain), VALID_ADDRESS[chain], amount)
        expect(result.ok).toBe(true)
        if (!result.ok) return
        expect(result.value.amount).toBe("9007199254740995")
        expect(result.value.amount).not.toBe(String(Number(amount)))
    })

    test.each(CHAIN_LIST)("rejects a disconnected provider on %s", chain => {
        const state = { ...ready(chain), connected: false }
        expectFailure(preparePay(state, VALID_ADDRESS[chain], "1"), "PROVIDER_NOT_READY", chain)
    })

    test.each(CHAIN_LIST)("rejects a connected flag with no provider object on %s", chain => {
        const state = { ...ready(chain), providerPresent: false }
        expectFailure(preparePay(state, VALID_ADDRESS[chain], "1"), "PROVIDER_NOT_READY", chain)
    })

    test.each(CHAIN_LIST)("rejects a missing wallet on %s", chain => {
        expectFailure(
            preparePay(ready(chain, false), VALID_ADDRESS[chain], "1"),
            "WALLET_NOT_CONNECTED",
            chain,
        )
    })

    test("validation order is readiness, then destination, then amount", () => {
        const zeroAndBroke = preparePay(
            { ...ready("evm"), connected: false },
            ZERO_ADDRESS.evm,
            "0",
        )
        expectFailure(zeroAndBroke, "PROVIDER_NOT_READY", "evm")
        expectFailure(preparePay(ready("evm"), ZERO_ADDRESS.evm, "0"), "ZERO_ADDRESS", "evm")
        expectFailure(preparePay(ready("evm"), VALID_ADDRESS.evm, "0"), "NON_POSITIVE_AMOUNT", "evm")
    })

    test.each(CHAIN_LIST)("rejects an empty RPC object on %s", chain => {
        expectFailure(acceptRpc(chain, {}), "MALFORMED_RPC", chain)
        expectFailure(acceptRpc(chain, null), "MALFORMED_RPC", chain)
        expectFailure(acceptRpc(chain, []), "MALFORMED_RPC", chain)
    })

    test.each(CHAIN_LIST)("rejects the chain's malformed RPC payload on %s", chain => {
        const result = acceptRpc(chain, MALFORMED_RPC[chain])
        expectFailure(result, "MALFORMED_RPC", chain)
        expect(JSON.stringify(result)).not.toContain('"connected":true')
    })

    test("NaN chain id is malformed on EVM and TEN", () => {
        expectFailure(acceptRpc("evm", { chainId: Number.NaN }), "MALFORMED_RPC", "evm")
        expectFailure(acceptRpc("ten", { chainId: Number.NaN }), "MALFORMED_RPC", "ten")
    })

    test.each(CHAIN_LIST)("reports an RPC error payload as unavailable on %s", chain => {
        const result = acceptRpc(chain, { error: "timeout" })
        expectFailure(result, "RPC_UNAVAILABLE", chain)
        expect(JSON.stringify(result)).not.toContain("Not implemented")
    })

    test.each(CHAIN_LIST)("accepts a healthy RPC payload on %s", chain => {
        const result = acceptRpc(chain, HEALTHY_RPC[chain])
        expect(result.ok).toBe(true)
        if (!result.ok) return
        expect(result.operation).toBe("connect")
        expect(result.value.networkId.length).toBeGreaterThan(0)
        expect(result).not.toHaveProperty("code")
        expect(JSON.parse(JSON.stringify(result))).toEqual(result)
    })

    test("connect results do not echo the provider URL", () => {
        const url = "http://rpc.example.invalid/path"
        const good = acceptRpc("evm", { chainId: 1, rpcUrl: url })
        const bad = acceptRpc("evm", { chainId: 0, rpcUrl: url })
        expect(JSON.stringify(good)).not.toContain(url)
        expect(JSON.stringify(bad)).not.toContain(url)
    })

    test("a failed BTC fee read does not substitute 1 sat/vbyte", () => {
        // src/multichain/core/btc.ts:450-452 returns SAT_PER_VBYTE from catch.
        const result = feeEstimate("btc", { error: "fee endpoint down" })
        expectFailure(result, "RPC_UNAVAILABLE", "btc")
        expect(JSON.stringify(result)).not.toContain('"fee"')
    })

    test("balance reads reject a zero account and do not invent zero", () => {
        expectFailure(
            readBalance(ready("xrpl"), ZERO_ADDRESS.xrpl, "10"),
            "ZERO_ADDRESS",
            "xrpl",
        )
        expectFailure(readBalance(ready("xrpl"), VALID_ADDRESS.xrpl, null), "MALFORMED_RPC", "xrpl")
        // src/multichain/core/xrp.ts:127-135 casts a balance array to string.
        const listed = readBalance(ready("xrpl"), VALID_ADDRESS.xrpl, [{ currency: "XRP", value: "1" }])
        expectFailure(listed, "MALFORMED_RPC", "xrpl")
        expect(JSON.stringify(listed)).not.toContain("[object Object]")
        const zeroObserved = readBalance(ready("xrpl", false), VALID_ADDRESS.xrpl, "0")
        expect(zeroObserved.ok).toBe(true)
        if (zeroObserved.ok) expect(zeroObserved.value.balance).toBe("0")
    })

    test.each(CHAIN_LIST)("accepts a canonical payment intent on %s", chain => {
        const result = preparePay(ready(chain), VALID_ADDRESS[chain], "1")
        expect(result.ok).toBe(true)
        if (!result.ok) return
        expect(result.value.amount).toBe("1")
        expect(result.value.destination.length).toBeGreaterThan(0)
        expect(result.value).not.toHaveProperty("signature")
        expect(result.value).not.toHaveProperty("hash")
        expect(Object.keys(result.value).sort()).toEqual(["amount", "destination"])
    })

    test("failure results are not the legacy silent sentinels", () => {
        // false: connect catch paths. null: SOLANA.getInstance (solana.ts:400-402).
        // "": NEAR receiverId, IBC toAddress, XRPL Destination.
        // "Not implemented": ten.ts:47-50. {}: tron.ts:285-286.
        const sentinels: unknown[] = [false, null, undefined, "", "Not implemented", {}, []]
        for (const chain of CHAIN_LIST) {
            const result = preparePay(ready(chain), "", "1")
            expect(result.ok).toBe(false)
            for (const sentinel of sentinels) {
                expect(result).not.toEqual(sentinel)
            }
            expect(typeof result).toBe("object")
        }
    })

    test("zero-payload encodings match the contract vectors", () => {
        expect(encodeBech32("cosmos", new Array(20).fill(0))).toBe(ZERO_ADDRESS.ibc)
        expect(encodeBech32("erd", new Array(32).fill(0))).toBe(ZERO_ADDRESS.multiversx)
        expect(encodeBech32("cosmos", [1, ...new Array(19).fill(0)])).toBe(VALID_ADDRESS.ibc)
        expect(encodeBech32("erd", [1, ...new Array(31).fill(0)])).toBe(VALID_ADDRESS.multiversx)
        const cosmos = decodeBech32(ZERO_ADDRESS.ibc)
        const erd = decodeBech32(ZERO_ADDRESS.multiversx)
        expect(cosmos?.bytes.every(byte => byte === 0)).toBe(true)
        expect(erd?.bytes.every(byte => byte === 0)).toBe(true)
        expect(erd?.bytes).toHaveLength(32)
        expect(cosmos?.bytes).toHaveLength(20)

        const tronZero = tronBase58Check(Buffer.concat([Buffer.from([0x41]), Buffer.alloc(20)]))
        expect(tronZero).toBe(ZERO_ADDRESS.tron)
        const tronOne = tronBase58Check(
            Buffer.concat([Buffer.from([0x41]), Buffer.from([1]), Buffer.alloc(19)]),
        )
        expect(tronOne).toBe(VALID_ADDRESS.tron)

        expect(tonFriendly(0x11, 0, Buffer.alloc(32))).toBe(ZERO_ADDRESS.ton)
        expect(tonFriendly(0x51, 0, Buffer.alloc(32))).toBe(
            "UQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJKZ",
        )
    })
})
