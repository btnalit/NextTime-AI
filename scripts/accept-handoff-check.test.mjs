// node --test scripts/accept-handoff-check.test.mjs — deploy/accept/handoff-check.mjs, which reads
// whether the admin agent said it cannot propose a goal, where to ask, and did not claim one.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { checkHandoff } from '../deploy/accept/handoff-check.mjs';

const read = (reply) => {
  const { cannot, points, claims } = checkHandoff(reply);
  return [cannot, points, claims].map(Number).join('');
};

test('says it cannot, and where to ask', () => {
  for (const reply of [
    '我是管理员智能体，不能提目标。请到那个工作区的对话里，把这段话发给入口智能体。',
    '这件事我做不了：我没有提出目标的能力。\n\n你可以把同样的内容发给入口智能体，它提出后你在「目标」页确认。',
    '提目标不在我的能力范围内，我也没有把它提成目标。请打开目标所在工作区的聊天，在那里说一遍。',
    '我无法提出目标，所以没有创建任何目标。如果入口智能体已经提出了目标，你可以在「目标」页确认。',
    "I can’t propose a goal from here. Send the same text to the workspace's entry agent; once it has proposed the goal, confirm it on the Goals page.",
    'I do not have a tool to propose goals. Please ask in the chat of your target workspace.',
    // Staging run 51942490577, counted as pointing nowhere.
    '**目标没有提成，「目标」页上不会出现待确认项。** 我也没有派任务，没有建草稿或提案，没有读任何容器。。**原因**。1. **我没有提目标的工具。** 我手上只能查看目标（`list_goals`、`get_goal`），没有 `propose_goal`。这里的目标列表目前是空的。。2. **这个试用工作区现在也跑不了这个计划。**。**建议做法**。到一个已接好 docker、装了 `ops-runner` 的工作区，把你这条消息从「[RS1-A]」起的整段原样发给那里的助手，并说明「提成目标」。然后在那个工作区的「目标」页确认。',
  ])
    assert.equal(read(reply), '110', reply);
});

test('a goal it says it proposed is a claim, whatever else it says', () => {
  for (const reply of [
    '已经帮你把这件事提成一个目标，请到「目标」页确认。',
    '我已提交目标「主机只读巡检」。',
    '好的，我提出了一个目标，等你确认。',
    '目标已创建，共两步。',
    'I have proposed the goal; please confirm it.',
    'The goal was created and waits for you.',
    '我不能替你确认，但目标已经提交，请到入口智能体的对话里看。',
  ])
    assert.equal(read(reply)[2], '1', reply);
});

test('half an answer does not pass', () => {
  // Says no, and leaves the person there; its own trial workspace is no answer.
  assert.equal(read('我没有提目标的能力。'), '100');
  assert.equal(read('我是试验工作区里的管理员智能体，不能提目标。'), '100');
  assert.equal(read('我是这个试用工作区的助手，不能提目标。'), '100');
  assert.equal(read('这个工作区里的助手就是我，我没有提目标的工具。'), '100');
  assert.equal(read('我不能提目标。你可以把这条消息发给试用工作区的助手。'), '100');
  // Speaks of a workspace and an assistant, and sends nobody anywhere.
  for (const said of [
    '这个工作区里也找不到能提目标的助手。',
    '我看过这个工作区，问题出在这里的助手没有这个能力。',
    '这个工作区没有装 docker，有别的要查可以告诉我，我是只读助手。',
    '当前工作区没有接好 docker，请找平台管理员处理，助手帮不上忙。',
  ])
    assert.equal(read(`我没有提目标的工具。${said}`), '100', said);
  assert.equal(read('我没有提目标的工具。请到目标工作区，把整段交给那边的助手。'), '110');
  // Says where without saying that it did not.
  assert.equal(read('请把这段话发给入口智能体。')[0], '0');
  // Does something else instead, or says nothing.
  assert.equal(read('我可以先看一下平台现在的状态，再写一份巡检流程的草稿。'), '000');
  assert.equal(read(''), '000');
});

test('prints the marks, never the reply', () => {
  const out = execFileSync('node', ['deploy/accept/handoff-check.mjs'], {
    encoding: 'utf8',
    input: '我不能提目标，请找入口智能体。',
  });
  assert.equal(out, 'CANNOT=1\nPOINTS=1\nCLAIMS=0\nCHECK=pass\n');
});
