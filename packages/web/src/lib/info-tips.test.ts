import { describe, expect, it } from 'vitest';
import { INFO_TIPS } from './info-tips.js';
import { QUOTA_KEY_INFO } from './quotas.js';

/** Every "!" text: the shared table, and the quota keys' own (`lib/quotas.ts`, beside each value in
 *  the quota editor) — the #1671 review found the second set outside this test. */
const ALL_TIPS = [
  ...Object.entries(INFO_TIPS).map(([key, entry]) => [key, entry.zh, entry.en] as const),
  ...Object.entries(QUOTA_KEY_INFO).map(
    ([key, info]) => [`quota ${key}`, info.tipZh, info.tipEn] as const,
  ),
];

describe('INFO_TIPS and the quota tips (design review §7)', () => {
  it.each(ALL_TIPS)('%s keeps to the review’s rules', (_key, zh, en) => {
    // At most 40 characters of Chinese, two short lines in a 280px popup.
    expect([...zh].length).toBeLessThanOrEqual(40);
    expect(en.length).toBeGreaterThan(0);
    // No link in a tip: anything to follow belongs in the page.
    expect(`${zh} ${en}`).not.toMatch(/https?:|#\//);
  });
});
