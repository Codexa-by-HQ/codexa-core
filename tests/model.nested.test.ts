/**
 * Nested objects and lists in the model standard: filters on paths inside
 * objects, updates that merge into a stored object instead of replacing
 * it, and list fields in the policy record kind.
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
	defineModel,
	field,
	ModelInputError,
	objectId,
	timestamps,
} from '../src/lib/model/mod.ts';

const Address = z.object({
	city: z.string().min(1),
	country: z.enum(['PK', 'US']).default('PK'),
	zip: z.string().optional(),
	geo: z.object({ lat: z.number(), lng: z.number() }).optional(),
});

const Shop = defineModel('shops', {
	account: field(objectId(), { belongsTo: 'account' }),
	sharedWith: field(z.array(objectId()).default([]), { belongsTo: 'user' }),
	tags: field(z.array(z.string()).default([]), {
		input: 'both',
		policy: true,
	}),
	title: field(z.string().min(1), { input: 'both', filter: true }),
	// Always stored: an update may send part of it.
	address: field(Address, { input: 'both' }),
	// May be absent: the first update that sets it must send all of it.
	billing: field(Address.optional(), { input: 'both' }),
	lines: field(
		z.array(z.object({ sku: z.string(), qty: z.number().int() })).default(
			[],
		),
		{ input: 'both' },
	),
	refs: field(z.array(z.object({ product: objectId() })).default([])),
	meta: field(z.record(z.string(), z.string()).default({}), {
		input: 'update',
	}),
	secret: field(z.object({ key: z.string() }).optional(), { private: true }),
	...timestamps(),
}, {
	filters: {
		city: { field: 'address.city', label: 'City' },
		country: { field: 'address.country' },
		lat: { field: 'address.geo.lat', min: -90, max: 90 },
		sku: { field: 'lines.sku' },
		product: { field: 'refs.product', ref: 'products' },
		where: { fields: ['address.city', 'billing.city'] },
		color: { field: 'meta.color' },
	},
});

const filter = (columnId: string, type: string, operator: string, values: unknown[]) =>
	Shop.toMongo(
		Shop.parseList({
			filters: JSON.stringify([{ columnId, type, operator, values }]),
		}),
	).filter;

Deno.test('nested filters: types and values come from the schema at the path', () => {
	const columns = Object.fromEntries(
		Shop.filterColumns.map((column) => [column.id, column]),
	);
	assertEquals(columns.city, { id: 'city', type: 'text', field: 'address.city' });
	assertEquals(columns.country, {
		id: 'country',
		type: 'option',
		field: 'address.country',
		options: ['PK', 'US'],
	});
	assertEquals(columns.lat, {
		id: 'lat',
		type: 'number',
		field: 'address.geo.lat',
		min: -90,
		max: 90,
	});
	// A path inside a list of objects matches when any element matches.
	assertEquals(columns.sku, { id: 'sku', type: 'text', field: 'lines.sku' });
	assertEquals(columns.product, {
		id: 'product',
		type: 'option',
		field: 'refs.product',
		options: 'objectId',
	});
	assertEquals(columns.where, {
		id: 'where',
		type: 'text',
		field: 'address.city',
		fields: ['billing.city'],
	});
	// A record's values are read by key.
	assertEquals(columns.color, { id: 'color', type: 'text', field: 'meta.color' });
	// Clients see names, kinds, choices, and the resource ids point to.
	const published = Object.fromEntries(
		Shop.filters.map((item) => [item.id, item]),
	);
	assertEquals(published.city, { id: 'city', type: 'text', label: 'City' });
	assertEquals(published.country, {
		id: 'country',
		type: 'option',
		options: ['PK', 'US'],
	});
	assertEquals(published.product, { id: 'product', type: 'option', ref: 'products' });
	assertEquals('field' in published.city, false);
});

Deno.test('nested filters: requests become MongoDB clauses on the dot path', () => {
	assertEquals(filter('country', 'option', 'is', ['US']), {
		$and: [{ 'address.country': 'US' }],
	});
	assertEquals(filter('lat', 'number', 'is between', [10, -10]), {
		$and: [{ 'address.geo.lat': { $gte: -10, $lte: 10 } }],
	});
	assertEquals(filter('sku', 'text', 'contains', ['a.b']), {
		$and: [{ 'lines.sku': { $regex: 'a\\.b', $options: 'i' } }],
	});
	assertEquals(filter('where', 'text', 'contains', ['lah']), {
		$and: [{
			$or: [
				{ 'address.city': { $regex: 'lah', $options: 'i' } },
				{ 'billing.city': { $regex: 'lah', $options: 'i' } },
			],
		}],
	});
	const id = new ObjectId();
	const product = filter('product', 'option', 'is', [id.toHexString()]) as {
		$and: [{ 'refs.product': ObjectId }];
	};
	assertInstanceOf(product.$and[0]['refs.product'], ObjectId);
	assertEquals(product.$and[0]['refs.product'].toHexString(), id.toHexString());
	// Values are checked against the schema at the path.
	assertThrows(
		() => filter('country', 'option', 'is', ['FR']),
		ModelInputError,
		'not offered',
	);
	assertThrows(
		() => filter('lat', 'number', 'is', [91]),
		ModelInputError,
		'in range',
	);
});

Deno.test('nested filters: mistakes are refused when the model is defined', () => {
	const refused = (filters: Record<string, unknown>, text: string) =>
		assertThrows(
			() => defineModel('x', Shop.fields, { filters: filters as never }),
			TypeError,
			text,
		);
	refused({ q: { field: 'address.town' } }, 'does not declare');
	refused({ q: { field: 'address..city' } }, 'not a path');
	refused({ q: { field: '$where' } }, 'not a path');
	refused({ q: { field: 'address.$ne' } }, 'not a path');
	refused({ q: { field: 'secret.key' } }, 'not a visible field');
	refused({ q: { field: 'nope.city' } }, 'not a visible field');
	refused({ q: { field: 'address.geo' } }, 'cannot be a filter');
	refused({ q: { fields: ['title', 'address.town'] } }, 'does not declare');
	refused({ q: { fields: [] } }, 'needs fields');
	refused({ q: {} }, 'exactly one of field or fields');
	refused({ q: { field: 'title', fields: ['title'] } }, 'exactly one');
	refused({ q: { fields: ['title'], type: 'number' } }, 'must be a text filter');
	refused({ title: { field: 'address.city' } }, 'Two filters are named "title"');
	// The explicit text form, with type written out, still works.
	const Plain = defineModel('x', Shop.fields, {
		filters: { q: { type: 'text', fields: ['title'] } },
	});
	assertEquals(Plain.filterColumns.at(-1), {
		id: 'q',
		type: 'text',
		field: 'title',
		fields: [],
	});
});

Deno.test('nested update: object keys are optional and no default applies', () => {
	assertEquals(Shop.update.parse({ address: { city: 'Lahore' } }), {
		address: { city: 'Lahore' },
	});
	assertEquals(Shop.update.parse({ address: { geo: { lat: 1 } } }), {
		address: { geo: { lat: 1 } },
	});
	assertEquals(Shop.update.parse({}), {});
	// Each sent value still follows its own rules.
	assertThrows(() => Shop.update.parse({ address: { country: 'FR' } }));
	assertThrows(() => Shop.update.parse({ address: { city: '' } }));
	// Lists and records keep their schemas: they are replaced whole.
	assertThrows(() => Shop.update.parse({ lines: [{ sku: 'a' }] }));
	// Create still asks for the whole object and fills its defaults.
	assertEquals(Shop.create.parse({ title: 'A', address: { city: 'K' } }), {
		title: 'A',
		address: { city: 'K', country: 'PK' },
	});
	assertThrows(() => Shop.create.parse({ title: 'A', address: {} }));
	// The documented update body has no required nested keys.
	const json = z.toJSONSchema(Shop.update, { io: 'input' }) as unknown as {
		properties: { address: { required?: string[]; properties: object } };
	};
	assertEquals(json.properties.address.required, undefined);
	assertEquals(Object.keys(json.properties.address.properties), [
		'city',
		'country',
		'zip',
		'geo',
	]);
	// Types follow: nested keys are optional in the parsed body.
	const body: z.output<typeof Shop.update> = { address: { city: 'x' } };
	const city: string | undefined = body.address?.city;
	assertEquals(city, 'x');
});

Deno.test('nested update: unknown key rules of nested objects are kept', () => {
	const Strict = defineModel('strict', {
		box: field(z.strictObject({ a: z.string(), b: z.string() }), {
			input: 'both',
		}),
		bag: field(z.looseObject({ a: z.string() }), { input: 'both' }),
	});
	assertThrows(() => Strict.update.parse({ box: { a: 'x', c: 'y' } }));
	assertEquals(Strict.update.parse({ box: { a: 'x' } }), { box: { a: 'x' } });
	assertEquals(Strict.update.parse({ bag: { c: 'y' } }), { bag: { c: 'y' } });
	// A strict object is merged key by key.
	assertEquals(
		Strict.toUpdate({ box: { a: 'n' } }, { box: { a: 'o', b: 'k' } }),
		{ $set: { 'box.a': 'n' } },
	);
	// An open object takes keys from the request, so it is merged and set
	// whole: a key such as "x.y" or "$x" never becomes a MongoDB path.
	assertEquals(
		Strict.toUpdate(
			JSON.parse('{"bag":{"c":"y","x.y":1,"$x":2,"__proto__":{"p":1}}}'),
			{ bag: { a: 'x', d: 'old' } },
		),
		{ $set: { bag: { a: 'x', d: 'old', c: 'y', 'x.y': 1, $x: 2 } } },
	);
	assertEquals(({} as Record<string, unknown>).p, undefined);
});

const STORED = Object.freeze({
	title: 'Old',
	address: { city: 'Karachi', country: 'US', zip: '74000' },
});

/**
 * Shop has timestamps(), so toUpdate() also sets updatedAt on any change.
 * Checked here, then left out so the tests compare only what was sent.
 */
