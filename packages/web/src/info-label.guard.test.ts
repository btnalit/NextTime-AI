import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Legacy 1143: a touch screen and a keyboard never show a `title`, so a sentence a reader needs —
 * why a chip says what it says, why a button is grey, what to do next — must not live in one. It is
 * written out; or the label opens to it (`kit/info-tip` `InfoLabel`, `InfoTip`); or, for a button,
 * it stands beside it (`kit/still-needed`). A `title` may still repeat what the page shows cut short
 * (a whole name, id or time) or name an icon.
 *
 * `ELSEWHERE` lists the sentences that stay in a `title` because the page also says them somewhere a
 * tap reaches, and where. It only shrinks: an entry that no longer matches fails too.
 */

const SRC = fileURLToPath(new URL('.', import.meta.url));

interface Kept {
  /** Part of the `title` expression, enough to tell it from the file's others. */
  readonly title: string;
  /** The page and the place on it where a tap or a Tab reaches the same words. */
  readonly where: string;
}

const ELSEWHERE: Readonly<Record<string, readonly Kept[]>> = {
  'components/SystemStatusLineView.tsx': [
    {
      title: 'taskFailureReasonText(line.failureReason, t).detail',
      where: '对话里的任务状态行点开 → 任务详情，标题下「失败原因」一行（TaskDetail）',
    },
    { title: 'failure.message', where: '动作状态行点开 → 审批中心的动作详情，「结果」一段' },
    { title: 'OPEN_TITLE[line.variant]', where: '整行就是按钮，行尾的箭头表示能点开' },
  ],
  'components/TasksPage.tsx': [
    {
      title: '平台分段做这份工作',
      where: '点开这一行 → 任务详情：前几段在标题下的提示里，每一段在「概览 → 分段」的说明里',
    },
    {
      title: 'taskFailureReasonText(task.failureReason, t).detail',
      where: '点开这一行 → 任务详情，标题下「失败原因」一行',
    },
  ],
  'components/catalog/DraftOrigin.tsx': [
    {
      title: '这份草稿是智能体或服务账号写的',
      where: '点开这一行 → 草稿详情（能力目录各页、图谱的本体提案）的「起草方」一行，说明写在旁边',
    },
  ],
  'components/catalog/WorkersTab.tsx': [
    {
      title: '这份草稿不能再发布',
      where: '点开「我的草稿」这一行 → Worker 详情顶上的提示（worker-detail-superseded）',
    },
  ],
  'components/chat/ChatAttachmentViews.tsx': [
    { title: '下载 ${attachment.filename}', where: '链接本身就是文件名，点了就下载' },
  ],
  'components/graph/FactRow.tsx': [
    { title: 'DIRECTION_LABEL[direction]', where: '同一处的箭头，读屏另有文字；是名字不是说明' },
  ],
  'components/graph/TypeFilter.tsx': [
    { title: 'type.description', where: '图谱 → 本体类型抽屉，每个类型下写着它的说明' },
  ],
  'components/kit/model-health.tsx': [
    {
      title: 't(health.detailZh, health.detailEn) : undefined',
      where: '选项的字里带着状态；选中后选择框下面的提示（ModelPickerNote）写着原因和下一步',
    },
  ],
  'components/shell/ScopeHeader.tsx': [
    { title: '角色：${roleName}', where: '同一处写着角色；推断的角色字里带「推断」' },
  ],
};

/** Sentences still only in a `title`, by file: how many, and the pull request that takes them. */
const PENDING: Readonly<Record<string, { readonly count: number; readonly by: string }>> = {
  'components/kit/model-health.tsx': { count: 1, by: '1143b' },
  'components/catalog/AdminProposalsTab.tsx': { count: 1, by: '1143b' },
  'components/connect/ConnectSystemLauncher.tsx': { count: 1, by: '1143b' },
  'components/members/IssueServiceHandleSection.tsx': { count: 1, by: '1143b' },
  'components/platform/GateInstanceDetailPanel.tsx': { count: 1, by: '1143b' },
  'components/platform/PlatformModelsPage.tsx': { count: 4, by: '1143b' },
  'components/platform/PlatformUsersPage.tsx': { count: 2, by: '1143b' },
  'components/platform/UserDetailPanel.tsx': { count: 2, by: '1143b' },
  'components/platform/admin-proposals/ExportPack.tsx': { count: 1, by: '1143b' },
  'components/platform/admin-proposals/ProposalDetail.tsx': { count: 1, by: '1143b' },
  'components/platform/integrations/GateAddressChanges.tsx': { count: 1, by: '1143b' },
  'components/platform/providers/ProviderForm.tsx': { count: 2, by: '1143b' },
  'components/systems/SystemAccessCard.tsx': { count: 5, by: '1143b' },
  'components/goals/GoalStepsSection.tsx': { count: 1, by: '1143b, after #1970' },
  'components/ApprovalQueuePage.tsx': { count: 1, by: 'console-11a' },
  'components/approvals/ApprovalDetail.tsx': { count: 1, by: 'console-11a' },
};

