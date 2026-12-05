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

/** An ISO year, month, date, or date and time, e.g. `2024-01-31T10:00Z`. */
const ISO_DATE =
	/^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?)?)?$/;

/**
 * The start of a calendar day in UTC, from an ISO string. A year or month
 * means its first day. Anything else, such as a bare number, is refused.
 *
 * @example
 * dayStart('2024-01-31T10:00Z') // 2024-01-31T00:00:00.000Z
 */
function dayStart(value: unknown): Date {
	const text = typeof value === 'string' ? value.trim() : '';
	const match = ISO_DATE.exec(text);
	const parsed = match ? new Date(text) : new Date(Number.NaN);
	if (
		!match || Number.isNaN(parsed.getTime()) ||
		!isCalendarDate(
			Number(match[1]),
			Number(match[2] ?? 1),
			Number(match[3] ?? 1),
		)
	) {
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

/** True when the day exists in that month, so `2024-02-30` is refused. */
function isCalendarDate(year: number, month: number, day: number): boolean {
	const date = new Date(Date.UTC(year, month - 1, day));
	return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** A plain decimal number, such as `12`, `-3`, or `0.5`. */
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

/**
 * A number filter value: a number, or plain decimal text. Anything else,
 * such as `''`, `true`, or `'0x10'`, is refused.
 *
 * @example
 * numberOf({}, ' -2.5 ') // -2.5
 */
function numberOf(column: { min?: number; max?: number }, value: unknown) {
	const number = typeof value === 'number'
		? value
		: typeof value === 'string' && DECIMAL.test(value.trim())
		? Number(value.trim())
		: Number.NaN;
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

/**
 * The Zod schema of a list request: limit, offset, filters, and sort.
 * `limit` defaults to `pageSize` and is documented as at most `maxPageSize`.
 * `parseList()` reduces a larger `limit` before this check, so it is served.
 */
export function listQuerySchema(rules: ListRules): ListQuerySchema {
	return z.object({
		/** Rows per page. */
		limit: z.coerce.number().int().min(1).max(rules.maxPageSize).default(
			Math.min(rules.pageSize, rules.maxPageSize),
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
 * A copy of the request with a whole-number `limit` above `maxPageSize`
 * reduced to it. Anything else is left for the schema to check.
 *
 * @example
 * clampLimit({ limit: '1000' }, 100) // { limit: 100 }
 */
function clampLimit(query: unknown, maxPageSize: number): unknown {
	if (
		typeof query !== 'object' || query === null || Array.isArray(query) ||
		!Object.hasOwn(query, 'limit')
	) {
		return query;
	}
	const limit = (query as Record<string, unknown>).limit;
	const size = typeof limit === 'number'
		? limit
		: typeof limit === 'string' && limit.trim() !== ''
		? Number(limit)
		: Number.NaN;
	if (!Number.isInteger(size) || size <= maxPageSize) return query;
	return { ...query, limit: maxPageSize };
}

/**
 * Checks a list request against the model: every filter must name a
 * declared filter of the same type with one of its operators and valid
 * values, and every sort key a sortable field. A `limit` above
 * `maxPageSize` is reduced to it, never refused.
 */
export function parseList(
	schema: ReturnType<typeof listQuerySchema>,
	rules: ListRules,
	query: unknown,
): ParsedList {
	const result = schema.safeParse(
		clampLimit(query ?? {}, rules.maxPageSize),
	);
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
 * `{ app }` so a lookup stays inside one application. It is joined with
 * `$and`, never spread, so it may hold its own `$or` or `$and`.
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
		const search = {
			$or: column.lookup.fields.map((name) => ({ [name]: match })),
		};
		const rows = await database.collection(column.lookup.collection).find(
			Object.keys(where).length ? { $and: [where, search] } : search,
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
