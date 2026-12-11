import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ExternalCallInTransactionError,
  TX_EXTERNAL_CALL_MODE_ENV,
  checkExternalCall,
  externalCallInTransaction,
  guardExternalFunction,
  guardExternalPort,
  inTransactionScope,
  outsideTransaction,
  resetExternalCallWarningsForTests,
  setExternalCallWarningSink,
  takeExternalCallViolations,
} from './index.js';

class FakeSupervisor {
  readonly #calls: string[] = [];
  readonly kind = 'fake';
  async terminate(id: string): Promise<void> {
    this.#calls.push(id);
  }
  calls(): readonly string[] {
    return this.#calls;
  }
}

describe('substrate/tx-external-call — waits on another process while a transaction is open (legacy 1074)', () => {
  const mode = process.env[TX_EXTERNAL_CALL_MODE_ENV];
  let warnings: string[];

  beforeEach(() => {
    process.env[TX_EXTERNAL_CALL_MODE_ENV] = 'throw';
    warnings = [];
    setExternalCallWarningSink((line) => warnings.push(line));
    resetExternalCallWarningsForTests();
  });

  afterEach(() => {
    process.env[TX_EXTERNAL_CALL_MODE_ENV] = mode;
    resetExternalCallWarningsForTests();
  });

  it('a call outside any transaction, or after its body returned, is not checked', async () => {
    const port = guardExternalPort(new FakeSupervisor(), 'worker-supervisor');
    await port.terminate('a');
    let later: (() => Promise<void>) | undefined;
    await inTransactionScope('workspace', async () => {
      later = () => port.terminate('b');
    });
    await later?.();
    expect(port.calls()).toEqual(['a', 'b']);
  });

  it('an unregistered call in an open transaction throws, naming the port, the transaction and where', async () => {
    const port = guardExternalPort(new FakeSupervisor(), 'worker-supervisor');
    const error = await inTransactionScope('workspace', () => port.terminate('a')).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(ExternalCallInTransactionError);
    expect((error as ExternalCallInTransactionError).target).toBe('worker-supervisor.terminate');
    expect((error as ExternalCallInTransactionError).transaction).toBe('workspace');
    expect((error as Error).message).toContain('docs/kernel-transactions.md');
    expect((error as Error).message).toContain('index.test.ts');
    expect(port.calls()).toEqual([]);
    expect(takeExternalCallViolations()).toEqual([(error as Error).message]);
  });

  it('a violation the caller swallows is still kept for the test to fail on', async () => {
    const port = guardExternalPort(new FakeSupervisor(), 'worker-supervisor');
    await inTransactionScope('workspace', async () => {
      try {
        await port.terminate('best effort');
      } catch {
        // the best-effort stop the guard must still see
      }
    });
    const kept = takeExternalCallViolations();
    expect(kept).toHaveLength(1);
    expect(kept[0]).toContain('worker-supervisor.terminate');
  });

  it('a transaction opened inside a registered call answers for its own waits', async () => {
    const port = guardExternalPort(new FakeSupervisor(), 'worker-supervisor');
    await expect(
      inTransactionScope('workspace', () =>
        externalCallInTransaction('B', 'the outer wait', () =>
          inTransactionScope('workspace', () => port.terminate('inner')),
        ),
      ),
    ).rejects.toBeInstanceOf(ExternalCallInTransactionError);
    expect(takeExternalCallViolations()).toHaveLength(1);
    await inTransactionScope('workspace', () =>
      externalCallInTransaction('B', 'the outer wait', async () => {
        await inTransactionScope('workspace', async () => {});
        await port.terminate('after the inner one closed');
      }),
    );
    expect(port.calls()).toEqual(['after the inner one closed']);
  });

  it('a registered call goes through, at either tier, and so does what it calls in turn', async () => {
    const port = guardExternalPort(new FakeSupervisor(), 'worker-supervisor');
    await inTransactionScope('workspace', async () => {
      await externalCallInTransaction('B', 'read-only probe, no lock held', () =>
        port.terminate('b'),
      );
      await externalCallInTransaction('A', 'until it is rewritten', async () => {
        await port.terminate('a1');
        await port.terminate('a2');
      });
    });
    expect(port.calls()).toEqual(['b', 'a1', 'a2']);
  });

  it('the registration ends with the registered call', async () => {
    const port = guardExternalPort(new FakeSupervisor(), 'worker-supervisor');
    await expect(
      inTransactionScope('workspace', async () => {
        await externalCallInTransaction('B', 'one call', () => port.terminate('b'));
        await port.terminate('after');
      }),
    ).rejects.toBeInstanceOf(ExternalCallInTransactionError);
    expect(takeExternalCallViolations()).toHaveLength(1);
  });

  it('work the transaction starts and does not wait for is outside it', async () => {
    const port = guardExternalPort(new FakeSupervisor(), 'worker-supervisor');
    let started: Promise<void> | undefined;
    await inTransactionScope('outbox delivery', async () => {
      started = outsideTransaction(() => port.terminate('drain'));
    });
    await started;
    expect(port.calls()).toEqual(['drain']);
  });

  it('a registration answers only for the transaction it was made in: an enclosing one that waits on it needs its own', async () => {
    const port = guardExternalPort(new FakeSupervisor(), 'worker-supervisor');
    const error = await inTransactionScope('dispatch', () =>
      inTransactionScope('workspace', () =>
        externalCallInTransaction('B', 'the nested transaction only', () => port.terminate('a')),
      ),
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ExternalCallInTransactionError);
    expect((error as ExternalCallInTransactionError).transaction).toBe('dispatch');
    expect(takeExternalCallViolations()).toHaveLength(1);
    expect(port.calls()).toEqual([]);

    await inTransactionScope('dispatch', () =>
      externalCallInTransaction('B', 'the enclosing transaction waits on the nested one', () =>
        inTransactionScope('workspace', () =>
          externalCallInTransaction('B', 'the nested transaction', () => port.terminate('b')),
        ),
      ),
    );
    expect(port.calls()).toEqual(['b']);
  });

  it('work the body started and did not wait for is not counted once the body has returned, nor against what encloses it', async () => {
    const port = guardExternalPort(new FakeSupervisor(), 'worker-supervisor');
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let deferred: Promise<void> | undefined;
    await inTransactionScope('workspace', async () => {
      deferred = gate.then(() => port.terminate('deferred'));
    });
    release();
    await deferred;
    expect(port.calls()).toEqual(['deferred']);

    let releaseNested: () => void = () => {};
    const nestedGate = new Promise<void>((resolve) => {
      releaseNested = resolve;
    });
    let nestedDeferred: Promise<void> | undefined;
    await inTransactionScope('dispatch', async () => {
      await inTransactionScope('workspace', async () => {
        nestedDeferred = nestedGate.then(() => port.terminate('nested deferred'));
      });
      releaseNested();
      await nestedDeferred;
    });
    expect(port.calls()).toEqual(['deferred', 'nested deferred']);
    expect(takeExternalCallViolations()).toEqual([]);
  });

  it('a nested transaction closes on its own; the outer one stays open', async () => {
    const port = guardExternalPort(new FakeSupervisor(), 'worker-supervisor');
    await expect(
      inTransactionScope('workspace', async () => {
        await inTransactionScope('platform', async () => {});
        await port.terminate('a');
      }),
    ).rejects.toMatchObject({ transaction: 'workspace' });
    expect(takeExternalCallViolations()).toHaveLength(1);
  });

  it("the port's own fields, private ones included, still work through the wrap; wrapping twice is one wrap", async () => {
    const fake = new FakeSupervisor();
    const port = guardExternalPort(fake, 'worker-supervisor');
    expect(guardExternalPort(port, 'worker-supervisor')).toBe(port);
    expect(port.kind).toBe('fake');
    await port.terminate('a');
    expect(fake.calls()).toEqual(['a']);
    const optional: { keep?: () => Promise<void> } = guardExternalPort({}, 'worker-supervisor');
    expect(optional.keep).toBeUndefined();
  });

  it('a bare function is wrapped the same way', async () => {
    const seen: string[] = [];
    const fetchImpl = guardExternalFunction(async (url: string) => {
      seen.push(url);
      return url.length;
    }, 'owner-address fetch');
    expect(guardExternalFunction(fetchImpl, 'owner-address fetch')).toBe(fetchImpl);
    await expect(fetchImpl('https://a.example')).resolves.toBe(17);
    await expect(
      inTransactionScope('workspace', () => fetchImpl('https://b.example')),
    ).rejects.toMatchObject({ target: 'owner-address fetch' });
    expect(seen).toEqual(['https://a.example']);
    expect(takeExternalCallViolations()).toHaveLength(1);
  });

  it('outside test mode the call goes through and is warned about once per call site', async () => {
    process.env[TX_EXTERNAL_CALL_MODE_ENV] = '';
    const port = guardExternalPort(new FakeSupervisor(), 'worker-supervisor');
    await inTransactionScope('workspace', async () => {
      for (const id of ['a', 'b', 'c']) await port.terminate(id);
    });
    expect(port.calls()).toEqual(['a', 'b', 'c']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('worker-supervisor.terminate');
    expect(warnings[0]).toContain('a workspace transaction');
    expect(() => inTransactionScope('platform', async () => checkExternalCall('x'))).not.toThrow();
  });

  it("Node's own fetch in an open, unregistered transaction is kept for the test to fail on", async () => {
    const server = createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/healthz`;
    try {
      await fetch(url).then((res) => res.text());
      await inTransactionScope('platform', () =>
        externalCallInTransaction('B', 'registered probe', () => fetch(url).then((r) => r.text())),
      );
      expect(takeExternalCallViolations()).toEqual([]);
      await inTransactionScope('platform', () =>
        fetch(`${url}/owner-path-secret?key=query-secret`).then((res) => res.text()),
      );
      const violations = takeExternalCallViolations();
      expect(violations).toHaveLength(1);
      expect(violations[0]).toContain('fetch GET was called while a platform transaction is open');
      expect(violations[0]).toContain('index.test.ts');
      // The address's path and query can carry a secret, and the warning goes to a log an agent
      // can read: only the method is named.
      expect(violations[0]).not.toContain('healthz');
      expect(violations[0]).not.toContain('secret');
      expect(violations[0]).not.toContain('127.0.0.1');

      process.env[TX_EXTERNAL_CALL_MODE_ENV] = '';
      await inTransactionScope('platform', () =>
        fetch(`${url}/owner-path-secret?key=query-secret`).then((res) => res.text()),
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('fetch GET was called');
      expect(warnings[0]).toContain('index.test.ts');
      expect(warnings[0]).not.toContain('secret');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
