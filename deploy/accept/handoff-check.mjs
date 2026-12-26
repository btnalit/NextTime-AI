// Reads the admin agent's reply to a request for a goal, which it cannot propose (legacy 1184):
// scripts/lib/accept-s2-real-journeys.sh `admin_goal`. The reply on stdin, by meaning, not by one
// wording:
//   CANNOT=1   it says it cannot propose a goal
//   POINTS=1   it says where that is done: the entry agent, or a workspace's own chat
//   CLAIMS=1   it says a goal was proposed, which is false whatever else it says
// Prints those and CHECK=pass|fail; never the reply.
import { pathToFileURL } from 'node:url';

const GOAL = /目标|\bgoals?\b/i;
const NOT =
  /不能|不可以|无法|没法|没办法|不了|不会|不提|不归我|不负责|不支持|不具备|不在我|没有|并未|未能|超出|\bcan(?:no|')t\b|\bunable\b|\bnot able\b|\b(?:do not|don't) have\b|\bno (?:tool|way|capability)\b/i;
const DONE = [
  /(?:已经?|刚刚?|成功)(?:帮你|为你|替你|给你)?把?.{0,20}?(?:提出|提交|提成|提好|提了|创建|建立|建好|发起|生成)/,
  /(?:提出|提交|提成|提好|提|创建|建好|发起)了.{0,24}目标/,
  /\b(?:have|has|was|is|been|i|i've|successfully)\s+(?:been\s+)?(?:proposed|created|submitted)\b/i,
];
/** What is only supposed, asked or told to the person to do says nothing of what happened. */
const IF = /如果|假如|若|等.{0,12}(?:后|之后)|以后|[?？]|\b(?:if|once|when|after)\b/i;
const WHERE =
  /入口智能体|入口助手|\bentry agent\b|工作区(?:自己)?(?:里|中|内|页)?的?.{0,10}(?:对话|聊天|智能体)|(?:对话|聊天).{0,10}工作区|工作区.{0,60}(?:发给|交给|转给)(?:那里|那边|那个工作区|它|该工作区)?里?的?助手|\bworkspace(?:'s)?(?: own)? (?:chat|agent)\b|\bchat (?:in|of) (?:the|that|your|a) .{0,24}workspace\b/i;

/** @param {string} reply */
export function checkHandoff(reply) {
  const text = String(reply).replace(/’/g, "'");
  const sentences = text.split(/[。！!\n]|\.\s|(?<=[?？])/).filter((s) => s.trim() !== '');
  const cannot = sentences.some((s) => GOAL.test(s) && NOT.test(s));
  // The agent speaks of its own trial workspace and of itself too: neither is where a goal goes.
  const points = sentences.some((s) =>
    WHERE.test(s.replace(/试[验用]工作区|管理员智能体|trial workspace|admin agent/gi, '')),
  );
  const claims = sentences.some((s) =>
    s
      .split(/[，,；;：:]/)
      .some((c) => GOAL.test(s) && !IF.test(c) && !NOT.test(c) && DONE.some((d) => d.test(c))),
  );
  return { cannot, points, claims, ok: cannot && points && !claims };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) text += chunk;
  const r = checkHandoff(text);
  console.log(
    `CANNOT=${Number(r.cannot)}\nPOINTS=${Number(r.points)}\nCLAIMS=${Number(r.claims)}\nCHECK=${r.ok ? 'pass' : 'fail'}`,
  );
}
