/**
 * `defineModel()`: one description of a MongoDB collection, and everything
 * derived from it. The stored schema, the API schemas, the list filters, the
 * indexes, and the policy record kind all come from the same fields, so they
 * can never disagree.
 */

import { ObjectId } from 'mongodb';
import type { Collection, Db, Document, IndexDescription } from 'mongodb';
import { z } from '@zod/zod';
import { isStampedOnUpdate, type ModelField } from './field.ts';
import {
	listQuerySchema,
	type ListRules,
	ModelInputError,
	parseList,
	resolveLookups,
	toMongo,
} from './list.ts';
import { notesForObject, publicNotesOf } from './notes.ts';
import {
	baseOf,
	hasDefault,
	isOpenObject,
	isOptional,
	objectId,
	objectShapeOf,
	schemaAtPath,
	updateFormOf,
	type ValueKind,
	valueKindOf,
	withoutDefault,
} from './schema.ts';
import type {
	ComputedField,
	FieldFilterNote,
	FieldNotes,
	FilterColumn,
	FilterLookups,
	FilterValues,
	ModelFilter,
	ModelOptions,
	MongoList,
	MongoUpdate,
	ParsedList,
	PublicFilter,
	RecordFieldType,
	RecordKind,
	RecordKindExtra,
} from './types.ts';

/** The fields of a model, by name. */
export type ModelFields = Readonly<Record<string, ModelField>>;

/** The computed values of a model, by name. */
export type ModelComputed = Readonly<Record<string, ComputedField>>;

type NoComputed = Record<never, never>;

/** The shape of the stored document. */
type StoredShape<F extends ModelFields> = { [K in keyof F]: F[K]['schema'] };

/** Field names marked `private`. */
type PrivateKeys<F extends ModelFields> = {
	[K in keyof F]: F[K]['notes'] extends { private: true } ? K : never;
}[keyof F];

/** Field names a request may set in the given mode. */
type InputKeys<F extends ModelFields, Mode extends 'create' | 'update'> = {
	[K in keyof F]: F[K]['notes'] extends { input: infer I }
		? I extends Mode | 'both' ? K : never
		: never;
}[keyof F];

/** The schema a request uses for a field. */
type RequestSchema<M extends ModelField> = M['notes'] extends
	{ inputSchema: infer S extends z.ZodType } ? S : M['schema'];

/** A field in a create body: a default becomes optional, it is applied later. */
type CreateSchema<M extends ModelField> = M['notes'] extends
	{ inputSchema: infer S extends z.ZodType } ? S
	: M['schema'] extends z.ZodDefault<infer Inner extends z.ZodType>
		? z.ZodOptional<Inner>
	: M['schema'];

/** The schema inside optional, nullable, default, and readonly layers. */
type Unwrapped<S> = S extends
	| z.ZodDefault<infer Inner>
	| z.ZodPrefault<infer Inner>
	| z.ZodOptional<infer Inner>
	| z.ZodNullable<infer Inner>
	| z.ZodReadonly<infer Inner> ? Unwrapped<Inner>
	: S;

/**
 * The update form of a schema that holds an object: every key optional and
 * every default removed, at every depth. Mirrors `updateFormOf()`.
 */
type UpdateForm<S> = S extends
	z.ZodDefault<infer Inner> | z.ZodPrefault<infer Inner> ? UpdateForm<Inner>
	: S extends z.ZodOptional<infer Inner> ? z.ZodOptional<UpdateForm<Inner>>
	: S extends z.ZodNullable<infer Inner> ? z.ZodNullable<UpdateForm<Inner>>
	: S extends z.ZodReadonly<infer Inner> ? z.ZodReadonly<UpdateForm<Inner>>
	: S extends z.ZodObject<infer Shape, infer Config> ? z.ZodObject<
			{
				-readonly [K in keyof Shape]: z.ZodOptional<
					UpdateForm<Shape[K]>
				>;
			},
			Config
		>
	: S;