function shopUpdate(
	changes: Record<string, unknown>,
	current?: Record<string, unknown>,
) {
	const { updatedAt, ...rest } = Shop.toUpdate(changes, current).$set;
	if (Object.keys(rest).length) assertInstanceOf(updatedAt, Date);
	return { $set: rest };
}

Deno.test('toUpdate: plain values are set as sent, without the stored record', () => {
	const changes = { title: 'New', tags: ['a'], lines: [{ sku: 's', qty: 1 }] };
	assertEquals(Shop.needsRecord(changes), false);
	assertEquals(shopUpdate(changes), { $set: changes });
	// Records and lists are values, never merged by key.
	assertEquals(Shop.needsRecord({ meta: { color: 'red' } }), false);
	assertEquals(shopUpdate({ meta: { color: 'red' } }), {
		$set: { meta: { color: 'red' } },
	});
	assertEquals(shopUpdate({ title: undefined, tags: ['b'] }), {
		$set: { tags: ['b'] },
	});
});

Deno.test('toUpdate: a nested object keeps the keys a request leaves out', () => {
	const changes = Shop.update.parse({ address: { city: 'Lahore' } });
	assertEquals(Shop.needsRecord(changes), true);
	// country stays US: no default overwrites it, and zip stays too.
	assertEquals(shopUpdate(changes, STORED), {
		$set: { 'address.city': 'Lahore' },
	});
	assertEquals(
		shopUpdate({ title: 'T', address: { zip: '1', country: 'PK' } }, STORED),
		{ $set: { title: 'T', 'address.zip': '1', 'address.country': 'PK' } },
	);
});

