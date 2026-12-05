/**
 * Regression tests for the production JSON logger and `generateOtp`.
 */

import { assert, assertEquals, assertMatch } from 'jsr:@std/assert@^1.0.0';
import { createLogger } from '../src/utils/logger.ts';
import { generateOtp } from '../src/utils/crypto.ts';

function captureConsole(fn: () => void): string[] {
	const lines: string[] = [];
	const methods = ['debug', 'info', 'warn', 'error', 'log'] as const;
	const originals = methods.map((m) => console[m]);
	for (const m of methods) {
		console[m] = (...args: unknown[]) => {
			lines.push(args.map(String).join(' '));
		};
	}
	try {
		fn();
	} finally {
		methods.forEach((m, i) => (console[m] = originals[i]));
	}
	return lines;
}

Deno.test('utils/logger: production output survives circular refs, BigInt and Errors', () => {
	const log = createLogger('Fix', { production: true });
	const circular: Record<string, unknown> = { name: 'root' };
	circular.self = circular;
	circular.list = [circular, { parent: circular }];
	const err = new TypeError('boom');

	const lines = captureConsole(() => {
		log.info('circular', circular);
		log.info('bigint', { big: 12345678901234567890n });
		log.error('error', { err });
		log.error('top-level error', err);
		log.info('many', 1n, circular);
	});
	assertEquals(lines.length, 5);
	const entries = lines.map((l) => JSON.parse(l));

	assertEquals(entries[0].message, 'circular');
	assertEquals(entries[0].data.name, 'root');
	assertEquals(entries[0].data.self, '[Circular]');
	assertEquals(entries[0].data.list[0], '[Circular]');
	assertEquals(entries[0].data.list[1].parent, '[Circular]');

	assertEquals(entries[1].data.big, '12345678901234567890');

	assertEquals(entries[2].data.err.name, 'TypeError');
	assertEquals(entries[2].data.err.message, 'boom');
	assertMatch(entries[2].data.err.stack, /boom/);

	assertEquals(entries[3].data.name, 'TypeError');
	assertEquals(entries[3].data.message, 'boom');

	assertEquals(entries[4].data[0], '1');
	assertEquals(entries[4].data[1].self, '[Circular]');
});

Deno.test('utils/logger: shared (non-circular) references are kept', () => {
	const log = createLogger('Fix', { production: true });
	const shared = { id: 1 };
	const [line] = captureConsole(() =>
		log.info('shared', { a: shared, b: shared })
	);
	const entry = JSON.parse(line);
	assertEquals(entry.data, { a: { id: 1 }, b: { id: 1 } });
});

Deno.test('utils/logger: falls back to a minimal entry when serialization fails', () => {
	const log = createLogger('Fix', { production: true });
	const hostile = {
		toJSON() {
			throw new Error('nope');
		},
	};
	const lines = captureConsole(() => log.warn('hostile', hostile));
	assertEquals(lines.length, 1);
	const entry = JSON.parse(lines[0]);
	assertEquals(entry.level, 'warn');
	assertEquals(entry.module, 'Fix');
	assertEquals(entry.message, 'hostile');
	assert(typeof entry.timestamp === 'string');
});

Deno.test('utils/crypto: generateOtp rejects biased bytes (>= 250)', () => {
	const original = crypto.getRandomValues;
	// Bytes >= 250 must be skipped; the rest map to b % 10.
	const stream = [250, 255, 3, 251, 249, 252, 10, 253, 254, 7, 199, 0];
	let i = 0;
	crypto.getRandomValues = (<T extends ArrayBufferView | null>(arr: T): T => {
		const view = arr as unknown as Uint8Array;
		for (let j = 0; j < view.length; j++) {
			view[j] = stream[i++ % stream.length];
		}
		return arr;
	}) as typeof crypto.getRandomValues;
	try {
		assertEquals(generateOtp(6), '390790');
	} finally {
		crypto.getRandomValues = original;
	}
	const otp = generateOtp(8);
	assertMatch(otp, /^\d{8}$/);
	assertEquals(generateOtp(0), '');
});
