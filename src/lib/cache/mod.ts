/**
 * @module @codexa/core/cache
 *
 * Namespaced caching layer built on top of `@codexa/core/store`.
 *
 * @example
 * ```ts
 * import { createStore } from '@codexa/core/store';
 * import { createCache } from '@codexa/core/cache';
 *
 * const authStore = await createStore({ mode: 'memory' });
 * const userCache = createCache('users', { store: authStore });
 * await userCache.set('u123', userData, { ttl: 600, tags: ['user:u123'] });
 * const user = await userCache.get<User>('u123');
 * await userCache.invalidateTag('user:u123');
 * ```
 */

import { store as defaultStore } from '../store/mod.ts';
import type { IStore, StoreInstance } from '../store/mod.ts';
import { createLogger } from '../../utils/logger.ts';

const log = createLogger('Codexa:Cache');

/**
 * Minimal store contract required by a cache instance.
 *
 * The optional `addToSet` and `take` (every `@codexa/core/store` store has
 * them) keep tag lists atomic across processes. Without them, tag updates
 * run one at a time within this process only.
 */
export type CacheStore =
	& Pick<IStore, 'get' | 'set' | 'del' | 'exists' | 'keys'>
	& Partial<Pick<StoreInstance, 'addToSet' | 'take' | 'ttl'>>;

/** Options accepted by {@link createCache}. */
export interface CacheOptions {
	/** Default TTL in seconds for entries in this namespace (default: 300). */
	defaultTtl?: number;
	/** Key prefix override (default: `'codexa_cache::<namespace>:'`). */
	prefix?: string;
	/** Store instance used by this cache (default: application store facade). */
	store?: CacheStore;
}

export interface CacheSetOptions {
	/** TTL in seconds (default: namespace defaultTtl or 300, 0 = never). */
	ttl?: number;
	/**
	 * Tags for group invalidation. A tag outlives its entries by at least
	 * 60s, and never expires while it tracks an entry without expiry.
	 */
	tags?: string[];
}

/** Interface returned by {@link createCache}. */
export interface CacheNamespace {
	/** Get a cached value. Returns `null` if not found or expired. */
	get<T = unknown>(key: string): Promise<T | null>;
	/**
	 * Set a value with optional TTL and tags. If a tag update fails, the
	 * entry is removed and the error rethrown.
	 */
	set(key: string, value: unknown, options?: CacheSetOptions): Promise<void>;
	/** Delete a specific key. */
	del(key: string): Promise<void>;
	/** True if the key exists and has not expired. */
	has(key: string): Promise<boolean>;
	/**
	 * Cache-aside: get from cache, or compute + cache the result.
	 * @example
	 * ```ts
	 * const user = await userCache.getOrSet('u123', () => fetchUser('u123'), { ttl: 600 });
	 * ```
	 */
	getOrSet<T>(
		key: string,
		compute: () => Promise<T>,
		options?: CacheSetOptions,
	): Promise<T>;
	/**
	 * Invalidate all cache entries associated with a tag.
	 * Deletes both the tagged keys and the tag registry entry, and returns
	 * the count, registry entry included. A registry entry that is not a
	 * list of keys is removed and returns 0.
	 *
	 * @example
	 * await usersCache.invalidateTag('user:u1') // 3 (two keys and the tag)
	 */
	invalidateTag(tag: string): Promise<number>;
	/** Invalidate multiple tags at once. */
	invalidateTags(tags: string[]): Promise<number>;
	/** Delete all keys in this namespace. */
	flush(): Promise<number>;
}

/** Seconds a tag list outlives the entries it tracks. */
const TAG_TTL_MARGIN = 60;

/** Tag updates in progress per store and key, for stores without addToSet. */
const tagQueues = new WeakMap<object, Map<string, Promise<unknown>>>();

/** Runs `work` after every earlier tag update of the same store and key. */
async function oneAtATime<T>(
	owner: object,
	key: string,
	work: () => Promise<T>,
): Promise<T> {
	let queues = tagQueues.get(owner);
	if (!queues) {
		queues = new Map();
		tagQueues.set(owner, queues);
	}
	const previous = queues.get(key) ?? Promise.resolve();
	const run = previous.then(work, work);
	const settled = run.catch(() => undefined);
	queues.set(key, settled);
	try {
		return await run;
	} finally {
		if (queues.get(key) === settled) queues.delete(key);
	}
}

function isKeyList(value: unknown): value is string[] {
	return Array.isArray(value) &&
		value.every((item) => typeof item === 'string');
}

/**
 * Create a namespaced cache instance.
 * All keys are prefixed with `codexa_cache:<namespace>:` to avoid collisions.
 */
