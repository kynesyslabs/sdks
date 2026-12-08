// A spec that exits with code 0 can silently terminate the remaining tests.
process.exit = ((code?: number | string) => {
	throw new Error(`process.exit(${code ?? ''}) was called by a spec; the offline run does not allow it`);
}) as typeof process.exit;
