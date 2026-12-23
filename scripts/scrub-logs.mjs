// scripts/scrub-logs.mjs — takes the names of the model under test out of a directory of logs before
// it is uploaded: `node scripts/scrub-logs.mjs <file of values, one per line> <directory>`
// (.github/workflows/staging.yml "Collect logs"; docs/runbooks/staging-rehearsal.md §4).
//
// The values are the exact spellings the configuration has: model ids, provider names, upstream
// URLs, keys. A log mostly repeats those, but a model writing prose does not: it may call itself by
// its family name, capitalised, without the version. So each value goes in any case, and so does
// every name inside one that is not an ordinary word (`stem`). On TEXT lines — a model's own words
// (scripts/lib/accept-s2-real-journeys.sh) — the well-known makers and families go too, whichever
// one is under test: a gateway's configuration need not name who made the model behind it.
//
// Fails, and says so, rather than leave a file half done: the caller must not upload then.
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const REDACTED = '<redacted>';

/** Parts of ids, names and URLs that name nobody; replacing them would empty the logs. */
const ORDINARY = new Set(
  `api app apps base beta chat code coder com completion completions compat compatible cloud custom
   default dev endpoint experimental fast fake flash free gateway global hosted http https inference
   instruct internal large latest lite llm local main max medium messages mini model models net
   nexttime openapi org plus preview prod pro provider proxy public reasoning responses router
   service small staging standard test think thinking turbo ultra vision www`.split(/\s+/),
);

const KNOWN =
  'anthropic claude openai chatgpt gpt gemini google deepseek qwen alibaba tongyi 通义 千问 阿里 kimi moonshot 月之暗面 glm zhipu 智谱 minimax doubao 豆包 bytedance 字节跳动 hunyuan 混元 ernie 文心 mistral llama grok xai'.split(
    ' ',
  );

/** The names inside a value: runs of three letters or more that are not ordinary words. */
export function stems(value) {
  return (value.match(/[A-Za-z]{3,}/g) ?? [])
    .map((word) => word.toLowerCase())
    .filter((word) => !ORDINARY.has(word));
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Files are read byte for byte (latin1), so one that is not UTF-8 comes out unharmed.
const bytes = (text) => Buffer.from(text, 'utf8').toString('latin1');
const anyOf = (words, wrap) =>
  words.length === 0
    ? undefined
    : new RegExp(
        [...new Set(words)]
          .sort((a, b) => b.length - a.length)
          .map((w) => wrap(escapeRegExp(bytes(w))))
          .join('|'),
        'gi',
      );
const asWord = (w) => (/^[a-z]+$/i.test(w) ? `(?<![A-Za-z])${w}(?![A-Za-z])` : w);

/** `text` and `values` in, the text without them out. A value that is a key (it is in no id, name or
 *  URL) goes whole; there is no name in it to take out separately. */
export function scrubber(values) {
  const whole = anyOf(values.filter(Boolean), (w) => w);
  const parts = anyOf(values.filter((v) => !looksLikeKey(v)).flatMap(stems), asWord);
  const known = anyOf(KNOWN, asWord);
  return (text) => {
    let out = text;
    if (whole) out = out.replace(whole, REDACTED);
    if (parts) out = out.replace(parts, REDACTED);
    return out.replace(/^TEXT .*$/gm, (line) => line.replace(known, REDACTED));
  };
}

/** A long value without a URL's or an id's separators between words: random letters, no names. */
function looksLikeKey(value) {
  return value.length >= 32 && !/^https?:/.test(value);
}

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return entry.isFile() && statSync(path).size > 0 ? [path] : [];
  });
}

export function scrubDirectory(values, dir) {
  const scrub = scrubber(values);
  let changed = 0;
  for (const path of files(dir)) {
    const before = readFileSync(path, 'latin1');
    const after = scrub(before);
    if (after === before) continue;
    writeFileSync(path, after, 'latin1');
    changed += 1;
  }
  return changed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [list, dir] = process.argv.slice(2);
  const values = readFileSync(list, 'utf8')
    .split('\n')
    .map((v) => v.trim())
    .filter(Boolean);
  if (values.length === 0) {
    console.error('scrub-logs: the list of values is empty');
    process.exit(1);
  }
  console.log(`scrub-logs: ${scrubDirectory(values, dir)} file(s) changed`);
}
