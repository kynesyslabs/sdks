/* LICENSE

© 2023 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/


export interface BundleContent {
    type: string
    message: string
    sender: unknown
    receiver: unknown
    timestamp: number
    /** Step payload. The shape depends on `type`. */
    data: unknown
    extra: string
}

export interface Bundle {
    content: BundleContent
    hash: string
    signature: unknown
}
