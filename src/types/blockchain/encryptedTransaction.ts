import { RsaPublicKey } from "@/types/keyMaterial"

export interface EncryptedTransaction { // NOTE Ideally this structure should be used for the database as well
    hash: string
    encryptedHash: string // ? is it right ?
    encryptedTransaction: string // ? is it right ?
    blockNumber: number
    L2PS: RsaPublicKey // id of the L2PS that encrypted the transaction
}