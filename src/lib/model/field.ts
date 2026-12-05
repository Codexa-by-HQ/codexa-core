/**
 * `field()` pairs a Zod schema with its notes, and `timestamps()` gives the
 * two standard date fields.
 */

import type { z } from '@zod/zod';
import { date } from './schema.ts';
import type { FieldNotes } from './types.ts';

/** One field of a model: how it is stored, and what is known about it. */
export interface ModelField<
	Schema extends z.ZodType = z.ZodType,
	Notes extends FieldNotes = FieldNotes,
> {
	/** How the value is stored and validated. */
	readonly schema: Schema;
	/** What is known about the field: visibility, input, filters, policy, UI. */
	readonly notes: Notes;
}

/** The note names `field()` accepts, so a misspelled note fails at once. */
export const FIELD_NOTE_KEYS: ReadonlySet<string> = new Set([
	'label',
	'help',
	'private',
	'input',
	'filter',
	'sort',
	'belongsTo',
	'policy',
	'ref',
	'index',
	'ui',
	'inputSchema',
]);

/**
 * A model field: a Zod schema with notes. Any Zod schema works, so a plugin
 * keeps its own rules and only adds notes.
 *
 * @example
 * email: field(z.email().trim().toLowerCase().max(254), {
 *   label: 'fields.email',
 *   input: 'create',
 *   filter: true,
 * })
 */
export function field<
	Schema extends z.ZodType,
	const Notes extends FieldNotes = Record<never, never>,
>(schema: Schema, notes?: Notes): ModelField<Schema, Notes> {
	const given = notes ?? ({} as Notes);
	for (const key of Object.keys(given)) {
		if (!FIELD_NOTE_KEYS.has(key)) {
			throw new TypeError(
				`Unknown field note "${key}". Known notes: ${
					[...FIELD_NOTE_KEYS].join(', ')
				}.`,
			);
		}
	}
	return Object.freeze({ schema, notes: Object.freeze({ ...given }) });
}

/** The `updatedAt` fields of `timestamps()`, which `toUpdate()` stamps. */
const STAMPED_ON_UPDATE = new WeakSet<ModelField>();

/** True for the `updatedAt` field of `timestamps()`. */
export function isStampedOnUpdate(definition: ModelField): boolean {
	return STAMPED_ON_UPDATE.has(definition);
}

/**
 * The standard `createdAt` and `updatedAt` fields, set by the server with
 * the current time. Pass notes to filter or sort by them.
 *
 * Both default to now when `schema` parses a new record. `toUpdate()` also
 * sets `updatedAt` on any change, unless the update sends it.
 *
 * @example
 * defineModel('notes', {
 *   title: field(z.string(), { input: 'both' }),
 *   ...timestamps({ createdAt: { filter: true, sort: true, label: 'Created' } }),
 * })
 */
export function timestamps<
	const CreatedNotes extends FieldNotes = Record<never, never>,
	const UpdatedNotes extends FieldNotes = Record<never, never>,
>(notes: { createdAt?: CreatedNotes; updatedAt?: UpdatedNotes } = {}): {
	createdAt: ModelField<z.ZodDefault<z.ZodDate>, CreatedNotes>;
	updatedAt: ModelField<z.ZodDefault<z.ZodDate>, UpdatedNotes>;
} {
	const updatedAt = field(
		date().default(() => new Date()),
		notes.updatedAt,
	);
	STAMPED_ON_UPDATE.add(updatedAt);
	return {
		createdAt: field(date().default(() => new Date()), notes.createdAt),
		updatedAt,
	};
}
