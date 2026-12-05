/**
 * Tests of the model standard in @codexa/core/model.
 *
 * The invitation model below is the one oauth hand writes today. Each
 * derived shape is compared with oauth's hand written one, so adopting the
 * standard cannot change what oauth stores, returns, filters, or tells its
 * policy engine.
 */

import {
	assertEquals,
	assertInstanceOf,
	assertRejects,
	assertStrictEquals,
	assertThrows,
} from 'jsr:@std/assert@^1.0.0';
import { ObjectId } from 'mongodb';
import { z } from '@zod/zod';
import {
	annotateSchema,
	date,
	defineModel,
	field,
	fieldNotesOf,
	MODEL_COLLECTION_OPTIONS,
	ModelInputError,
	objectId,
	timestamps,
} from '../src/lib/model/mod.ts';

// oauth's shared schemas, as written in its validations/shared.validation.ts.
const objectIdSchema = z.instanceof(ObjectId);
objectIdSchema._zod.toJSONSchema = () => ({
	type: 'string',
	pattern: '^[a-f0-9]{24}$',
});
const dateSchema = z.date();
dateSchema._zod.toJSONSchema = () => ({ type: 'string', format: 'date-time' });
const emailSchema = z.email().trim().toLowerCase().max(254);
const RoleNameSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const InviteStatusSchema = z.enum([
	'pending',
	'accepted',
	'declined',
	'expired',
	'revoked',
]);

// oauth's hand written invitation schemas today.
const HandInputSchema = z.object({
	app: objectIdSchema,
	account: objectIdSchema,
	email: emailSchema,
	invitedBy: objectIdSchema,
	role: RoleNameSchema.default('member'),
	token: z.string().length(86),
	tokenExpiresAt: dateSchema,
	user: objectIdSchema.optional(),
	message: z.string().max(500).optional(),
});
const HandStoredSchema = HandInputSchema.extend({
	status: InviteStatusSchema.default('pending'),
	acceptedAt: dateSchema.optional(),
	declinedAt: dateSchema.optional(),
	revokedAt: dateSchema.optional(),
	revokedBy: objectIdSchema.optional(),
	createdAt: dateSchema.default(() => new Date()),
	updatedAt: dateSchema.default(() => new Date()),
});
const HandViewSchema = HandStoredSchema.omit({ token: true }).extend({
	_id: objectIdSchema,
	roleLabel: z.string().optional(),
});
const HandCreateSchema = z.object({
	email: HandInputSchema.shape.email,
	role: HandInputSchema.shape.role.unwrap().optional(),
	message: HandInputSchema.shape.message.unwrap().trim().optional(),
	acceptUrl: z.url(),
});

// The same collection on the standard.
const AccountInvite = defineModel('invites', {
	app: field(objectIdSchema, { label: 'fields.application' }),
	account: field(objectIdSchema, {
		belongsTo: 'account',
		label: 'fields.account',
		ref: 'accounts',
	}),
	email: field(emailSchema, {
		input: 'create',
		filter: true,
		label: 'fields.email',
	}),
	invitedBy: field(objectIdSchema, {
		belongsTo: 'user',
		label: 'fields.invitedBy',
		ref: 'users',
	}),
	role: field(RoleNameSchema.default('member'), {
		input: 'create',
		filter: true,
		policy: true,
		label: 'fields.role',
	}),
	token: field(z.string().length(86), { private: true, index: 'unique' }),
	tokenExpiresAt: field(dateSchema, {
		filter: { name: 'expiresAt' },
		label: 'fields.expires',
	}),
	user: field(objectIdSchema.optional(), { ref: 'users' }),
	message: field(z.string().max(500).optional(), {
		input: 'create',
		inputSchema: z.string().max(500).trim().optional(),
		label: 'fields.message',
		ui: { widget: 'textarea', column: false },
	}),
	status: field(InviteStatusSchema.default('pending'), {
		filter: true,
		label: 'fields.status',
		ui: { display: 'badge' },
	}),
	acceptedAt: field(dateSchema.optional()),
	declinedAt: field(dateSchema.optional()),
	revokedAt: field(dateSchema.optional()),
	revokedBy: field(objectIdSchema.optional()),
	createdAt: field(dateSchema.default(() => new Date()), {
		filter: true,
		label: 'fields.created',
	}),
	updatedAt: field(dateSchema.default(() => new Date())),
}, {
	id: objectIdSchema,
	computed: {
		roleLabel: { schema: z.string().optional(), label: 'fields.role' },
	},
	indexes: [
		{ key: { account: 1, createdAt: -1, _id: -1 }, name: 'account_newest' },
	],
});

