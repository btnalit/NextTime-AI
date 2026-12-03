import { test } from './test.js';

/**
 * Legacy 660: runs `body`, then always `restore` — bringing the kernel or the network back, which
 * every later step and spec needs. When both fail, the error the run reports is the body's, the one
 * that says what went wrong on the page; the restore's failure is recorded beside it as an
 * annotation. A plain `finally` whose restore throws replaces the body's error with its own, so a
 * failed assertion read as "the kernel did not come back".
 */
export async function withRestore(
  body: () => Promise<void>,
  restore: () => Promise<void>,
): Promise<void> {
  let failure: { readonly error: unknown } | null = null;
  try {
    await body();
  } catch (error) {
    failure = { error };
  }
  try {
    await restore();
  } catch (restoreError) {
    if (failure === null) throw restoreError;
    test.info().annotations.push({
      type: 'restore failed too',
      description: restoreError instanceof Error ? restoreError.message : String(restoreError),
    });
  }
  if (failure !== null) throw failure.error;
}
