/**
 * Regression tests for `Environment.loadEnv` file precedence and the
 * `Environment.number` helper.
 */

import { assertEquals } from 'jsr:@std/assert@^1.0.0';
import { Environment } from '../src/config/env.ts';

const PREFIX = 'CODEXA_ENV_FIX_';
const k = (name: string) => `${PREFIX}${name}`;

function clearTestVars(): void {
	for (const key of Object.keys(Deno.env.toObject())) {
		if (key.startsWith(PREFIX)) Deno.env.delete(key);
	}
}

async function silence<T>(fn: () => Promise<T>): Promise<T> {
	const methods = ['debug', 'info', 'warn', 'error'] as const;
	const originals = methods.map((m) => console[m]);
	for (const m of methods) console[m] = () => {};
	try {
		return await fn();
	} finally {
		methods.forEach((m, i) => (console[m] = originals[i]));
	}
}

Deno.test('config/env: later files override earlier ones, system env wins', async () => {
	clearTestVars();
	const dir = await Deno.makeTempDir();
	const first = `${dir}/.env`;
	const second = `${dir}/.env.local`;
	await Deno.writeTextFile(
		first,
		[
			`${k('ONLY_FIRST')}=first`,
			`${k('BOTH')}=first`,
			`${k('SYSTEM')}=first`,
		].join('\n'),
	);
	await Deno.writeTextFile(
		second,
		[
			`${k('ONLY_SECOND')}=second`,
			`${k('BOTH')}=second`,
			`${k('SYSTEM')}=second`,
		].join('\n'),
	);
	Deno.env.set(k('SYSTEM'), 'system');

	try {
		const e = new Environment();
		const cfg = await silence(() =>
			e.loadEnv({ paths: [first, `${dir}/missing.env`, second] })
		) as Record<string, string>;

		assertEquals(cfg[k('ONLY_FIRST')], 'first');
		assertEquals(cfg[k('ONLY_SECOND')], 'second');
		assertEquals(cfg[k('BOTH')], 'second');
		assertEquals(cfg[k('SYSTEM')], 'system');
		assertEquals(e.get(k('BOTH')), 'second');

		// File values are exported for keys absent from the system env,
		// using the merged (later-wins) value; system values are untouched.
		assertEquals(Deno.env.get(k('BOTH')), 'second');
		assertEquals(Deno.env.get(k('ONLY_FIRST')), 'first');
		assertEquals(Deno.env.get(k('ONLY_SECOND')), 'second');
		assertEquals(Deno.env.get(k('SYSTEM')), 'system');

		// A second call (e.g. a plugin loading only '.env') sees earlier exports
		// as system env: overrides are kept and nothing is dropped.
		const cfg2 = await silence(() =>
			e.loadEnv({ paths: [first] })
		) as Record<string, string>;
		assertEquals(cfg2[k('BOTH')], 'second');
		assertEquals(cfg2[k('ONLY_SECOND')], 'second');
		assertEquals(cfg2[k('ONLY_FIRST')], 'first');
		assertEquals(cfg2[k('SYSTEM')], 'system');
		assertEquals(Deno.env.get(k('BOTH')), 'second');
		assertEquals(Deno.env.get(k('ONLY_SECOND')), 'second');
	} finally {
		clearTestVars();
		await Deno.remove(dir, { recursive: true });
	}
});

Deno.test('config/env: later files can expand ${VAR} from earlier files', async () => {
	clearTestVars();
	const dir = await Deno.makeTempDir();
	const a = `${dir}/a.env`;
	const b = `${dir}/b.env`;
	await Deno.writeTextFile(a, `${k('HOST')}=hostA\n`);
	await Deno.writeTextFile(
		b,
		[
			`${k('URL')}=\${${k('HOST')}}/path`,
			`${k('SYS_URL')}=\${${k('SYSTEM')}}/x`,
		].join('\n'),
	);
	Deno.env.set(k('SYSTEM'), 'sys');
	try {
		const e = new Environment();
		const cfg = await silence(() => e.loadEnv({ paths: [a, b] })) as Record<
			string,
			string
		>;
		assertEquals(cfg[k('URL')], 'hostA/path');
		assertEquals(cfg[k('SYS_URL')], 'sys/x');
		assertEquals(Deno.env.get(k('URL')), 'hostA/path');
	} finally {
		clearTestVars();
		await Deno.remove(dir, { recursive: true });
	}
});

Deno.test('config/env: number() falls back on empty or blank values', async () => {
	clearTestVars();
	Deno.env.set(k('EMPTY'), '');
	Deno.env.set(k('BLANK'), '   ');
	Deno.env.set(k('NUM'), ' 42 ');
	Deno.env.set(k('ZERO'), '0');
	Deno.env.set(k('BAD'), 'abc');
	try {
		const e = new Environment();
		await silence(() => e.loadEnv({ loadFiles: false }));
		assertEquals(e.number(k('EMPTY'), 7), 7);
		assertEquals(e.number(k('BLANK'), 7), 7);
		assertEquals(e.number(k('NUM'), 7), 42);
		assertEquals(e.number(k('ZERO'), 7), 0);
		assertEquals(e.number(k('BAD'), 7), 7);
		assertEquals(e.number(k('MISSING'), 7), 7);
	} finally {
		clearTestVars();
	}
});
