/**
 * Types of the model standard: the notes a field carries, the options of a
 * model, the list query, the filter allowlist, and the policy record kind.
 *
 * Everything here is plain data. A model is described once with these types,
 * and every other shape (API schemas, filters, policy data, indexes) is
 * derived from it by `defineModel()`.
 */

import type { IndexDescription } from 'mongodb';
import type { z } from '@zod/zod';

/** Which requests may set a field. */
export type FieldInput = 'create' | 'update' | 'both' | 'none';

/** The kinds of list filter, as the bazza/ui filter model names them. */
export type FilterType = 'text' | 'number' | 'date' | 'option' | 'multiOption';

/** Who a record belongs to, for multi tenancy and ownership. */
export type FieldOwner = 'account' | 'user';

/**
 * The values an option filter accepts.
 *
 * - A list of strings: those exact values, stored as given.
 * - A record: the public value people pick, mapped to the stored value, such
 *   as `{ active: true, inactive: false }`.
 * - `'objectId'`: any record id, stored as an ObjectId.
 */
export type FilterValues =
	| readonly string[]
	| Readonly<Record<string, unknown>>
	| 'objectId';

/**
 * How a field can be filtered, when `filter: true` is not enough.
 *
 * @example
 * { "name": "expiresAt" }
 * { "name": "status", "type": "option", "values": { "active": true, "inactive": false } }
 */
export interface FieldFilterNote {
	/** Public filter name, when it differs from the field name. */
	readonly name?: string;
	/** Filter kind. Default: chosen from the field's Zod type. */
	readonly type?: FilterType;
	/** Accepted values of an option filter. Default: the enum values or ids. */
	readonly values?: FilterValues;
	/** Smallest accepted value of a number filter. */
	readonly min?: number;
	/** Largest accepted value of a number filter. */
	readonly max?: number;
}

/**
 * The condition grammar of the policy editor. It is the one condition type
 * of the standard: field notes (`ui.visibleWhen`) and the openapi package's
 * dashboard rules (`when`, `editable`, `writable`) all use it.
 *
 * A field path starts with `item.` (the row, or the values of a form) or
 * `session.` (the signed in person). On a list field, `$eq` means "contains"
 * and `$ne` means "does not contain", as in MongoDB.
 *
 * @example Rows of the signed in account
 * {
 *   "op": "field",
 *   "field": "item.account",
 *   "operator": "$eq",
 *   "value": { "ref": "session.accountId" }
 * }
 *
 * @example Pending rows that are not mine
 * {
 *   "op": "and",
 *   "children": [
 *     { "op": "field", "field": "item.status", "operator": "$eq", "value": "pending" },
 *     { "op": "not", "child": { "op": "field", "field": "item.createdBy", "operator": "$eq", "value": { "ref": "session.userId" } } }
 *   ]
 * }
 */
export type ModelCondition =
	| {
		readonly op: 'field';
		/** A path such as `item.status` or `session.accountId`. */
		readonly field: string;
		readonly operator:
			| '$eq'
			| '$ne'
			| '$in'
			| '$nin'
			| '$gt'
			| '$gte'
			| '$lt'
			| '$lte'
			| '$exists'
			| '$regex';
		/** A value, or `{ ref: 'session.accountId' }` to read the session. */
		readonly value: unknown;
	}
	| {
		readonly op: 'and' | 'or';
		readonly children: readonly ModelCondition[];
	}
	| { readonly op: 'not'; readonly child: ModelCondition };

/** How the UI shows and edits a field. Only the UI reads these. */
export interface UiFieldNotes {
	/** The input used in forms. Default: chosen from the Zod type. */
	readonly widget?:
		| 'text'
		| 'textarea'
		| 'markdown'
		| 'json'
		| 'password'
		| 'number'
		| 'money'
		| 'switch'
		| 'select'
		| 'radio'
		| 'multiSelect'
		| 'tags'
		| 'date'
		| 'datetime'
		| 'reference'
		| 'image'
		| 'file'
		| 'color'
		| 'hidden';
	/** How values are shown in lists and details. Default: from the type. */
	readonly display?:
		| 'text'
		| 'mono'
		| 'number'
		| 'money'
		| 'date'
		| 'datetime'
		| 'relative'
		| 'badge'
		| 'boolean'
		| 'tags'
		| 'image'
		| 'link'
		| 'json';
	/** Show as a list column. Default true for simple values. */
	readonly column?: boolean;
	/** Form section the field belongs to. */
	readonly group?: string;
	/** Position inside its form section. Default: the field order. */
	readonly order?: number;
	/** Labels for enum values, as text or translation keys. */
	readonly options?: Readonly<Record<string, string>>;
	/** Show the field only when the condition holds. */
	readonly visibleWhen?: ModelCondition;
	/** Upload through the media plugin. The stored value is the media id. */
	readonly media?: { readonly purpose: string };
	/** Text shown in an empty input. */
	readonly placeholder?: string;
}