/**
 * A field in an update body: always optional, defaults never applied. An
 * object field also has every nested key optional, because an update sends
 * only what changes and `toUpdate()` merges it into the stored object.
 */
type UpdateSchema<M extends ModelField> = Unwrapped<RequestSchema<M>> extends
	z.ZodObject ? z.ZodOptional<UpdateForm<RequestSchema<M>>>
	: RequestSchema<M> extends z.ZodDefault<infer Inner extends z.ZodType>
		? z.ZodOptional<Inner>
	: RequestSchema<M> extends z.ZodOptional<z.ZodType> ? RequestSchema<M>
	: z.ZodOptional<RequestSchema<M>>;

type ViewShape<
	F extends ModelFields,
	C extends ModelComputed,
	Id extends z.ZodType,
> =
	& Omit<StoredShape<F>, PrivateKeys<F>>
	& { _id: Id }
	& { [K in keyof C]: C[K]['schema'] };

type CreateShape<F extends ModelFields> = {
	[K in InputKeys<F, 'create'>]: CreateSchema<F[K]>;
};

type UpdateShape<F extends ModelFields> = {
	[K in InputKeys<F, 'update'>]: UpdateSchema<F[K]>;
};

/** The default `_id` schema. */
type DefaultId = ReturnType<typeof objectId>;

/** A described collection and everything derived from it. */
export interface Model<
	F extends ModelFields = ModelFields,
	C extends ModelComputed = ModelComputed,
	Id extends z.ZodType = z.ZodType,
> {
	/** The MongoDB collection name. */
	readonly name: string;
	/** The fields as declared, with their notes. */
	readonly fields: F;
	/** The computed values as declared. */
	readonly computed: C;
	/** The options as declared. */
	readonly options: ModelOptions<C, Id>;

	/** The stored document. */
	readonly schema: z.ZodObject<StoredShape<F>>;
	/** What the API returns: stored fields except private ones, then `_id` and computed values. */
	readonly view: z.ZodObject<ViewShape<F, C, Id>>;
	/** A create body: fields with `input` `create` or `both`. */
	readonly create: z.ZodObject<CreateShape<F>>;
	/**
	 * An update body: fields with `input` `update` or `both`, all optional.
	 * Inside an object field every key is optional too, and no default
	 * applies, so a request sends only what changes. Write it with
	 * `toUpdate()`, which keeps the keys a request leaves out.
	 */
	readonly update: z.ZodObject<UpdateShape<F>>;
	/** A page of the view: `{ items, total, limit, offset }`. */
	readonly page: z.ZodObject<{
		items: z.ZodArray<z.ZodObject<ViewShape<F, C, Id>>>;
		total: z.ZodNumber;
		limit: z.ZodNumber;
		offset: z.ZodNumber;
	}>;
	/** A list request: `limit`, `offset`, `filters`, and `sort`. */
	readonly listQuery: ReturnType<typeof listQuerySchema>;

	/** Filters as clients see them. Safe to publish. */
	readonly filters: readonly PublicFilter[];
	/** Filters with their stored paths. The server allowlist, never published. */
	readonly filterColumns: readonly FilterColumn[];
	/** Field names lists may be sorted by. */
	readonly sortable: readonly string[];
	/** A MongoDB projection that returns exactly the stored view fields. */
	readonly projection: Readonly<Record<string, 1>>;
	/** Every index, from field notes then options. */
	readonly indexes: readonly IndexDescription[];

	/**
	 * Reads a record id from a request, such as a path parameter, as it is
	 * stored: an ObjectId for the default `_id`, otherwise checked by the
	 * `id` schema. Throws `ModelInputError` for a malformed id.
	 */
	parseId(value: unknown): unknown;
	/** Checks a list request. Throws `ModelInputError` for a bad one. */
	parseList(query: unknown): ParsedList;
	/** Reads the ids lookup filters match. Needed only with computed lookups. */
	resolveLookups(
		database: Db,
		list: ParsedList,
		where?: Record<string, unknown>,
	): Promise<FilterLookups>;
	/** A checked list request as MongoDB filter, sort, skip, and limit. */
	toMongo(list: ParsedList, lookups?: FilterLookups): MongoList;
	/**
	 * A checked update body as a MongoDB `$set`, so an update changes only
	 * what it sends.
	 *
	 * - A value that is not a nested object is set as sent.
	 * - A nested object is merged into the stored one. Each key it sends is
	 *   set by its dot path, such as `address.city`, and the keys it leaves
	 *   out keep their stored values. The merged object is checked against
	 *   the field's stored schema first, so a record never stores half an
	 *   object, and a refused merge throws `ModelInputError`.
	 * - When the record has no such object yet, the merged object is the
	 *   sent one, with its defaults, and it is set whole.
	 * - With `timestamps()`, any change also sets `updatedAt` to now, unless
	 *   the changes send it. An update that changes nothing stays
	 *   `{ $set: {} }`.
	 *
	 * `current` is the stored record, read in the request's scope. It is
	 * needed only when `needsRecord(changes)` is true.
	 *
	 * @example
	 * // stored: { address: { city: 'Karachi', country: 'PK', zip: '74000' } }
	 * Shop.toUpdate({ title: 'New', address: { city: 'Lahore' } }, stored)
	 * // { $set: { title: 'New', 'address.city': 'Lahore' } }
	 */
	toUpdate(
		changes: Readonly<Record<string, unknown>>,
		current?: Readonly<Record<string, unknown>>,
	): MongoUpdate;
	/**
	 * Whether `toUpdate()` needs the stored record for these changes: true
	 * when they change a key inside a nested object field.
	 */
	needsRecord(changes: Readonly<Record<string, unknown>>): boolean;
	/** The typed collection, opened so an undefined optional field is not stored as null. */
	collection<T extends Document = z.output<z.ZodObject<StoredShape<F>>>>(
		database: Db,
	): Collection<T>;
	/** Creates every index of the model. */
	ensureIndexes(database: Db): Promise<void>;
	/** The policy engine's record kind, with the permissions that act on records. */
	recordKind(
		permissions: readonly string[],
		extra?: RecordKindExtra,
	): RecordKind;
	/** A model of the same collection with more fields, for host extensions. */
	extend<More extends ModelFields>(
		fields: More,
	): Model<Omit<F, keyof More> & More, C, Id>;
}

