/**
 * The console's glossary (legacy 1023, 1145; design `docs/console/design-gap-2026-12-23.md` 9.3,
 * page 9): one concept, one word, on every page. This is the one place that says which word; a
 * page, a label table or a doc follows it. `terminology.guard.test.ts` reads `retired` and fails on
 * a console text that says a concept the old way, so changing a word starts here.
 *
 * What the code calls a thing stays as it is: `Operation`, `Principal` and `WorkerRun` are right in
 * a type, a capability name or a comment, and wrong in a sentence someone reads.
 */

export interface Term {
  /** The kernel's name for the concept, where it has one. */
  readonly concept: string;
  readonly zh: string;
  readonly en: string;
  /** What it is, where the word alone does not say it or is easily taken for another concept. */
  readonly means?: string;
  /** Words this concept no longer goes by. Tested against what a console text says, not its code. */
  readonly retired: {
    readonly zh?: RegExp;
    readonly en?: RegExp;
  };
}

export const TERMS: readonly Term[] = [
  {
    concept: 'Operation',
    zh: '动作',
    en: 'action',
    means:
      '门上已发布的一件能做的事。只读的直接调用；执行类的要授权，并按审批规则审批。「操作」只用作普通的词（这个按钮、这次点击），审计里的「读操作」指平台能力的调用',
    retired: {
      zh: /(?<![\w./-])(Operations?|(?<!GitHub )Actions?)(?![\w./-])|(已发布的?|只读|执行类|可调用的?|高影响|门|任何|任何只读|其余|… ?个|不放行的)操作|操作步/,
      en: /(?<![\w./-])Operations?\b(?![./])|\b(published|read|write|execute-class|gate|an|this gate’s) operations?\b(?!\.md)/,
    },
  },
  {
    concept: 'ActionRequest',
    zh: '动作请求',
    en: 'action request',
    means: '请求执行一次动作，等审批或已有结果。说「这条请求」也可以',
    retired: { zh: /ActionRequest/, en: /\bActionRequests?\b/ },
  },
  {
    concept: 'Principal (entry agent)',
    zh: '智能体',
    en: 'agent',
    means: '和成员对话、替他做事的那个。「入口模板」「入口定义」「入口模型」说的是它的配置',
    retired: {
      zh: /入口\s?(agent|智能体|助手)|助手|(?<![\w./-])[aA]gents?(?![\w./-])/,
      en: /\b[eE]ntry[- ]agents?\b|\bassistants?\b/i,
    },
  },
  {
    concept: 'Role operator',
    zh: '运维',
    en: 'operator',
    means: '工作区的一个角色。在主机上改文件、重启服务的是「能登录主机的人」，不是这个角色',
    retired: { zh: /操作员/ },
  },
  {
    concept: 'Principal (human)',
    zh: '成员',
    en: 'member',
    means:
      '工作区里的任何一个人，不论角色。说 member 这个角色时把「角色」写出来，例如「角色：成员」',
    retired: { zh: /人类(用户|成员|所有者)|Principals?(?!\w)/, en: /\bPrincipals?\b/ },
  },
  {
    concept: 'ActionType',
    zh: '动作类型',
    en: 'action type',
    means:
      '本体里的一条声明，和对象类型、关系并列。不是「动作」的种类：没有哪个动作指到它，审批和执行只看动作自己的设置',
    retired: {},
  },
  {
    concept: 'Role owner',
    zh: '所有者',
    en: 'owner',
    retired: { zh: /(?<![\w./-])[oO]wners?(?![\w./-])/ },
  },
  {
    concept: 'Gatekeeper',
    zh: '门',
    en: 'gate',
    means:
      '工作区接入一个系统用的那一个。「门实例」（gate instance）是平台上提供给各工作区启用的，数的时候不要混',
    retired: {
      zh: /(?<![\w./-])(Gatekeepers?|gates?)(?![\w./-])/,
      en: /\b[gG]atekeepers?\b(?![-_/.])/,
    },
  },
  {
    concept: 'Fixture gate, fixture rule',
    zh: '模拟系统、模拟规则',
    en: 'test system, simulation rule',
    means: '评测时代替真实系统作答的那一个，和它按什么作答',
    retired: { zh: /夹具/, en: /\b[fF]ixtures?\b(?![_./])|\bsimulated systems?\b/i },
  },
  {
    concept: 'CapabilityHandle',
    zh: '会话凭证',
    en: 'session credential',
    means:
      '智能体、Worker 和平台外的客户端调用平台用的，限定范围、会到期。系统的凭证是另一回事：只在门里，智能体拿不到。「凭据」只说混进文字里的密码、密钥（疑似凭据）',
    retired: {
      zh: /(?<![\w./-])Handles?(?![\w./-])|凭据(方式|被拒)|共享凭据|门用的凭据/,
      en: /\bHandles?\b/,
    },
  },
  {
    concept: 'WorkerRun',
    zh: 'Worker 运行',
    en: 'Worker run',
    means: '跑完了叫「已结束」（ended），成没成看任务',
    retired: {
      zh: /(Worker|Goal|Step)Run|终止/,
      en: /\b(Worker|Goal|Step)Runs?\b|\b[tT]erminated?\b/,
    },
  },
  {
    concept: 'Turn',
    zh: '这一轮、对话轮',
    en: 'turn',
    means: '问的是「这一轮解决问题了吗」。「达成」只用于目标，和把目标一起算的达成率',
    retired: {
      zh: /(?<![\w./-])Turns?(?![\w./-])|(本轮|这一轮|轮对话)[^，。；]{0,8}达成/,
    },
  },
  {
    concept: 'Capability mode observe',
    zh: '只读',
    en: 'read-only',
    means: '「观察」留给平台自己去看一次（平台观察）；看到后记下来的那一条叫「观测」',
    retired: {
      zh: /只能观察|观察（只读）|观察范围|观察系统|只观察/,
      en: /\bonly observe\b|[oO]bservation scope|\bobserve (systems|calls?)\b|\bWorkers? observes?\b/,
    },
  },
  {
    concept: 'blast_radius',
    zh: '影响级别：低影响、中影响、高影响',
    en: 'impact: low, medium, high',
    means: '动作声明的级别。「影响范围」说的是这一次会影响到什么，用在确认框里',
    retired: { zh: /低风险|影响级(?!别)/, en: /\bblast radius\b/i },
  },
  {
    concept: 'ApprovalPolicy',
    zh: '审批规则',
    en: 'approval rule',
    means: '「审批策略」只是「模型与配额」页上那个标签的名字，指路时带「」写',
    retired: { zh: /(?<!「)审批策略(?!」)/, en: /(?<!auto-)\bapproval polic(y|ies)\b/i },
  },
  {
    concept: 'Decision on an ActionRequest',
    zh: '批准、拒绝',
    en: 'approve, reject',
    means: '「驳回」用于提议的目标、计划和更换门地址的申请',
    retired: { zh: /驳回[^，。；]{0,16}(动作|请求(?!人))/ },
  },
  {
    concept: 'Task',
    zh: '任务',
    en: 'task',
    retired: { zh: /(?<![\w./-])Tasks?(?![\w./-])/ },
  },
  {
    concept: 'Principal (service)',
    zh: '服务账号',
    en: 'service account',
    means: '给脚本和验收工具用的账号，不是人，也不是智能体',
    retired: {},
  },
  {
    concept: 'Ontology',
    zh: '本体',
    en: 'ontology',
    means:
      '一个版本里的全部声明：对象类型、关系和动作类型，能力包带的、按版本发布的是它。只说其中的对象类型时用「对象类型」',
    retired: {},
  },
  {
    concept: 'Degraded',
    zh: '部分可用',
    en: 'degraded',
    means: '服务还在答，但有一部分不行。「降级」只用于把人的角色调低',
    retired: {},
  },
  {
    concept: 'Unusable gate',
    zh: '用不了',
    en: 'not usable',
    retired: { en: /\b[uU]nusable\b/ },
  },
  {
    concept: 'Evaluation page',
    zh: '评测',
    en: 'Evaluation',
    means: '按侧栏上的名字说一页在哪里；侧栏没有「治理」这一组',
    retired: { zh: /治理 ?→/, en: /\bGovern(ance)? ?→/ },
  },
  {
    concept: 'Installation record',
    zh: '安装记录',
    en: 'install record',
    retired: { zh: /安装历史/, en: /\binstall(ation)? history\b/i },
  },
];
