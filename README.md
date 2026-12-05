# @codexa/core

[![JSR](https://jsr.io/badges/@codexa/core)](https://jsr.io/@codexa/core)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

Codexa Core provides backend essentials for Deno applications. Use it for typed
environment configuration, MongoDB and Redis connections, key-value storage,
caching, file storage, structured logging, and common server utilities.

## Install Codexa Core

```sh
deno add jsr:@codexa/core
```

Omit the version to install the latest stable release allowed by your Deno
dependency settings. `deno add` records a version range. For an existing
project, run `deno update @codexa/core` for compatible updates or
`deno update --latest @codexa/core` to include new major releases.

Use focused subpath imports to load the capabilities you need. The root module
exposes the Core version and public module list.

```ts
import { createLogger } from 'jsr:@codexa/core/logger'
import { createStore } from 'jsr:@codexa/core/store'

const log = createLogger('Sessions')
const sessions = await createStore({ mode: 'memory' })

try {
	await sessions.set('user:42', { active: true })
	log.info('Session saved')
} finally {
	await sessions.close()
}
```

For bare imports, add an import-map entry for each Core subpath you use. For example:

```json
{
	"imports": {
		"@codexa/core": "jsr:@codexa/core",
		"@codexa/core/logger": "jsr:@codexa/core/logger",
		"@codexa/core/store": "jsr:@codexa/core/store",
		"@codexa/core/config": "jsr:@codexa/core/config",
		"@codexa/core/providers/zod": "jsr:@codexa/core/providers/zod"
	}
}
```

The examples below use bare imports. Add their exact subpaths to your import map or use the corresponding `jsr:` specifiers directly.

## Core modules

| Import                   | Purpose                                                                   |
| ------------------------ | ------------------------------------------------------------------------- |
| `@codexa/core/config`    | Validate environment variables and configure MongoDB, Redis, and storage. |
| `@codexa/core/store`     | Use memory, Redis, or Deno KV for key-value storage.                      |
| `@codexa/core/cache`     | Add cache namespaces, TTLs, and tag-based invalidation to a store.        |
| `@codexa/core/storage`   | Manage files through local, S3, Cloudinary, or ImageKit adapters.         |
| `@codexa/core/model`     | Describe a MongoDB collection once and derive its API, filters, and policy data. |
| `@codexa/core/providers` | Access the third-party provider namespaces.                               |
| `@codexa/core/logger`    | Create structured loggers and child loggers.                              |
| `@codexa/core/zod`       | Access the existing Zod compatibility alias.                              |
| `@codexa/core/crypto`    | Generate IDs and hash or verify passwords.                                |
| `@codexa/core/hash`      | Compute SHA digests and HMAC signatures.                                  |
| `@codexa/core/device`    | Parse user-agent strings.                                                 |
| `@codexa/core/ttl`       | Parse and convert time-to-live values.                                    |
| `@codexa/core/response`  | Build response payloads and native HTTP responses.                        |
| `@codexa/core/query`     | Parse query strings.                                                      |

## Standalone Codexa packages

The Core 2.0 migration moves five features to their own JSR packages. Choose the packages your
application uses. The legacy subpaths shown here were available in
[Core 1.1.2](https://jsr.io/@codexa/core/1.1.2).

| Core 1.x import        | Standalone package                                 | Use it for                                                          |
| ---------------------- | -------------------------------------------------- | ------------------------------------------------------------------- |
| `@codexa/core/http`    | [@codexa/http](https://jsr.io/@codexa/http)        | Plugin-first HTTP, routing, middleware, and Fetch dispatch.         |
| `@codexa/core/bus`     | [@codexa/bus](https://jsr.io/@codexa/bus)          | Local and Redis-backed event delivery.                              |
| `@codexa/core/openapi` | [@codexa/openapi](https://jsr.io/@codexa/openapi)  | Generate OpenAPI documents from HTTP route metadata.                |
| `@codexa/core/sdk`     | [@codexa/sdk](https://jsr.io/@codexa/sdk)          | Generate typed Fetch clients from OpenAPI documents.                |
| `@codexa/core/cli`     | [@codexa/cli](https://jsr.io/@codexa/cli)          | Install plugins and generate or install SDKs from the command line. |

For example, add HTTP, Bus, and OpenAPI alongside Core:

```sh
deno add jsr:@codexa/http jsr:@codexa/bus jsr:@codexa/openapi
```

For programmatic SDK generation and the global CLI:

```sh
deno add jsr:@codexa/sdk
deno install --global --allow-read --allow-write --allow-run --name codexa jsr:@codexa/cli
codexa --help
```

HTTP takes the version header on each versioned route. For example, use
`scope.version('2.0.0', 'X-API-Version')`. The SDK generator takes an OpenAPI
document. To generate and install a client in one CLI command, export the
OpenAPI document from a local module and follow the [CLI guide](https://jsr.io/@codexa/cli).

Core has no package dependency on the five standalone modules. The published
CLI depends on SDK, SDK uses OpenAPI types, and OpenAPI uses HTTP types. Bus has
no Codexa package dependency. They can be installed alongside Core without a
circular dependency.

## Provider Re-exports

Codexa Core exposes the third-party packages it depends on through provider subpaths. Consumers can import them from `@codexa/core` instead of installing or mapping each dependency again.

```ts
import { zod } from '@codexa/core/providers/zod'
import { MongoClient } from '@codexa/core/providers/mongodb'
import Redis from '@codexa/core/providers/ioredis'
import qs from '@codexa/core/providers/qs'
import { createRouter } from '@codexa/core/providers/jetrouter'
import { UAParser } from '@codexa/core/providers/ua-parser-js'
import { join } from '@codexa/core/providers/path'
import { load } from '@codexa/core/providers/dotenv'
import { blake2b, bytesToHex } from '@codexa/core/providers/noble-hashes'
```

Dedicated provider subpaths:

| Import                                | Re-exports              |
| ------------------------------------- | ----------------------- |
| `@codexa/core/providers/path`         | `@std/path`             |
| `@codexa/core/providers/zod`          | `@zod/zod`              |
| `@codexa/core/providers/dotenv`       | `@std/dotenv`           |
| `@codexa/core/providers/ioredis`      | `ioredis`               |
| `@codexa/core/providers/mongodb`      | `mongodb`               |
| `@codexa/core/providers/qs`           | `qs`                    |
| `@codexa/core/providers/jetrouter`    | `jetrouter`             |
| `@codexa/core/providers/ua-parser-js` | `ua-parser-js`          |
| `@codexa/core/providers/noble-hashes` | `@noble/hashes` modules |

`@codexa/core/zod` remains available as a compatibility alias, but new code should prefer `@codexa/core/providers/zod`.

`@codexa/core/providers/jetrouter` exposes the raw JetRouter matcher. Use `createRouter()` from [@codexa/http](https://jsr.io/@codexa/http) to build route collections for HTTP plugins.

## Typed environment configuration

```ts
import { Environment } from '@codexa/core/config'
import { zod } from '@codexa/core/providers/zod'

const env = new Environment()
const config = await env.loadEnv({
	loadFiles: true,
	schema: zod.object({
		PORT: zod.coerce.number().default(8000),
		REDIS_URL: zod.string().optional(),
	}),
})

const port = config.PORT
```

With several files (`paths: ['.env', '.env.local']`), later files win, and the process environment wins over every file. File values are exported to `Deno.env` only for keys it does not already define.

## Logger

```ts
import { createLogger } from '@codexa/core/logger'

const log = createLogger('Api')
log.info('booting')
log.error('request failed', { requestId: 'r1' })
```

Set the log level and optional file output with logger configuration or environment variables such as LOG_LEVEL, LOG_FILE_ENABLED, and LOG_DIR.

With `createLogger(name, { production: true })`, each entry is one JSON line. Serialization never throws: circular references become `"[Circular]"`, BigInts become strings, and errors become `{ name, message, stack }`.

## MongoDB and Redis connections

Create and close connections with the application lifecycle.

```ts
import { createMongoDatabase, createRedisConnection } from '@codexa/core/config'

const mongo = createMongoDatabase('mongodb://localhost:27017/app')
const redis = createRedisConnection({ url: 'redis://localhost:6379' })

try {
	await mongo.connect()
	await redis.connect()
	const users = mongo.getDb().collection('users')
	await redis.getClient().set('service:ready', 'yes')
	console.log(await users.countDocuments())
} finally {
	await Promise.allSettled([mongo.disconnect(), redis.disconnect()])
}
```

## Store

Independent stores (recommended for plugins):

```ts
import { createStore } from '@codexa/core/store'

const authStore = await createStore({
	mode: 'redis',
	redisClient: redis.getClient(),
	keyPrefix: 'auth:',
})
const walletStore = await createStore({
	mode: 'kv',
	kvPath: './data/wallet.db',
	kvPrefix: 'wallet',
})
const temporaryStore = await createStore({ mode: 'memory' })

await authStore.set('session:u1', { userId: 'u1' }, { ttl: 900 })
await Promise.all([
	authStore.close(),
	walletStore.close(),
	temporaryStore.close(),
])
```

Named stores with centralized lifecycle management:

```ts
import { createStoreRegistry } from '@codexa/core/store'

const stores = createStoreRegistry()
const sessions = await stores.register('auth:sessions', {
	mode: 'redis',
	redisClient: redis.getClient(),
})
const authMetadata = await stores.register('auth:metadata', {
	mode: 'kv',
	kvPath: './data/auth.db',
	kvPrefix: 'auth',
})

await stores.closeAll()
```

Named registry stores automatically receive a `<name>:` key prefix unless `keyPrefix` is provided. This makes two logical stores safe on the same Redis database and scopes `flushdb()` to that store's keys. Direct `createStore()` calls can opt into the same protection with `keyPrefix`.

Injected Redis clients are caller-owned by default, so closing one plugin store does not disconnect other users of the client. Set `closeRedisClientOnClose: true` only when the store owns a dedicated client. The legacy `initializeStore()` API keeps its previous behavior and owns its Redis client unless explicitly configured otherwise.

Every store also has atomic `take()` (read and delete), `compareAndSet()`, and `addToSet()` (add a string to a list of unique strings). `addToSet()` only extends the key's expiry, and without a `ttl` the key never expires. On Deno KV, `addToSet()`, `expire()`, and `del()` on one key run one at a time within a process, and conflicts with other processes are retried until they succeed.

The original singleton API remains the default application-store shorthand:

```ts
import { initializeStore, store } from '@codexa/core/store'

await initializeStore({ mode: 'memory' })
await store.set('key', 'value')
```

Local Deno KV requires the unstable flag:

```bash
deno run --unstable-kv --allow-read --allow-write main.ts
```

## Cache

```ts
import { createCache } from '@codexa/core/cache'
import { createStore } from '@codexa/core/store'

const routeStore = await createStore({
	mode: 'redis',
	redisClient: redis.getClient(),
})
const usersCache = createCache('users', {
	defaultTtl: 300,
	store: routeStore,
})

const user = await usersCache.getOrSet(
	'u1',
	() => fetchUserFromDatabase('u1'),
	{ ttl: 600, tags: ['user:u1'] },
)

await usersCache.invalidateTag('user:u1')
```

Every cache captures its configured store instance. Different routers can use the same namespace with different stores without sharing data. Omitting `store` keeps the legacy default-store behavior.

Tag lists are updated atomically with the store's `addToSet()`, so concurrent `set()` calls with the same tag never lose a key. A tag list outlives its entries by at least 60 seconds, and never expires while it tracks an entry with `ttl: 0`. `invalidateTag()` takes the list in one step with `take()`. A tag value that is not a list of keys is removed, and nothing else is deleted.

## Storage

```ts
import { buildStorageConfig } from '@codexa/core/config'
import { createStorageManager } from '@codexa/core/storage'

const storage = createStorageManager(
	buildStorageConfig({
		STORAGE_PROVIDER: 'local',
		LOCAL_STORAGE_DIR: './uploads',
		LOCAL_BASE_URL: 'http://localhost:8000/uploads',
	}),
)

const uploaded = await storage.upload(new Uint8Array([1, 2, 3]), {
	folder: 'avatars',
	contentType: 'image/png',
	assetType: 'image',
})
```

Create as many storage managers as needed, or keep named managers in a registry:

```ts
import { createStorageRegistry } from '@codexa/core/storage'

const storages = createStorageRegistry()
const mediaStorage = storages.register('media', cloudinaryConfig)
const invoiceStorage = storages.register('invoices', s3Config)

await mediaStorage.upload(imageBytes, { folder: 'products' })
await invoiceStorage.upload(pdfBytes, { folder: 'invoices' })
```

Storage managers do not currently own long-lived connections, so `remove()` and `clear()` only remove registry references. A custom adapter with its own connection should expose and manage that connection in the plugin or app lifecycle that created it.

Create a direct client upload token on a provider that supports signed uploads, such as S3:

```ts
const token = await invoiceStorage.getSignedUploadUrl({
	folder: 'videos',
	contentType: 'video/mp4',
	assetType: 'video',
	expiresIn: 1800,
})
```

Provider notes:

- `STORAGE_PROVIDER` is case-insensitive. An unknown provider throws. `createStorageManager()` also throws when required credentials are missing, and names each one (e.g. `S3_SECRET_KEY`).
- Local keys stay inside `LOCAL_STORAGE_DIR`. Leading `/` and `\` are ignored, so `folder: '/avatars'` stays inside too. Keys with `..` segments, drive letters, or NUL bytes, or that resolve outside the directory, throw.
- With `S3_ENDPOINT` (R2, MinIO, ...), S3 uses path-style URLs (`<endpoint>/<bucket>/<key>`) and signs that full path. Without it, AWS virtual-hosted URLs are used.
- Cloudinary `isPublic: false` uploads use the `authenticated` type and return a key such as `image/authenticated/v1712345678/private/doc`. Pass that key to `getSignedUrl()`, `delete()`, and `exists()`. Cloudinary signed URLs never expire, so `expiresIn` is ignored (expiry needs Cloudinary token-based authentication).
- ImageKit `delete()` and `exists()` accept the upload `key` (file path) or `publicId` (file id). `customId` is the exact file name (no random suffix).
- `delete()` of a missing asset resolves on every provider. Local, Cloudinary, and ImageKit log a warning. S3 cannot tell, since its DELETE succeeds either way. Other failures (auth, network, 5xx) still throw.

## Plugin Resource Composition

HTTP plugins receive resources through their install config. The app (or the registry it creates) owns shared-resource cleanup. A plugin closes an instance it created.

```ts
import { createApp, definePlugin } from '@codexa/http'
import { type CacheNamespace, createCache } from '@codexa/core/cache'
import { createRedisConnection } from '@codexa/core/config'
import { createStoreRegistry, type StoreInstance } from '@codexa/core/store'
import { createEventBusRegistry, type IEventBus } from '@codexa/bus'

interface AuthResources {
	sessions: StoreInstance
	metadata: StoreInstance
	pageCache: CacheNamespace
	events: IEventBus
}

const authPlugin = definePlugin<'auth', AuthResources>({
	name: 'auth',
	setup(scope, resources) {
		scope.route({
			method: 'GET',
			path: '/session/:id',
			handler: async (ctx) => {
				const session = await resources.sessions.get(ctx.params.id)
				return ctx.json({ session })
			},
		})
	},
})

const redis = createRedisConnection({ url: Deno.env.get('REDIS_URL') })
await redis.connect()
const stores = createStoreRegistry()
const buses = createEventBusRegistry()
const sessions = await stores.register('auth:sessions', {
	mode: 'redis',
	redisClient: redis.getClient(),
})
const metadata = await stores.register('auth:metadata', {
	mode: 'kv',
	kvPath: './data/auth.db',
})
const events = await buses.register('auth')

const app = createApp().install(authPlugin, {
	sessions,
	metadata,
	pageCache: createCache('auth-pages', { store: metadata }),
	events,
})

app.onShutdown(async () => {
	await Promise.all([stores.closeAll(), buses.destroyAll()])
	await redis.disconnect()
})
```

## Models

`@codexa/core/model` describes one MongoDB collection once. Its API schemas, list filters, indexes, update writes, and the record kind oauth's policy engine needs are all derived from the same fields, so they cannot disagree.

```ts
import { defineModel, field, objectId, timestamps } from '@codexa/core/model'
import { zod as z } from '@codexa/core/providers/zod'

export const Shop = defineModel('shops', {
	account: field(objectId(), { belongsTo: 'account' }),
	sharedWith: field(z.array(objectId()).default([]), { belongsTo: 'user' }),
	title: field(z.string().min(1).max(200), { input: 'both', filter: true, sort: true, label: 'Title' }),
	address: field(z.object({
		city: z.string(),
		country: z.enum(['PK', 'US']).default('PK'),
		zip: z.string().optional(),
	}), { input: 'both' }),
	token: field(z.string(), { private: true }),
	...timestamps({ createdAt: { filter: true, sort: true } }),
}, {
	filters: {
		city: { field: 'address.city' },
		country: { field: 'address.country' },
		place: { fields: ['title', 'address.city'] },
	},
})
```

| Field note | Meaning |
| --- | --- |
| `input` | Which requests may set it: `create`, `update`, `both`, or `none` (default) |
| `private` | Never leaves the server: not returned, documented, filtered, or tested by policies |
| `filter`, `sort` | Lists may filter or sort by it. The filter type comes from the schema |
| `belongsTo` | The field names the record's `account` (tenant) or `user` (owner) |
| `policy` | Policy conditions may test it as `resource.<field>` |
| `label`, `help`, `ui` | How generated pages show it |
| `ref`, `index`, `inputSchema` | Another resource's id, an index, a different request schema |

What a model gives:

- `Shop.schema`, `Shop.view` (no private fields, plus `_id`), `Shop.create`, and `Shop.update`.
- `Shop.parseList(query)` and `Shop.toMongo(list)`: the list query `limit`, `offset`, `filters`, and `sort`, checked against the declared filters. Searching is a `text` filter with `contains`, there is no separate search parameter. `parseList()` reduces a `limit` above `list.maxPageSize` (default 100) to it, instead of refusing it. A number filter takes numbers or plain decimal text such as `-2.5`. A date filter takes an ISO year (`2024`), month (`2024-01`), date (`2024-01-31`), or date and time, and matches whole days in UTC.
- `Shop.recordKind(permissions)` for oauth's catalog, `Shop.indexes`, `Shop.projection`, `Shop.parseId()`, and `Shop.collection(db)`.

### Filters inside objects and lists

A filter in the model options reads a dot path. Its type and choices come from the schema at that path. A path inside a list of objects, such as `lines.sku`, matches when any element matches. `fields` searches several paths with one text value.

```json
[{ "columnId": "country", "type": "option", "operator": "is", "values": ["US"] }]
```

becomes `{ "$and": [{ "address.country": "US" }] }`. A path that the schema does not declare, a private field, or a segment that starts with `$` is refused when the model is defined.

### Updates of nested objects

In `Shop.update`, every key of an object field is optional and no default applies, so a request sends only what changes. Write it with `toUpdate()`, which merges into the stored object instead of replacing it:

```ts
const changes = Shop.update.parse({ address: { city: 'Lahore' } })
const current = Shop.needsRecord(changes) ? await shops.findOne(filter) : undefined
await shops.updateOne(filter, Shop.toUpdate(changes, current))
// { $set: { 'address.city': 'Lahore', updatedAt: new Date() } }, country and zip keep their values
```

- The merged object is checked by the field's schema first, so a record never stores half an object.
- An object the record does not have yet must be sent whole, and is stored with its defaults.
- Lists, records, and objects that accept unknown keys are replaced whole, never written key by key.
- With `timestamps()`, any change also sets `updatedAt` to the current time, unless the update sends it. An update that changes nothing stays `{ $set: {} }`.

### Lists in policy conditions

A list of ids, text, numbers, dates, or booleans can be a `belongsTo` or `policy` field. It has the type of its elements, and a condition on it means "contains", as in MongoDB: `resource.sharedWith $eq session.user` holds when the list holds that user. A list of objects or of lists cannot be tested.

## Utilities

```ts
import { generateId, hashPassword, verifyPassword } from '@codexa/core/crypto'
import { sha256 } from '@codexa/core/hash'
import { parseDevice } from '@codexa/core/device'
import { parseTtlToSeconds } from '@codexa/core/ttl'
import { createSuccessResponse } from '@codexa/core/response'
import { parseQueryParams } from '@codexa/core/query'

const id = generateId()
const hash = await hashPassword('secret')
const ok = await verifyPassword('secret', hash)
const digest = await sha256('payload')
const device = parseDevice('Mozilla/5.0')
const ttl = parseTtlToSeconds('15m')
const body = createSuccessResponse({ id })
const query = parseQueryParams('a=1&a=2')
```

## HTTP benchmarks

The archived benchmark results cover the
HTTP implementation that previously shipped in Core. See the
[benchmark documentation](https://codexa-docs.vercel.app/docs/benchmarks)
for the results, workloads, controls, and limitations.

## Documentation

For detailed setup guides and examples, visit the
[official Codexa documentation](https://codexa-docs.vercel.app/).

## License

[MIT](./LICENSE). Copyright (c) 2026 Codexa-by-HQ.