/**
 * JSON Schema of a schema, with generated timestamps replaced. A default
 * of `() => new Date()` is read when the schema is converted, so two
 * conversions a millisecond apart differ only there.
 */
const stable = (value: unknown) =>
	JSON.parse(
		JSON.stringify(value),
		(key, item) =>
			key === 'default' && typeof item === 'string' &&
				/^\d{4}-\d{2}-\d{2}T/.test(item)
				? '<now>'
				: item,
	);
const json = (schema: z.ZodType) =>
	stable(z.toJSONSchema(schema, { io: 'input' }));
const jsonOut = (schema: z.ZodType) =>
	stable(z.toJSONSchema(schema, { io: 'output' }));

Deno.test('model: derived schemas equal the hand written ones', () => {
	assertEquals(jsonOut(AccountInvite.schema), jsonOut(HandStoredSchema));
	assertEquals(json(AccountInvite.schema), json(HandStoredSchema));
	assertEquals(jsonOut(AccountInvite.view), jsonOut(HandViewSchema));
	assertEquals(
		Object.keys(AccountInvite.view.shape),
		Object.keys(HandViewSchema.shape),
	);
	const create = AccountInvite.create.extend({ acceptUrl: z.url() });
	assertEquals(json(create), json(HandCreateSchema));
});

Deno.test('model: field schemas are reused, never copied', () => {
	assertStrictEquals(AccountInvite.schema.shape.app, objectIdSchema);
	assertStrictEquals(AccountInvite.view.shape._id, objectIdSchema);
	assertStrictEquals(AccountInvite.create.shape.email, emailSchema);
});

Deno.test('model: filter allowlist equals oauth LIST_FILTER_COLUMNS.invites', () => {
	// The same columns as oauth's list. Order follows the model's fields, which
	// only changes the order of the filter menu, not what the server accepts.
	const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
	assertEquals([...AccountInvite.filterColumns].sort(byId) as unknown, [
		{ id: 'email', type: 'text', field: 'email' },
		{ id: 'role', type: 'text', field: 'role' },
		{
			id: 'status',
			type: 'option',
			field: 'status',
			options: InviteStatusSchema.options,
		},
		{ id: 'createdAt', type: 'date', field: 'createdAt' },
		{ id: 'expiresAt', type: 'date', field: 'tokenExpiresAt' },
	].sort(byId));
	assertEquals(AccountInvite.filters.map((filter) => filter.id), [
		'email',
		'role',
		'expiresAt',
		'status',
		'createdAt',
	]);
	const status = AccountInvite.filters.find((filter) => filter.id === 'status');
	assertEquals(status, {
		id: 'status',
		type: 'option',
		label: 'fields.status',
		options: ['pending', 'accepted', 'declined', 'expired', 'revoked'],
	});
});

Deno.test('model: record kind equals oauth OAUTH_RECORD_KINDS.invites', () => {
	assertEquals(
		AccountInvite.recordKind(['invites:list', 'invites:revoke']),
		{
			fields: { _id: 'id', account: 'id', invitedBy: 'id', role: 'text' },
			accountFields: ['account'],
			ownerFields: ['invitedBy'],
			permissions: ['invites:list', 'invites:revoke'],
		},
	);
	const Role = defineModel('roles', {
		account: field(objectId().optional(), { belongsTo: 'account' }),
		createdBy: field(objectId(), { belongsTo: 'user' }),
	}, { shared: true });
	assertEquals(Role.recordKind(['roles:list']), {
		fields: { _id: 'id', account: 'id', createdBy: 'id' },
		accountFields: ['account'],
		sharedWhenUnset: true,
		ownerFields: ['createdBy'],
		permissions: ['roles:list'],
	});
	const User = defineModel('users', {
		email: field(z.string(), { policy: true }),
	});
	assertEquals(
		User.recordKind(['users:list'], {
			fields: { accounts: 'members' },
			accountFields: ['accounts'],
		}),
		{
			fields: { _id: 'id', email: 'text', accounts: 'members' },
			accountFields: ['accounts'],
			permissions: ['users:list'],
		},
	);
	assertThrows(() => User.recordKind([]), TypeError);
});

