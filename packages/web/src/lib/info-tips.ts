import type { Translate } from './i18n.js';

/**
 * lib/info-tips (design review §7, 「!」提示放置清单): every "!" (`kit/info-tip`) the console
 * places, in one table, so the copy is reviewed together and held to the review's rules by
 * `info-tips.test.ts`: at most 40 characters of Chinese, no link, and never the only place
 * something essential is said (that stays in the visible hint or description beside it).
 *
 * Round 4 (page 9, section 02) lists thirty places. The ones with no entry here have none on
 * purpose. Their page says the same thing in view: always-allow, credential review, the workspace
 * switch for auto-approval, a step's trial, pack authority widening, install roll-back, verifying
 * and attesting a Fact, the connection secret, who sees whose goals, the evaluation seal's pauses,
 * environment administrators. Or there is nothing to explain yet: the agent's own reason for a
 * request is not on the wire (C-043). The quotas' are in `lib/quotas.ts`.
 */
export interface InfoTipCopy {
  /** What the "!" is about — names the button ("关于「…」"). */
  readonly topic: { readonly zh: string; readonly en: string };
  readonly zh: string;
  readonly en: string;
}

export const INFO_TIPS = {
  approvalBlastRadius: {
    topic: { zh: '影响级别', en: 'Impact' },
    zh: '按可能波及的范围分级；高影响要写理由，也不能设为总是允许。',
    en: 'Graded by how far the action can reach; a high-impact one needs a reason and cannot be always allowed.',
  },
  approvalOnBehalfOf: {
    // #1671 review: the visible word is 「代表」, and a shared-credential gate does not run the action
    // as this person's own account (`enums.ts` credential modes) — so the tip says both ways.
    topic: { zh: '代表', en: 'On behalf of' },
    zh: '动作替这个人发起；门用共享凭证或这个人自己连上的账户执行，智能体拿不到系统的凭证。',
    en: 'The action is made for this person; the gate runs it with a shared credential or their own connected account, never one the agent holds.',
  },
  requesterSelfApprove: {
    topic: { zh: '请求人自批', en: 'Requester may approve' },
    zh: '默认：中、低影响能自批，高影响不能；针对所有系统的规则写了「不允许」时也不能。',
    en: 'By default a requester may approve their own request below high impact, unless the rule for every system says “Not allowed”.',
  },
  modelNarrowing: {
    topic: { zh: '模型', en: 'Model' },
    zh: '可选范围逐层收窄：平台开放 → 工作区允许 → 你的选择 → 这次对话。',
    en: 'Each layer narrows the last: what the platform offers, what the workspace allows, your choice, this chat.',
  },
  agentExclusions: {
    topic: { zh: '能力', en: 'Capabilities' },
    zh: '这里只能收窄：工作区没授权给你的系统，在这里也加不进来。',
    en: 'This only narrows: a system the workspace has not granted you cannot be added here.',
  },
  promptAddendum: {
    topic: { zh: '提示词附加', en: 'Prompt addendum' },
    zh: '附在你的智能体的提示词后面；写习惯与偏好，不要写密钥。',
    en: 'Appended to your agent’s prompt; write habits and preferences, never a secret.',
  },
  autoApproveLow: {
    topic: { zh: '自动批准', en: 'Auto-approve' },
    zh: '低影响动作不再逐个问你；工作区关掉这一项时，以工作区为准。',
    en: 'Low-impact actions stop asking you one by one; when the workspace turns this off, the workspace wins.',
  },
  goalBudget: {
    topic: { zh: '预算', en: 'Budget' },
    zh: 'Token、步骤尝试或用时任一项用完，目标就自动暂停。',
    en: 'When the tokens, step attempts or time run out, the goal pauses by itself.',
  },
  goalDeliverable: {
    topic: { zh: '交付物', en: 'Deliverable' },
    zh: '计划里写明的、目标最后交给你读的那份结果。有了它不等于目标达成，达成要看验收。',
    en: 'The result the plan says this goal hands you to read. Having it does not mean the goal is achieved; acceptance decides that.',
  },
  goalAcceptance: {
    topic: { zh: '验收', en: 'Acceptance' },
    zh: '每项验收检查都通过，目标才算达成；有的检查要发起人亲自确认。',
    en: 'A goal is achieved once every acceptance check passes; some checks need the requester to confirm.',
  },
  goalRevisions: {
    topic: { zh: '计划版本', en: 'Plan revisions' },
    zh: '每次修订生成新一版计划；接受之后才替换正在执行的那一版。',
    en: 'Each revision makes a new plan version; it replaces the running one only once accepted.',
  },
  serviceCredential: {
    topic: { zh: '服务凭证', en: 'Service credential' },
    zh: '给脚本和自动化用的账号，用 API key 登录；密钥只显示一次。',
    en: 'An account for scripts and automation that signs in with an API key; the key is shown once.',
  },
  auditAppendOnly: {
    topic: { zh: '审计', en: 'Audit' },
    zh: '审计只增不减：任何人都不能修改或删除审计记录。',
    en: 'The audit only grows: nobody can change or delete an audit record.',
  },
  gate: {
    topic: { zh: '门', en: 'Gate' },
    zh: '每个系统前面有一扇门：它替智能体连接这个系统并保管它的凭证，智能体拿不到。',
    en: 'Each system has a gate in front of it: the gate connects to it for agents and keeps the credential, which no agent holds.',
  },
  memberAccess: {
    topic: { zh: '实际能做什么', en: 'What they can do' },
    zh: '由角色、系统授权、智能体的排除项和审批规则四层合起来决定。',
    en: 'Decided by four layers together: the role, the granted systems, what the agent leaves out, and the approval rules.',
  },
  graphFreshness: {
    topic: { zh: '新鲜度', en: 'Freshness' },
    zh: '「新鲜」「陈旧」看距离上次采集或确认过了多久；越久没再看到，越可能过时。',
    en: '“Fresh” and “aging” say how long ago it was last collected or confirmed; the longer, the likelier it is out of date.',
  },
  triggerCreator: {
    topic: { zh: '以谁的身份运行', en: 'Whose identity it runs as' },
    zh: '每次按创建人当时的权限运行；创建人角色不够或被停用后，下次运行时自动暂停。',
    en: 'Each run has the rights its creator has at that moment; if the creator no longer has the role or is disabled, it pauses by itself at the next run.',
  },
  provExport: {
    topic: { zh: '导出溯源图', en: 'Export PROV-JSON' },
    zh: '按资源导出溯源图（PROV-JSON），用于外部审计归档。',
    en: 'Exports the provenance graph for this resource (PROV-JSON), for an outside audit archive.',
  },
} as const satisfies Record<string, InfoTipCopy>;

export type InfoTipKey = keyof typeof INFO_TIPS;

/** The "!" for `key` in the reader's language: its topic and its text. */
export function infoTip(key: InfoTipKey, t: Translate): { topic: string; text: string } {
  const entry: InfoTipCopy = INFO_TIPS[key];
  return { topic: t(entry.topic.zh, entry.topic.en), text: t(entry.zh, entry.en) };
}
