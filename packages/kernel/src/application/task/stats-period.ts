/**
 * application/task/stats-period (RS4, docs/goal-stats-read-models-design-2027-01-01.md §5): the period
 * the workspace's statistics are read over — whole UTC days, `from` ≤ day < `before`, either open.
 */
export interface StatsPeriod {
  /** `YYYY-MM-DD`. */
  readonly from?: string;
  readonly before?: string;
}

/** `column` (a `timestamptz`) within the period whose ends are the parameters numbered `from` and
 *  `before`, each null when open. `column` is the calling query's own, never a caller's value. */
export function inPeriodSql(column: string, from: number, before: number): string {
  const start = `$${from}::date`;
  const end = `$${before}::date`;
  return `((${start} is null or ${column} >= (${start})::timestamp at time zone 'UTC')
       and (${end} is null or ${column} < (${end})::timestamp at time zone 'UTC'))`;
}
