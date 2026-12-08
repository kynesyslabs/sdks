import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

import { NETWORKED_SPECS } from './jest.offline.config';

/**
 * Focused Jest tests (`.only`, `fit`, `fdescribe`, `ftest`) skip every other
 * case in the file and the run can still exit 0. The offline setup refuses
 * them before those cases disappear from CI.
 */
const TEST_FILE = /\.(spec|test)\.[jt]sx?$/;

const FOCUSED =
	/(?:^|[^\w.])(?:(?:describe|it|test)\s*(?:\.\s*concurrent\s*)?\.\s*only\b|f(?:describe|it|test)\b\s*(?:\.\s*each\s*)?\()/g;

type Mode = 'code' | 'line' | 'block' | 'sq' | 'dq' | 'tmpl';

interface Frame {
	mode: Mode;
	/** Brace depth for code inside a template interpolation. Null at the root. */
	depth: number | null;
}

/** Blank comments and string/template text so a mention of `.only` is not a call. */
export function maskNonCode(source: string): string {
	const out: string[] = [];
	const stack: Frame[] = [{ mode: 'code', depth: null }];
	let i = 0;

	const blank = (ch: string) => {
		out.push(ch === '\n' ? '\n' : ' ');
	};

	while (i < source.length) {
		const frame = stack[stack.length - 1];
		const c = source[i];
		const next = source[i + 1];

		if (frame.mode === 'line') {
			if (c === '\n') {
				stack.pop();
				out.push('\n');
			} else {
				blank(c);
			}
			i++;
			continue;
		}

		if (frame.mode === 'block') {
			if (c === '*' && next === '/') {
				out.push(' ', ' ');
				i += 2;
				stack.pop();
				continue;
			}
			blank(c);
			i++;
			continue;
		}

		if (frame.mode === 'sq' || frame.mode === 'dq') {
			const quote = frame.mode === 'sq' ? "'" : '"';
			if (c === '\\') {
				blank(c);
				i++;
				if (i < source.length) {
					blank(source[i]);
					i++;
				}
				continue;
			}
			blank(c);
			i++;
			if (c === quote || c === '\n') stack.pop();
			continue;
		}

		if (frame.mode === 'tmpl') {
			if (c === '\\') {
				blank(c);
				i++;
				if (i < source.length) {
					blank(source[i]);
					i++;
				}
				continue;
			}
			if (c === '`') {
				blank(c);
				i++;
				stack.pop();
				continue;
			}
			if (c === '$' && next === '{') {
				out.push(' ', ' ');
				i += 2;
				stack.push({ mode: 'code', depth: 1 });
				continue;
			}
			blank(c);
			i++;
			continue;
		}

		if (c === '/' && next === '/') {
			out.push(' ', ' ');
			i += 2;
			stack.push({ mode: 'line', depth: null });
			continue;
		}
		if (c === '/' && next === '*') {
			out.push(' ', ' ');
			i += 2;
			stack.push({ mode: 'block', depth: null });
			continue;
		}
		if (c === "'") {
			blank(c);
			i++;
			stack.push({ mode: 'sq', depth: null });
			continue;
		}
		if (c === '"') {
			blank(c);
			i++;
			stack.push({ mode: 'dq', depth: null });
			continue;
		}
		if (c === '`') {
			blank(c);
			i++;
			stack.push({ mode: 'tmpl', depth: null });
			continue;
		}
		if (frame.depth !== null) {
			if (c === '{') frame.depth++;
			if (c === '}') {
				frame.depth--;
				if (frame.depth === 0) {
					blank(c);
					i++;
					stack.pop();
					continue;
				}
			}
		}
		out.push(c);
		i++;
	}

	return out.join('');
}

export interface FocusedMarker {
	line: number;
	column: number;
	text: string;
}

export function findFocusedMarkers(source: string): FocusedMarker[] {
	const masked = maskNonCode(source);
	const lines = source.split('\n');
	const hits: FocusedMarker[] = [];
	for (const match of masked.matchAll(new RegExp(FOCUSED.source, 'g'))) {
		const local = match[0].search(/[A-Za-z]/);
		const tokenAt = (match.index ?? 0) + (local === -1 ? 0 : local);
		const before = masked.slice(0, tokenAt);
		const line = before.split('\n').length;
		const column = tokenAt - (before.lastIndexOf('\n') + 1) + 1;
		hits.push({
			line,
			column,
			text: (lines[line - 1] ?? '').trim(),
		});
	}
	return hits;
}

function specFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		if (entry === 'node_modules' || entry === 'build') continue;
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) {
			out.push(...specFiles(path));
		} else if (TEST_FILE.test(entry)) {
			out.push(path);
		}
	}
	return out;
}

/** Repo-relative specs the offline config would execute. */
export function offlineSpecPaths(root = join(__dirname)): string[] {
	const denied = new Set<string>(NETWORKED_SPECS);
	return ['src', 'tests']
		.flatMap(dir => specFiles(join(root, dir)))
		.map(path => relative(root, path).split('\\').join('/'))
		.filter(path => !denied.has(path))
		.sort((left, right) => {
			if (left < right) return -1;
			if (left > right) return 1;
			return 0;
		});
}

export interface FocusedViolation extends FocusedMarker {
	file: string;
}

export function focusedTestViolations(root = join(__dirname)): FocusedViolation[] {
	const violations: FocusedViolation[] = [];
	for (const file of offlineSpecPaths(root)) {
		const source = readFileSync(join(root, file), 'utf8');
		for (const marker of findFocusedMarkers(source)) {
			violations.push({ file, ...marker });
		}
	}
	return violations;
}

export function assertNoFocusedOfflineTests(root = join(__dirname)): void {
	const violations = focusedTestViolations(root);
	if (violations.length === 0) return;
	const lines = violations.map(v => `${v.file}:${v.line}:${v.column} ${v.text}`);
	throw new Error(
		[
			'Focused tests (.only, fit, fdescribe, ftest) fail the offline run.',
			'They skip other cases and the process can still exit 0.',
			...lines,
		].join('\n'),
	);
}