Deno.test('model: indexes from field notes come first', () => {
	assertEquals(AccountInvite.indexes, [
		{ key: { token: 1 }, unique: true, name: 'token_unique' },
		{ key: { account: 1, createdAt: -1, _id: -1 }, name: 'account_newest' },
	]);
});

Deno.test('model: projection returns the visible stored fields and _id', () => {
	assertEquals(Object.keys(AccountInvite.projection), [
		'app',
		'account',
		'email',
		'invitedBy',
		'role',
		'tokenExpiresAt',
		'user',
		'message',
		'status',
		'acceptedAt',
		'declinedAt',
		'revokedAt',
		'revokedBy',
		'createdAt',
		'updatedAt',
		'_id',
	]);
	assertEquals('token' in AccountInvite.projection, false);
});

Deno.test('model: create and update follow input notes', () => {
	const Note = defineModel('notes', {
		account: field(objectId(), { belongsTo: 'account' }),
		title: field(z.string().max(200), { input: 'both' }),
		pinned: field(z.boolean().default(false), { input: 'update' }),
		slug: field(z.string(), { input: 'create' }),
		secret: field(z.string(), { private: true }),
		...timestamps(),
	});
	assertEquals(Object.keys(Note.create.shape), ['title', 'slug']);
	assertEquals(Object.keys(Note.update.shape), ['title', 'pinned']);
	// An update never applies a default, and every field is optional.
	assertEquals(Note.update.parse({}), {});
	assertEquals(Note.update.parse({ pinned: true }), { pinned: true });
	// A request cannot set fields without an input note.
	assertEquals(
		Note.create.parse({ title: 'a', slug: 'b', account: 'x', secret: 'y' }),
		{ title: 'a', slug: 'b' },
	);
	assertEquals(Object.keys(Note.view.shape).includes('secret'), false);
	assertEquals(Object.keys(Note.schema.shape).includes('createdAt'), true);
});

Deno.test('model: objectId and date document their JSON forms', () => {
	const Thing = defineModel('things', {
		owner: field(objectId().optional()),
		at: field(date()),
	});
	const schema = jsonOut(Thing.view) as {
		properties: Record<string, unknown>;
	};
	assertEquals(schema.properties.owner, {
		type: 'string',
		pattern: '^[a-f0-9]{24}$',
	});
	assertEquals(schema.properties.at, { type: 'string', format: 'date-time' });
	assertEquals(schema.properties._id, {
		type: 'string',
		pattern: '^[a-f0-9]{24}$',
	});
});

Deno.test('model: mistakes are refused when the model is defined', () => {
	assertThrows(
		() => field(z.string(), { lable: 'x' } as never),
		TypeError,
		'Unknown field note "lable"',
	);
	assertThrows(
		() => defineModel('x', { _id: field(z.string()) }),
		TypeError,
		'set by the model',
	);
	assertThrows(
		() => defineModel('x', { a: field(z.string(), { private: true, filter: true }) }),
		TypeError,
		'private',
	);
	assertThrows(
		() =>
			defineModel('x', {
				a: field(z.string(), { private: true, input: 'both' }),
			}),
		TypeError,
		'cannot set it',
	);
	assertThrows(
		() =>
			defineModel('x', {
				a: field(z.string(), { filter: { name: 'b' } }),
				b: field(z.string(), { filter: true }),
			}),
		TypeError,
		'Two filters are named "b"',
	);
	assertThrows(
		() => defineModel('x', { a: field(z.object({}), { filter: true }) }),
		TypeError,
		'cannot be a filter',
	);
	assertThrows(
		() =>
			defineModel('x', { a: field(z.string()) }, {
				computed: {
					a: { schema: z.string() },
				},
			}),
		TypeError,
		'name of a field',
	);
	assertThrows(
		() =>
			defineModel('x', { a: field(z.string()) }, {
				computed: {
					b: {
						schema: z.string(),
						lookup: { collection: 'users', fields: ['name'], field: 'user' },
					},
				},
			}),
		TypeError,
		'not a field',
	);
	assertThrows(
		() =>
			defineModel('x', { a: field(z.string(), { private: true }) }, {
				filters: { q: { type: 'text', fields: ['a'] } },
			}),
		TypeError,
		'not a visible field',
	);
	assertThrows(() => defineModel('bad name', {}), TypeError);
	const Bad = defineModel('x', {
		a: field(z.object({ b: z.string() }), { policy: true }),
	});
	assertThrows(() => Bad.recordKind(['x:list']), TypeError, 'cannot be tested');
});