/**
 * How every model collection is opened. Requests may carry an optional
 * field as undefined, and the driver would store it as null by default,
 * which the schema then refuses on the next update.
 */
export const MODEL_COLLECTION_OPTIONS: Readonly<{ ignoreUndefined: true }> =
	Object.freeze({ ignoreUndefined: true });

/** Names that are not allowed as fields, because the model sets them. */
const RESERVED = new Set(['_id']);

/**
 * The record field type a policy condition compares a value as. A list of
 * single values has the type of its elements: MongoDB tests a condition on
 * a list against each element, so `$eq` means "contains".
 */
function recordTypeOf(kind: ValueKind): RecordFieldType | undefined {
	switch (kind.kind) {
		case 'array':
			return kind.element.kind === 'array' ||
					kind.element.kind === 'object'
				? undefined
				: recordTypeOf(kind.element);
		case 'objectId':
			return 'id';
		case 'string':
		case 'enum':
			return 'text';
		case 'number':
			return 'number';
		case 'date':
			return 'date';
		case 'boolean':
			return 'boolean';
		default:
			return undefined;
	}
}

/**
 * The filter column of one stored path: its type read from the schema at
 * that path unless given, and the values an option filter accepts.
 * `subject` names the declaration in errors, such as `Field "status"`.
 *
 * @example
 * columnOf('country', 'address.country', z.enum(['PK', 'US']), {}, 'Filter "country"')
 * // { id: 'country', type: 'option', field: 'address.country', options: ['PK', 'US'] }
 */
