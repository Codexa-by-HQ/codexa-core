/**
 * List requests: the filter model clients send, its checks against a
 * model's allowlist, and its translation into MongoDB query parts.
 *
 * Searching is a text filter with `contains`. There is no separate search
 * parameter, so the field a value is matched against is always declared.
 *
 * The operators and their meaning match the filter engine oauth uses today,
 * so the same filter list gives the same MongoDB filter in both.
 */

import { ObjectId } from 'mongodb';
import type { Db } from 'mongodb';
import { z } from '@zod/zod';
import type {
	FilterColumn,
	FilterLookups,
	FilterModel,
	FilterType,
	MongoList,
	ParsedList,
	SortKey,
} from './types.ts';

/** A request the model refuses, with readable reasons. Answer it as 400. */
export class ModelInputError extends Error {
	/** HTTP status to answer with. */
	readonly status = 400;
	/** Each reason the request was refused. */
	readonly issues: readonly string[];

	constructor(issues: string | readonly string[]) {
		const list = typeof issues === 'string' ? [issues] : [...issues];
		super(list.join(' '));
		this.name = 'ModelInputError';
		this.issues = Object.freeze(list);
	}
}

/** The operators of each filter type, exactly as bazza/ui names them. */
export const FILTER_OPERATORS: {
	readonly text: readonly ['contains', 'does not contain'];
	readonly number: readonly [
		'is',
		'is not',
		'is greater than',
		'is greater than or equal to',
		'is less than',
		'is less than or equal to',
		'is between',
		'is not between',
	];
	readonly date: readonly [
		'is',
		'is not',
		'is before',
		'is on or after',
		'is after',
		'is on or before',
		'is between',
		'is not between',
	];
	readonly option: readonly ['is', 'is not', 'is any of', 'is none of'];
	readonly multiOption: readonly [
		'include',
		'exclude',
		'include any of',
		'include all of',
		'exclude if any of',
		'exclude if all',
	];
} = Object.freeze(
	{
		text: Object.freeze(['contains', 'does not contain'] as const),
		number: Object.freeze(
			[
				'is',
				'is not',
				'is greater than',
				'is greater than or equal to',
				'is less than',
				'is less than or equal to',
				'is between',
				'is not between',
			] as const,
		),
		date: Object.freeze(
			[
				'is',
				'is not',
				'is before',
				'is on or after',
				'is after',
				'is on or before',
				'is between',
				'is not between',
			] as const,
		),
		option: Object.freeze(
			['is', 'is not', 'is any of', 'is none of'] as const,
		),
		multiOption: Object.freeze(
			[
				'include',
				'exclude',
				'include any of',
				'include all of',
				'exclude if any of',
				'exclude if all',
			] as const,
		),
	} as const satisfies Record<FilterType, readonly string[]>,
);

/** Most filters one request may send. */
export const MAX_FILTERS = 20;

/** Most characters of the `filters` parameter, checked before it is parsed. */
export const MAX_FILTERS_LENGTH = 4096;

/** Most characters of a text filter value that are matched. */
export const MAX_TEXT_FILTER_LENGTH = 100;

/** Most records a lookup filter may match before the request is refused. */
export const LOOKUP_LIMIT = 1000;

/** Most sort keys one request may send. */
export const MAX_SORT_KEYS = 3;

/** Largest offset a request may ask for. */
export const MAX_OFFSET = 100_000;

const DAY_MS = 86_400_000;

/** One filter in a request, checked for shape and size only. */
export const FilterModelSchema: z.ZodType<FilterModel> = z.object({
	columnId: z.string().trim().min(1).max(64),
	type: z.enum(['text', 'number', 'date', 'option', 'multiOption']),
	operator: z.string().trim().min(1).max(40),
	values: z.array(z.union([z.string().max(200), z.number(), z.boolean()]))
		.max(50),
}).strict();

/** The filter list of a request. */
export const FiltersSchema: z.ZodType<FilterModel[]> = z.array(
	FilterModelSchema,
).max(MAX_FILTERS);

const FILTERS_MESSAGE = 'Filters must be a list of column filters as JSON.';

/**
 * The `filters` query parameter: the filter list as JSON text, or an
 * already parsed list when a list is built in code. Text is bounded in
 * size before it is parsed. Documented as a string or a list, so clients
 * get a precise type.
 */
export const FiltersParamSchema: z.ZodType<
	FilterModel[],
	string | unknown[]
