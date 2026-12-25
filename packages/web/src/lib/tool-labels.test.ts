import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ZH } from './format.js';
import type { Translate } from './i18n.js';
import { toolLabel, toolTarget } from './tool-labels.js';

const EN: Translate = (_zh, en) => en;

/** The capabilities the matrix gives an agent: every `agents:` that is not empty. */
function agentCapabilities(): readonly string[] {
  const text = readFileSync(
    join(import.meta.dirname, '../../../../docs/contracts/capability-matrix.yaml'),
    'utf8',
  );
  const names: string[] = [];
  let current: string | null = null;
  for (const line of text.split('\n')) {
    const name = /^ {2}([a-z][a-z0-9_]*):/.exec(line)?.[1];
    if (name !== undefined) current = name;
    if (current !== null && /\bagents: *(\[ *[a-z]|$)/.test(line)) names.push(current);
  }
  return names;
}

describe('toolLabel', () => {
  it('names every capability an agent may call, without naming the agent', () => {
    const names = agentCapabilities();
    expect(names.length).toBeGreaterThan(50);
    for (const name of names) {
      expect(toolLabel(name, ZH), name).toBeTruthy();
      expect(toolLabel(name, ZH), name).not.toMatch(/智能体/);
      expect(toolLabel(name, EN), name).not.toMatch(/agent /i);
    }
  });

  it('names the runtime’s own tools, and leaves any other its own name', () => {
    expect(toolLabel('bash', ZH)).toBe('运行命令');
    expect(toolLabel('media.restart', ZH)).toBeNull();
    expect(toolLabel('constructor', ZH)).toBeNull();
  });
});

describe('toolTarget', () => {
  it('gives the first two plain values, a gate call’s operation first, an id short', () => {
    expect(toolTarget({ object: 'orders-db', window: '2h', limit: 5 })).toBe('orders-db · 2h');
    expect(
      toolTarget('{"gatekeeperId":"gk-1","operation":"docker.restart","params":{"id":"web"}}'),
    ).toBe('docker.restart · web');
    expect(toolTarget({ taskId: '66000000-0000-4000-8000-000000000001' })).toBe('66000000');
  });

  it('gives nothing for arguments with no plain value, or cut short', () => {
    expect(toolTarget(undefined)).toBeNull();
    expect(toolTarget({ filter: { a: 1 }, name: '  ' })).toBeNull();
    expect(toolTarget('{"name":"pay')).toBeNull();
    expect(toolTarget('[1]')).toBeNull();
  });

  it('keeps a long or many-lined value on one short line, unseen characters shown', () => {
    expect(toolTarget({ command: 'ls\n  -la' })).toBe('ls -la');
    expect(toolTarget({ command: 'x'.repeat(100) })).toBe(`${'x'.repeat(60)}…`);
    expect(toolTarget({ name: 'a\u202eb' })).toBe('a\\u{202E}b');
  });
});
