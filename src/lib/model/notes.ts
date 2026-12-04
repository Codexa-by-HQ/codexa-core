/**
 * The public part of field notes, kept beside the API schemas a model
 * derives. The OpenAPI generator reads them while it converts a schema and
 * writes them into the JSON Schema as `title`, `description`, and
 * `x-codexa-ui`.
 *
 * Notes are not attached with Zod's `.meta()`: `.meta()` clones a schema,
 * and the clone loses custom JSON forms such as an ObjectId's 24 hex
 * digits. Keeping them here leaves every field schema exactly as declared.
 *
 * They are stored on the object schema under a global symbol, not in a map
 * inside this module, so they are found even when a program loads two
 * copies of this package.
 */

import type { z } from '@zod/zod';
import type {
	ComputedField,
	FieldNotes,
	PublicFieldNotes,
	PublicFilter,
} from './types.ts';

/** The key of public field notes on an object schema. Shared across copies of this package. */
export const FIELD_NOTES: unique symbol = Symbol.for(
	'codexa.model.fieldNotes',
) as never;

type Notes = Readonly<Record<string, PublicFieldNotes>>;

function notesOn(schema: object): Notes | undefined {
	return (schema as { [FIELD_NOTES]?: Notes })[FIELD_NOTES];
}

/** Records the public notes of an object schema's fields. */
export function notesForObject(
	schema: object,
	notes: Readonly<Record<string, PublicFieldNotes>>,
): void {
	const present = Object.fromEntries(
		Object.entries(notes).filter(([, value]) =>
			Object.keys(value).length > 0
		),
	);
	if (!Object.keys(present).length) return;
	Object.defineProperty(schema, FIELD_NOTES, {
		value: Object.freeze(present),
		enumerable: false,
		configurable: true,
	});
}

/**
 * The public notes of an object schema's fields, if a model produced it or
 * `annotateSchema()` marked it.
 *
 * @example
 * fieldNotesOf(Note.view)
 * // { "title": { "title": "Title", "x-codexa-ui": { "filter": { "id": "title", "type": "text" }, "sort": true } } }
 */
export function fieldNotesOf(
	schema: unknown,
): Readonly<Record<string, PublicFieldNotes>> | undefined {
	return typeof schema === 'object' && schema !== null
		? notesOn(schema)
		: undefined;
}

/**
 * The public notes of one field. Server only notes (`private`, `policy`,
 * `index`, `input`, `inputSchema`, and stored filter paths) are left out.
 */
export function publicNotesOf(
	notes: FieldNotes | ComputedField,
	filter: PublicFilter | undefined,
): PublicFieldNotes {
	const ui: Record<string, unknown> = { ...(notes.ui ?? {}) };
	if (filter) ui.filter = filter;
	if ('sort' in notes && notes.sort) ui.sort = true;
	if ('ref' in notes && notes.ref) ui.ref = notes.ref;
	if ('belongsTo' in notes && notes.belongsTo) ui.belongsTo = notes.belongsTo;
	return Object.freeze({
		...(notes.label ? { title: notes.label } : {}),
		...(notes.help ? { description: notes.help } : {}),
		...(Object.keys(ui).length ? { 'x-codexa-ui': Object.freeze(ui) } : {}),
	});
}

interface ShapeHolder {
	readonly shape: Readonly<Record<string, z.ZodType>>;
}

function isObjectSchema(value: unknown): value is z.ZodType & ShapeHolder {
	return typeof value === 'object' && value !== null &&
		(value as z.ZodType)._zod?.def?.type === 'object';
}

/**
 * Marks a schema built from a model's schemas, such as
 * `Note.create.extend({ acceptUrl: z.url() })`, so its fields carry the
 * model's notes too. A field gets notes only when it is the very schema a
 * source declared under the same name, so an unrelated field that happens
 * to share a name is left alone. Nested objects and arrays are walked.
 */
export function annotateSchema(
	sources: readonly object[],
	schema: unknown,
	seen: Set<unknown> = new Set(),
): void {
	if (typeof schema !== 'object' || schema === null || seen.has(schema)) {
		return;
	}
	seen.add(schema);
	const definition = (schema as z.ZodType)._zod?.def as
		| {
			type: string;
			innerType?: unknown;
			element?: unknown;
			options?: unknown[];
			in?: unknown;
			out?: unknown;
		}
		| undefined;
	if (!definition) return;
	if (isObjectSchema(schema)) {
		if (!notesOn(schema)) {
			const found: Record<string, PublicFieldNotes> = {};
			for (const [key, value] of Object.entries(schema.shape)) {
				for (const source of sources) {
					const notes = notesOn(source)?.[key];
					if (
						notes && isObjectSchema(source) &&
						source.shape[key] === value
					) {
						found[key] = notes;
						break;
					}
				}
			}
			notesForObject(schema, found);
		}
		for (const value of Object.values(schema.shape)) {
			annotateSchema(sources, value, seen);
		}
		return;
	}
	for (
		const inner of [
			definition.innerType,
			definition.element,
			definition.in,
			definition.out,
			...(definition.options ?? []),
		]
	) {
		annotateSchema(sources, inner, seen);
	}
}
