// Browser stand-in for Node's `url`: the SDK and its dependencies only call
// fileURLToPath / pathToFileURL on their Node code paths.
const nodeOnly = name => () => {
    throw new Error(`url.${name} is not available in a browser build`)
}

export const URL = globalThis.URL
export const URLSearchParams = globalThis.URLSearchParams
export const fileURLToPath = nodeOnly("fileURLToPath")
export const pathToFileURL = nodeOnly("pathToFileURL")
export default { URL, URLSearchParams, fileURLToPath, pathToFileURL }