function columnOf(
	id: string,
	path: string,
	schema: z.ZodType,
	options: FieldFilterNote | ModelFilter,
	subject: string,
): FilterColumn {
	const inferred = inferFilter(valueKindOf(schema));
	const type = options.type ?? inferred?.type;
	if (!type) {
		throw new TypeError(
			`${subject} cannot be a filter: give filter.type and filter.values.`,
		);
	}
	switch (type) {
		case 'text':
			return { id, type, field: path };
		case 'number':
			return {
				id,
				type,
				field: path,
				...(options.min !== undefined ? { min: options.min } : {}),
				...(options.max !== undefined ? { max: options.max } : {}),
			};
		case 'date':
			return { id, type, field: path };
		case 'option':
		case 'multiOption': {
			const values: FilterValues | undefined = options.values ??
				inferred?.values;
			if (!values) {
				throw new TypeError(
					`${subject} needs filter.values for an ${type} filter.`,
				);
			}
			return { id, type, field: path, options: values };
		}
		default:
			throw new TypeError(`${subject} has an unknown filter type.`);
	}
}

/** The filter a field declares, with the type and values its schema implies. */
function filterColumnOf(
	name: string,
	definition: ModelField,
): FilterColumn | undefined {
	const note = definition.notes.filter;
	if (!note) return undefined;
	const options = typeof note === 'object' ? note : {};
	return columnOf(
		options.name ?? name,
		name,
		definition.schema,
		options,
		`Field "${name}"`,
	);
}

/**
 * The schema a model filter's path names. The path starts at a field that
 * is not private, and every segment must be declared by its schema, so a
 * typo fails when the model is defined instead of matching nothing.
 */
function schemaOfPath(
	fields: ModelFields,
	path: string,
	subject: string,
): z.ZodType {
	const segments = path.split('.');
	// `$` starts a MongoDB operator, and an empty segment names nothing.
	if (segments.some((segment) => !segment || segment.startsWith('$'))) {
		throw new TypeError(`${subject} reads "${path}", which is not a path.`);
	}
	const [root, ...rest] = segments;
	if (!Object.hasOwn(fields, root) || fields[root]?.notes.private) {
		throw new TypeError(
			`${subject} reads "${path}", which is not a visible field.`,
		);
	}
	const schema = schemaAtPath(fields[root].schema, rest);
	if (!schema) {
		throw new TypeError(
			`${subject} reads "${path}", which the schema of "${root}" does not declare.`,
		);
	}
	return schema;
}

/** The column of a filter declared in the model options. */
function modelFilterColumn(
	fields: ModelFields,
	id: string,
	filter: ModelFilter,
): FilterColumn {
	const subject = `Filter "${id}"`;
	if ((filter.field === undefined) === (filter.fields === undefined)) {
		throw new TypeError(`${subject} needs exactly one of field or fields.`);
	}
	if (filter.fields !== undefined) {
		const [first, ...rest] = filter.fields;
		if (!first) throw new TypeError(`${subject} needs fields.`);
		for (const path of filter.fields) schemaOfPath(fields, path, subject);
		if (filter.type !== undefined && filter.type !== 'text') {
			throw new TypeError(
				`${subject} matches several fields, so it must be a text filter.`,
			);
		}
		return {
			id,
			type: 'text',
			field: first,
			fields: rest,
		};
	}
	const path = filter.field as string;
	return columnOf(
		id,
		path,
		schemaOfPath(fields, path, subject),
		filter,
		subject,
	);
}

/** Whether a value is a plain object, as JSON and MongoDB documents are. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false;
	}
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/** Whether a change writes keys inside a nested object field. */
function changesNested(definition: ModelField, value: unknown): boolean {
	return isPlainObject(value) &&
		objectShapeOf(definition.schema) !== undefined;
}

/**
 * The stored object with the sent keys merged in, at every depth. Only keys
 * the schema declares are merged, and anything that is not a nested object
 * on both sides replaces the stored value.
 */