> = z.union([
	z.string().max(MAX_FILTERS_LENGTH, {
		error: `Filters may have at most ${MAX_FILTERS_LENGTH} characters.`,
	}),
	z.array(z.unknown()),
], {
	error:
		`Filters must be a list of column filters as JSON, at most ${MAX_FILTERS_LENGTH} characters.`,
}).transform((value, context) => {
	let parsed: unknown = value;
	if (typeof value === 'string') {
		try {
			parsed = JSON.parse(value);
		} catch {
			context.addIssue({ code: 'custom', message: FILTERS_MESSAGE });
			return z.NEVER;
		}
	}
	const result = FiltersSchema.safeParse(parsed);
	if (!result.success) {
		context.addIssue({
			code: 'custom',
			message: Array.isArray(parsed) && parsed.length > MAX_FILTERS
				? `A list may have at most ${MAX_FILTERS} filters.`
				: FILTERS_MESSAGE,
		});
		return z.NEVER;
	}
	return result.data;
});

const SORT_MESSAGE = 'Sort must look like field:asc or field:desc.';

/** One sort key given in code. */
const SortKeySchema = z.object({
	column: z.string().min(1).max(64),
	direction: z.enum(['asc', 'desc']),
}).strict();

/**
 * The `sort` query parameter: `field:asc` or `field:desc`, several joined
 * with commas, such as `dueAt:asc,createdAt:desc`. A key without a
 * direction sorts ascending.
 */
export const SortParamSchema: z.ZodType<SortKey[], string | unknown[]> = z
	.union([
		z.string().max(200, { error: SORT_MESSAGE }),
		z.array(z.unknown()),
	], { error: SORT_MESSAGE }).transform((value, context) => {
		let keys: unknown = value;
		if (typeof value === 'string') {
			keys = value.split(',').map((part) => {
				const [column, direction = 'asc'] = part.trim().split(':');
				return { column, direction };
			});
		}
		const result = z.array(SortKeySchema).safeParse(keys);
		if (!result.success) {
			context.addIssue({ code: 'custom', message: SORT_MESSAGE });
			return z.NEVER;
		}
		if (result.data.length > MAX_SORT_KEYS) {
			context.addIssue({
				code: 'custom',
				message:
					`A list may be sorted by at most ${MAX_SORT_KEYS} fields.`,
			});
			return z.NEVER;
		}
		return result.data as SortKey[];
	});

/** Escapes text so it matches itself inside a regular expression. */
export function escapeRegex(value: string): string {
	return value.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&');
}

/** A case insensitive pattern for text people typed, escaped and bounded. */
function pattern(value: unknown) {
	return {
		$regex: escapeRegex(String(value).slice(0, MAX_TEXT_FILTER_LENGTH)),
		$options: 'i',
	};
}

/** The start of a calendar day in UTC, from a date or an ISO string. */
function dayStart(value: unknown): Date {
	const parsed = new Date(String(value));
	if (Number.isNaN(parsed.getTime())) {
		throw new ModelInputError('A date filter needs a valid date.');
	}
	return new Date(
		Date.UTC(
			parsed.getUTCFullYear(),
			parsed.getUTCMonth(),
			parsed.getUTCDate(),
		),
	);
}

function numberOf(column: { min?: number; max?: number }, value: unknown) {
	const number = typeof value === 'number' ? value : Number(value);
	if (
		!Number.isFinite(number) ||
		(column.min !== undefined && number < column.min) ||
		(column.max !== undefined && number > column.max)
	) {
		throw new ModelInputError('A number filter needs a number in range.');
	}
	return number;
}

/** The stored value of a picked option, refusing anything not offered. */
function optionOf(
	column: Extract<FilterColumn, { options: unknown }>,
	value: unknown,
): unknown {
	const text = String(value);
	if (column.options === 'objectId') {
		if (!/^[a-f\d]{24}$/i.test(text)) {
			throw new ModelInputError('A filter needs a record id.');
		}
		return new ObjectId(text);
	}
	if (Array.isArray(column.options)) {
		if (!column.options.includes(text)) {
			throw new ModelInputError('A filter value is not offered.');
		}
		return text;
	}
	const mapped = column.options as Readonly<Record<string, unknown>>;
	if (!Object.hasOwn(mapped, text)) {
		throw new ModelInputError('A filter value is not offered.');
	}
	return mapped[text];
}

function needs(values: readonly unknown[], count: number | 'some') {
	if (count === 'some' ? values.length === 0 : values.length < count) {
		throw new ModelInputError('A filter is missing its value.');
	}
}

