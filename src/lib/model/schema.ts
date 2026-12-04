/**
 * Field types for stored data and the inspection the model standard uses to
 * understand a Zod schema: is it an id, a date, an enum, optional, or with
 * a default.
 */

import { ObjectId } from 'mongodb';
import { z } from '@zod/zod';

/** The JSON form of an ObjectId: its 24 hex digits. */
const OBJECT_ID_JSON = Object.freeze({
	type: 'string',
	pattern: '^[a-f0-9]{24}$',
});

/** The JSON form of a date: an ISO 8601 date and time. */
const DATE_JSON = Object.freeze({ type: 'string', format: 'date-time' });

/**
 * A MongoDB ObjectId. Stored as an ObjectId, documented and sent over JSON
 * as its 24 hex digits.
 *
 * Do not call `.meta()` on it: Zod clones the schema for `.meta()`, and the
 * clone loses the JSON form set here.
 *
 * @example
 * objectId()          // stored: ObjectId("665f...")
 *                     // JSON:   { "type": "string", "pattern": "^[a-f0-9]{24}$" }
 */
export function objectId(): z.ZodCustom<ObjectId, ObjectId> {
	const schema = z.instanceof(ObjectId);
	schema._zod.toJSONSchema = () => ({ ...OBJECT_ID_JSON });
	return schema;
}

/**
 * A stored date. Stored as a JavaScript Date, documented and sent over JSON
 * as an ISO 8601 string.
 *
 * @example
 * date()              // stored: ISODate("2026-12-04T10:00:00Z")
 *                     // JSON:   { "type": "string", "format": "date-time" }
 */
export function date(): z.ZodDate {
	const schema = z.date();
	schema._zod.toJSONSchema = () => ({ ...DATE_JSON });
	return schema;
}

/** Wrappers that do not change what a value is, only whether it may be absent. */
const WRAPPERS = new Set([
	'optional',
	'nullable',
	'default',
	'prefault',
	'readonly',
	'catch',
	'nonoptional',
]);

/** A Zod schema's definition, read through the fields this module needs. */
interface Definition {
	readonly type: string;
	readonly innerType?: z.ZodType;
	readonly element?: z.ZodType;
	readonly entries?: Readonly<Record<string, string | number>>;
	readonly valueType?: z.ZodType;
	/** Set on loose and strict objects: what unknown keys must match. */
	readonly catchall?: z.ZodType;
}

function definitionOf(schema: z.ZodType): Definition {
	return schema._zod.def as unknown as Definition;
}

/** The schema inside every optional, nullable, default, and readonly wrapper. */
export function baseOf(schema: z.ZodType): z.ZodType {
	let current = schema;
	for (;;) {
		const definition = definitionOf(current);
		if (!WRAPPERS.has(definition.type) || !definition.innerType) {
			return current;
		}
		current = definition.innerType;
	}
}

/** Whether the outermost layers include a default value. */
export function hasDefault(schema: z.ZodType): boolean {
	let current = schema;
	for (;;) {
		const definition = definitionOf(current);
		if (definition.type === 'default' || definition.type === 'prefault') {
			return true;
		}
		if (!WRAPPERS.has(definition.type) || !definition.innerType) {
			return false;
		}
		current = definition.innerType;
	}
}

/** The schema with an outer default removed, so requests may leave it out. */
export function withoutDefault(schema: z.ZodType): z.ZodType {
	const definition = definitionOf(schema);
	if (
		(definition.type === 'default' || definition.type === 'prefault') &&
		definition.innerType
	) {
		return definition.innerType;
	}
	return schema;
}

/** Whether a request may leave the value out. */
export function isOptional(schema: z.ZodType): boolean {
	return definitionOf(schema).type === 'optional';
}

/**
 * The keys of an object schema, looking through optional, nullable,
 * default, and readonly layers. `undefined` for anything that is not a
 * plain `z.object()`, such as a record, a union, or a transform.
 *
 * @example
 * objectShapeOf(z.object({ city: z.string() }).optional())
 * // { city: ZodString }
 */
export function objectShapeOf(
	schema: z.ZodType,
): Readonly<Record<string, z.ZodType>> | undefined {
	const base = baseOf(schema);
	return definitionOf(base).type === 'object'
		? (base as z.ZodObject).shape as Readonly<Record<string, z.ZodType>>
		: undefined;
}

/**
 * Whether an object schema accepts keys it does not declare, as
 * `z.looseObject()` and `.catchall()` do. Such an object is merged and set
 * whole, never key by key, because its keys come from the request.
 */
export function isOpenObject(schema: z.ZodType): boolean {
	const base = baseOf(schema);
	const definition = definitionOf(base);
	return definition.type === 'object' && definition.catchall !== undefined &&
		definitionOf(definition.catchall).type !== 'never';
}