function mergeNested(
	stored: unknown,
	sent: unknown,
	schema: z.ZodType | undefined,
): unknown {
	const shape = schema ? objectShapeOf(schema) : undefined;
	if (!shape || !isPlainObject(sent) || !isPlainObject(stored)) return sent;
	// An open object also takes keys it does not declare, as values.
	const open = isOpenObject(schema as z.ZodType);
	const merged: Record<string, unknown> = { ...stored };
	for (const [key, value] of Object.entries(sent)) {
		if (value === undefined) continue;
		if (Object.hasOwn(shape, key)) {
			merged[key] = mergeNested(stored[key], value, shape[key]);
		} else if (open && key !== '__proto__') {
			merged[key] = value;
		}
	}
	return merged;
}

/**
 * Adds to `set` the dot path of every key the update sends inside nested
 * objects that are stored, with the checked value. A nested object the
 * record does not have yet is set whole, defaults included.
 */
function setChanged(
	set: Record<string, unknown>,
	path: string,
	sent: unknown,
	stored: unknown,
	checked: unknown,
	schema: z.ZodType | undefined,
): void {
	const shape = schema ? objectShapeOf(schema) : undefined;
	if (
		shape && !isOpenObject(schema as z.ZodType) && isPlainObject(sent) &&
		isPlainObject(stored) && isPlainObject(checked)
	) {
		for (const [key, value] of Object.entries(sent)) {
			if (value === undefined || !Object.hasOwn(shape, key)) continue;
			setChanged(
				set,
				`${path}.${key}`,
				value,
				stored[key],
				checked[key],
				shape[key],
			);
		}
		return;
	}
	set[path] = checked;
}

/** The filter a value kind implies, when it implies one. */
function inferFilter(
	kind: ValueKind,
): { type: FilterColumn['type']; values?: FilterValues } | undefined {
	switch (kind.kind) {
		case 'string':
			return { type: 'text' };
		case 'number':
			return { type: 'number' };
		case 'date':
			return { type: 'date' };
		case 'enum':
			return { type: 'option', values: kind.values };
		case 'objectId':
			return { type: 'option', values: 'objectId' };
		case 'boolean':
			return { type: 'option', values: { true: true, false: false } };
		case 'array':
			switch (kind.element.kind) {
				case 'enum':
					return { type: 'multiOption', values: kind.element.values };
				case 'objectId':
					return { type: 'multiOption', values: 'objectId' };
				default:
					return undefined;
			}
		default:
			return undefined;
	}
}

/** The public view of a filter: never its stored path or value map. */
function publicFilterOf(
	column: FilterColumn,
	label: string | undefined,
	ref: string | undefined,
): PublicFilter {
	const base: { -readonly [K in keyof PublicFilter]: PublicFilter[K] } = {
		id: column.id,
		type: column.type,
	};
	if (label) base.label = label;
	if (column.type === 'number') {
		if (column.min !== undefined) base.min = column.min;
		if (column.max !== undefined) base.max = column.max;
	}
	if (column.type === 'option' || column.type === 'multiOption') {
		if (column.options === 'objectId') {
			if (ref) base.ref = ref;
		} else {
			base.options = Array.isArray(column.options)
				? [...column.options]
				: Object.keys(column.options);
		}
	}
	return Object.freeze(base);
}

/** The published part of a filter, for a field's notes. */
function publicFilterFor(
	column: FilterColumn | undefined,
	ref: string | undefined,
): PublicFilter | undefined {
	return column ? publicFilterOf(column, undefined, ref) : undefined;
}

/** Checks notes that only make sense together. */
function checkNotes(name: string, notes: FieldNotes) {
	if (RESERVED.has(name)) {
		throw new TypeError(
			`"${name}" is set by the model and cannot be a field.`,
		);
	}
	if (notes.private) {
		for (const key of ['filter', 'sort', 'policy', 'ref'] as const) {
			if (notes[key]) {
				throw new TypeError(
					`Field "${name}" is private, so it cannot have "${key}".`,
				);
			}
		}
		if (notes.input && notes.input !== 'none') {
			throw new TypeError(
				`Field "${name}" is private, so a request cannot set it.`,
			);
		}
	}
	if (
		notes.input &&
		!['create', 'update', 'both', 'none'].includes(notes.input)
	) {
		throw new TypeError(
			`Field "${name}" has an unknown input "${notes.input}".`,
		);
	}
	if (notes.belongsTo && !['account', 'user'].includes(notes.belongsTo)) {
		throw new TypeError(
			`Field "${name}" has an unknown belongsTo "${notes.belongsTo}".`,
		);
	}
}