/** The column a filter names, checked for type and operator. */
function columnFor(
	columns: readonly FilterColumn[],
	model: FilterModel,
): FilterColumn {
	const column = columns.find((entry) => entry.id === model.columnId);
	if (!column) {
		throw new ModelInputError(
			`The list cannot be filtered by ${model.columnId}.`,
		);
	}
	if (column.type !== model.type) {
		throw new ModelInputError(
			`The ${model.columnId} filter has the wrong type.`,
		);
	}
	const operators: readonly string[] = FILTER_OPERATORS[column.type];
	if (!operators.includes(model.operator)) {
		throw new ModelInputError(
			`The ${model.columnId} filter does not support "${model.operator}".`,
		);
	}
	return column;
}

/** One filter as a MongoDB clause. */
function clause(
	column: FilterColumn,
	model: FilterModel,
	lookup: readonly unknown[] | undefined,
): Record<string, unknown> {
	const { field } = column;
	const values = model.values;
	switch (column.type) {
		case 'text': {
			needs(values, 1);
			const contains = model.operator === 'contains';
			if (column.lookup) {
				if (!lookup) {
					throw new Error(
						'A lookup filter needs resolveLookups() before toMongo().',
					);
				}
				return contains
					? { [field]: { $in: [...lookup] } }
					: { [field]: { $nin: [...lookup] } };
			}
			const paths = [field, ...(column.fields ?? [])];
			const match = pattern(values[0]);
			if (paths.length === 1) {
				return contains
					? { [field]: match }
					: { [field]: { $not: match } };
			}
			return contains
				? { $or: paths.map((path) => ({ [path]: match })) }
				: { $and: paths.map((path) => ({ [path]: { $not: match } })) };
		}
		case 'number': {
			needs(values, 1);
			const first = numberOf(column, values[0]);
			switch (model.operator) {
				case 'is':
					return { [field]: first };
				case 'is not':
					return { [field]: { $ne: first } };
				case 'is greater than':
					return { [field]: { $gt: first } };
				case 'is greater than or equal to':
					return { [field]: { $gte: first } };
				case 'is less than':
					return { [field]: { $lt: first } };
				case 'is less than or equal to':
					return { [field]: { $lte: first } };
			}
			needs(values, 2);
			const [low, high] = [first, numberOf(column, values[1])].sort((
				a,
				b,
			) => a - b);
			return model.operator === 'is between'
				? { [field]: { $gte: low, $lte: high } }
				: {
					$or: [{ [field]: { $lt: low } }, {
						[field]: { $gt: high },
					}],
				};
		}
		case 'date': {
			// A date filter works on whole days in UTC: "is" covers the day.
			needs(values, 1);
			const start = dayStart(values[0]);
			const next = new Date(start.getTime() + DAY_MS);
			switch (model.operator) {
				case 'is':
					return { [field]: { $gte: start, $lt: next } };
				case 'is not':
					return {
						$or: [{ [field]: { $lt: start } }, {
							[field]: { $gte: next },
						}],
					};
				case 'is before':
					return { [field]: { $lt: start } };
				case 'is on or after':
					return { [field]: { $gte: start } };
				case 'is after':
					return { [field]: { $gte: next } };
				case 'is on or before':
					return { [field]: { $lt: next } };
			}
			needs(values, 2);
			const [from, to] = [start, dayStart(values[1])].sort((a, b) =>
				a.getTime() - b.getTime()
			);
			const end = new Date(to.getTime() + DAY_MS);
			return model.operator === 'is between'
				? { [field]: { $gte: from, $lt: end } }
				: {
					$or: [{ [field]: { $lt: from } }, {
						[field]: { $gte: end },
					}],
				};
		}
		case 'option':
		case 'multiOption': {
			needs(values, 'some');
			const stored = values.map((value) => optionOf(column, value));
			switch (model.operator) {
				case 'is':
				case 'include':
					return { [field]: stored[0] };
				case 'is not':
				case 'exclude':
					return { [field]: { $ne: stored[0] } };
				case 'is any of':
				case 'include any of':
					return { [field]: { $in: stored } };
				case 'is none of':
				case 'exclude if any of':
					return { [field]: { $nin: stored } };
				case 'include all of':
					return { [field]: { $all: stored } };
				case 'exclude if all':
					return { [field]: { $not: { $all: stored } } };
			}
		}
	}
	throw new ModelInputError('A filter operator is not supported.');
}

/** What a list request must satisfy, from the model. */
export interface ListRules {
	readonly columns: readonly FilterColumn[];
	/** Field names lists may be sorted by. */
	readonly sortable: ReadonlySet<string>;
	readonly pageSize: number;
	readonly maxPageSize: number;
	readonly defaultSort?: SortKey;
}

