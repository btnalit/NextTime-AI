import type { ProcedureStep } from '@nexttime/shared';

/**
 * application/goal/open-procedure-steps (GO19b-3, docs/procedure-steps-in-goals-design-2026-12-22.md
 * §12): which of a Procedure's steps a goal's plan is made of for now. The kernel makes a plan of
 * every kind (`from-procedure.ts`) and runs it; this is the one place an `operation` or `approval`
 * step is still refused — by `propose_goal`'s `fromProcedure`, by a scheduled task, and in what
 * `find_procedures` and `publish_procedure` say of the Procedure. The console does not show an
 * operation step for what it is yet, and nobody should confirm a plan that acts without seeing that.
 * GO19b-4 opens it with the console and the other entries, and takes this file out.
 */
export function procedureStepIsOpen(step: Pick<ProcedureStep, 'kind'>): boolean {
  return step.kind === 'worker' || step.kind === 'verify';
}