/**
 * Describes one MongoDB collection once. Every API schema, filter, index,
 * and policy entry is derived from these fields.
 *
 * @example
 * export const Note = defineModel('notes', {
 *   account: field(objectId(), { belongsTo: 'account' }),
 *   title: field(z.string().max(200), { input: 'both', filter: true, sort: true }),
 *   ...timestamps({ createdAt: { filter: true } }),
 * })
 *
 * Note.view     // { account, title, createdAt, updatedAt, _id }
 * Note.create   // { title }
 * Note.update   // { title? }
 */
export function defineModel<
	const F extends ModelFields,
	const C extends ModelComputed = NoComputed,
	Id extends z.ZodType = DefaultId,
>(
	name: string,
	fields: F,
	options: ModelOptions<C, Id> = {},
): Model<F, C, Id> {
	if (!/^[A-Za-z0-9_.-]{1,120}$/.test(name)) {
		throw new TypeError(`"${name}" is not a valid collection name.`);
	}
	const computed = (options.computed ?? {}) as C;
	for (const [key, definition] of Object.entries(fields)) {
		checkNotes(key, definition.notes);
	}
	for (const key of Object.keys(computed)) {
		if (RESERVED.has(key) || Object.hasOwn(fields, key)) {
			throw new TypeError(
				`Computed value "${key}" has the name of a field.`,
			);
		}
	}

	const entries = Object.entries(fields);
	const visible = entries.filter(([, definition]) =>
		!definition.notes.private
	);
	const idSchema = options.id ?? objectId();

	// Stored, view, create, and update shapes reuse the field schemas
	// themselves, never copies, so their JSON forms stay exactly as declared.
	const stored = z.object(
		Object.fromEntries(
			entries.map(([key, definition]) => [key, definition.schema]),
		),
	);
	const view = z.object({
		...Object.fromEntries(
			visible.map(([key, definition]) => [key, definition.schema]),
		),
		_id: idSchema,
		...Object.fromEntries(
			Object.entries(computed).map(([key, value]) => [key, value.schema]),
		),
	});
	const createShape: Record<string, z.ZodType> = {};
	const updateShape: Record<string, z.ZodType> = {};
	for (const [key, definition] of entries) {
		const input = definition.notes.input ?? 'none';
		const request = definition.notes.inputSchema ?? definition.schema;
		if (input === 'create' || input === 'both') {
			createShape[key] = definition.notes.inputSchema ??
				(hasDefault(definition.schema)
					? withoutDefault(definition.schema).optional()
					: definition.schema);
		}
		if (input === 'update' || input === 'both') {
			// A plain value only loses its outer default. An object field
			// also has every nested key optional, see updateFormOf().
			const form = updateFormOf(request);
			updateShape[key] = isOptional(form) ? form : form.optional();
		}
	}
	const create = z.object(createShape);
	const update = z.object(updateShape);

	// Filters: field notes first, then computed lookups, then multi field filters.
	const filterColumns: FilterColumn[] = [];
	const publicFilters: PublicFilter[] = [];
	const addFilter = (
		column: FilterColumn,
		label?: string,
		ref?: string,
	) => {
		if (filterColumns.some((entry) => entry.id === column.id)) {
			throw new TypeError(`Two filters are named "${column.id}".`);
		}
		filterColumns.push(Object.freeze(column));
		publicFilters.push(publicFilterOf(column, label, ref));
	};
	// The filter each field declares itself, for its published notes.
	const fieldFilters = new Map<string, FilterColumn>();
	for (const [key, definition] of entries) {
		const column = filterColumnOf(key, definition);
		if (!column) continue;
		addFilter(column, definition.notes.label, definition.notes.ref);
		fieldFilters.set(key, column);
	}
	for (const [key, value] of Object.entries(computed)) {
		if (!value.lookup) continue;
		if (!Object.hasOwn(fields, value.lookup.field)) {
			throw new TypeError(
				`Computed "${key}" looks up "${value.lookup.field}", which is not a field.`,
			);
		}
		addFilter({
			id: key,
			type: 'text',
			field: value.lookup.field,
			lookup: {
				collection: value.lookup.collection,
				fields: [...value.lookup.fields],
			},
		}, value.label);
	}
	for (const [key, value] of Object.entries(options.filters ?? {})) {
		addFilter(
			modelFilterColumn(fields, key, value),
			value.label,
			value.ref,
		);
	}

	const sortable = entries
		.filter(([, definition]) => definition.notes.sort)
		.map(([key]) => key);
	const defaultSort = options.list?.defaultSort;
	const rules: ListRules = {
		columns: filterColumns,
		sortable: new Set(['_id', ...sortable]),
		pageSize: options.list?.pageSize ?? 25,
		maxPageSize: options.list?.maxPageSize ?? 100,
		defaultSort: defaultSort
			? { column: defaultSort.field, direction: defaultSort.direction }
			: undefined,
	};
	const listQuery = listQuerySchema(rules);
	// The whole filter list and the sortable fields, published on the list
	// query's own parameters. Filters over several fields or computed values
	// belong to no single field, so this is where clients find all of them.
	notesForObject(listQuery, {
		filters: {
			'x-codexa-ui': {
				filters: publicFilters.map((filter) => ({ ...filter })),
			},
		},
		sort: { 'x-codexa-ui': { sortable: [...sortable] } },
	});

	const indexes: IndexDescription[] = [];
	for (const [key, definition] of entries) {
		if (definition.notes.index === 'unique') {
			indexes.push({
				key: { [key]: 1 },
				unique: true,
				name: `${key}_unique`,
			});
		} else if (definition.notes.index) {
			indexes.push({ key: { [key]: 1 }, name: key });
		}
	}
	indexes.push(...(options.indexes ?? []));

	const projection = Object.freeze(
		Object.fromEntries(
			[...visible.map(([key]) => key), '_id'].map((
				key,
			) => [key, 1 as const]),
		),
	);

	// Public notes for the documentation, by field name of each API schema.
	const publicNotes = Object.fromEntries([
		...visible.map(([key, definition]) => [
			key,
			publicNotesOf(
				definition.notes,
				publicFilterFor(fieldFilters.get(key), definition.notes.ref),
			),
		]),
		...Object.entries(computed).map(([key, value]) => [
			key,
			publicNotesOf(
				value,
				publicFilterFor(
					filterColumns.find((column) => column.id === key),
					undefined,
				),
			),
		]),
	]);
	for (const target of [view, create, update]) {
		notesForObject(target, publicNotes);
	}

	// Only the updatedAt of timestamps() is stamped, not a hand written one
	const stampsUpdatedAt = Object.hasOwn(fields, 'updatedAt') &&
		isStampedOnUpdate(fields.updatedAt);

	const page = z.object({
		items: z.array(view),
		total: z.number().int(),
		limit: z.number().int(),
		offset: z.number().int(),
	});

	const model: Model<F, C, Id> = {
		name,
		fields,
		computed,
		options,
		schema: stored as Model<F, C, Id>['schema'],
		view: view as unknown as Model<F, C, Id>['view'],
		create: create as unknown as Model<F, C, Id>['create'],
		update: update as unknown as Model<F, C, Id>['update'],
		page: page as unknown as Model<F, C, Id>['page'],
		listQuery,
		filters: Object.freeze(publicFilters),
		filterColumns: Object.freeze(filterColumns),
		sortable: Object.freeze(sortable),
		projection,
		indexes: Object.freeze(indexes),
		parseId(value) {
			if (valueKindOf(idSchema).kind === 'objectId') {
				if (
					typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)
				) {
					throw new ModelInputError('The record id is not valid.');
				}
				return new ObjectId(value);
			}
			const result = idSchema.safeParse(value);
			if (!result.success) {
				throw new ModelInputError('The record id is not valid.');
			}
			return result.data;
		},
		parseList: (query) => parseList(listQuery, rules, query),
		resolveLookups: (database, list, where) =>
			resolveLookups(database, rules, list, where),
		toMongo: (list, lookups) => toMongo(rules, list, lookups),
		needsRecord: (changes) =>
			Object.entries(changes).some(([key, value]) =>
				Object.hasOwn(fields, key) && changesNested(fields[key], value)
			),
		toUpdate(changes, current) {
			const set: Record<string, unknown> = {};
			for (const [key, value] of Object.entries(changes)) {
				if (value === undefined) continue;
				const definition = Object.hasOwn(fields, key)
					? fields[key]
					: undefined;
				if (!definition || !changesNested(definition, value)) {
					set[key] = value;
					continue;
				}
				if (current === undefined) {
					throw new TypeError(
						`Changing inside "${key}" needs the stored record: pass it to toUpdate().`,
					);
				}
				const stored = current[key];
				const result = definition.schema.safeParse(
					mergeNested(stored, value, definition.schema),
				);
				if (!result.success) {
					throw new ModelInputError(
						result.error.issues.map((issue) =>
							`${
								[key, ...issue.path].join('.')
							}: ${issue.message}`
						),
					);
				}
				setChanged(
					set,
					key,
					value,
					stored,
					result.data,
					definition.schema,
				);
			}
			if (
				stampsUpdatedAt && Object.keys(set).length &&
				!Object.hasOwn(set, 'updatedAt')
			) {
				set.updatedAt = new Date();
			}
			return Object.freeze({ $set: set });
		},
		collection: <T extends Document>(database: Db) =>
			database.collection<T>(name, MODEL_COLLECTION_OPTIONS),
		async ensureIndexes(database) {
			if (indexes.length) {
				await database.collection(name).createIndexes([...indexes]);
			}
		},
		recordKind: (permissions, extra) =>
			recordKindOf(fields, options.shared === true, permissions, extra),
		extend: <More extends ModelFields>(more: More) =>
			defineModel(
				name,
				{ ...fields, ...more } as Omit<F, keyof More> & More,
				options,
			),
	};
	return Object.freeze(model);
}

