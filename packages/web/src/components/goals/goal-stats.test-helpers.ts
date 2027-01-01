import {
  type GoalOriginStatsWire,
  GoalOutcomeBasisSchema,
  GoalRefutationCauseSchema,
  type GoalStatsWire,
  GoalStatsWireSchema,
} from '@nexttime/shared';

/** `get_goal_stats` answers for the tests of 目标 → 成效: what a workspace with nothing in it says,
 *  and one with a year of goals. Parsed with the capability's contract, so a fixture the kernel
 *  could not send fails at once. */

const noActs = { acts: 0, goals: 0 };
const noTimes = {
  approved: 0,
  rejected: 0,
  expired: 0,
  medianSeconds: null,
  p90Seconds: null,
};

export function originStats(over: Partial<GoalOriginStatsWire> = {}): GoalOriginStatsWire {
  return {
    goals: { ended: 0, achieved: 0, notAchieved: 0, reported: 0, cancelled: 0, failed: 0 },
    platformChecked: {
      total: 0,
      achieved: 0,
      notAchieved: 0,
      refuted: 0,
      onRequesterWord: 0,
      notConfirmed: 0,
      lookedAtLate: 0,
      notCheckable: {
        noPlatformCheckActing: 0,
        noPlatformCheck: 0,
        holdOnly: 0,
        alreadyTrue: 0,
        holdBroken: 0,
        notRecorded: 0,
        notSeen: 0,
        notLookedAt: 0,
      },
    },
    interventions: { goals: 0, goalsWithNone: 0, gate: noActs, steer: noActs, stop: noActs },
    refutations: {
      achieved: 0,
      refuted: 0,
      byBasis: GoalOutcomeBasisSchema.options.map((basis) => ({ basis, achieved: 0, refuted: 0 })),
      byCause: GoalRefutationCauseSchema.options.map((cause) => ({ cause, refuted: 0 })),
    },
    ...over,
  };
}

export function goalStats(over: Partial<GoalStatsWire> = {}): GoalStatsWire {
  return GoalStatsWireSchema.parse({
    from: null,
    before: null,
    requested: originStats(),
    scheduled: originStats(),
    checkShapes: [],
    actionApprovals: noTimes,
    checkpoints: noTimes,
    skillPublishes: {
      published: 0,
      inconclusive: 0,
      noEvaluation: 0,
      notRecorded: 0,
      deprecated: 0,
    },
    delegation: {
      direct: 0,
      directActing: 0,
      goalSteps: 0,
      goalStepsActing: 0,
      withoutTurn: 0,
      turns: 0,
      turnsWithSeveral: 0,
    },
    ...over,
  });
}

/** Enough goals for every percentage, each class with its own count, so a figure shown in the wrong
 *  place is seen. */
export const BUSY_STATS = goalStats({
  requested: originStats({
    goals: { ended: 58, achieved: 43, notAchieved: 7, reported: 0, cancelled: 6, failed: 2 },
    platformChecked: {
      total: 26,
      achieved: 17,
      notAchieved: 4,
      refuted: 2,
      onRequesterWord: 2,
      notConfirmed: 1,
      lookedAtLate: 3,
      notCheckable: {
        noPlatformCheckActing: 9,
        noPlatformCheck: 8,
        holdOnly: 3,
        alreadyTrue: 1,
        holdBroken: 0,
        notRecorded: 0,
        notSeen: 2,
        notLookedAt: 1,
      },
    },
    interventions: {
      goals: 58,
      goalsWithNone: 21,
      gate: { acts: 44, goals: 25 },
      steer: { acts: 19, goals: 12 },
      stop: { acts: 11, goals: 10 },
    },
    refutations: {
      achieved: 43,
      refuted: 5,
      byBasis: [
        { basis: 'verified_by_check', achieved: 20, refuted: 2 },
        { basis: 'requester', achieved: 15, refuted: 3 },
        { basis: 'reviewer_assessed', achieved: 8, refuted: 0 },
      ],
      byCause: [
        { cause: 'wrong_at_completion', refuted: 3 },
        { cause: 'surfaced_later', refuted: 2 },
        { cause: 'not_by_this_run', refuted: 0 },
      ],
    },
  }),
  scheduled: originStats({
    goals: { ended: 30, achieved: 6, notAchieved: 1, reported: 23, cancelled: 0, failed: 0 },
    platformChecked: { ...originStats().platformChecked, total: 7, achieved: 6, notAchieved: 1 },
    interventions: {
      goals: 30,
      goalsWithNone: 29,
      gate: { acts: 0, goals: 0 },
      steer: { acts: 1, goals: 1 },
      stop: { acts: 0, goals: 0 },
    },
    refutations: {
      ...originStats().refutations,
      achieved: 6,
      byBasis: [
        { basis: 'verified_by_check', achieved: 6, refuted: 0 },
        { basis: 'requester', achieved: 0, refuted: 0 },
        { basis: 'reviewer_assessed', achieved: 0, refuted: 0 },
      ],
    },
  }),
  checkShapes: [
    {
      kind: 'observe_predicate',
      intent: 'change',
      gatekeeperId: '6a0e0000-0000-4000-8000-0000000000a1',
      gateName: '主站监控',
      operation: 'http_status',
      linkType: null,
      goals: 14,
      before: {
        held: 2,
        notHeld: 8,
        undetermined: 1,
        noFact: 0,
        notSeen: 2,
        notLookedAt: 1,
        notRecorded: 0,
      },
      after: { passed: 10, notPassed: 3, notReached: 1 },
      overridden: 1,
      passedThenRefuted: 2,
    },
    {
      kind: 'observe_predicate',
      intent: 'hold',
      gatekeeperId: '6a0e0000-0000-4000-8000-0000000000b2',
      gateName: null,
      operation: 'disk_free_percent_of_every_mounted_volume',
      linkType: null,
      goals: 5,
      before: {
        held: 5,
        notHeld: 0,
        undetermined: 0,
        noFact: 0,
        notSeen: 0,
        notLookedAt: 0,
        notRecorded: 0,
      },
      after: { passed: 5, notPassed: 0, notReached: 0 },
      overridden: 0,
      passedThenRefuted: 0,
    },
    {
      kind: 'fact_predicate',
      intent: 'change',
      gatekeeperId: null,
      gateName: null,
      operation: null,
      linkType: null,
      goals: 2,
      before: {
        held: 0,
        notHeld: 0,
        undetermined: 0,
        noFact: 2,
        notSeen: 0,
        notLookedAt: 0,
        notRecorded: 0,
      },
      after: { passed: 1, notPassed: 1, notReached: 0 },
      overridden: 0,
      passedThenRefuted: 0,
    },
  ],
  actionApprovals: {
    approved: 31,
    rejected: 4,
    expired: 2,
    medianSeconds: 540,
    p90Seconds: 15_300,
  },
  checkpoints: { approved: 5, rejected: 1, expired: 0, medianSeconds: null, p90Seconds: null },
  skillPublishes: {
    published: 12,
    inconclusive: 3,
    noEvaluation: 4,
    notRecorded: 1,
    deprecated: 2,
  },
  delegation: {
    direct: 63,
    directActing: 9,
    goalSteps: 121,
    goalStepsActing: 48,
    withoutTurn: 7,
    turns: 52,
    turnsWithSeveral: 6,
  },
});
