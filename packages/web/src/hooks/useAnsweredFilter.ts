import { useRef } from 'react';
import type { ResourceState } from './useResource.js';

/**
 * Whether the list on screen answers the filter as it is now, for a filter the server applies. In
 * the render that changes the filter the state is still the previous filter's rows, `ready` as
 * before; after it the list reads again.
 */
export function useAnsweredFilter<T>(filterKey: string, state: ResourceState<T>): boolean {
  const asked = useRef<{ key: string; before: ResourceState<T> | null }>({
    key: filterKey,
    before: null,
  });
  if (asked.current.key !== filterKey) asked.current = { key: filterKey, before: state };
  return state !== asked.current.before && state.status === 'ready' && !state.refreshing;
}
