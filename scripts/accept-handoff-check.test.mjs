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
