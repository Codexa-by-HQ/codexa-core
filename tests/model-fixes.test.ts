/**
 * Regression tests for list input edge cases, lookup scopes that carry
 * their own `$or`, and `updatedAt` on update. No MongoDB server is needed:
 * a fake database records the query each lookup sends.
 */

import {
	assert,
	assertEquals,
	assertInstanceOf,
	assertThrows,
} from 'jsr:@std/assert@^1.0.0';
import { ObjectId } from 'mongodb';
import { z } from '@zod/zod';
import {
	date,
	defineModel,
	field,
	ModelInputError,
	objectId,
	timestamps,
} from '../src/lib/model/mod.ts';

const Item = defineModel('items', {
	name: field(z.string(), { input: 'both' }),
	price: field(z.number(), { filter: true }),
	at: field(date(), { filter: true }),
	owner: field(objectId()),
}, {
	computed: {
		ownerName: {
			schema: z.string(),
			lookup: {
				collection: 'users',
				fields: ['username'],
				field: 'owner',
			},
		},
	},
});

const filter = (
	columnId: string,
	type: string,
	operator: string,
	values: unknown[],
) => ({ filters: JSON.stringify([{ columnId, type, operator, values }]) });

const parsed = (
	columnId: string,
	type: string,
	operator: string,
	values: unknown[],
) => Item.toMongo(Item.parseList(filter(columnId, type, operator, values)))
	.filter;

Deno.test('model/list: number filters refuse values that are not plain decimals', () => {
	for (
		const value of [
			'',
			'   ',
			true,
			false,
			'0x10',
			'0b1',
			'0o7',
			'1e3',
			'Infinity',
			'1,5',
			'--1',
		]
	) {
		assertThrows(
			() => Item.parseList(filter('price', 'number', 'is', [value])),
			ModelInputError,
			'number',
			`${JSON.stringify(value)} should be refused`,
		);
	}
	// The second value of a range is checked the same way.
	assertThrows(
		() =>
			Item.parseList(filter('price', 'number', 'is between', ['1', ''])),
		ModelInputError,
	);
});

Deno.test('model/list: number filters still accept decimals, negatives, and numbers', () => {
	assertEquals(parsed('price', 'number', 'is', ['12']), {
		$and: [{ price: 12 }],
	});
	assertEquals(parsed('price', 'number', 'is', ['-3']), {
		$and: [{ price: -3 }],
	});
	assertEquals(parsed('price', 'number', 'is', ['0.5']), {
		$and: [{ price: 0.5 }],
	});
	assertEquals(parsed('price', 'number', 'is', ['-.25']), {
		$and: [{ price: -0.25 }],
	});
	assertEquals(parsed('price', 'number', 'is', [' 7 ']), {
		$and: [{ price: 7 }],
	});
	assertEquals(parsed('price', 'number', 'is', [42]), {
		$and: [{ price: 42 }],
	});
	assertEquals(parsed('price', 'number', 'is between', ['10', '2']), {
		$and: [{ price: { $gte: 2, $lte: 10 } }],
	});
});

Deno.test('model/list: date filters refuse bare numbers and non ISO text', () => {
	for (
		const value of [
			'0',
			'1',
			'12',
			'202',
			'20245',
			0,
			1,
			2024,
			1700000000000,
			true,
			'',
			'Jan 5 2024',
			'2024/01/05',
			'2024-13',
			'2024-00',
			'2024-1',
			'2024-13-01',
			'2024-02-30',
			'2024T10:00',
			'2024-01T10:00',
		]
	) {
		assertThrows(
			() => Item.parseList(filter('at', 'date', 'is', [value])),
			ModelInputError,
			'valid date',
			`${JSON.stringify(value)} should be refused`,
		);
	}
});

Deno.test('model/list: date filters accept ISO dates and date times, on whole UTC days', () => {
	const day = new Date(Date.UTC(2024, 0, 5));
	const next = new Date(Date.UTC(2024, 0, 6));
	const expected = { $and: [{ at: { $gte: day, $lt: next } }] };
	assertEquals(parsed('at', 'date', 'is', ['2024-01-05']), expected);
	assertEquals(
		parsed('at', 'date', 'is', ['2024-01-05T23:59:59.999Z']),
		expected,
	);
	assertEquals(
		parsed('at', 'date', 'is', ['2024-01-05T10:00:00+00:00']),
		expected,
	);
	// A year or a month means its first day, as before.
	const first = (y: number, m: number) => new Date(Date.UTC(y, m, 1));
	assertEquals(parsed('at', 'date', 'is', ['2024']), {
		$and: [{
			at: { $gte: first(2024, 0), $lt: new Date(Date.UTC(2024, 0, 2)) },
		}],
	});
	assertEquals(parsed('at', 'date', 'is on or after', ['2024-03']), {
		$and: [{ at: { $gte: first(2024, 2) } }],
	});
	assertEquals(parsed('at', 'date', 'is', ['2024-02-29']), {
		$and: [{
			at: {
				$gte: new Date(Date.UTC(2024, 1, 29)),
				$lt: new Date(Date.UTC(2024, 2, 1)),
			},
		}],
	});
});

