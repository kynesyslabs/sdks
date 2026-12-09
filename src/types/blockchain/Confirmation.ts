/* LICENSE

© 2023 by KyneSys Labs, licensed under CC BY-NC-ND 4.0

Full license text: https://creativecommons.org/licenses/by-nc-nd/4.0/legalcode
Human readable license: https://creativecommons.org/licenses/by-nc-nd/4.0/

KyneSys Labs: https://www.kynesys.xyz/

*/

import { Ed25519Material } from "@/types/keyMaterial"

export default class Confirmation {
    data: {
        validator: Ed25519Material
        tx_hash_validated: string
    }
    signature: Ed25519Material

    constructor() {
        this.data = {
            validator: null,
            tx_hash_validated: null,
        }
        this.signature = null
    }
}
