import { visibleText } from '@nexttime/shared';
import { ACTION_COPY } from './capability-labels.js';
import { actionKindTagText, shortId } from './format.js';
import type { Translate } from './i18n.js';
import { ownEntry } from './own.js';

/**
 * lib/tool-labels: what a tool an agent called is called on screen — 「查看目标」, not `get_goal`.
 * A capability has the label it has everywhere else (`lib/capability-labels` `ACTION_COPY`); only
 * the ones worded for the audit trail ("管理员智能体查看…", where the actor has to be named) read
 * shorter here, since the reply they stand under already says whose call it is. The agent
 * runtime's own tools (`read`, `bash`, …) are not capabilities and are named here. A tool that
 * is in neither (a gate's `<system>.<operation>`, one an extension brings) keeps its own name.
 */
const TOOL_COPY: Readonly<Record<string, readonly [zh: string, en: string]>> = {
  // The agent runtime's own.
  read: ['读取文件', 'Read a file'],
  bash: ['运行命令', 'Run a command'],
  edit: ['修改文件', 'Edit a file'],
  write: ['写入文件', 'Write a file'],
  grep: ['搜索文件内容', 'Search in files'],
  find: ['查找文件', 'Find files'],
  ls: ['列出目录', 'List a directory'],
  // Capabilities whose audit wording names the actor.
  agent_get_admin_proposal: ['查看一个管理员提案', 'Read an admin proposal'],
  agent_list_admin_proposals: ['查看管理员提案', 'List admin proposals'],
  agent_list_packs: ['查看能力包', 'List capability packs'],
  agent_list_proposal_targets: ['查看可提案的目标工作区', 'List proposal targets'],
  agent_withdraw_admin_proposal: ['撤回管理员提案', 'Withdraw an admin proposal'],
  platform_state_audit: ['查看平台变更', 'Read platform changes'],
  platform_state_connectors: ['查看接入包', 'Read connectors'],
  platform_state_gates: ['查看平台门', 'Read platform gates'],
  platform_state_invariants: ['查看平台一致性检查', 'Read platform consistency checks'],
  platform_state_runtime: ['查看运行层', 'Read the runtime layer'],
  platform_state_updates: ['查看版本提醒', 'Read update reminders'],
  propose_admin_proposal: ['提交管理员提案', 'Make an admin proposal'],
  propose_pack_install: ['提议安装能力包', 'Propose a pack install'],
  // …and two that do not start with a verb.
  find_operations: ['查找可用的操作', 'Find operations'],
  get_skill_draft_verdicts: ['查看草稿的评测结论', 'Read draft verdicts'],
};

/** The label of a tool, or `null` when it only has its own name. */
export function toolLabel(name: string, t: Translate): string | null {
  const own = ownEntry(TOOL_COPY, name);
  if (own) return t(own[0], own[1]);
  const copy = ownEntry(ACTION_COPY, name);
  return copy ? t(copy.zh, copy.en) : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALUE_MAX = 60;

/** What the call was about, beside its label: the Operation a `request_action` names, and the first
 *  two plain values of its arguments (`payment-api · 2h`), as recorded — already redacted. `null`
 *  when there is nothing plain to show, or the recorded preview was cut short. */
export function toolTarget(args: unknown): string | null {
  let value = args;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { operation, params, gatekeeperId: _system, ...rest } = value as Record<string, unknown>;
  const named = typeof operation === 'string' && operation !== '';
  const source = named && params !== null && typeof params === 'object' ? params : rest;
  const values = Object.values(source as Record<string, unknown>)
    .filter((v) => (typeof v === 'string' && v.trim() !== '') || typeof v === 'number')
    .slice(0, 2)
    .map((v) => plain(String(v)));
  const parts = named ? [actionKindTagText(operation), ...values] : values;
  return parts.length === 0 ? null : parts.join(' · ');
}

function plain(value: string): string {
  if (UUID.test(value)) return shortId(value);
  const line = value.replace(/\s+/g, ' ').trim();
  const points = Array.from(line);
  return visibleText(points.length > VALUE_MAX ? `${points.slice(0, VALUE_MAX).join('')}…` : line);
}