Deno.test('list: a valid request is parsed with defaults', () => {
	const list = AccountInvite.parseList({});
	assertEquals(list, { limit: 25, offset: 0, filters: [], sort: [] });
	const full = AccountInvite.parseList({
		limit: '10',
		offset: '20',
		filters: JSON.stringify([
			{ columnId: 'status', type: 'option', operator: 'is', values: ['pending'] },
			{ columnId: 'email', type: 'text', operator: 'contains', values: ['ali'] },
		]),
	});
	assertEquals(full.limit, 10);
	assertEquals(full.offset, 20);
	assertEquals(full.filters.length, 2);
});

Deno.test('list: bad requests are refused with reasons', () => {
	const refused = (query: Record<string, unknown>, text: string) =>
		assertThrows(() => AccountInvite.parseList(query), ModelInputError, text);
	const filters = (value: unknown) => ({ filters: JSON.stringify(value) });
	refused(
		filters([{ columnId: 'token', type: 'text', operator: 'contains', values: ['a'] }]),
		'cannot be filtered by token',
	);
	refused(
		filters([{ columnId: 'email', type: 'option', operator: 'is', values: ['a'] }]),
		'wrong type',
	);
	refused(
		filters([{ columnId: 'email', type: 'text', operator: 'is', values: ['a'] }]),
		'does not support "is"',
	);
	refused(
		filters([{ columnId: 'status', type: 'option', operator: 'is', values: ['gone'] }]),
		'not offered',
	);
	refused(
		filters([{ columnId: 'createdAt', type: 'date', operator: 'is', values: ['nope'] }]),
		'valid date',
	);
	refused(
		filters([{ columnId: 'email', type: 'text', operator: 'contains', values: [] }]),
		'missing its value',
	);
	refused({ filters: 'not json' }, 'Filters must be a list');
	// A page size above the maximum is reduced to it, not refused.
	assertEquals(AccountInvite.parseList({ limit: '1000' }).limit, 100);
	refused({ sort: 'email:desc' }, 'cannot be sorted by email');
	refused({ sort: 'email:sideways' }, 'Sort must look like');
	const many = Array.from({ length: 21 }, () => ({
		columnId: 'email',
		type: 'text',
		operator: 'contains',
		values: ['a'],
	}));
	refused(filters(many), 'at most 20 filters');
	const error = assertThrows(() => AccountInvite.parseList({ limit: '0' }));
	assertInstanceOf(error, ModelInputError);
	assertEquals((error as ModelInputError).status, 400);
});

const Product = defineModel('products', {
	name: field(z.string(), { filter: true, sort: true, input: 'both' }),
	sku: field(z.string(), { input: 'both' }),
	price: field(z.number(), { filter: { min: 0, max: 1000 }, sort: true }),
	tags: field(z.array(z.enum(['new', 'sale', 'gift'])), { filter: true }),
	category: field(objectId(), { filter: true, ref: 'categories' }),
	isActive: field(z.boolean(), {
		filter: { name: 'status', type: 'option', values: { active: true, inactive: false } },
	}),
	at: field(date(), { filter: true }),
	owner: field(objectId()),
}, {
	filters: { anything: { type: 'text', fields: ['name', 'sku'], label: 'Name or SKU' } },
	computed: {
		ownerName: {
			schema: z.string(),
			lookup: { collection: 'users', fields: ['username', 'email'], field: 'owner' },
		},
	},
	list: { defaultSort: { field: 'name', direction: 'asc' } },
});

const mongo = (filters: unknown[], sort?: string) =>
	Product.toMongo(
		Product.parseList({ filters: JSON.stringify(filters), ...(sort ? { sort } : {}) }),
	);
const only = (filter: Record<string, unknown>) =>
	({ columnId: filter.c, type: filter.t, operator: filter.o, values: filter.v });

