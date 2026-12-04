/**
 * @module @codexa/core/model
 *
 * The model standard: describe a MongoDB collection once, and derive its
 * API schemas, list filters, indexes, and policy record kind from it.
 *
 * @example Describe a collection
 * ```ts
 * import { defineModel, field, objectId, timestamps } from '@codexa/core/model'
 * import { zod as z } from '@codexa/core/providers/zod'
 *
 * export const Note = defineModel('notes', {
 *   app: field(objectId()),
 *   account: field(objectId(), { belongsTo: 'account' }),
 *   createdBy: field(objectId(), { belongsTo: 'user' }),
 *   title: field(z.string().max(200), { input: 'both', filter: true, sort: true, label: 'Title' }),
 *   body: field(z.string().max(5000), { input: 'both', ui: { widget: 'markdown', column: false } }),
 *   token: field(z.string(), { private: true }),
 *   ...timestamps({ createdAt: { filter: true, sort: true } }),
 * })
 * ```
 *
 * @example What it gives
 * ```ts
 * Note.schema       // the stored document
 * Note.view         // what the API returns: no token, plus _id
 * Note.create       // { title, body }
 * Note.update       // { title?, body? }
 * Note.filters      // [{ id: 'title', type: 'text' }, { id: 'createdAt', type: 'date' }]
 * Note.parseList({ filters: '[{"columnId":"title","type":"text","operator":"contains","values":["shop"]}]' })
 * Note.recordKind(['notes:list', 'notes:update'])
 * // { fields: { _id: 'id', account: 'id', createdBy: 'id' },
 * //   accountFields: ['account'], ownerFields: ['createdBy'],
 * //   permissions: ['notes:list', 'notes:update'] }
 * ```
 */

export { defineModel, MODEL_COLLECTION_OPTIONS } from './model.ts';
export type { Model, ModelComputed, ModelFields } from './model.ts';
export { field, FIELD_NOTE_KEYS, timestamps } from './field.ts';
export type { ModelField } from './field.ts';
export { date, objectId } from './schema.ts';
export {
	escapeRegex,
	FILTER_OPERATORS,
	FilterModelSchema,
	FiltersParamSchema,
	FiltersSchema,
	type ListQuerySchema,
	LOOKUP_LIMIT,
	MAX_FILTERS,
	MAX_FILTERS_LENGTH,
	MAX_OFFSET,
	MAX_SORT_KEYS,
	MAX_TEXT_FILTER_LENGTH,
	ModelInputError,
	SortParamSchema,
} from './list.ts';
export { annotateSchema, FIELD_NOTES, fieldNotesOf } from './notes.ts';
export type {
	ComputedField,
	FieldFilterNote,
	FieldInput,
	FieldNotes,
	FieldOwner,
	FilterColumn,
	FilterLookups,
	FilterModel,
	FilterType,
	FilterValues,
	ListOptions,
	ModelCondition,
	ModelFilter,
	ModelOptions,
	MongoList,
	MongoUpdate,
	ParsedList,
	PublicFieldNotes,
	PublicFilter,
	RecordFieldType,
	RecordKind,
	RecordKindExtra,
	SortKey,
	UiFieldNotes,
} from './types.ts';