export function createCache(
	namespace: string,
	opts: CacheOptions = {},
): CacheNamespace {
	const defaultTtl = opts.defaultTtl ?? 300;
	const prefix = opts.prefix ?? `codexa_cache::${namespace}:`;
	const backingStore = opts.store ?? defaultStore;

	function prefixKey(key: string): string {
		return `${prefix}${key}`;
	}

	function tagKey(tag: string): string {
		return `${prefix}_tag:${tag}`;
	}

	/**
	 * Add a key to a tag list. Its ttl only grows, to at least the entry's
	 * ttl plus the margin, and is dropped once it tracks an entry without one.
	 */
	async function track(tk: string, fullKey: string, ttl: number) {
		const tagTtl = ttl > 0 ? ttl + TAG_TTL_MARGIN : 0;
		if (backingStore.addToSet) {
			await backingStore.addToSet(tk, fullKey, { ttl: tagTtl });
			return;
		}
		await oneAtATime(backingStore, tk, async () => {
			const stored = await backingStore.get<unknown>(tk);
			const keys = isKeyList(stored) ? [...stored] : [];
			if (!keys.includes(fullKey)) keys.push(fullKey);
			let nextTtl = tagTtl;
			if (nextTtl > 0 && isKeyList(stored) && backingStore.ttl) {
				const remaining = await backingStore.ttl(tk);
				if (remaining === -1) nextTtl = 0;
				else if (remaining > nextTtl) nextTtl = remaining;
			}
			await backingStore.set(
				tk,
				keys,
				nextTtl > 0 ? { ttl: nextTtl } : undefined,
			);
		});
	}

	/** Reads and removes a tag list, as one step when the store can. */
	async function takeTag(tk: string): Promise<unknown> {
		if (backingStore.take) return await backingStore.take<unknown>(tk);
		return await oneAtATime(backingStore, tk, async () => {
			const stored = await backingStore.get<unknown>(tk);
			if (stored !== null) await backingStore.del(tk);
			return stored;
		});
	}

	const ns: CacheNamespace = {
		async get<T = unknown>(key: string): Promise<T | null> {
			return await backingStore.get<T>(prefixKey(key));
		},

		async set(
			key: string,
			value: unknown,
			options?: CacheSetOptions,
		): Promise<void> {
			const ttl = options?.ttl ?? defaultTtl;
			const fullKey = prefixKey(key);
			await backingStore.set(fullKey, value, { ttl });
			if (options?.tags?.length) {
				try {
					for (const tag of options.tags) {
						await track(tagKey(tag), fullKey, ttl);
					}
				} catch (error) {
					// An entry its tag misses could never be invalidated by it
					try {
						await backingStore.del(fullKey);
					} catch (cleanupError) {
						log.warn(
							`Could not remove "${key}" after its tags failed`,
							cleanupError,
						);
					}
					throw error;
				}
			}
		},

		async del(key: string): Promise<void> {
			await backingStore.del(prefixKey(key));
		},

		async has(key: string): Promise<boolean> {
			const count = await backingStore.exists(prefixKey(key));
			return count > 0;
		},

		async getOrSet<T>(
			key: string,
			compute: () => Promise<T>,
			options?: CacheSetOptions,
		): Promise<T> {
			const cached = await backingStore.get<T>(prefixKey(key));
			if (cached !== null) return cached;
			const value = await compute();
			await ns.set(key, value, options);
			return value;
		},

		async invalidateTag(tag: string): Promise<number> {
			// Taken in one step, so a key added meanwhile is never lost
			const stored = await takeTag(tagKey(tag));
			if (!isKeyList(stored)) {
				if (stored !== null) {
					log.warn(
						`Tag "${tag}" did not hold a list of keys; it was removed.`,
					);
				}
				return 0;
			}
			if (stored.length === 0) return 0;
			// +1 for the tag list itself
			const deleted = await backingStore.del(...stored) + 1;
			log.debug(
				`Tag "${tag}" invalidated: ${stored.length} keys removed`,
			);
			return deleted;
		},

		async invalidateTags(tags: string[]): Promise<number> {
			let total = 0;
			for (const tag of tags) {
				total += await ns.invalidateTag(tag);
			}
			return total;
		},

		async flush(): Promise<number> {
			const keys = await backingStore.keys(`${prefix}*`);
			if (keys.length === 0) return 0;
			return await backingStore.del(...keys);
		},
	};

	return ns;
}

/** Global cache instance with no namespace (for quick one-off caching). */
export const cache: CacheNamespace = createCache('global');
