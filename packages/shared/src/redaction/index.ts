/**
 * redaction: what counts as a secret-looking value, and the scrubs that replace one — text in, text
 * out, with no policy in it. When to apply it, and what a person must confirm, is the kernel's
 * (`governance/redaction`).
 *
 * An entry point of its own, `@nexttime/shared/redaction`, which the package's main one does not
 * export: the console imports that one, and has no use for these rules (its display mask goes by
 * field names, `secret-field-name.ts`).
 */
export * from './secret-values.js';
export {
  AFTER_JSON_ESCAPE,
  FLAG_SEPARATOR,
  NAME_SEPARATOR,
  nameAfterEscape,
} from './separators.js';
export {
  type Segment,
  SegmentsThrough,
  type TailChecked,
  TailMasker,
  TailReader,
  namesASecretInText,
  textOf,
} from './tail-check.js';
export {
  type Code,
  HiddenWithoutCodes,
  codesIn,
  codesSoFar,
  tailCheckedPastCodes,
  withoutCodes,
} from './terminal-codes.js';
