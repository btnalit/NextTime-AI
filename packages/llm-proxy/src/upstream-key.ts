/** R-23: the comparison key for "the same upstream" — WHATWG-normalized (scheme and host
 *  lower-cased, default port dropped) with trailing slashes ignored. Any other difference, a path
 *  included, counts as a different upstream: on a shared gateway host the path can select another
 *  tenant. */
export function upstreamKey(url: string): string {
  try {
    return new URL(url).href.replace(/\/+$/, '');
  } catch {
    return url;
  }
}
