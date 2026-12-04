/**
 * @module @codexa/core
 *
 * Configuration, storage, logging, providers, and utilities for Deno applications.
 *
 * Use focused subpath imports for the capabilities your application needs.
 *
 * ```ts
 * import { createStore } from '@codexa/core/store'
 * import { createCache } from '@codexa/core/cache'
 * import { createStorageManager } from '@codexa/core/storage'
 * import { defineModel, field } from '@codexa/core/model'
 * import { env } from '@codexa/core/config'
 * import { createLogger } from '@codexa/core/logger'
 * import { zod } from '@codexa/core/providers/zod'
 * ```
 */

/** Current package version published by this source tree. */
export const CODEXA_CORE_VERSION = '2.2.0';

/** Public subpath module names exported by `@codexa/core`. */
export type CodexaCoreModule =
	| 'config'
	| 'store'
	| 'cache'
	| 'storage'
	| 'model'
	| 'providers'
	| 'logger'
	| 'zod'
	| 'crypto'
	| 'hash'
	| 'device'
	| 'ttl'
	| 'response'
	| 'query';

/** Public subpath modules available from this package. */
export const CODEXA_CORE_MODULES: readonly CodexaCoreModule[] = Object.freeze([
	'config',
	'store',
	'cache',
	'storage',
	'model',
	'providers',
	'logger',
	'zod',
	'crypto',
	'hash',
	'device',
	'ttl',
	'response',
	'query',
]);