Deno.test('toUpdate: a nested object the record lacks is created whole', () => {
	// geo is absent: it must be complete, and it is set whole.
	assertEquals(
		shopUpdate({ address: { geo: { lat: 1, lng: 2 } } }, STORED),
		{ $set: { 'address.geo': { lat: 1, lng: 2 } } },
	);
	const error = assertThrows(
		() => Shop.toUpdate({ address: { geo: { lat: 1 } } }, STORED),
		ModelInputError,
	);
	assert(error.issues.some((issue) => issue.startsWith('address.geo.lng:')));
	// geo is stored: one key changes.
	const withGeo = { ...STORED, address: { ...STORED.address, geo: { lat: 1, lng: 2 } } };
	assertEquals(shopUpdate({ address: { geo: { lat: 5 } } }, withGeo), {
		$set: { 'address.geo.lat': 5 },
	});
	// billing is absent: a partial one is refused, a whole one gets defaults.
	assertThrows(
		() => Shop.toUpdate({ billing: { zip: '1' } }, STORED),
		ModelInputError,
		'billing.city',
	);
	assertEquals(shopUpdate({ billing: { city: 'Quetta' } }, STORED), {
		$set: { billing: { city: 'Quetta', country: 'PK' } },
	});
});

Deno.test('toUpdate: the merged object is checked by the stored schema', () => {
	assertThrows(
		() => Shop.toUpdate({ address: { city: '' } }, STORED),
		ModelInputError,
		'address.city',
	);
	// A stored value the schema no longer accepts is reported, never kept silently.
	const legacy = { address: { city: 'K', country: 'FR' } };
	assertThrows(
		() => Shop.toUpdate({ address: { city: 'L' } }, legacy),
		ModelInputError,
		'address.country',
	);
	// Changing inside an object without the stored record is a programming error.
	assertThrows(
		() => Shop.toUpdate({ address: { city: 'L' } }),
		TypeError,
		'needs the stored record',
	);
});