Deno.test('list: text filters escape and bound the value', () => {
	assertEquals(
		mongo([only({ c: 'name', t: 'text', o: 'contains', v: ['a.b*'] })]).filter,
		{ $and: [{ name: { $regex: 'a\\.b\\*', $options: 'i' } }] },
	);
	assertEquals(
		mongo([only({ c: 'name', t: 'text', o: 'does not contain', v: ['x'] })]).filter,
		{ $and: [{ name: { $not: { $regex: 'x', $options: 'i' } } }] },
	);
	const long = 'y'.repeat(150);
	const clause = mongo([only({ c: 'name', t: 'text', o: 'contains', v: [long] })])
		.filter.$and as Record<string, { $regex: string }>[];
	assertEquals(clause[0]?.name?.$regex.length, 100);
});

Deno.test('list: a multi field filter matches any of its fields', () => {
	assertEquals(
		mongo([only({ c: 'anything', t: 'text', o: 'contains', v: ['ab'] })]).filter,
		{
			$and: [{
				$or: [
					{ name: { $regex: 'ab', $options: 'i' } },
					{ sku: { $regex: 'ab', $options: 'i' } },
				],
			}],
		},
	);
	assertEquals(
		mongo([only({ c: 'anything', t: 'text', o: 'does not contain', v: ['ab'] })])
			.filter,
		{
			$and: [{
				$and: [
					{ name: { $not: { $regex: 'ab', $options: 'i' } } },
					{ sku: { $not: { $regex: 'ab', $options: 'i' } } },
				],
			}],
		},
	);
});

Deno.test('list: number filters respect range and sort between values', () => {
	assertEquals(
		mongo([only({ c: 'price', t: 'number', o: 'is between', v: [50, 10] })]).filter,
		{ $and: [{ price: { $gte: 10, $lte: 50 } }] },
	);
	assertEquals(
		mongo([only({ c: 'price', t: 'number', o: 'is not between', v: [10, 50] })])
			.filter,
		{ $and: [{ $or: [{ price: { $lt: 10 } }, { price: { $gt: 50 } }] }] },
	);
	assertEquals(
		mongo([only({ c: 'price', t: 'number', o: 'is greater than', v: ['5'] })]).filter,
		{ $and: [{ price: { $gt: 5 } }] },
	);
	assertThrows(
		() => mongo([only({ c: 'price', t: 'number', o: 'is', v: [5000] })]),
		ModelInputError,
		'in range',
	);
});

Deno.test('list: date filters work on whole days in UTC', () => {
	const day = new Date('2026-12-04T00:00:00.000Z');
	const next = new Date('2026-12-05T00:00:00.000Z');
	assertEquals(
		mongo([only({ c: 'at', t: 'date', o: 'is', v: ['2026-12-04T15:30:00Z'] })]).filter,
		{ $and: [{ at: { $gte: day, $lt: next } }] },
	);
	assertEquals(
		mongo([only({ c: 'at', t: 'date', o: 'is after', v: ['2026-12-04'] })]).filter,
		{ $and: [{ at: { $gte: next } }] },
	);
	assertEquals(
		mongo([only({ c: 'at', t: 'date', o: 'is on or before', v: ['2026-12-04'] })])
			.filter,
		{ $and: [{ at: { $lt: next } }] },
	);
	assertEquals(
		mongo([
			only({ c: 'at', t: 'date', o: 'is between', v: ['2026-12-05', '2026-12-04'] }),
		]).filter,
		{ $and: [{ at: { $gte: day, $lt: new Date('2026-12-06T00:00:00.000Z') } }] },
	);
});

Deno.test('list: option filters map public values to stored ones', () => {
	assertEquals(
		mongo([only({ c: 'status', t: 'option', o: 'is', v: ['inactive'] })]).filter,
		{ $and: [{ isActive: false }] },
	);
	const id = '665f1a2b3c4d5e6f7a8b9c0d';
	const filter = mongo([only({ c: 'category', t: 'option', o: 'is any of', v: [id] })])
		.filter.$and as Record<string, { $in: ObjectId[] }>[];
	assertInstanceOf(filter[0]?.category?.$in[0], ObjectId);
	assertThrows(
		() => mongo([only({ c: 'category', t: 'option', o: 'is', v: ['nope'] })]),
		ModelInputError,
		'record id',
	);
	assertEquals(
		mongo([only({ c: 'tags', t: 'multiOption', o: 'include all of', v: ['new', 'sale'] })])
			.filter,
		{ $and: [{ tags: { $all: ['new', 'sale'] } }] },
	);
	assertEquals(
		mongo([only({ c: 'tags', t: 'multiOption', o: 'exclude if all', v: ['gift'] })])
			.filter,
		{ $and: [{ tags: { $not: { $all: ['gift'] } } }] },
	);
});

