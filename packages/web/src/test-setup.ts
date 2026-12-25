import { afterEach } from 'vitest';

// `findBy…` and `waitFor` give up after 1 s by default. Text behind a lazy import (`markdown-lazy.tsx`)
// took 1.4 s on a busy CI runner, so they wait up to 4 s, inside vitest's own limit for a test (5 s).
if (typeof document !== 'undefined') {
  const { configure } = await import('@testing-library/react');
  configure({ asyncUtilTimeout: 4000 });
}

// Legacy 662: chat and editor drafts live in sessionStorage (`lib/drafts.ts`) and editors restore
// them on mount, so a test must not inherit the last one's — every jsdom test starts with an
// empty tab. (`node`-environment suites have no `sessionStorage`.)
afterEach(() => {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.clear();
  } catch {
    // No storage in this environment.
  }
});