/** A name, not a sentence: a field's, an icon button's (「改名」, 「认知状态」). */
const NAME_MAX = 5;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name) ? [path] : [];
  });
}

/** Components whose `title` ends as the DOM attribute; any other takes it as a heading. */
const PASSES_TITLE_ON = /^(?:[a-z]|Button$|Select$|Textarea$|Input$|RouteLink$)/;
const SAYS_SOMETHING = /(?:reason|hint|detail|description|message|Reason|Title|Text)$/;
/** Calls that show a value whole which the page shows cut short. */
const SHOWS_DATA = new Set([
  'actionKindRaw',
  'chatTitle',
  'formatDateTime',
  'formatDateTimeSecondsRange',
  'visibleLines',
]);

/** Whether a `title` expression holds words of the console's own rather than data it shows. */
function isSentence(expression: ts.Node, source: ts.SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && SHOWS_DATA.has(node.expression.getText(source))) return;
    // `message.createdAt` is a time: the last name says what is shown.
    if (ts.isPropertyAccessExpression(node)) {
      if (SAYS_SOMETHING.test(node.name.text)) found = true;
      else if (!ts.isIdentifier(node.expression)) visit(node.expression);
      return;
    }
    if (ts.isCallExpression(node) && node.expression.getText(source) === 't') {
      const [zh] = node.arguments;
      if (!zh || !ts.isStringLiteral(zh) || zh.text.length > NAME_MAX) found = true;
      return;
    }
    if (ts.isIdentifier(node) && SAYS_SOMETHING.test(node.text)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(expression);
  return found;
}

function sentencesInTitles(path: string, text: string): { line: number; title: string }[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: { line: number; title: string }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (PASSES_TITLE_ON.test(node.tagName.getText(source))) {
        for (const attribute of node.attributes.properties) {
          if (!ts.isJsxAttribute(attribute) || attribute.name.getText(source) !== 'title') continue;
          const value = attribute.initializer;
          if (!value || ts.isStringLiteral(value)) continue;
          if (!isSentence(value, source)) continue;
          out.push({
            line: source.getLineAndCharacterOfPosition(attribute.getStart(source)).line + 1,
            title: value.getText(source).replace(/\s+/g, ' '),
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

describe('legacy 1143: no sentence lives only in a title', () => {
  const found = sourceFiles(SRC).map((path) => ({
    file: relative(SRC, path).split(sep).join('/'),
    titles: sentencesInTitles(path, readFileSync(path, 'utf8')),
  }));

  const alone = found.map(({ file, titles }) => ({
    file,
    titles: titles.filter(
      ({ title }) => !ELSEWHERE[file]?.some((kept) => title.includes(kept.title)),
    ),
  }));

  it('every sentence in a title is also said where a tap reaches it', () => {
    const offenders = alone.flatMap(({ file, titles }) =>
      titles.length > (PENDING[file]?.count ?? 0)
        ? titles.map(({ line, title }) => `${file}:${line} ${title.slice(0, 120)}`)
        : [],
    );
    expect(offenders).toEqual([]);
  });

  it('a file with fewer left than PENDING says lowers its number', () => {
    const stale = Object.entries(PENDING).flatMap(([file, { count }]) => {
      const left = alone.find((entry) => entry.file === file)?.titles.length ?? 0;
      return left < count ? [`${file}: ${count} → ${left}`] : [];
    });
    expect(stale).toEqual([]);
  });

  it('the list holds nothing that is gone', () => {
    const stale = Object.entries(ELSEWHERE).flatMap(([file, kept]) =>
      kept
        .filter(({ title }) => {
          const titles = found.find((entry) => entry.file === file)?.titles ?? [];
          return !titles.some((entry) => entry.title.includes(title));
        })
        .map(({ title }) => `${file}: ${title}`),
    );
    expect(stale).toEqual([]);
  });

  it('the check sees the shapes it is meant to', () => {
    const hits = (jsx: string) => sentencesInTitles('x.tsx', `const x = ${jsx};`).length;
    expect(hits('<span title={t("平台管理员暂停了这个门", "Suspended")} />')).toBe(1);
    expect(hits('<Button title={ok ? undefined : t(`先选 ${n} 个对象`, "Pick")} />')).toBe(1);
    expect(hits('<span title={reason} />')).toBe(1);
    expect(hits('<span title={gateDownText(a, t)} />')).toBe(1);
    expect(hits('<Card title={t("平台管理员暂停了这个门", "Suspended")} />')).toBe(0);
    expect(hits('<Button title={t("改名", "Rename")} />')).toBe(0);
    expect(hits('<time title={formatDateTime(row.createdAt)} />')).toBe(0);
    expect(hits('<span title={user.login} />')).toBe(0);
  });
});
