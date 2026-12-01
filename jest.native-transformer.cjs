/**
 * Transpile the native package for Jest without the root tsconfig.
 *
 * `packages/demos-native` typechecks with its own ES2022 config. The root
 * config's lib cannot, and ts-jest reports those diagnostics as suite
 * failures. `transpileModule` only strips types. `tsc -p packages/demos-native`
 * remains the typecheck for this package.
 */
const ts = require("typescript")

module.exports = {
    process(source, filename) {
        const output = ts.transpileModule(source, {
            fileName: filename,
            compilerOptions: {
                module: ts.ModuleKind.CommonJS,
                target: ts.ScriptTarget.ES2022,
                esModuleInterop: true,
                strict: false,
            },
        })
        return { code: output.outputText }
    },
}
