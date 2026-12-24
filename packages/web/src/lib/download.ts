/**
 * Client-side download: `content` as a `Blob` behind `URL.createObjectURL`, clicked through a
 * temporary `<a download>` (works under the strict CSP of C21 — a blob download is not a resource
 * load). The object URL is revoked once the click has been dispatched. Returns `false` where the
 * API is missing (older jsdom) — callers keep the content on screen too, so nothing is lost.
 */
export function downloadBlob(filename: string, content: BlobPart, type: string): boolean {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  if (typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
  return true;
}
