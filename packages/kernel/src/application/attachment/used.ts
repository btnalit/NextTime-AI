import {
  ATTACHMENT_SOURCE_KIND,
  type AttachmentLocator,
  AttachmentLocatorSchema,
  type UsedAttachmentWire,
  readAttachmentSheetRef,
} from '@nexttime/shared';
import type { PoolClient } from 'pg';
import { shownFreeText } from '../../governance/redaction/index.js';
import { shownSheetRef } from './units.js';

/**
 * application/attachment/used (C-005 AT2): a Turn's `usedAttachments` — what it read of its
 * person's attachments, read back from the Observations `reads.ts` records on it (§4.7 item 5: the
 * platform's record, never the model's account). A leaf module: the Turn read model
 * (`application/task/attribution.ts`) reads it without depending on the rest of the attachments.
 */

/** Lines read, merged: `whole` covers every other part; line ranges that overlap or touch are one. */
export function mergedLocators(locators: readonly AttachmentLocator[]): AttachmentLocator[] {
  if (locators.some((locator) => locator.kind === 'whole')) return [{ kind: 'whole' }];
  const lines = locators
    .filter(
      (locator): locator is Extract<AttachmentLocator, { kind: 'lines' }> =>
        locator.kind === 'lines',
    )
    .map((locator) => ({ from: locator.from, to: locator.to }))
    .sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: AttachmentLocator[] = [];
  let current: { from: number; to: number } | undefined;
  for (const range of lines) {
    if (current !== undefined && range.from <= current.to + 1) {
      current.to = Math.max(current.to, range.to);
      continue;
    }
    if (current !== undefined) merged.push({ kind: 'lines', ...current });
    current = { ...range };
  }
  if (current !== undefined) merged.push({ kind: 'lines', ...current });
  // Pages and rows (AT4) are kept as read, once each.
  const others = new Map<string, AttachmentLocator>();
  for (const locator of locators) {
    if (locator.kind === 'pages' || locator.kind === 'rows') {
      others.set(JSON.stringify(locator), locator);
    }
  }
  return [...merged, ...others.values()];
}

/**
 * Each of `turnIds`' `usedAttachments` (see the module comment): per Turn, the attachments it
 * read, in the order it first read each, with the parts read merged. Read under the caller's RLS:
 * only the Observations of Sources they own — their own files — are there; a Turn they see none of
 * has `[]`.
 */
export async function usedAttachmentsOf(
  client: PoolClient,
  workspaceId: string,
  turnIds: readonly string[],
): Promise<Map<string, UsedAttachmentWire[]>> {
  const used = new Map<string, UsedAttachmentWire[]>();
  if (turnIds.length === 0) return used;
  const result = await client.query<{
    activity_id: string;
    attachment_id: string;
    filename: unknown;
    locator: unknown;
  }>(
    `select o.activity_id, s.name as attachment_id, s.metadata->'filename' as filename,
            o.content->'locator' as locator
       from observations o
       join sources s on s.workspace_id = o.workspace_id and s.id = o.source_id
      where o.workspace_id = $1 and o.activity_id = any($2::uuid[])
        and s.kind = $3 and s.name is not null
      order by o.created_at, o.id`,
    [workspaceId, turnIds, ATTACHMENT_SOURCE_KIND],
  );
  const read = new Map<string, Map<string, { filename: string; locators: AttachmentLocator[] }>>();
  for (const row of result.rows) {
    const locator = AttachmentLocatorSchema.safeParse(row.locator);
    if (!locator.success || typeof row.filename !== 'string') continue;
    let turn = read.get(row.activity_id);
    if (turn === undefined) {
      turn = new Map();
      read.set(row.activity_id, turn);
    }
    const entry = turn.get(row.attachment_id);
    if (entry === undefined) {
      turn.set(row.attachment_id, { filename: row.filename, locators: [locator.data] });
    } else {
      entry.locators.push(locator.data);
    }
  }
  const sheets = await sheetRefsOf(client, workspaceId, read);
  for (const [turnId, attachments] of read) {
    used.set(
      turnId,
      [...attachments].map(([attachmentId, entry]) => ({
        attachmentId,
        filename: shownFreeText(entry.filename),
        locators: mergedLocators(entry.locators).map((locator) =>
          shownRows(locator, sheets.get(attachmentId)),
        ),
      })),
    );
  }
  return used;
}

/**
 * C-005 AT4c-2 (design 7.4 item 3): how each worksheet a record names by place (`#<ordinal>`, as
 * `reads.ts` records every one) is shown — by its name while the file's units are there and the
 * name reads back as itself (`shownSheetRef`), by place otherwise (once the file is gone, I-AT7).
 * Read under the caller's RLS, like the records: a worksheet's name is its uploader's alone.
 */
async function sheetRefsOf(
  client: PoolClient,
  workspaceId: string,
  read: ReadonlyMap<string, ReadonlyMap<string, { readonly locators: AttachmentLocator[] }>>,
): Promise<Map<string, Map<number, string>>> {
  const ids = new Set<string>();
  for (const attachments of read.values()) {
    for (const [attachmentId, entry] of attachments) {
      if (entry.locators.some((locator) => locator.kind === 'rows')) ids.add(attachmentId);
    }
  }
  const refs = new Map<string, Map<number, string>>();
  if (ids.size === 0) return refs;
  const result = await client.query<{ attachment_id: string; ordinal: number; name: string }>(
    `select attachment_id, ordinal, name from attachment_units
      where workspace_id = $1 and attachment_id = any($2::uuid[]) and kind = 'sheet'`,
    [workspaceId, [...ids]],
  );
  for (const row of result.rows) {
    let ofFile = refs.get(row.attachment_id);
    if (ofFile === undefined) {
      ofFile = new Map();
      refs.set(row.attachment_id, ofFile);
    }
    ofFile.set(row.ordinal, shownSheetRef({ ordinal: row.ordinal, name: row.name }));
  }
  return refs;
}

/** `locator` with a worksheet named by place shown as `sheets` shows it (`sheetRefsOf`). */
function shownRows(
  locator: AttachmentLocator,
  sheets: ReadonlyMap<number, string> | undefined,
): AttachmentLocator {
  if (locator.kind !== 'rows') return locator;
  const ref = readAttachmentSheetRef(locator.sheet);
  const shown =
    ref.kind === 'ordinal' && ref.ordinal !== null ? sheets?.get(ref.ordinal) : undefined;
  return shown === undefined ? locator : { ...locator, sheet: shown };
}
