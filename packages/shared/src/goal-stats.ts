/**
 * goal-stats (RS4 and AN5, docs/goal-stats-read-models-design-2027-01-01.md): the rules the
 * workspace's goal statistics (`get_goal_stats`, `wire/goal-stats.ts`) are read by that both the
 * kernel and the console use.
 */

/** How many subjects a share needs before it is shown as one. Below it the counts are shown as they
 *  are (「2 / 3」): with so few, one goal more or less moves the share by more than it says. */
export const STATS_MINIMUM_SAMPLE = 10;

/** `part / whole`, or `null` while `whole` is below {@link STATS_MINIMUM_SAMPLE}: the one place that
 *  decides whether a goal statistic is enough to give as a share. */
export function sampleShare(part: number, whole: number): number | null {
  return whole < STATS_MINIMUM_SAMPLE ? null : part / whole;
}