Deno.test('model/list: a page size above the maximum is clamped, not refused', () => {
	assertEquals(Item.parseList({ limit: '1000' }).limit, 100);
	assertEquals(Item.parseList({ limit: 100 }).limit, 100);
	assertEquals(Item.parseList({ limit: '10' }).limit, 10);
	assertThrows(() => Item.parseList({ limit: '0' }), ModelInputError);
	assertThrows(() => Item.parseList({ limit: 'x' }), ModelInputError);
	assertThrows(() => Item.parseList({ limit: '2.5' }), ModelInputError);

	const Small = defineModel('small', { name: field(z.string()) }, {
		list: { pageSize: 50, maxPageSize: 20 },
	});
	// The default respects the maximum too.
	assertEquals(Small.parseList({}).limit, 20);
	assertEquals(Small.parseList({ limit: '21' }).limit, 20);
	assertEquals(Small.toMongo(Small.parseList({ limit: 500 })).limit, 20);
	// The caller's query is never changed.
	const query = { limit: '1000' };
	Item.parseList(query);
	assertEquals(query, { limit: '1000' });
	// Repeated or malformed values are still refused, not clamped.
	assertThrows(
		() => Item.parseList({ limit: ['500', '600'] }),
		ModelInputError,
	);
	assertThrows(() => Item.parseList({ limit: '500.5' }), ModelInputError);
});

Deno.test('model/list: the documented limit keeps its maximum', () => {
	const limitOf = (model: typeof Item, io: 'input' | 'output') =>
		(z.toJSONSchema(model.listQuery, { io, unrepresentable: 'any' }) as {
			properties: Record<string, unknown>;
		}).properties.limit;
	const Sized = defineModel('sized', { name: field(z.string()) }, {
		list: { pageSize: 10, maxPageSize: 50 },
	}) as unknown as typeof Item;
	for (const io of ['input', 'output'] as const) {
		assertEquals(limitOf(Item, io), {
			default: 25,
			type: 'integer',
			minimum: 1,
			maximum: 100,
		});
		assertEquals(limitOf(Sized, io), {
			default: 10,
			type: 'integer',
			minimum: 1,
			maximum: 50,
		});
	}
	// The schema alone still refuses a larger limit; parseList() clamps it.
	assertEquals(Item.listQuery.safeParse({ limit: '1000' }).success, false);
	assertEquals(Item.parseList({ limit: '1000' }).limit, 100);
});

Deno.test('model/list: a lookup scope keeps its own $or', async () => {
	const seen: unknown[] = [];
	const ids = [new ObjectId()];
	const database = {
		collection: () => ({
			find: (query: unknown) => {
				seen.push(query);
				return {
					toArray: () => Promise.resolve(ids.map((_id) => ({ _id }))),
				};
			},
		}),
	} as never;
	const list = Item.parseList(
		filter('ownerName', 'text', 'contains', ['ali']),
	);
	const tenant = new ObjectId();
	const where = { $or: [{ tenant }, { shared: true }] };
	await Item.resolveLookups(database, list, where);
	const search = { $or: [{ username: { $regex: 'ali', $options: 'i' } }] };
	assertEquals(seen[0], { $and: [where, search] });
	// The scope given is never changed.
	assertEquals(where, { $or: [{ tenant }, { shared: true }] });

	// Without a scope the search is sent alone.
	await Item.resolveLookups(database, list);
	await Item.resolveLookups(database, list, {});
	assertEquals(seen[1], search);
	assertEquals(seen[2], search);
});

const Stamped = defineModel('stamped', {
	title: field(z.string(), { input: 'both' }),
	...timestamps(),
});

Deno.test('model/update: toUpdate() stamps updatedAt for timestamps() models', () => {
	const before = Date.now();
	const update = Stamped.toUpdate({ title: 'New' });
	assertEquals(update.$set.title, 'New');
	assertInstanceOf(update.$set.updatedAt, Date);
	assert((update.$set.updatedAt as Date).getTime() >= before);
	// createdAt is never touched by an update.
	assert(!('createdAt' in update.$set));
	// A sent updatedAt is kept.
	const sent = new Date('2020-01-01T00:00:00Z');
	assertEquals(
		Stamped.toUpdate({ title: 'X', updatedAt: sent }).$set.updatedAt,
		sent,
	);
	// An update that changes nothing stays empty.
	assertEquals(Stamped.toUpdate({}), { $set: {} });
	assertEquals(Stamped.toUpdate({ title: undefined }), { $set: {} });
	// An extended model keeps the behavior.
	const Extended = Stamped.extend({
		note: field(z.string(), { input: 'both' }),
	});
	assertInstanceOf(Extended.toUpdate({ note: 'n' }).$set.updatedAt, Date);
	// createdAt is still set on create by the stored schema.
	const created = Stamped.schema.parse({ title: 'T' });
	assertInstanceOf(created.createdAt, Date);
});

Deno.test('model/update: a hand written updatedAt field is not stamped', () => {
	const Plain = defineModel('plain', {
		title: field(z.string(), { input: 'both' }),
		updatedAt: field(z.string().optional()),
	});
	assertEquals(Plain.toUpdate({ title: 'New' }), { $set: { title: 'New' } });
});