/** The Zod schema of a list request. */
export type ListQuerySchema = z.ZodObject<{
	/** Rows per page. */
	limit: z.ZodType<number, unknown>;
	/** Rows skipped before the page starts. */
	offset: z.ZodType<number, unknown>;
	/** Filters as JSON, in the bazza/ui filter model. */
	filters: z.ZodOptional<z.ZodType<FilterModel[], string | unknown[]>>;
	/** Sort keys, such as `createdAt:desc`. */
	sort: z.ZodOptional<z.ZodType<SortKey[], string | unknown[]>>;
}>;

/** The Zod schema of a list request: limit, offset, filters, and sort. */
export function listQuerySchema(rules: ListRules): ListQuerySchema {
	return z.object({
		/** Rows per page. */
		limit: z.coerce.number().int().min(1).max(rules.maxPageSize).default(
			rules.pageSize,
		),
		/** Rows skipped before the page starts. */
		offset: z.coerce.number().int().min(0).max(MAX_OFFSET).default(0),
		/** Filters as JSON, in the bazza/ui filter model. */
		filters: FiltersParamSchema.optional(),
		/** Sort keys, such as `createdAt:desc`. */
		sort: SortParamSchema.optional(),
	});
}

/**
 * Checks a list request against the model: every filter must name a
 * declared filter of the same type with one of its operators and valid
 * values, and every sort key a sortable field.
 */
export function parseList(
	schema: ReturnType<typeof listQuerySchema>,
	rules: ListRules,
	query: unknown,
): ParsedList {
	const result = schema.safeParse(query ?? {});
	if (!result.success) {
		throw new ModelInputError(
			result.error.issues.map((issue) =>
				`${issue.path.join('.') || 'query'}: ${issue.message}`
			),
		);
	}
	const filters = result.data.filters ?? [];
	for (const model of filters) {
		const column = columnFor(rules.columns, model);
		// Values are checked now, so a bad value is refused before any query.
		if (!(column.type === 'text' && column.lookup)) {
			clause(column, model, undefined);
		} else {
			needs(model.values, 1);
		}
	}
	const sort = result.data.sort ?? [];
	for (const key of sort) {
		if (!rules.sortable.has(key.column)) {
			throw new ModelInputError(
				`The list cannot be sorted by ${key.column}.`,
			);
		}
	}
	return Object.freeze({
		limit: result.data.limit,
		offset: result.data.offset,
		filters: Object.freeze(filters),
		sort: Object.freeze(sort),
	});
}

/**
 * Reads the ids lookup filters match, one bounded query per lookup filter,
 * before `toMongo()` runs. `where` limits the searched collection, such as
 * `{ app }` so a lookup stays inside one application.
 */
export async function resolveLookups(
	database: Db,
	rules: ListRules,
	list: ParsedList,
	where: Record<string, unknown> = {},
): Promise<FilterLookups> {
	const found = new Map<number, unknown[]>();
	for (const [index, model] of list.filters.entries()) {
		const column = columnFor(rules.columns, model);
		if (column.type !== 'text' || !column.lookup) continue;
		const match = pattern(model.values[0]);
		const rows = await database.collection(column.lookup.collection).find(
			{
				...where,
				$or: column.lookup.fields.map((name) => ({ [name]: match })),
			},
			{ projection: { _id: 1 }, limit: LOOKUP_LIMIT + 1 },
		).toArray();
		if (rows.length > LOOKUP_LIMIT) {
			throw new ModelInputError(
				'Too many records match this filter. Type more of it.',
			);
		}
		found.set(index, rows.map((row) => row._id));
	}
	return found;
}

/**
 * A checked list request as MongoDB query parts. Filters are joined with
 * `$and`. `_id` is the last sort key, so pages never repeat or skip rows
 * when two records share a sort value.
 */
export function toMongo(
	rules: ListRules,
	list: ParsedList,
	lookups: FilterLookups = new Map(),
): MongoList {
	const clauses = list.filters.map((model, index) =>
		clause(columnFor(rules.columns, model), model, lookups.get(index))
	);
	const keys = list.sort.length
		? list.sort
		: rules.defaultSort
		? [rules.defaultSort]
		: [];
	const sort: Record<string, 1 | -1> = {};
	for (const key of keys) sort[key.column] = key.direction === 'asc' ? 1 : -1;
	if (!('_id' in sort)) sort._id = -1;
	return Object.freeze({
		filter: clauses.length ? { $and: clauses } : {},
		sort,
		skip: list.offset,
		limit: list.limit,
	});
}
