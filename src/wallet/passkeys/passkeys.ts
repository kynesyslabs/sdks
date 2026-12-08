import { exec } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

// Wrapped at call time: in a browser bundle `exec` is an empty stub, and
// promisify throws on it while the module loads.
const execAsync = (command: string) => promisify(exec)(command);

export class PasskeyGenerator {
    private scriptPath: string;

    constructor() {
        // Assuming the generate.sh script is in the same directory as this file
        // Resolved here, not at import: the root entry pulls this module into
        // browser bundles, where `url` is a polyfill without fileURLToPath.
        const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
        this.scriptPath = path.join(moduleDirectory, 'hmywallet/generate.sh');
    }

    /**
     * Generates passkeys using the generate.sh script
     * @param outputDir The directory where the passkeys should be generated
     * @param count Number of passkeys to generate (optional, defaults to 1)
     * @returns Promise<void>
     */
    async generate(): Promise<string> {
        try {

            // Execute the generate.sh script with the provided parameters
            const { stdout, stderr } = await execAsync(
                `bash "${this.scriptPath}"`
            );

            if (stderr) {
                throw new Error(`Script execution error: ${stderr}`);
            }

            // Log success message
            console.log(`Successfully generated a passkey!`);
            // Read the private key from the file
            const privateKey = fs.readFileSync('hmywallet/private_key.txt', 'utf8');
            fs.rmSync('hmywallet/private_key.txt');
            return privateKey;

        } catch (error) {
            console.error(`Error generating passkeys: ${error}`);
            throw error;
        }
    }
}
