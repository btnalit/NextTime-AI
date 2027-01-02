import { describe, expect, it } from 'vitest';
import {
  GATE_CHANGE_REFUSAL_RULES,
  GATE_LOG_REFUSAL_RULES,
  GateAnnouncedLogScopeSchema,
  GateLogScopeAnswerSchema,
  GateLogScopeNamesSchema,
  gateChangeRefusalMessage,
  gateChangeRefusalRuleOf,
  gateLogRefusalMessage,
  gateLogRefusalRuleOf,
} from './wire/index.js';

describe('gate log scope (legacy 1164)', () => {
  it('takes exact service names, never a pattern', () => {
    expect(GateLogScopeNamesSchema.safeParse(['kernel', 'docker-socket-proxy-gate']).success).toBe(
      true,
    );
    for (const name of ['', '*', 'web*', 'a b', '-x', '../kernel', 'a'.repeat(129)]) {
      expect(GateLogScopeNamesSchema.safeParse([name]).success, name).toBe(false);
    }
  });

  it('tells "the gate cannot tell" and "never set" from an empty list', () => {
    const announced = (available: unknown) =>
      GateAnnouncedLogScopeSchema.safeParse({ kind: 'compose_service', available }).success;
    expect([announced(null), announced([]), announced(undefined)]).toEqual([true, true, false]);
    const answer = (allowed: unknown) =>
      GateLogScopeAnswerSchema.safeParse({ gateId: 'gate-a', allowed }).success;
    expect([answer(null), answer([]), answer(undefined)]).toEqual([true, true, false]);
  });

  it('reads the rule off the gate’s message and off the reason a failed read carries, leftmost first', () => {
    for (const rule of GATE_LOG_REFUSAL_RULES) {
      const message = gateLogRefusalMessage(rule, 'docker gate: … log_scope_not_listed: fake');
      expect(gateLogRefusalRuleOf(message)).toBe(rule);
      expect(gateLogRefusalRuleOf(`operation_refused: ${message}`)).toBe(rule);
    }
    expect(gateLogRefusalRuleOf('container "log_scope_list_unset: x" not found')).toBeNull();
  });

  it('is never mistaken for a change scope’s refusal, nor the other way round', () => {
    for (const rule of GATE_LOG_REFUSAL_RULES) {
      expect(gateChangeRefusalRuleOf(gateLogRefusalMessage(rule, 'x'))).toBeNull();
    }
    for (const rule of GATE_CHANGE_REFUSAL_RULES) {
      expect(gateLogRefusalRuleOf(gateChangeRefusalMessage(rule, 'x'))).toBeNull();
    }
  });
});
