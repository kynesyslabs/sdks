import * as fs from "fs"
import { dataManipulation } from "@/utils"
import { Ed25519Material } from "@/types/keyMaterial"

export type Address = `0x${string}`
export type Key = Ed25519Material | Address // gitleaks:allow
