import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  SYSTEM_ACTING_CONTEXT,
  currentActingContext,
  runWithActingContext,
  runWithStandingActingContext,
} from './acting-context.js';

/**
 * substrate/audit/acting-context (batch D3, migration core 0054): the context `writeAudit` takes
 * `acting_through` / `acting_session_id` from — open for exactly the call that set it — and the
 * rule that only dispatch, the background services, the approval drainer and the console's sign-in
 * and identity routes (legacy 977) set one.
 */

const KERNEL_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('acting context (unit)', () => {
  it('is absent outside every context', () => {
    expect(currentActingContext()).toBeUndefined();
  });

  it('holds what the call set, refined part-way through, for everything the call awaits', async () => {
    await runWithActingContext(undefined, async (acting) => {
      expect(currentActingContext()).toBeUndefined();
      acting.set({ actingThrough: 'entry_agent', actingSessionId: 'session-1' });
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(currentActingContext()).toEqual({
        actingThrough: 'entry_agent',
        actingSessionId: 'session-1',
      });
    });
    expect(currentActingContext()).toBeUndefined();
  });

  it('closes when the call settles: work it left running reads nothing, on success and on failure', async () => {
    const seen: unknown[] = [];
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const leftBehind: Promise<void>[] = [];
    for (const fails of [false, true]) {
      await runWithActingContext({ actingThrough: 'person' }, async () => {
        leftBehind.push(
          released.then(() => {
            seen.push(currentActingContext());
          }),
        );
        if (fails) throw new Error('refused');
      }).catch(() => undefined);
    }
    release();
    await Promise.all(leftBehind);
    expect(seen).toEqual([undefined, undefined]);
  });

  it('a nested call has its own context, and the outer one is back when it returns', async () => {
    await runWithActingContext({ actingThrough: 'person' }, async () => {
      await runWithActingContext(SYSTEM_ACTING_CONTEXT, async () => {
        expect(currentActingContext()).toEqual({ actingThrough: 'system' });
      });
      expect(currentActingContext()).toEqual({ actingThrough: 'person' });
    });
  });

  it('a standing context stays open for the timers started in it', async () => {
    const seen = await runWithStandingActingContext(
      SYSTEM_ACTING_CONTEXT,
      () =>
        new Promise<unknown>((resolve) => {
          setTimeout(() => resolve(currentActingContext()), 1);
        }),
    );
    expect(seen).toEqual({ actingThrough: 'system' });
  });
});

describe('who sets an acting context (guard)', () => {
  /** The only non-test kernel files that may open one (acting-context.ts's own doc comment). */
  const ALLOWED = new Set([
    'substrate/audit/acting-context.ts',
    'substrate/audit/index.ts',
    // Re-exports it, as substrate/audit/index.ts does, for auth-routes (interfaces may not import
    // substrate, .dependency-cruiser.cjs); opens none.
    'application/gateway/index.ts',
    'application/gateway/dispatch.ts',
    'governance/approval/drainer.ts',
    'index.ts',
    'interfaces/http/auth-routes.ts',
    // C-006 TR3: what a scheduled task does for its creator (`trigger`, with the run it is for).
    'application/trigger/fire.ts',
    // Legacy 1248: the one row of an account's lock (`system`).
    'application/identity/users.ts',
  ]);

  it("no handler opens one: only dispatch, the background services, the approval drainer, the sign-in and identity routes, a scheduled task's run and an account's lock", () => {
    const files = execFileSync('git', ['ls-files', '*.ts'], { cwd: KERNEL_SRC, encoding: 'utf8' })
      .split('\n')
      .filter((file) => file !== '' && !file.endsWith('.test.ts'));
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.filter(
      (file) =>
        !ALLOWED.has(file) &&
        /\brunWith(Standing)?ActingContext\b/.test(
          readFileSync(path.join(KERNEL_SRC, file), 'utf8'),
        ),
    );
    expect(offenders).toEqual([]);
  });

  // Legacy 977: the sign-in and identity routes register every route through `personRoutes`, never
  // on the Fastify instance itself, so none of them writes its audit rows outside the person's.
  // The instance is named in three places only — the parameter, `personRoutes(server)` and the
  // `onRequest` hook — so a route on it under another name (`const s = server`) or in a plugin
  // (`server.register`) fails here too (review #493 on #1645).
  it('the sign-in and identity routes register every route inside the person’s context', () => {
    const source = readFileSync(path.join(KERNEL_SRC, 'interfaces/http/auth-routes.ts'), 'utf8');
    expect(source).toMatch(/const app = personRoutes\(server\);/);
    const rest = source
      .replace('registerAuthRoutes(server: FastifyInstance,', '')
      .replace('personRoutes(server)', '')
      .replace("server.addHook('onRequest',", '');
    expect(rest.match(/\bserver\b.{0,24}/g)).toBeNull();
    expect(source.match(/\bapp\.(get|post|patch)\('\/api\/auth\//g)?.length).toBeGreaterThanOrEqual(
      7,
    );
  });
});