/**
 * The policy engine's record kind: `_id`, every `belongsTo` field, and every
 * field with `policy: true`, each with the type it is compared as.
 */
function recordKindOf(
	fields: ModelFields,
	shared: boolean,
	permissions: readonly string[],
	extra: RecordKindExtra = {},
): RecordKind {
	const types: Record<string, RecordFieldType> = { _id: 'id' };
	const accountFields: string[] = [];
	const ownerFields: string[] = [];
	for (const [key, definition] of Object.entries(fields)) {
		const { belongsTo, policy } = definition.notes;
		if (!belongsTo && !policy) continue;
		const type = recordTypeOf(valueKindOf(baseOf(definition.schema)));
		if (!type) {
			throw new TypeError(
				`Field "${key}" cannot be tested by policies: its type is not an id, text, number, date, or boolean, or a list of one of them.`,
			);
		}
		types[key] = type;
		if (belongsTo === 'account') accountFields.push(key);
		if (belongsTo === 'user') ownerFields.push(key);
	}
	Object.assign(types, extra.fields ?? {});
	accountFields.push(...(extra.accountFields ?? []));
	ownerFields.push(...(extra.ownerFields ?? []));
	if (!permissions.length) {
		throw new TypeError(
			'A record kind needs the permissions that act on it.',
		);
	}
	return Object.freeze({
		fields: Object.freeze(types),
		...(accountFields.length
			? { accountFields: Object.freeze(accountFields) }
			: {}),
		...(shared ? { sharedWhenUnset: true } : {}),
		...(ownerFields.length
			? { ownerFields: Object.freeze(ownerFields) }
			: {}),
		permissions: Object.freeze([...permissions]),
	});
}
