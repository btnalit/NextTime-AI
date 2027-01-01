import type { ZodType } from 'zod';

/**
 * application/chat/text-field-probes: test support for legacy 1239 — where an entry's input schema
 * takes text, and a planted value for each such place, so a test can put one in every field in turn
 * and look for it in all the entry gives out. The fields come from the schema: one added later is
 * probed without a change here, and is taken to hold what the agent wrote until the test names it as
 * the platform's own, with the reason. Not used by any production path.
 */

/** A value the value rules find by its shape alone, and the part of it no copy may hold. Synthetic. */
export const PROBE_START = 'ghp_';
export function probe(tag = ''): string {
  return `${PROBE_START}${tag}${'F'.repeat(36 - tag.length)}`;
}

export type FieldPath = readonly (string | number)[];

export interface TextField {
  readonly path: FieldPath;
  /** `text`: a string. `anything`: the schema does not say. `record`: an object of any fields. */
  readonly takes: 'text' | 'anything' | 'record';
}

interface SchemaDef {
  readonly type: string;
  readonly element?: ZodType;
  readonly innerType?: ZodType;
}

/** Every place under `schema` that takes text, by its path (an array's by its first item). A kind
 *  of schema this does not know throws: a field is never passed over unseen. A union's options are
 *  the caller's to walk, one by one. */
export function textFields(schema: ZodType, at: FieldPath = []): TextField[] {
  const def = (schema as unknown as { def: SchemaDef }).def;
  switch (def.type) {
    case 'object':
      return Object.entries(
        (schema as unknown as { shape: Record<string, ZodType> }).shape,
      ).flatMap(([key, field]) => textFields(field, [...at, key]));
    case 'array':
      return textFields(def.element as ZodType, [...at, 0]);
    case 'optional':
    case 'nullable':
    case 'default':
    case 'readonly':
    case 'catch':
      return textFields(def.innerType as ZodType, at);
    case 'string':
      return [{ path: at, takes: 'text' }];
    case 'unknown':
    case 'any':
      return [{ path: at, takes: 'anything' }];
    case 'record':
      return [{ path: at, takes: 'record' }];
    // Closed forms: nothing but what the schema lists, or no text at all.
    case 'literal':
    case 'enum':
    case 'number':
    case 'boolean':
      return [];
    default:
      throw new Error(`text-field-probes: unknown schema type "${def.type}" at ${at.join('.')}`);
  }
}

/** What a field is given, by a name for the test's title. `limit`: how much of a text the entry
 *  reads — one probe is put across it and one past it. */
export function probesFor(
  takes: TextField['takes'],
  value: string,
  limit = 256,
): [name: string, given: unknown][] {
  const texts: [string, unknown][] = [
    ['alone', value],
    ['in a sentence', `see ${value} here`],
    ['across the read bound', `${'a'.repeat(limit - 10)} ${value}`],
    ['past the read bound', `${'a'.repeat(limit + 10)} ${value}`],
  ];
  if (takes === 'text') return texts;
  const nested: [string, unknown][] = [
    ['under a field', { note: value }],
    ['as a field’s name', { [value]: 1 }],
    ['deep', { list: [{ item: `see ${value}` }] }],
    ['in JSON text', { note: JSON.stringify({ line: `one\n${value}` }) }],
    ['in a text part', { content: [{ type: 'text', text: `see ${value}` }] }],
    ['as a part’s type', { content: [{ type: value }] }],
  ];
  return takes === 'record' ? [['as its text', { text: value }], ...nested] : [...texts, ...nested];
}

/** `value` with `given` at `path`; `value` is not changed. */
export function withField(value: unknown, path: FieldPath, given: unknown): unknown {
  const [key, ...rest] = path;
  if (key === undefined) return given;
  const copy: unknown = Array.isArray(value) ? [...value] : { ...(value as object) };
  (copy as Record<string | number, unknown>)[key] = withField(
    (value as Record<string | number, unknown> | undefined)?.[key],
    rest,
    given,
  );
  return copy;
}