Deno.test('list: sorting is allowlisted and ends with _id', () => {
	assertEquals(mongo([]).sort, { name: 1, _id: -1 });
	assertEquals(mongo([], 'price:desc,name:asc').sort, {
		price: -1,
		name: 1,
		_id: -1,
	});
	assertEquals(AccountInvite.toMongo(AccountInvite.parseList({})).sort, { _id: -1 });
	assertEquals(mongo([]).filter, {});
	assertEquals(mongo([]).skip, 0);
	assertEquals(mongo([]).limit, 25);
});

Deno.test('list: lookup filters read matching ids first', async () => {
	const seen: unknown[] = [];
	const ids = [new ObjectId(), new ObjectId()];
	const database = {
		collection: (name: string) => ({
			find: (query: unknown, options: unknown) => {
				seen.push({ name, query, options });
				return { toArray: () => Promise.resolve(ids.map((_id) => ({ _id }))) };
			},
		}),
	} as never;
	const list = Product.parseList({
		filters: JSON.stringify([
			only({ c: 'ownerName', t: 'text', o: 'contains', v: ['ali'] }),
		]),
	});
	assertThrows(() => Product.toMongo(list), Error, 'resolveLookups');
	const app = new ObjectId();
	const lookups = await Product.resolveLookups(database, list, { app });
	assertEquals(seen, [{
		name: 'users',
		query: {
			$and: [{ app }, {
				$or: [
					{ username: { $regex: 'ali', $options: 'i' } },
					{ email: { $regex: 'ali', $options: 'i' } },
				],
			}],
		},
		options: { projection: { _id: 1 }, limit: 1001 },
	}]);
	assertEquals(Product.toMongo(list, lookups).filter, {
		$and: [{ owner: { $in: ids } }],
	});
	const tooMany = {
		collection: () => ({
			find: () => ({
				toArray: () =>
					Promise.resolve(Array.from({ length: 1001 }, () => ({ _id: new ObjectId() }))),
			}),
		}),
	} as never;
	await assertRejects(
		() => Product.resolveLookups(tooMany, list),
		ModelInputError,
		'Too many records',
	);
});

Deno.test('notes: only public notes are published', () => {
	const notes = fieldNotesOf(AccountInvite.view);
	assertEquals(notes?.status, {
		title: 'fields.status',
		'x-codexa-ui': {
			display: 'badge',
			filter: {
				id: 'status',
				type: 'option',
				options: ['pending', 'accepted', 'declined', 'expired', 'revoked'],
			},
		},
	});
	assertEquals(notes?.tokenExpiresAt, {
		title: 'fields.expires',
		'x-codexa-ui': { filter: { id: 'expiresAt', type: 'date' } },
	});
	assertEquals(notes?.account, {
		title: 'fields.account',
		'x-codexa-ui': { ref: 'accounts', belongsTo: 'account' },
	});
	assertEquals(notes?.role?.['x-codexa-ui'], {
		filter: { id: 'role', type: 'text' },
	});
	assertEquals('token' in (notes ?? {}), false);
	assertEquals(fieldNotesOf(AccountInvite.create)?.message, {
		title: 'fields.message',
		'x-codexa-ui': { widget: 'textarea', column: false },
	});
	assertEquals(fieldNotesOf(Product.view)?.category?.['x-codexa-ui'], {
		filter: { id: 'category', type: 'option', ref: 'categories' },
		ref: 'categories',
	});
});

