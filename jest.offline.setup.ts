import { assertNoFocusedOfflineTests } from './jest.focusedTests';

// A spec that exits with code 0 can silently terminate the remaining tests.
// Jest lets a spec call process.exit, which ends the whole run. With exit code
// 0 (as in the specs that bail out when FUNDED_MNEMONIC is unset) that is a
// green check with tests missing, so in the offline run it fails the spec.
process.exit = ((code?: number | string) => {
	throw new Error(`process.exit(${code ?? ''}) was called by a spec; the offline run does not allow it`);
}) as typeof process.exit;

// `.only` / `fit` / `fdescribe` / `ftest` skip every other case in that file
// and Jest still exits 0. This setup loads for the focused file itself, so
// the offline run fails even when no other suite is executed. One check per
// worker is enough: later files in the same process see the flag.
const proc = process as typeof process & {
	__demosOfflineFocusedGuard?: boolean;
};
if (!proc.__demosOfflineFocusedGuard) {
	proc.__demosOfflineFocusedGuard = true;
	assertNoFocusedOfflineTests();
}
