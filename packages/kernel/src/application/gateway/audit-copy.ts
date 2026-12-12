import { attachmentSheetOrdinalRef, readAttachmentSheetRef } from '@nexttime/shared';
import { redactConnectionAddressesIn } from '../../governance/connections/index.js';
import { redactSuspectedSecrets, shownAuditPayload } from '../../governance/redaction/index.js';

/**
 * application/gateway/audit-copy (S11 AA3c-1): the audit copy of what a handler adds to its own
 * AuditRecord (`CapabilityHandlerResult.auditPayload`), on the workspace and the platform paths
 * alike (dispatch.ts) — the same two rules as the copy of the call's params:
 *
 *   - every gate address in it (a `target`, `endpoint` or `manifestSource`, at any depth) as the
 *     connection rule shows it (`redactConnectionAddressesIn`: a user name and password, a query
 *     and a fragment that could carry a credential are cut);
 *   - every value that looks like a secret wherever it is (`redactSuspectedSecrets`, the value
 *     patterns: a JWT, `Bearer …`, `PGPASSWORD=…`, a URL's password, `?token=…`).
 *
 * Not the field-name rule the params copy adds: a handler's payload names its own fields after
 * secrets (`credentialReview.suspectedSecretValues`, a count), and that rule would replace them. A
 * handler still passes the caller's own text through `redactedForAudit` (which adds it); this is
 * the wall behind it, so nothing a handler forgets to redact reaches the audit log as written.
 */
export function auditedHandlerPayload(
  payload: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  if (payload === undefined) return {};
  const addresses = redactConnectionAddressesIn(payload);
  return redactSuspectedSecrets(addresses.value).value as Record<string, unknown>;
}

/**
 * Legacy 376: an audit record's payload as every audit read shows it (`audit_query`,
 * `platform_audit_query`, the recent platform changes): every gate address in it as the connection
 * rule shows it (`redactConnectionAddressesIn`), then `shownAuditPayload` (legacy 420: the value
 * patterns, and the field-name rule for `params`). The writers cut addresses since S11 AA3c-1
 * (`auditParams`, {@link auditedHandlerPayload}), so this changes only a row written before then —
 * a `create_connection` or `request_connection` copy whose address kept a `sig=` or
 * `X-Amz-Signature=` the value patterns do not know. Derived on read; no row is rewritten (I11).
 */
export function shownAuditRecordPayload(payload: Record<string, unknown>): Record<string, unknown> {
  return shownAuditPayload(redactConnectionAddressesIn(payload).value as Record<string, unknown>);
}

/** What the audit copy writes for a worksheet it does not know by place (design 7.4 item 5). */
export const AUDIT_UNKNOWN_SHEET = '#?';

/**
 * C-005 AT4c-2 (docs/attachment-parser-design-2026-12-11.md 7.4 item 5): a call's params as its
 * audit copy starts from (`auditParams`, dispatch.ts), on every path that writes one — the call's
 * own row and every refusal's. `read_attachment`'s `locator.sheet` names a worksheet, and the name
 * is content its uploader wrote, which auditors and the workspace's owners would read: it is kept
 * only as a place, written as the kernel writes one (`#<ordinal>`), and anything else is
 * {@link AUDIT_UNKNOWN_SHEET}, never echoed. A read that found the worksheet a name meant hands its
 * place back itself (`CapabilityHandlerResult.auditedParams`), which reads here as a place and
 * stays. Every other capability's params are as given.
 */
export function ownAuditParams(
  capabilityName: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  if (capabilityName !== 'read_attachment') return params;
  const locator = params.locator;
  if (locator === null || typeof locator !== 'object' || Array.isArray(locator)) return params;
  if (!('sheet' in locator)) return params;
  const sheet = (locator as { readonly sheet: unknown }).sheet;
  const ref = typeof sheet === 'string' ? readAttachmentSheetRef(sheet) : null;
  return {
    ...params,
    locator: {
      ...locator,
      sheet:
        ref?.kind === 'ordinal' && ref.ordinal !== null
          ? attachmentSheetOrdinalRef(ref.ordinal)
          : AUDIT_UNKNOWN_SHEET,
    },
  };
}
