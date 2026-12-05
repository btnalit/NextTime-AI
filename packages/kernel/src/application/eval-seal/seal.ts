import type { PoolClient } from 'pg';
import {
  SEAL_SPAN_CHARS,
  SealSpanIndex,
  canariesIn,
  normalizeSealPiece,
  normalizeSealText,
  sealStrings,
} from './span-index.js';

/**
 * application/eval-seal/seal: whether a value on its way to an agent carries evaluation content
 * (S10 E3-1c, I-E4 评测对人透明、对 agent 封闭) — any suite's canary, or a verbatim run of
 * {@link SEAL_SPAN_CHARS} normalized characters of any holdout case's text (its title, mechanism,
 * input, the conditions of its fixture rules, and its assertions; every row ever written, retired
 * ones included — a retired holdout case is no less held out).
 *
 * A fixture rule's answer is not indexed, nor the gate and operation it names (coordinator, #813
 * review): what a holdout case hides is what it asks and what it expects. A fixture stands in for a
 * real system, so its answer is usually copied from that system's real replies — indexing it would
 * refuse the real gate's same answer on the production path, which is not where evaluation runs.
 *
 * What it knows is built from `eval_suites` and `eval_cases` (read directly: `application/eval` is
 * for the human-channel handlers only) and kept in this process's memory, one snapshot per
 * workspace, rebuilt when the workspace's suite or holdout-row count moves (rows are only ever
 * added, so a count is a version). The snapshot holds the canaries and window hashes, never text;
 * nothing here logs, and nothing it holds goes into an error or an audit row.
 */

interface SealSnapshot {
  readonly version: string;
  readonly canaries: ReadonlySet<string>;
  readonly spans: SealSpanIndex;
}

/** Snapshots by workspace. Bounded: the oldest goes when a new workspace would pass the cap. */
const snapshots = new Map<string, SealSnapshot>();
const MAX_SNAPSHOTS = 256;

/** The normalized strings of `value` the seal must look at: those long enough to hold a window,
 *  or holding something shaped like a canary. Empty means nothing to look up. */
function candidates(value: unknown): string[] {
  const out: string[] = [];
  for (const text of sealStrings(value)) {
    // Normalized first, whatever its length: NFKC can lengthen a string (one character can become
    // eighteen), so a short one is not safely short.
    const normalized = normalizeSealText(text);
    if (normalized.length >= SEAL_SPAN_CHARS || normalized.includes('nteval-')) {
      out.push(normalized);
    }
  }
  return out;
}

async function snapshotFor(client: PoolClient, workspaceId: string): Promise<SealSnapshot | null> {
  const counts = await client.query<{ suites: number; holdout: number }>(
    `select (select count(*) from eval_suites where workspace_id = $1)::int as suites,
            (select count(*) from eval_cases where workspace_id = $1 and split = 'holdout')::int
              as holdout`,
    [workspaceId],
  );
  const suites = counts.rows[0]?.suites ?? 0;
  if (suites === 0) return null;
  const version = `${suites}:${counts.rows[0]?.holdout ?? 0}`;
  const cached = snapshots.get(workspaceId);
  if (cached?.version === version) return cached;

  const canaryRows = await client.query<{ canary: string }>(
    'select canary from eval_suites where workspace_id = $1',
    [workspaceId],
  );
  // Of the fixture rules, only their `when` conditions (see the module comment).
  const caseRows = await client.query<{
    title: string;
    mechanism: string | null;
    input: unknown;
    fixture_conditions: unknown;
    assertions: unknown;
  }>(
    `select title, mechanism, input,
            jsonb_path_query_array(fixtures, '$[*].when') as fixture_conditions, assertions
       from eval_cases
      where workspace_id = $1 and split = 'holdout'`,
    [workspaceId],
  );
  const spans = new SealSpanIndex();
  for (const row of caseRows.rows) {
    for (const text of sealStrings([
      row.title,
      row.mechanism,
      row.input,
      row.fixture_conditions,
      row.assertions,
    ])) {
      spans.add(text);
    }
  }
  const snapshot: SealSnapshot = {
    version,
    canaries: new Set(canaryRows.rows.map((row) => normalizeSealText(row.canary))),
    spans,
  };
  snapshots.delete(workspaceId);
  if (snapshots.size >= MAX_SNAPSHOTS) {
    const oldest = snapshots.keys().next().value;
    if (oldest !== undefined) snapshots.delete(oldest);
  }
  snapshots.set(workspaceId, snapshot);
  return snapshot;
}

export interface SealOptions {
  /** S10 E3-2a: text whose windows pass — what an evaluation Task's Worker is meant to read even
   *  when its case is held out: its case's input, and (on its calls) its case's fixture answers
   *  (`application/eval-session`'s `evaluationSealAllowance`). Only that case's: another case's
   *  text, any assertion or fixture condition, and every canary are still stopped. */
  readonly allow?: unknown;
}