/** Wrappers the update form rebuilds around the object it changes. */
const REBUILT = new Set(['optional', 'nullable', 'readonly']);

/** Whether an object schema sits under the outer wrappers. */
function holdsObject(schema: z.ZodType): boolean {
	return objectShapeOf(schema) !== undefined;
}

/**
 * The form a field takes in an update body. A value that is not an object
 * keeps its schema, with an outer default removed. An object has every key
 * optional and every default removed, at every depth, so an update sends
 * only what changes and a default never overwrites a stored value. Extra
 * checks on an object (`.refine()`) are left out, because they read the
 * whole object, and the merged value is checked by the stored schema.
 *
 * @example
 * updateFormOf(z.object({ city: z.string(), country: z.string().default('PK') }))
 * // z.object({ city: z.string().optional(), country: z.string().optional() })
 */
export function updateFormOf(schema: z.ZodType): z.ZodType {
	if (!holdsObject(schema)) return withoutDefault(schema);
	return partialForm(schema);
}

function partialForm(schema: z.ZodType): z.ZodType {
	const definition = definitionOf(schema);
	if (
		(definition.type === 'default' || definition.type === 'prefault') &&
		definition.innerType
	) {
		return partialForm(definition.innerType);
	}
	if (REBUILT.has(definition.type) && definition.innerType) {
		const inner = partialForm(definition.innerType);
		return definition.type === 'optional'
			? inner.optional()
			: definition.type === 'nullable'
			? inner.nullable()
			: inner.readonly();
	}
	if (definition.type !== 'object') return withoutDefault(schema);
	const shape = (schema as z.ZodObject).shape as Record<string, z.ZodType>;
	const partial = z.object(
		Object.fromEntries(
			Object.entries(shape).map(([key, value]) => {
				const form = partialForm(value);
				return [key, isOptional(form) ? form : form.optional()];
			}),
		),
	);
	// Keep how unknown keys are treated: stripped, kept, or refused.
	return definition.catchall
		? partial.catchall(definition.catchall)
		: partial;
}

/**
 * The schema at a dot path inside a field's schema, stepping into objects
 * and into the elements of arrays, the way MongoDB reads a dot path.
 * `undefined` when the path names nothing the schema declares.
 *
 * @example
 * schemaAtPath(z.object({ items: z.array(z.object({ sku: z.string() })) }), ['items', 'sku'])
 * // ZodString: `items.sku` matches the sku of any item
 */
export function schemaAtPath(
	schema: z.ZodType,
	segments: readonly string[],
): z.ZodType | undefined {
	let current: z.ZodType | undefined = schema;
	for (const segment of segments) {
		if (!current) return undefined;
		let base = baseOf(current);
		// An array of objects is read through its elements.
		while (definitionOf(base).type === 'array') {
			const element = definitionOf(base).element;
			if (!element) return undefined;
			base = baseOf(element);
		}
		const definition = definitionOf(base);
		if (definition.type === 'object') {
			const shape = (base as z.ZodObject).shape as Record<
				string,
				z.ZodType
			>;
			current = Object.hasOwn(shape, segment)
				? shape[segment]
				: undefined;
		} else if (definition.type === 'record') {
			current = definition.valueType;
		} else {
			return undefined;
		}
	}
	return current;
}

/** What a field holds, as far as filters, sorting, and policies care. */
export type ValueKind =
	| { readonly kind: 'objectId' }
	| { readonly kind: 'date' }
	| { readonly kind: 'string' }
	| { readonly kind: 'number' }
	| { readonly kind: 'boolean' }
	| { readonly kind: 'enum'; readonly values: readonly string[] }
	| { readonly kind: 'array'; readonly element: ValueKind }
	| { readonly kind: 'object' }
	| { readonly kind: 'other' };

/** Reads what a schema holds, looking through optional and default layers. */
export function valueKindOf(schema: z.ZodType): ValueKind {
	const base = baseOf(schema);
	const definition = definitionOf(base);
	switch (definition.type) {
		case 'custom': {
			const bag = base._zod.bag as { Class?: unknown } | undefined;
			return bag?.Class === ObjectId
				? { kind: 'objectId' }
				: { kind: 'other' };
		}
		case 'date':
			return { kind: 'date' };
		case 'string':
			return { kind: 'string' };
		case 'number':
		case 'int':
			return { kind: 'number' };
		case 'boolean':
			return { kind: 'boolean' };
		case 'enum':
			return {
				kind: 'enum',
				values: Object.values(definition.entries ?? {}).map(String),
			};
		case 'array':
			return definition.element
				? { kind: 'array', element: valueKindOf(definition.element) }
				: { kind: 'other' };
		case 'object':
		case 'record':
			return { kind: 'object' };
		default:
			return { kind: 'other' };
	}
}