Deno.test('notes: an extended schema keeps the notes of model fields', () => {
	const body = AccountInvite.create.extend({ acceptUrl: z.url() });
	assertEquals(fieldNotesOf(body), undefined);
	annotateSchema([AccountInvite.create], body);
	assertEquals(fieldNotesOf(body)?.email?.title, 'fields.email');
	assertEquals('acceptUrl' in (fieldNotesOf(body) ?? {}), false);
	// A field that only shares a name is left alone.
	const other = z.object({ email: z.string() });
	annotateSchema([AccountInvite.create], other);
	assertEquals(fieldNotesOf(other), undefined);
	// Notes reach the JSON Schema through the generator's override hook.
	const page = z.object({ items: z.array(AccountInvite.view) });
	const out = z.toJSONSchema(page, {
		io: 'output',
		override(context) {
			const found = fieldNotesOf(context.zodSchema);
			const properties = (context.jsonSchema as {
				properties?: Record<string, Record<string, unknown>>;
			}).properties;
			if (!found || !properties) return;
			for (const [key, value] of Object.entries(found)) {
				Object.assign(properties[key] ?? {}, value);
			}
		},
	}) as unknown as {
		properties: {
			items: { items: { properties: Record<string, Record<string, unknown>> } };
		};
	};
	assertEquals(out.properties.items.items.properties.email?.title, 'fields.email');
	assertEquals(out.properties.items.items.properties.app?.pattern, '^[a-f0-9]{24}$');
});

Deno.test('model: collection, indexes, and extension', async () => {
	const calls: unknown[] = [];
	const database = {
		collection: (name: string, options?: unknown) => {
			calls.push({ name, options });
			return {
				createIndexes: (indexes: unknown) => {
					calls.push({ indexes });
					return Promise.resolve([]);
				},
			};
		},
	} as never;
	AccountInvite.collection(database);
	assertEquals(calls[0], { name: 'invites', options: MODEL_COLLECTION_OPTIONS });
	await AccountInvite.ensureIndexes(database);
	assertEquals(calls[2], { indexes: AccountInvite.indexes });

	const Extended = AccountInvite.extend({
		source: field(z.enum(['web', 'api']).optional(), { filter: true }),
	});
	assertEquals(Extended.name, 'invites');
	assertEquals(Object.keys(Extended.view.shape).includes('source'), true);
	assertEquals(Extended.filters.at(-1)?.id, 'source');
	assertEquals(Object.keys(AccountInvite.view.shape).includes('source'), false);
});

Deno.test('model: parseId reads ids as they are stored', () => {
	const hex = '665f1a2b3c4d5e6f7a8b9c0d';
	const parsed = AccountInvite.parseId(hex);
	assertInstanceOf(parsed, ObjectId);
	assertEquals((parsed as ObjectId).toHexString(), hex);
	assertThrows(() => AccountInvite.parseId('nope'), ModelInputError, 'not valid');
	assertThrows(() => AccountInvite.parseId(42), ModelInputError, 'not valid');
	const Slugged = defineModel('pages', {
		title: field(z.string(), { input: 'both' }),
	}, { id: z.string().regex(/^[a-z-]+$/) });
	assertEquals(Slugged.parseId('about-us'), 'about-us');
	assertThrows(() => Slugged.parseId('About Us'), ModelInputError, 'not valid');
});

Deno.test('list: the query documents every filter and sortable field', () => {
	const query = z.toJSONSchema(Product.listQuery, { io: 'input' }) as {
		properties: Record<string, unknown>;
	};
	assertEquals(query.properties.filters, {
		anyOf: [
			{ type: 'string', maxLength: 4096 },
			{ type: 'array', items: {} },
		],
	});
	const notes = fieldNotesOf(Product.listQuery);
	assertEquals(
		(notes?.filters?.['x-codexa-ui'] as { filters: { id: string }[] }).filters
			.map((filter) => filter.id),
		['name', 'price', 'tags', 'category', 'status', 'at', 'ownerName', 'anything'],
	);
	assertEquals(notes?.sort?.['x-codexa-ui'], { sortable: ['name', 'price'] });
	// Arrays given in code are accepted as well as JSON text.
	assertEquals(
		Product.parseList({
			filters: [{ columnId: 'name', type: 'text', operator: 'contains', values: ['a'] }],
			sort: [{ column: 'price', direction: 'desc' }],
		}).sort,
		[{ column: 'price', direction: 'desc' }],
	);
	assertThrows(
		() => Product.parseList({ filters: 'x'.repeat(5000) }),
		ModelInputError,
		'at most 4096 characters',
	);
});