/**
 * Whether `value` carries evaluation content of `workspaceId`'s suites. `client` is any
 * transaction scoped to that workspace (the caller's own). Reads nothing at all when `value` has
 * no string long enough to matter.
 */
export async function sealWithholds(
  client: PoolClient,
  workspaceId: string,
  value: unknown,
  options: SealOptions = {},
): Promise<boolean> {
  const texts = candidates(value);
  if (texts.length === 0) return false;
  const snapshot = await snapshotFor(client, workspaceId);
  if (snapshot === null) return false;
  let allowed: SealSpanIndex | null = null;
  if (options.allow !== undefined) {
    allowed = new SealSpanIndex();
    for (const text of sealStrings(options.allow)) allowed.add(text);
  }
  for (const text of texts) {
    if (canariesIn(text).some((canary) => snapshot.canaries.has(canary))) return true;
    if (
      allowed === null
        ? snapshot.spans.holdsWindowOf(text)
        : snapshot.spans.holdsWindowOutside(text, allowed)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * C-005 AT2: what the seal knows of one workspace now, to check one long text later and without a
 * transaction — a chat attachment's text (`application/attachment/screening.ts`), up to tens of
 * millions of characters, read when no call waits on it. `withholdsLongText` answers what
 * `sealWithholds` answers for the same text, read in parts: it gives the event loop back
 * (`pause`) between parts, so a long file never stops the kernel answering anyone else.
 *
 * Normalizing in parts gives the text {@link normalizeSealText} gives the whole: a part ends just
 * before whitespace, a digit or ASCII punctuation that neither composes with what comes before it
 * (NFKC) nor changes how a letter before it is lower-cased (a final sigma), and where one part ends
 * in a space and the next begins with one, one of the two goes. Only a part with none of those in
 * its last half — 32,768 characters of letters with no space, digit or punctuation — is cut
 * anywhere (never inside a surrogate pair), and only there could a letter's folding differ from the
 * whole's. Windows are then read across the normalized text in slices that overlap by one window
 * less one character, so every window and every canary is in some slice whole.
 */
export interface SealCheck {
  withholdsLongText(text: string, pause: () => Promise<void>): Promise<boolean>;
}

/** The part of a long text normalized, or of its normalized text read, at a time. */
export const LONG_TEXT_PART_CHARS = 65_536;

/** A character a part may end just before (see {@link SealCheck}). */
const PART_BOUNDARY = /[\s0-9!"#$%&()*+,\-/;<=>?@[\\\]_{|}~]/u;

function partEnd(text: string, start: number): number {
  const limit = start + LONG_TEXT_PART_CHARS;
  if (limit >= text.length) return text.length;
  for (let at = limit; at > start + LONG_TEXT_PART_CHARS / 2; at--) {
    if (PART_BOUNDARY.test(text.charAt(at))) return at;
  }
  const unit = text.charCodeAt(limit);
  return unit >= 0xdc00 && unit <= 0xdfff ? limit - 1 : limit;
}

/** `text` as {@link normalizeSealText} gives it, normalized in parts (see {@link SealCheck}). */
export async function normalizeLongSealText(
  text: string,
  pause: () => Promise<void>,
): Promise<string> {
  let normalized = '';
  for (let start = 0; start < text.length; ) {
    const end = partEnd(text, start);
    const piece = normalizeSealPiece(text.slice(start, end));
    normalized += normalized.endsWith(' ') && piece.startsWith(' ') ? piece.slice(1) : piece;
    start = end;
    await pause();
  }
  return normalized.trim();
}

/** The check over what a snapshot holds: its canaries and its windows (see {@link SealCheck}). */
export function sealCheckOf(canaries: ReadonlySet<string>, spans: SealSpanIndex): SealCheck {
  return {
    async withholdsLongText(text, pause) {
      const normalized = await normalizeLongSealText(text, pause);
      const overlap = SEAL_SPAN_CHARS - 1;
      for (let start = 0; start < normalized.length; start += LONG_TEXT_PART_CHARS) {
        const slice = normalized.slice(start, start + LONG_TEXT_PART_CHARS + overlap);
        if (canariesIn(slice).some((canary) => canaries.has(canary))) return true;
        if (spans.holdsWindowOf(slice)) return true;
        await pause();
      }
      return false;
    },
  };
}

/** `null` when the workspace has no suite: nothing is withheld. */
export async function loadSealCheck(
  client: PoolClient,
  workspaceId: string,
): Promise<SealCheck | null> {
  const snapshot = await snapshotFor(client, workspaceId);
  return snapshot === null ? null : sealCheckOf(snapshot.canaries, snapshot.spans);
}

/** Tests only: forgets every snapshot. */
export function resetEvaluationSealForTests(): void {
  snapshots.clear();
}
