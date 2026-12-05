/**
 * Regression tests for cache tag lists: concurrent writers, tag lifetime,
 * and tag values that are not key lists. Memory and Deno KV only.
 */

import { assert, assertEquals, assertRejects } from 'jsr:@std/assert@^1.0.0';
import { createStore, type StoreInstance } from '../src/lib/store/mod.ts';
import { type CacheStore, createCache } from '../src/lib/cache/mod.ts';

const PREFIX = 'codexa_cache::tags:';
const tagKeyOf = (tag: string) => `${PREFIX}_tag:${tag}`;

async function withStores(
	run: (store: StoreInstance, label: string) => Promise<void>,
) {
	for (const mode of ['memory', 'kv'] as const) {
		const store = await createStore({
			mode,
			kvPath: ':memory:',
			fallbackToMemory: false,
		});
		try {
			await run(store, mode);
		} finally {
			await store.close();
		}
	}
}

Deno.test('cache: concurrent sets on one tag keep every key', async () => {
	await withStores(async (store, mode) => {
		const cache = createCache('tags', { store });
		const keys = Array.from({ length: 25 }, (_, index) => `k${index}`);
		await Promise.all(
			keys.map((key) =>
				cache.set(key, key, { ttl: 60, tags: ['shared'] })
			),
		);
		const tracked = await store.get<string[]>(tagKeyOf('shared'));
		assertEquals(tracked?.length, keys.length, mode);
		assertEquals(
			await cache.invalidateTag('shared'),
			keys.length + 1,
			mode,
		);
		for (const key of keys) assertEquals(await cache.has(key), false, mode);
		assertEquals(await store.exists(tagKeyOf('shared')), 0, mode);
	});
});

Deno.test('cache: a tag never expires before the entries it tracks', async () => {
	await withStores(async (store, mode) => {
		const cache = createCache('tags', { store });
		const tk = tagKeyOf('t');

		await cache.set('long', 1, { ttl: 600, tags: ['t'] });
		assert((await store.ttl(tk)) >= 659, mode);
		// A shorter entry never shortens the tag.
		await cache.set('short', 2, { ttl: 10, tags: ['t'] });
		assert((await store.ttl(tk)) >= 659, mode);

		// A key already in the list still refreshes the tag ttl.
		await cache.set('short', 2, { ttl: 5000, tags: ['t'] });
		assert((await store.ttl(tk)) >= 5059, mode);
		assertEquals((await store.get<string[]>(tk))?.length, 2, mode);
	});
});

Deno.test('cache: a tag tracking an entry without expiry never expires', async () => {
	await withStores(async (store, mode) => {
		const cache = createCache('tags', { store, defaultTtl: 30 });
		const tk = tagKeyOf('forever');
		await cache.set('a', 1, { tags: ['forever'] });
		assert((await store.ttl(tk)) > 0, mode);
		await cache.set('b', 2, { ttl: 0, tags: ['forever'] });
		assertEquals(await store.ttl(tk), -1, mode);
		// A later entry with a ttl keeps the tag without expiry.
		await cache.set('c', 3, { ttl: 10, tags: ['forever'] });
		assertEquals(await store.ttl(tk), -1, mode);
		assertEquals(await cache.invalidateTag('forever'), 4, mode);
	});
});

Deno.test('cache: a tag value that is not a key list is removed safely', async () => {
	await withStores(async (store, mode) => {
		const cache = createCache('tags', { store });
		// Single letter keys that a spread string would have deleted.
		for (const key of ['a', 'b', 'c']) await store.set(key, key);
		await store.set(tagKeyOf('bad'), 'abc');
		await store.set(tagKeyOf('mixed'), ['a', 1]);

		assertEquals(await cache.invalidateTag('bad'), 0, mode);
		assertEquals(await cache.invalidateTag('mixed'), 0, mode);
		assertEquals(await store.exists('a', 'b', 'c'), 3, mode);
		assertEquals(
			await store.exists(tagKeyOf('bad'), tagKeyOf('mixed')),
			0,
			mode,
		);

		// A tagged set over a bad tag value starts a fresh list.
		await store.set(tagKeyOf('bad'), 'abc');
		await cache.set('x', 1, { tags: ['bad'] });
		assertEquals(await store.get(tagKeyOf('bad')), [`${PREFIX}x`], mode);
	});
});

Deno.test('cache: a store without addToSet or take still keeps every key', async () => {
	const inner = await createStore({ mode: 'memory' });
	try {
		// Only the five methods CacheStore has always required.
		const minimal: CacheStore = {
			get: (key) => inner.get(key),
			set: (key, value, options) => inner.set(key, value, options),
			del: (...keys) => inner.del(...keys),
			exists: (...keys) => inner.exists(...keys),
			keys: (pattern) => inner.keys(pattern),
		};
		const cache = createCache('tags', { store: minimal });
		const keys = Array.from({ length: 15 }, (_, index) => `m${index}`);
		await Promise.all(
			keys.map((key) => cache.set(key, key, { tags: ['shared'] })),
		);
		assertEquals(
			(await inner.get<string[]>(tagKeyOf('shared')))?.length,
			15,
		);
		assertEquals(await cache.invalidateTag('shared'), 16);
		assertEquals(await inner.keys(`${PREFIX}*`), []);

		await inner.set(tagKeyOf('bad'), 'xyz');
		assertEquals(await cache.invalidateTag('bad'), 0);
		assertEquals(await inner.exists(tagKeyOf('bad')), 0);
	} finally {
		await inner.close();
	}
});

Deno.test('cache: 400 concurrent tagged sets on one KV store all succeed', async () => {
	const dir = await Deno.makeTempDir();
	const store = await createStore({
		mode: 'kv',
		kvPath: `${dir}/kv.db`,
		fallbackToMemory: false,
	});
	try {
		const cache = createCache('tags', { store });
		const results = await Promise.allSettled(
			Array.from(
				{ length: 400 },
				(_, index) =>
					cache.set(`k${index}`, index, { ttl: 100, tags: ['T'] }),
			),
		);
		assertEquals(
			results.filter((result) => result.status === 'rejected').length,
			0,
		);
		assertEquals((await store.get<string[]>(tagKeyOf('T')))?.length, 400);
	} finally {
		await store.close();
		await Deno.remove(dir, { recursive: true });
	}
});

Deno.test('cache: an entry whose tag cannot be updated is not left cached', async () => {
	const inner = await createStore({ mode: 'memory' });
	try {
		const failing: CacheStore = {
			get: (key) => inner.get(key),
			set: (key, value, options) => inner.set(key, value, options),
			del: (...keys) => inner.del(...keys),
			exists: (...keys) => inner.exists(...keys),
			keys: (pattern) => inner.keys(pattern),
			addToSet: () => Promise.reject(new Error('tag write failed')),
		};
		const cache = createCache('tags', { store: failing });
		await assertRejects(
			() => cache.set('k', 1, { tags: ['t'] }),
			Error,
			'tag write failed',
		);
		assertEquals(await inner.exists(`${PREFIX}k`), 0);
		// Without tags nothing changes.
		await cache.set('plain', 1);
		assertEquals(await cache.get('plain'), 1);
	} finally {
		await inner.close();
	}
});