Deno.test('toUpdate: undeclared and inherited keys are never written', () => {
	const changes = JSON.parse(
		'{"address":{"city":"L","__proto__":{"polluted":true},"$where":"1","a.b":1}}',
	);
	assertEquals(shopUpdate(changes, STORED), {
		$set: { 'address.city': 'L' },
	});
	assertEquals(({} as Record<string, unknown>).polluted, undefined);
	// An empty object changes nothing.
	assertEquals(Shop.toUpdate({ address: {} }, STORED), { $set: {} });
});

Deno.test('record kind: a list field has the type of its elements', () => {
	assertEquals(Shop.recordKind(['shops:list']), {
		fields: { _id: 'id', account: 'id', sharedWith: 'id', tags: 'text' },
		accountFields: ['account'],
		ownerFields: ['sharedWith'],
		permissions: ['shops:list'],
	});
	const refused = (schema: z.ZodType) =>
		assertThrows(
			() =>
				defineModel('x', { a: field(schema, { policy: true }) }).recordKind([
					'x:list',
				]),
			TypeError,
			'a list of one of them',
		);
	refused(z.array(z.object({ a: z.string() })));
	refused(z.array(z.array(z.string())));
	refused(z.object({ a: z.string() }));
	const Lists = defineModel('lists', {
		scores: field(z.array(z.number()), { policy: true }),
		days: field(z.array(z.date()).optional(), { policy: true }),
		flags: field(z.array(z.boolean()), { policy: true }),
		states: field(z.array(z.enum(['a', 'b'])), { policy: true }),
	});
	assertEquals(Lists.recordKind(['lists:list']).fields, {
		_id: 'id',
		scores: 'number',
		days: 'date',
		flags: 'boolean',
		states: 'text',
	});
});