/**
 * The notes one field carries. Every note is optional.
 *
 * @example
 * {
 *   "label": "fields.email",
 *   "input": "create",
 *   "filter": true
 * }
 */
export interface FieldNotes {
	/** Human name of the field: plain text or a translation key. */
	readonly label?: string;
	/** One sentence explaining the field. Published as the description. */
	readonly help?: string;
	/**
	 * The field never leaves the server: not in API responses, not in the
	 * documentation, not filterable, not testable by policies. For tokens,
	 * password hashes, and secrets.
	 */
	readonly private?: boolean;
	/**
	 * Which requests may set the field. Default `'none'`: only the server
	 * sets it, so a request can never set a field by accident.
	 */
	readonly input?: FieldInput;
	/**
	 * Lists may be filtered by this field. A text filter with `contains` is
	 * how a field is searched. `true` chooses the filter from the Zod type.
	 */
	readonly filter?: boolean | FieldFilterNote;
	/** Lists may be sorted by this field. */
	readonly sort?: boolean;
	/** The field names the account (tenant) or the user (owner) of a record. */
	readonly belongsTo?: FieldOwner;
	/**
	 * Policy conditions may test this field as `resource.<field>`. `_id` and
	 * `belongsTo` fields are always testable.
	 */
	readonly policy?: boolean;
	/** The field holds the id of a record of another resource, by its id. */
	readonly ref?: string;
	/** A single field index. Compound indexes go in the model options. */
	readonly index?: true | 'unique';
	/** How the UI shows and edits the field. */
	readonly ui?: UiFieldNotes;
	/** A different schema for requests than for storage, such as trimming. */
	readonly inputSchema?: z.ZodType;
}

/**
 * A value the API returns that is not stored, such as a role's label read
 * from the roles collection. The handler or service fills it.
 */
export interface ComputedField {
	/** Its type in the API response. */
	readonly schema: z.ZodType;
	readonly label?: string;
	readonly help?: string;
	readonly ui?: UiFieldNotes;
	/**
	 * Lets lists filter by the computed text. The value is matched in another
	 * collection first, then the ids found are matched against `field`.
	 *
	 * @example
	 * { "collection": "users", "fields": ["username", "email"], "field": "user" }
	 */
	readonly lookup?: {
		/** Collection searched for the text. */
		readonly collection: string;
		/** Its fields matched with `contains`. */
		readonly fields: readonly string[];
		/** The stored field of this model that holds the ids found. */
		readonly field: string;
	};
}

/**
 * A filter declared on the model rather than on one field, under its own
 * name. Give it exactly one of `field` or `fields`.
 *
 * - `field`: one stored path. A dot path reaches inside an object, such as
 *   `address.city`, or inside every element of a list of objects, such as
 *   `items.sku` (matches when any item matches). The type and the values
 *   are read from the schema at that path unless given.
 * - `fields`: several stored paths searched at once with one text value,
 *   joined with `$or`. Always a text filter.
 *
 * Every path must start at a field that is not private and name something
 * its schema declares, so a typo fails when the model is defined.
 *
 * @example Search two fields with one box
 * { "fields": ["email", "name"], "label": "Person" }
 *
 * @example A field inside an object, type and choices read from its schema
 * { "field": "address.country" }
 *
 * @example A number inside an object, with bounds
 * { "field": "size.weight", "type": "number", "min": 0, "max": 1000 }
 *
 * @example Ids inside a list of objects, named for pickers
 * { "field": "lines.product", "ref": "products" }
 */
export interface ModelFilter {
	/** One stored path, such as `address.city`. */
	readonly field?: string;
	/** Several stored paths matched by one text value. */
	readonly fields?: readonly string[];
	/** Filter kind. Default: `text` with `fields`, else read from the schema. */
	readonly type?: FilterType;
	/** Accepted values of an option filter. Default: the enum values or ids. */
	readonly values?: FilterValues;
	/** Smallest accepted value of a number filter. */
	readonly min?: number;
	/** Largest accepted value of a number filter. */
	readonly max?: number;
	/** Name shown in the filter menu: plain text or a translation key. */
	readonly label?: string;
	/** For an option filter over ids: the resource those ids belong to. */
	readonly ref?: string;
}

/** Paging and default order of a model's lists. */
export interface ListOptions {
	/**
	 * Rows per page when a request names none. Default 25, at most
	 * `maxPageSize`.
	 */
	readonly pageSize?: number;
	/** Most rows one page returns. Default 100. A larger `limit` is reduced. */
	readonly maxPageSize?: number;
	/** Order when a request names none. Default newest `_id` first. */
	readonly defaultSort?: {
		readonly field: string;
		readonly direction: 'asc' | 'desc';
	};
}

/** Options of `defineModel()`. */
export interface ModelOptions<
	Computed extends Readonly<Record<string, ComputedField>>,
	Id extends z.ZodType,
