/**
 * The model standard against a real MongoDB server. Runs only when
 * MODEL_TEST_MONGO_URL is set, such as mongodb://127.0.0.1:27017. It
 * creates a database with a random name and drops it at the end.
 *
 * It checks what the other tests can only assume: that dot path updates
 * keep sibling keys, that filters on paths match inside objects and lists
 * of objects, and that policy style conditions on a list field mean
 * "contains", the way oauth's resourceFilter writes them.
 */

import { assertEquals } from 'jsr:@std/assert@^1.0.0';
import { MongoClient, ObjectId } from 'mongodb';
import { z } from '@zod/zod';
import { defineModel, field, objectId } from '../src/lib/model/mod.ts';

const url = Deno.env.get('MODEL_TEST_MONGO_URL');

const Shop = defineModel('shops', {
	sharedWith: field(z.array(objectId()).default([]), { belongsTo: 'user' }),
	title: field(z.string(), { input: 'both' }),
	address: field(
		z.object({
			city: z.string(),
			country: z.enum(['PK', 'US']).default('PK'),
			zip: z.string().optional(),
			geo: z.object({ lat: z.number(), lng: z.number() }).optional(),
		}),
		{ input: 'both' },
	),
	lines: field(
		z.array(z.object({ sku: z.string(), product: objectId() })).default([]),
		{ input: 'both' },
	),
	bag: field(z.looseObject({ a: z.string() }).optional(), { input: 'both' }),
}, {
	filters: {
		country: { field: 'address.country' },
		sku: { field: 'lines.sku' },
		product: { field: 'lines.product', ref: 'products' },
	},
});

Deno.test({
	name: 'mongo: updates, path filters, and list conditions on a real server',
	ignore: !url,
	async fn() {
		const client = new MongoClient(url as string, {
			serverSelectionTimeoutMS: 5000,
		});
		await client.connect();
		const db = client.db(`model_test_${crypto.randomUUID().slice(0, 8)}`);
		try {
			const shops = Shop.collection(db);
			const me = new ObjectId();
			const other = new ObjectId();
			const product = new ObjectId();
			const { insertedId } = await shops.insertOne(Shop.schema.parse({
				sharedWith: [me, other],
				title: 'Shop',
				address: { city: 'Karachi', country: 'US', zip: '74000' },
				lines: [{ sku: 'red-1', product }],
			}) as never);
			const read = async () =>
				await shops.findOne({ _id: insertedId }) as unknown as Record<
					string,
					unknown
				>;

			// A partial nested update keeps every key it leaves out.
			const changes = Shop.update.parse({ address: { city: 'Lahore' } });
			await shops.updateOne(
				{ _id: insertedId },
				Shop.toUpdate(changes, await read()),
			);
			assertEquals((await read()).address, {
				city: 'Lahore',
				country: 'US',
				zip: '74000',
			});
			// A nested object the record lacks is created whole.
			await shops.updateOne(
				{ _id: insertedId },
				Shop.toUpdate({ address: { geo: { lat: 1, lng: 2 } } }, await read()),
			);
			await shops.updateOne(
				{ _id: insertedId },
				Shop.toUpdate({ address: { geo: { lat: 9 } } }, await read()),
			);
			assertEquals((await read()).address, {
				city: 'Lahore',
				country: 'US',
				zip: '74000',
				geo: { lat: 9, lng: 2 },
			});
			// An open object is merged and set whole, its own keys included.
			await shops.updateOne(
				{ _id: insertedId },
				Shop.toUpdate({ bag: { a: 'x', d: 'kept' } }, await read()),
			);
			await shops.updateOne(
				{ _id: insertedId },
				Shop.toUpdate({ bag: { c: 'y' } }, await read()),
			);
			assertEquals((await read()).bag, { a: 'x', d: 'kept', c: 'y' });

			// Filters on paths match inside objects and lists of objects.
			const count = async (
				columnId: string,
				type: string,
				operator: string,
				values: unknown[],
			) =>
				await shops.countDocuments(
					Shop.toMongo(Shop.parseList({
						filters: JSON.stringify([{ columnId, type, operator, values }]),
					})).filter,
				);
			assertEquals(await count('country', 'option', 'is', ['US']), 1);
			assertEquals(await count('country', 'option', 'is', ['PK']), 0);
			assertEquals(await count('sku', 'text', 'contains', ['RED']), 1);
			assertEquals(
				await count('product', 'option', 'is', [product.toHexString()]),
				1,
			);

			// The record kind types the list by its elements, and conditions
			// compile the way oauth's resourceFilter writes a leaf.
			assertEquals(Shop.recordKind(['shops:list']).fields.sharedWith, 'id');
			const leaf = (operator: string, value: unknown) =>
				shops.countDocuments({ sharedWith: { [operator]: value } });
			assertEquals(await leaf('$eq', me), 1, '$eq is contains');
			assertEquals(await leaf('$ne', me), 0, '$ne is does not contain');
			assertEquals(await leaf('$ne', new ObjectId()), 1);
			assertEquals(await leaf('$in', [new ObjectId(), other]), 1);
			assertEquals(await leaf('$nin', [me]), 0);
		} finally {
			await db.dropDatabase();
			await client.close();
		}
	},
});
