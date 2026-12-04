import { describe, expect, it } from 'vitest';
import { INFO_TIPS } from './info-tips.js';

describe('INFO_TIPS (design review §7)', () => {
  it.each(Object.entries(INFO_TIPS))('%s keeps to the review’s rules', (_key, entry) => {
    // At most 40 characters of Chinese, two short lines in a 280px popup.
    expect([...entry.zh].length).toBeLessThanOrEqual(40);
    expect(entry.en.length).toBeGreaterThan(0);
    // No link in a tip: anything to follow belongs in the page.
    expect(`${entry.zh} ${entry.en}`).not.toMatch(/https?:|#\//);
  });
});