> {
	/** Schema of `_id` in API responses. Default `objectId()`. */
	readonly id?: Id;
	/** Compound and special indexes, in MongoDB's own form. */
	readonly indexes?: readonly IndexDescription[];
	/** Values the API returns that are not stored. */
	readonly computed?: Computed;
	/** Filters by name: over several fields, or on a path inside an object. */
	readonly filters?: Readonly<Record<string, ModelFilter>>;
	/**
	 * A record with no account belongs to every account, as built in roles
	 * do. Read by the policy engine.
	 */
	readonly shared?: boolean;
	/** Paging and default order of lists. */
	readonly list?: ListOptions;
}

/**
 * One filter a list accepts, with where its value is stored. This is the
 * server allowlist and never leaves the server.
 */
export type FilterColumn =
	| {
		readonly id: string;
		readonly type: 'text';
		/** Stored path matched by the value. */
		readonly field: string;
		/** More stored paths, matched with `$or`. */
		readonly fields?: readonly string[];
		/** Match in another collection first, then `field` by the ids found. */
		readonly lookup?: {
			readonly collection: string;
			readonly fields: readonly string[];
		};
	}
	| {
		readonly id: string;
		readonly type: 'number';
		readonly field: string;
		readonly min?: number;
		readonly max?: number;
	}
	| { readonly id: string; readonly type: 'date'; readonly field: string }
	| {
		readonly id: string;
		readonly type: 'option' | 'multiOption';
		readonly field: string;
		readonly options: FilterValues;
	};

/** One filter as clients see it: its public name, kind, and choices. */
export interface PublicFilter {
	readonly id: string;
	readonly type: FilterType;
	readonly label?: string;
	/** The values people may pick, for option filters with fixed values. */
	readonly options?: readonly string[];
	/** Option filters over record ids name the resource they point to. */
	readonly ref?: string;
	readonly min?: number;
	readonly max?: number;
}

/**
 * One filter in a list request, in the bazza/ui filter model.
 *
 * @example
 * { "columnId": "email", "type": "text", "operator": "contains", "values": ["ali"] }
 */
export interface FilterModel {
	readonly columnId: string;
	readonly type: FilterType;
	readonly operator: string;
	readonly values: readonly (string | number | boolean)[];
}

/** One sort key of a list request. */
export interface SortKey {
	readonly column: string;
	readonly direction: 'asc' | 'desc';
}

/** A list request after it was checked against the model. */
export interface ParsedList {
	readonly limit: number;
	readonly offset: number;
	readonly filters: readonly FilterModel[];
	readonly sort: readonly SortKey[];
}

/** A list request as MongoDB query parts. */
export interface MongoList {
	readonly filter: Record<string, unknown>;
	readonly sort: Record<string, 1 | -1>;
	readonly skip: number;
	readonly limit: number;
}

/**
 * An update body as a MongoDB update. A key inside a nested object is set
 * by its dot path, so the object's other keys keep their stored values.
 *
 * @example
 * { "$set": { "title": "Shop", "address.city": "Lahore" } }
 */
export interface MongoUpdate {
	readonly $set: Record<string, unknown>;
}

/** The ids each lookup filter matched, by its position in the filter list. */
export type FilterLookups = ReadonlyMap<number, readonly unknown[]>;

/** How a policy condition compares a record field. */
export type RecordFieldType =
	| 'id'
	| 'text'
	| 'number'
	| 'date'
	| 'boolean'
	| 'members';

/**
 * What the policy engine needs about a collection: the fields conditions may
 * test, the fields that place a record in an account, and its owners.
 *
 * A list field has the type of its elements. A condition on it holds when
 * the list contains the value (`$eq`, `$in`) or does not (`$ne`, `$nin`),
 * which is how MongoDB reads it. oauth registers its accounts' `ancestorIds`
 * list the same way, as an `id` account field.
 *
 * @example
 * {
 *   "fields": { "_id": "id", "account": "id", "invitedBy": "id", "role": "text" },
 *   "accountFields": ["account"],
 *   "ownerFields": ["invitedBy"],
 *   "permissions": ["invites:list", "invites:revoke"]
 * }
 */
export interface RecordKind {
	readonly fields: Readonly<Record<string, RecordFieldType>>;
	readonly accountFields?: readonly string[];
	readonly sharedWhenUnset?: boolean;
	readonly ownerFields?: readonly string[];
	readonly permissions: readonly string[];
}

/** Entries a record kind needs that are not one stored field. */
export interface RecordKindExtra {
	/** More testable fields, such as a `members` field answered elsewhere. */
	readonly fields?: Readonly<Record<string, RecordFieldType>>;
	/** More account fields, such as `_id` for an account itself. */
	readonly accountFields?: readonly string[];
	/** More owner fields. */
	readonly ownerFields?: readonly string[];
}

/**
 * The public part of a field's notes, written into its JSON Schema by the
 * OpenAPI generator. Server only notes never appear here.
 */
export interface PublicFieldNotes {
	readonly title?: string;
	readonly description?: string;
	readonly 'x-codexa-ui'?: Readonly<Record<string, unknown>>;
}
