// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { CapabilityCaller } from '../../lib/clients.js';
import { LiveTurn } from './LiveTurn.js';

afterEach(cleanup);

const http: CapabilityCaller = {
  call: () => Promise.reject(new Error('the live reply reads nothing')),
};

describe('chat/LiveTurn', () => {
  it('offers no copy: a code block and a table of a reply still being written have no button', async () => {
    const text =
      '```yaml\nmax: 50\n```\n\n| a | b | c | d |\n| --- | --- | --- | --- |\n| 1 | 2 | 3 | 4 |';
    render(
      <LiveTurn http={http} text={text} tools={null} rows={[]} paused={false} continued={false} />,
    );
    expect(await screen.findByText('yaml', {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByText('表格 · 1 行')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
