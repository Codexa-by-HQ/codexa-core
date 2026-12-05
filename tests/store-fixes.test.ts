/**
 * Regression tests for `addToSet` on memory and Deno KV, and for the KV
 * backend: the cleanup lifecycle, and expire, del and addToSet under
 * concurrent writers. No Redis is needed.
 */

import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0';
import { createStore } from '../src/lib/store/mod.ts';

type OpenKv = typeof Deno.openKv;

/**
 * Replaces Deno.openKv while `run` goes, so the store opens `make()`'s
 * database. Restored afterwards.
 */
async function withOpenKv(
	make: (open: OpenKv) => Promise<Deno.Kv>,
	run: () => Promise<void>,
) {
	const descriptor = Object.getOwnPropertyDescriptor(Deno, 'openKv')!;
	const original = Deno.openKv;
	const replacement: OpenKv = () => make(original);
	Object.defineProperty(Deno, 'openKv', {
		value: replacement,
		configurable: true,
		writable: true,
	});
	try {
		await run();
	} finally {
		Object.defineProperty(Deno, 'openKv', descriptor);
	}
}

/**
 * A real in-memory KV whose next `get` of `target` runs `hook` after the
 * read and before the caller sees it: another writer acting in between.
 */
function racingKv(real: Deno.Kv) {
	let hook: { target: string; run: () => Promise<unknown> } | null = null;
	const kv = new Proxy(real, {
		get(target, property) {
			if (property === 'get') {
				return async (key: Deno.KvKey) => {
					const result = await target.get(key);
					if (hook && key[1] === hook.target) {
						const pending = hook;
						hook = null;
						await pending.run();
					}
					return result;
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
	return {
		kv,
		race(target: string, run: () => Promise<unknown>) {
			hook = { target, run };
		},
	};
}

Deno.test('store: addToSet is atomic and keeps the longest expiry', async () => {
	for (const mode of ['memory', 'kv'] as const) {
		const store = await createStore({
			mode,
			kvPath: ':memory:',
			fallbackToMemory: false,
		});
		try {
			const results = await Promise.all(
				Array.from(
					{ length: 20 },
					(_, index) =>
						store.addToSet('set', `m${index % 10}`, { ttl: 30 }),
				),
			);
			assertEquals(results.filter(Boolean).length, 10, mode);
			assertEquals(
				(await store.get<string[]>('set'))?.sort(),
				Array.from({ length: 10 }, (_, i) => `m${i}`).sort(),
				mode,
			);
			await store.addToSet('set', 'm0', { ttl: 1000 });
			assert((await store.ttl('set')) > 900, mode);
			await store.addToSet('set', 'm0', { ttl: 5 });
			assert((await store.ttl('set')) > 900, mode);
			await store.addToSet('set', 'm1');
			assertEquals(await store.ttl('set'), -1, mode);
		} finally {
			await store.close();
		}
	}
});

Deno.test('store: a failing KV cleanup is logged, and stops once closed', async () => {
	const callbacks: (() => void)[] = [];
	const originalSetInterval = globalThis.setInterval;
	const originalClearInterval = globalThis.clearInterval;
	const cleared: unknown[] = [];
	let lists = 0;
	globalThis.setInterval = ((callback: () => void) => {
		callbacks.push(callback);
		return 4242;
	}) as unknown as typeof setInterval;
	globalThis.clearInterval = ((id: number) => {
		cleared.push(id);
	}) as unknown as typeof clearInterval;
	try {
		await withOpenKv(async (open) => {
			const real = await open(':memory:');
			return new Proxy(real, {
				get(target, property) {
					if (property === 'list') {
						return () => {
							lists++;
							throw new Deno.errors.BadResource('closed');
						};
					}
					const value = Reflect.get(target, property, target);
					return typeof value === 'function'
						? value.bind(target)
						: value;
				},
			});
		}, async () => {
			const store = await createStore({
				mode: 'kv',
				fallbackToMemory: false,
			});
			assertEquals(store.type, 'kv');
			assertEquals(callbacks.length, 1);
			// Before the fix this was an unhandled rejection that ended Deno.
			callbacks[0]();
			await new Promise((resolve) => setTimeout(resolve, 10));
			assertEquals(lists, 1);
			await store.close();
			assertEquals(cleared, [4242]);
			// A tick that was already queued does nothing once closed.
			callbacks[0]();
			await new Promise((resolve) => setTimeout(resolve, 10));
			assertEquals(lists, 1);
		});
	} finally {
		globalThis.setInterval = originalSetInterval;
		globalThis.clearInterval = originalClearInterval;
	}
});

Deno.test('store: KV close during a cleanup pass ends it quietly', async () => {
	const callbacks: (() => void)[] = [];
	const originalSetInterval = globalThis.setInterval;
	globalThis.setInterval = ((callback: () => void) => {
		callbacks.push(callback);
		return originalSetInterval(() => {}, 1_000_000);
	}) as unknown as typeof setInterval;
	let store;
	try {
		store = await createStore({ mode: 'kv', kvPath: ':memory:' });
	} finally {
		globalThis.setInterval = originalSetInterval;
	}
	for (let index = 0; index < 50; index++) {
		await store.set(`k${index}`, index, { ttl: 0.001 });
	}
	await new Promise((resolve) => setTimeout(resolve, 5));
	// A pass starts, and the store closes while it reads and deletes.
	callbacks[0]();
	await store.close();
	await new Promise((resolve) => setTimeout(resolve, 10));
});

Deno.test('store: KV expire never overwrites a concurrent set', async () => {
	let racer: ReturnType<typeof racingKv> | undefined;
	let real: Deno.Kv | undefined;
	await withOpenKv(async (open) => {
		real = await open(':memory:');
		racer = racingKv(real);
		return racer.kv;
	}, async () => {
		const store = await createStore({
			mode: 'kv',
			fallbackToMemory: false,
		});
		try {
			await store.set('k', 'old');
			// Between expire's read and its write, another writer sets k.
			racer!.race('k', () => real!.set(['store', 'k'], { value: 'new' }));
			assertEquals(await store.expire('k', 100), 1);
			assertEquals(await store.get('k'), 'new');
			const ttl = await store.ttl('k');
			assert(ttl > 90 && ttl <= 100, `ttl ${ttl}`);
		} finally {
			await store.close();
		}
	});
});

Deno.test('store: KV del counts a key another writer removed as not deleted', async () => {
	let racer: ReturnType<typeof racingKv> | undefined;
	let real: Deno.Kv | undefined;
	await withOpenKv(async (open) => {
		real = await open(':memory:');
		racer = racingKv(real);
		return racer.kv;
	}, async () => {
		const store = await createStore({
			mode: 'kv',
			fallbackToMemory: false,
		});
		try {
			await store.set('k', 1);
			racer!.race('k', () => real!.delete(['store', 'k']));
			assertEquals(await store.del('k'), 0);

			// Concurrent deletes of one key count it once.
			await store.set('k', 2);
			const counts = await Promise.all([store.del('k'), store.del('k')]);
			assertEquals(counts[0] + counts[1], 1);

			// A key set again between del's read and write is not removed
			// with the old version's check: the retry removes the new one.
			await store.set('k', 3);
			racer!.race('k', () => real!.set(['store', 'k'], { value: 4 }));
			assertEquals(await store.del('k'), 1);
			assertEquals(await store.get('k'), null);
		} finally {
			await store.close();
		}
	});
});

Deno.test('store: KV read-then-write keeps retrying past many conflicts', async () => {
	// Every commit reports a conflict while `conflicts` is above zero, as
	// writers in other processes would cause.
	let conflicts = 0;
	let commits = 0;
	await withOpenKv(async (open) => {
		const real = await open(':memory:');
		return new Proxy(real, {
			get(target, property) {
				if (property === 'atomic') {
					return () => {
						const op = target.atomic();
						const wrapper = {
							check: (
								...checks: Deno.AtomicCheck[]
							) => (op.check(...checks), wrapper),
							set: (
								key: Deno.KvKey,
								value: unknown,
								options?: { expireIn?: number },
							) => (op.set(key, value, options), wrapper),
							delete: (
								key: Deno.KvKey,
							) => (op.delete(key), wrapper),
							commit: () => {
								commits++;
								if (conflicts > 0) {
									conflicts--;
									return Promise.resolve({ ok: false });
								}
								return op.commit();
							},
						};
						return wrapper;
					};
				}
				const value = Reflect.get(target, property, target);
				return typeof value === 'function' ? value.bind(target) : value;
			},
		});
	}, async () => {
		const store = await createStore({
			mode: 'kv',
			fallbackToMemory: false,
		});
		try {
			// More conflicts than the old cap of 64 attempts.
			conflicts = 70;
			assertEquals(await store.addToSet('set', 'a', { ttl: 60 }), true);
			assertEquals(await store.get('set'), ['a']);
			assertEquals(commits, 71);

			await store.set('k', 1);
			conflicts = 10;
			assertEquals(await store.expire('k', 60), 1);
			conflicts = 10;
			assertEquals(await store.del('k'), 1);
			assertEquals(conflicts, 0);

			// Callers in one process queue per key instead of conflicting.
			commits = 0;
			const added = await Promise.all(
				Array.from(
					{ length: 50 },
					(_, index) => store.addToSet('queued', `m${index}`),
				),
			);
			assert(added.every(Boolean));
			assertEquals(commits, 50);
			assertEquals((await store.get<string[]>('queued'))?.length, 50);
		} finally {
			await store.close();
		}
	});
});
