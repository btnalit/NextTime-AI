import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { THEME_STORAGE_KEY } from './theme.js';

/** Decision D6: `public/theme-boot.js` applies a pinned theme before the bundle loads, and
 *  `index.html` loads it as a classic script in <head> — neither can import `lib/theme.ts`, so this
 *  keeps them on the same storage key and the same place in the page. */
describe('theme boot script (decision D6)', () => {
  const read = (relative: string) =>
    readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

  it('reads the storage key lib/theme.ts writes', () => {
    expect(read('../../public/theme-boot.js')).toContain(`getItem('${THEME_STORAGE_KEY}')`);
  });

  it('runs from <head>, before the body paints, as a same-origin script (the CSP allows no inline one)', () => {
    const html = read('../../index.html');
    const tag = html.indexOf('<script src="/theme-boot.js"></script>');
    expect(tag).toBeGreaterThan(-1);
    expect(tag).toBeLessThan(html.indexOf('</head>'));
  });
});
