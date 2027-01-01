import { type Rng, between, int, pick } from '../rng.js';
import { type Generator, type Row, distinctRows } from '../row.js';

/**
 * The real-format corpus, first batch (design doc §4.4 item 2, §7 stage 1a): a few name–value pairs,
 * written the way `.env`, YAML, INI, JSON, JSON inside a string, shell assignments and `--flag`s,
 * and PHP / Ruby `=>` write them. Each secret value's place is recorded as it is written (`spans`),
 * so what counts as shown is exactly the value's characters — quotes and escapes around it are not.
 *
 * Names are ones the value rules already know (`SECRET_NAMES`; `harness.test.ts` holds them to
 * `namesASecretValue`): these measure how a format is read, not which names are known. Which names
 * are known is design doc stage 2: `formats/field-names` writes the same formats with names only
 * the field rule reads (`FIELD_RULE_NAMES`), and `formats/key-spellings` writes JSON keys that hold
 * more than a name the way encoders spell them — escapes and all (`KEY_SPELLINGS`; legacies 938 and
 * 943). Values are random; hosts are `example.invalid`.
 */

/** A secret's name, in the spelling a format uses it in. */
export const SECRET_NAMES = [
  'password',
  'db_password',
  'api_key',
  'token',
  'secret',
  'client_secret',
  'access_token',
  'auth_token',
  'secret_key',
  'private_token',
  'github_token',
  'redis_password',
];
/** Names the field rule reads and the value rules, as written, do not (design doc §7 stage 2, I-R4):
 *  a secret word with more after it, or one the value rules have no word for. As common in
 *  configuration as the ones above (Rails' `secret_key_base`, a form's `password_confirmation`,
 *  an SSH or GPG key's `passphrase`). `harness.test.ts` holds them to that. */
export const FIELD_RULE_NAMES = [
  'passphrase',
  'key_passphrase',
  'password_confirmation',
  'password2',
  'db_password_old',
  'secret_key_base',
  'api_key_live',
  'token_value',
];
const PLAIN_PAIRS: [string, (r: Rng) => string][] = [
  ['host', (r) => pick(r, ['db.example.invalid', 'cache.example.invalid', 'localhost'])],
  ['port', (r) => String(pick(r, [5432, 6379, 8080, 443]))],
  ['user', (r) => pick(r, ['app', 'admin', 'deploy', 'readonly'])],
  ['database', (r) => pick(r, ['orders', 'app_prod', 'analytics'])],
  ['region', (r) => pick(r, ['eu-west-1', 'us-east-2', 'ap-south-1'])],
  ['log_level', (r) => pick(r, ['info', 'debug', 'warn'])],
  ['timeout', (r) => `${between(r, 1, 60)}s`],
];

const ALNUM = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const word = (r: Rng, from: number, to: number, extra = '') => {
  const chars = ALNUM + extra;
  let s = pick(r, [...ALNUM]);
  for (let i = between(r, from, to) - 1; i > 0; i -= 1) s += chars[int(r, chars.length)];
  return s;
};

/** What a value may hold, as one spelling of a format allows it. */
type Allows = 'word' | 'symbols' | 'spaces' | 'anything';
function secretValue(r: Rng, allows: Allows): string {
  switch (allows) {
    case 'word':
      return word(r, 12, 32);
    case 'symbols':
      return word(r, 12, 32, '-_.+/=!@%^*~');
    case 'spaces': {
      const n = between(r, 2, 4);
      return Array.from({ length: n }, () => word(r, 4, 10)).join(' ');
    }
    case 'anything':
      // Quotes and backslashes too: a JSON string escapes them.
      return word(r, 8, 20, '-_.+/=!@%^*~ "\\\'#:,;{}');
  }
}

/** Text being written, with the places of the secrets written into it. */
class Doc {
  t = '';
  readonly spans: [number, number][] = [];
  add(s: string): this {
    this.t += s;
    return this;
  }
  secret(value: string): this {
    const at = this.t.length;
    this.t += value;
    this.spans.push([at, this.t.length]);
    return this;
  }
  row(): Row {
    return { t: this.t, spans: this.spans };
  }
}

interface Pair {
  readonly name: string;
  readonly secret: boolean;
  /** The value for a spelling that allows `allows`. */
  value(allows: Allows): string;
}

/** 1–4 pairs, at least one a secret named from `names`, each name once (a JSON object keeps the
 *  last of two). */
function pairs(r: Rng, names: readonly string[]): Pair[] {
  const out: Pair[] = [];
  const used = new Set<string>();
  const fresh = <T>(items: readonly T[], nameOf: (item: T) => string): T => {
    for (;;) {
      const item = pick(r, items);
      if (!used.has(nameOf(item))) {
        used.add(nameOf(item));
        return item;
      }
    }
  };
  for (let i = int(r, 3); i > 0; i -= 1) {
    const [name, make] = fresh(PLAIN_PAIRS, ([n]) => n);
    const v = make(r);
    out.push({ name, secret: false, value: () => v });
  }
  for (let i = 1 + int(r, 2); i > 0; i -= 1) {
    const name = fresh(names, (n) => n);
    out.splice(int(r, out.length + 1), 0, {
      name,
      secret: true,
      value: (allows) => secretValue(r, allows),
    });
  }
  return out;
}

const upper = (name: string) => name.toUpperCase();
const kebab = (name: string) => name.replace(/_/g, '-');
const camel = (name: string) => name.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());

function write(doc: Doc, pair: Pair, value: string): void {
  if (pair.secret) doc.secret(value);
  else doc.add(value);
}

// ---- .env ---------------------------------------------------------------------------------------

function env(r: Rng, names: readonly string[] = SECRET_NAMES): Row {
  const doc = new Doc();
  if (r() < 0.3) doc.add(pick(r, ['# app settings\n', '# generated\n']));
  pairs(r, names).forEach((pair, i) => {
    if (i > 0) doc.add('\n');
    doc.add(`${r() < 0.2 ? 'export ' : ''}${upper(pair.name)}=`);
    const form = int(r, 3);
    // Unquoted, a value runs to the end of its line, spaces and all (docker's env file, dotenv).
    if (form === 0) write(doc, pair, pair.value(pick(r, ['symbols', 'spaces'] as const)));
    else {
      const q = form === 1 ? '"' : "'";
      doc.add(q);
      write(doc, pair, pair.value(pick(r, ['symbols', 'spaces'] as const)));
      doc.add(q);
    }
    if (r() < 0.15) doc.add(pick(r, [' # rotate monthly', ' # do not commit']));
  });
  return doc.row();
}

// ---- YAML ---------------------------------------------------------------------------------------

function yaml(r: Rng, names: readonly string[] = SECRET_NAMES): Row {
  const doc = new Doc();
  const nested = r() < 0.5;
  const indent = nested ? '  ' : '';
  if (nested) doc.add(`${pick(r, ['database', 'service', 'auth', 'production'])}:\n`);
  pairs(r, names).forEach((pair, i) => {
    if (i > 0) doc.add('\n');
    doc.add(`${indent}${r() < 0.3 ? camel(pair.name) : pair.name}: `);
    const form = int(r, 3);
    if (form === 0) write(doc, pair, pair.value(pick(r, ['word', 'spaces'] as const)));
    else {
      const q = form === 1 ? '"' : "'";
      doc.add(q);
      write(doc, pair, pair.value(pick(r, ['symbols', 'spaces'] as const)));
      doc.add(q);
    }
    if (r() < 0.1) doc.add(' # from vault');
  });
  return doc.row();
}

// ---- INI ----------------------------------------------------------------------------------------

function ini(r: Rng, names: readonly string[] = SECRET_NAMES): Row {
  const doc = new Doc();
  if (r() < 0.7) doc.add(`[${pick(r, ['database', 'client', 'credentials', 'default'])}]\n`);
  pairs(r, names).forEach((pair, i) => {
    if (i > 0) doc.add('\n');
    doc.add(`${pair.name}${pick(r, [' = ', '=', ' =', '= '])}`);
    if (r() < 0.2) {
      doc.add('"');
      write(doc, pair, pair.value(pick(r, ['symbols', 'spaces'] as const)));
      doc.add('"');
    } else write(doc, pair, pair.value(pick(r, ['symbols', 'spaces'] as const)));
  });
  return doc.row();
}

// ---- JSON, and JSON inside a string --------------------------------------------------------------

/** `value` as a JSON string's characters (no quotes), the way `JSON.stringify` escapes them. */
const jsonChars = (value: string) => JSON.stringify(value).slice(1, -1);

function jsonDoc(r: Rng, pretty: boolean, names: readonly string[]): Doc {
  const doc = new Doc();
  const ps = pairs(r, names);
  const wrap = r() < 0.3 ? pick(r, ['config', 'credentials', 'auth']) : undefined;
  const nl = (depth: number) => (pretty ? `\n${'  '.repeat(depth)}` : '');
  const depth = wrap ? 2 : 1;
  doc.add('{');
  if (wrap) doc.add(`${nl(1)}${JSON.stringify(wrap)}:${pretty ? ' ' : ''}{`);
  ps.forEach((pair, i) => {
    if (i > 0) doc.add(',');
    doc.add(
      `${nl(depth)}${JSON.stringify(r() < 0.3 ? camel(pair.name) : pair.name)}:${pretty ? ' ' : ''}"`,
    );
    const value = pair.value(pick(r, ['symbols', 'spaces', 'anything'] as const));
    if (pair.secret) doc.secret(jsonChars(value));
    else doc.add(jsonChars(value));
    doc.add('"');
  });
  if (wrap) doc.add(`${nl(1)}}`);
  doc.add(`${nl(0)}}`);
  return doc;
}

const json = (r: Rng, names: readonly string[] = SECRET_NAMES): Row =>
  jsonDoc(r, r() < 0.5, names).row();

/** `inner` written as a JSON string's characters, each span moved to where its characters went. */
function inString(inner: Doc): { chars: string; spans: [number, number][] } {
  const at: number[] = [];
  let chars = '';
  for (const c of inner.t) {
    at.push(chars.length);
    chars += jsonChars(c);
  }
  at.push(chars.length);
  // `for…of` walks code points; spans are in UTF-16 units. The corpus is ASCII.
  return { chars, spans: inner.spans.map(([s, e]) => [at[s] as number, at[e] as number]) };
}

function jsonInString(r: Rng, names: readonly string[] = SECRET_NAMES): Row {
  const inner = jsonDoc(r, false, names);
  const { chars, spans } = inString(inner);
  const [before, after] = pick(r, [
    ['{"body":"', '"}'],
    ['{"cmd": "curl -d \'', '\' https://api.example.invalid/login"}'],
    ['request payload="', '" status=200'],
    ['{"level":"debug","msg":"sending","payload":"', '"}'],
  ] as const);
  return {
    t: before + chars + after,
    spans: spans.map(([s, e]) => [s + before.length, e + before.length] as [number, number]),
  };
}

// ---- shell: assignments and --flags ---------------------------------------------------------------

function shell(r: Rng, names: readonly string[] = SECRET_NAMES): Row {
  const doc = new Doc();
  const cmd = pick(r, [
    'deploy --env prod',
    'psql -h db.example.invalid',
    './run.sh',
    'docker login registry.example.invalid',
    'node server.js',
    'curl https://api.example.invalid/v1',
  ]);
  const ps = pairs(r, names);
  const style = int(r, 3);
  if (style === 0) {
    // NAME=value NAME2=value2 cmd
    for (const pair of ps) {
      doc.add(`${upper(pair.name)}=`);
      if (r() < 0.4) {
        const q = pick(r, ['"', "'"]);
        doc.add(q);
        write(doc, pair, pair.value(pick(r, ['symbols', 'spaces'] as const)));
        doc.add(`${q} `);
      } else {
        write(doc, pair, pair.value('word'));
        doc.add(' ');
      }
    }
    doc.add(cmd);
  } else if (style === 1) {
    // export NAME="value" && cmd
    ps.forEach((pair, i) => {
      if (i > 0) doc.add(pick(r, ['; ', ' && ', '\n']));
      doc.add(`export ${upper(pair.name)}=`);
      const q = pick(r, ['"', "'", '']);
      doc.add(q);
      write(doc, pair, pair.value(q ? pick(r, ['symbols', 'spaces'] as const) : 'word'));
      doc.add(q);
    });
    doc.add(` && ${cmd}`);
  } else {
    // cmd --name value --name2=value2
    doc.add(cmd);
    for (const pair of ps) {
      doc.add(` --${kebab(pair.name)}${pick(r, [' ', '='])}`);
      const q = pick(r, ['', '', '"', "'"]);
      doc.add(q);
      write(doc, pair, pair.value(q ? pick(r, ['symbols', 'spaces'] as const) : 'word'));
      doc.add(q);
    }
  }
  return doc.row();
}

// ---- --flags, their separators as the grammar writes them (legacy 994) ---------------------------

/** What stands between a `--flag` and its value (substrate/redaction/separators.ts): blanks alone,
 *  the command line's way, or a name's separator, blanks on either side of a sign
 *  (`--token = x`, `--token: x`, `--api-key := x`, `--password => x`). */
const FLAG_SEPARATORS = [
  ' ',
  '\t',
  '=',
  ' = ',
  '= ',
  ' =',
  ':',
  ': ',
  ' : ',
  ':=',
  ' := ',
  '=>',
  ' => ',
  '\t=\t',
];

/** A command and its `--flags`, each with one of `FLAG_SEPARATORS`. Kept out of `FORMATS`, so the
 *  other formats' rows are as they were. */
function flags(r: Rng, names: readonly string[] = SECRET_NAMES): Row {
  const doc = new Doc();
  doc.add(
    pick(r, [
      'deploy --env prod',
      './run.sh',
      'node server.js',
      'curl https://api.example.invalid/v1',
      'mytool login',
    ]),
  );
  for (const pair of pairs(r, names)) {
    doc.add(` --${kebab(pair.name)}${pick(r, FLAG_SEPARATORS)}`);
    const q = pick(r, ['', '', '"', "'"]);
    doc.add(q);
    write(doc, pair, pair.value(q ? pick(r, ['symbols', 'spaces'] as const) : 'word'));
    doc.add(q);
  }
  return doc.row();
}

// ---- PHP and Ruby `=>` ------------------------------------------------------------------------------

function arrow(r: Rng, names: readonly string[] = SECRET_NAMES): Row {
  const doc = new Doc();
  const php = r() < 0.6;
  doc.add(
    php
      ? pick(r, ['return [\n', '$config = array(\n', "'db' => [\n"])
      : pick(r, ['config = {\n', 'Settings = {\n']),
  );
  pairs(r, names).forEach((pair, i) => {
    if (i > 0) doc.add(',\n');
    const q = pick(r, ["'", '"']);
    const key = php || r() < 0.5 ? `${q}${pair.name}${q}` : `:${pair.name}`;
    doc.add(`    ${key} => ${q}`);
    write(
      doc,
      pair,
      pair.value(pick(r, ['word', 'symbols', 'spaces'] as const)).replace(/[\\'"]/g, ''),
    );
    doc.add(q);
  });
  doc.add(php ? pick(r, ['\n];', '\n);', ',\n]']) : '\n}');
  return doc.row();
}

// ---- a log line among a program's output, its message more than one line (legacy 1016) -----------

/** `FLAG_SEPARATORS` with spaces alone for blanks, as a command in a message is written. */
const SPACED_SEPARATORS = FLAG_SEPARATORS.filter((separator) => !separator.includes('\t'));

/** A value a scheme word or a header carries: one that looks issued. */
const issued = (r: Rng) => `${word(r, 16, 40)}${between(r, 0, 9)}`;

/** A line of a message that holds a secret: a request's header, a command, an assignment. */
function secretLine(r: Rng, doc: Doc): void {
  const name = pick(r, SECRET_NAMES);
  switch (int(r, 6)) {
    case 0:
      doc.add(`${pick(r, ['Bearer', 'bearer', 'Basic'])} `).secret(issued(r));
      return;
    case 1:
      doc
        .add(`${pick(r, ['Authorization', 'authorization', 'Proxy-Authorization'])}: `)
        .add(`${pick(r, ['Bearer', 'token', 'ApiKey', 'Negotiate'])} `)
        .secret(issued(r));
      return;
    case 2:
      doc.add(
        pick(r, [
          'Cookie: theme=dark; sid=',
          'Set-Cookie: sid=',
          'cookie: sid=',
          'cookie : theme=dark; sid=',
        ]),
      );
      doc.secret(word(r, 16, 40));
      if (r() < 0.5) doc.add('; Path=/');
      return;
    case 3: {
      const q = pick(r, ['', '', '"', "'"]);
      doc.add(`--${kebab(name)}${pick(r, SPACED_SEPARATORS)}${q}`);
      doc.secret(secretValue(r, q ? pick(r, ['symbols', 'spaces'] as const) : 'word'));
      doc.add(q);
      if (r() < 0.5) doc.add(pick(r, [' --verbose', ' --env prod']));
      return;
    }
    case 4:
      doc.add(pick(r, ['', 'export ']));
      doc.add(`${pick(r, [upper(name), 'WORKER_HANDLE', 'PGPASSWORD'])}=`);
      doc.secret(secretValue(r, 'word'));
      return;
    default:
      doc.add(`${pick(r, [name, camel(name), 'handle'])}${pick(r, [': ', '=', ' = '])}`);
      doc.secret(secretValue(r, 'word'));
  }
}

/** A message of two to five lines: the first without a secret, one or two of the rest with one. */
function message(r: Rng): Doc {
  const doc = new Doc();
  const br = pick(r, ['\n', '\n', '\n', '\r\n', '\n\t']);
  const plain = () =>
    pick(r, ['GET /v1/orders', 'request failed', 'retrying', 'Host: api.example.invalid', 'ok']);
  doc.add(plain());
  const lines = between(r, 1, 4);
  const first = int(r, lines);
  for (let i = 0; i < lines; i += 1) {
    doc.add(br);
    if (i === first || r() < 0.2) secretLine(r, doc);
    else doc.add(plain());
  }
  return doc;
}

/** `inner` written as a string's characters between `before` and `after`. */
function within(before: string, inner: Doc, after: string): Doc {
  const doc = new Doc();
  const { chars, spans } = inString(inner);
  doc.add(before + chars + after);
  for (const [s, e] of spans) doc.spans.push([s + before.length, e + before.length]);
  return doc;
}

/** Output with one line a logger wrote, the message's line breaks escaped in it: a JSON log line,
 *  one whose field holds another (a container's output read through a tool), a logfmt line. The
 *  text as a whole is not JSON, so nothing decodes the string before it is read. */
function logLines(r: Rng): Row {
  const level = pick(r, ['info', 'debug', 'error']);
  const logLine = (): Doc =>
    within(
      `{"level":"${level}","${pick(r, ['msg', 'message', 'cmd', 'body'])}":"`,
      message(r),
      pick(r, ['"}', '","status":200}', '","ts":"2026-12-26T05:38:05Z"}']),
    );
  const form = int(r, 4);
  const line =
    form === 0
      ? within(`level=${level} msg="`, message(r), pick(r, ['"', '" status=200']))
      : form === 1
        ? within('{"exitCode":0,"stdout":"', logLine(), pick(r, ['"}', '\\n","stderr":""}']))
        : logLine();
  const before = pick(r, ['', 'starting up\n', 'data: ', 'web-1  | ', '[INFO] ', 'up\nINFO ']);
  const doc = new Doc().add(before || 'log: ');
  const at = doc.t.length;
  doc.add(line.t).add(pick(r, ['', '\ndone', '\nexit status 1']));
  for (const [s, e] of line.spans) doc.spans.push([s + at, e + at]);
  return doc.row();
}

// ---- a program's output with a terminal's style codes in it (legacy 1273) --------------------------

const STYLES = [
  '[32m',
  '[1;31m',
  '[38;5;214m',
  '[1;38;2;255;255;255;48;2;255;255;255m',
  '[90m',
  '[1m',
  '[01;31m\u001b[K',
];
const PLAIN_AGAIN = ['[0m', '[0m', '[39m', '[m\u001b[K', '[m', '(B\u001b[m'];
/** Those of them that are known for one with nothing written for their `ESC`. */
const KNOWN_WITHOUT_ESC = 4;
const MOVES = ['[20G', '[5;10H', '[10C'];
/** `ESC` as it is, as a script writes it, and as a program that does not pass it on does. */
const ESC_WRITTEN = [
  ...['\u001b', '\u001b', '\u001b', '\u001b', '\u001b', '\u001b'],
  ...['\\033', '\\x1b', '\\e'],
  ...['#033', '^[', 'ESC', '\ufffd', '', ''],
];

/** `doc` with some of its stretches coloured — whole lines, words, or a few characters of one (what
 *  a search marks) — or with some of its blanks written as a move of the cursor. A code in a secret
 *  is no part of it. */
function coloured(r: Rng, doc: Doc): Doc {
  const esc = pick(r, ESC_WRITTEN);
  const codes = new Map<number, string>();
  const moved = new Set<number>();
  const secret = (at: number) => doc.spans.some(([s, e]) => s <= at && at < e);
  const written = (code: string) => `${esc}${code.replace('\u001b', esc)}`;
  const again = esc === '' ? PLAIN_AGAIN.slice(0, KNOWN_WITHOUT_ESC) : PLAIN_AGAIN;
  const colour = (from: number, to: number) => {
    codes.set(from, (codes.get(from) ?? '') + written(pick(r, STYLES)));
    codes.set(to, written(pick(r, again)) + (codes.get(to) ?? ''));
  };
  const form = int(r, esc === '' ? 3 : 4);
  const stretch = form === 0 ? /[^\r\n]+/g : form === 3 ? / /g : /[\w.-]{2,}/g;
  for (const { 0: found, index } of doc.t.matchAll(stretch)) {
    if (r() < 0.4) continue;
    if (form === 3) {
      if (secret(index)) continue;
      codes.set(index, written(pick(r, MOVES)));
      moved.add(index);
      continue;
    }
    const from = form === 2 ? int(r, found.length) : 0;
    const to = form === 2 ? between(r, from + 1, found.length) : found.length;
    colour(index + from, index + to);
  }
  const out = new Doc();
  for (let at = 0; at <= doc.t.length; at += 1) {
    out.add(codes.get(at) ?? '');
    const char = doc.t.slice(at, at + 1);
    if (char === '') break;
    if (moved.has(at)) continue;
    const last = out.spans.at(-1);
    if (!secret(at)) out.add(char);
    else if (last?.[1] === out.t.length) {
      out.add(char);
      out.spans[out.spans.length - 1] = [last[0], last[1] + 1];
    } else out.secret(char);
  }
  return out;
}

/** Coloured output as it is, as a tool's JSON holds it, or as one of its lines does. */
function colouredLines(r: Rng): Row {
  const doc = coloured(r, message(r));
  const form = int(r, 4);
  if (form === 0) return within('{"exitCode":0,"stdout":"', doc, '","stderr":""}').row();
  if (form === 1) return within('up\n{"level":"info","msg":"', doc, '"}\ndone').row();
  return doc.row();
}

// ---- JSON keys as encoders spell them (design doc §7 stage 2, legacy 938 and 943) ---------------

/** A secret's key holding more than its name, as encoders write such keys: each reads as the name
 *  once its escapes are decoded, and the field rule reads every one (`harness.test.ts`). */
export const KEY_SPELLINGS: readonly ((r: Rng, name: string) => string)[] = [
  // Paths: PHP's `json_encode` writes `/` as `\/` unless told not to.
  (r, name) => `${pick(r, ['secrets', 'services/stripe', 'oauth', 'config/db'])}/${name}`,
  // Windows paths and registry keys: `\` written `\\`.
  (r, name) => `${pick(r, ['HKLM\\SOFTWARE\\App', 'C:\\creds', '.\\conf'])}\\${name}`,
  // A name with more after a backslash (legacy 943: `{"password\\k": …}`).
  (r, name) => `${name}\\${pick(r, ['k', 'old', 'v2'])}`,
  // What is not ASCII, which Python's `json.dumps` writes as `\uXXXX` by default.
  (r, name) => pick(r, [`数据库${name}`, `${name}（旧）`, `生产_${name}`]),
];

/** `key` as a JSON string's characters the way an encoder that escapes `/` (`slash`) and what is
 *  not ASCII writes it: `jsonChars` writes `\`, `"` and control characters as JSON does, then each
 *  character of that is written once more — what is not printable ASCII as `\uXXXX`, a `/` as `\/`
 *  when `slash`. A `\/` after a `\\` decodes to `\` and `/`, as it should. */
const encodedKey = (key: string, slash: boolean): string => {
  const chars = jsonChars(key);
  let encoded = '';
  for (let at = 0; at < chars.length; at += 1) {
    const code = chars.charCodeAt(at);
    if (code < 0x20 || code > 0x7e) encoded += `\\u${code.toString(16).padStart(4, '0')}`;
    else if (slash && code === 0x2f) encoded += '\\/';
    else encoded += chars.charAt(at);
  }
  return encoded;
};

/** A JSON object, written as `jsonDoc` writes one, whose secrets' keys are spelled with
 *  `KEY_SPELLINGS`. */
function spelledKeysDoc(r: Rng, pretty: boolean): Doc {
  const doc = new Doc();
  const slash = r() < 0.5;
  const nl = pretty ? '\n  ' : '';
  doc.add('{');
  pairs(r, SECRET_NAMES).forEach((pair, i) => {
    if (i > 0) doc.add(',');
    const key = pair.secret ? pick(r, KEY_SPELLINGS)(r, pair.name) : pair.name;
    doc.add(`${nl}"${encodedKey(key, slash)}":${pretty ? ' ' : ''}"`);
    const value = pair.value(pick(r, ['symbols', 'spaces', 'anything'] as const));
    if (pair.secret) doc.secret(jsonChars(value));
    else doc.add(jsonChars(value));
    doc.add('"');
  });
  doc.add(pretty ? '\n}' : '}');
  return doc;
}

/** Keys only their last run of name characters makes a secret's name: `handle`, which the field
 *  rule reads alone, after a path or a word (`harness.test.ts`). Where their quotes do not match,
 *  main read such a key by that run, and so must the tail check (review #493 on #1648). */
export const LAST_RUN_KEYS = ['session\\handle', 'oauth/handle', 'HKLM\\App\\handle'];

/** What `mixedQuotes` names its secret with: the value rules' names, and `LAST_RUN_KEYS` as a JSON
 *  string writes them, `/` as `\/`. */
const MIXED_QUOTE_KEYS = [...SECRET_NAMES, ...LAST_RUN_KEYS.map((key) => encodedKey(key, true))];

/** A key whose quotes do not match (legacy 938): opened by a `"` and closed by a `\"`, as text
 *  pasted together from an outer string and the JSON inside it writes one, or the other way. */
function mixedQuotes(r: Rng): Row {
  const doc = new Doc();
  doc.add(pick(r, ['API_KEY=', 'payload=', 'msg: ', 'echo ', '']));
  const name = pick(r, MIXED_QUOTE_KEYS);
  const sep = pick(r, [': ', ':', ' = ', '=']);
  const value = secretValue(r, pick(r, ['word', 'symbols'] as const));
  if (r() < 0.5) doc.add(`"${name}\\"${sep}\\"`).secret(value).add('\\"');
  else doc.add(`\\"${name}"${sep}"`).secret(value).add('"');
  if (r() < 0.3) doc.add(pick(r, [' status=200', '"', ' && ./run.sh']));
  return doc.row();
}

function keySpellings(r: Rng): Row {
  const form = int(r, 4);
  if (form === 3) return mixedQuotes(r);
  const doc = spelledKeysDoc(r, form === 0);
  if (form !== 2) return doc.row();
  // Inside a string: every escape of the key is written once more (`\\\\`, `\\/`, `\\u6570`).
  const { chars, spans } = inString(doc);
  const [before, after] = pick(r, [
    ['{"body":"', '"}'],
    ['request payload="', '" status=200'],
  ] as const);
  return {
    t: before + chars + after,
    spans: spans.map(([s, e]) => [s + before.length, e + before.length] as [number, number]),
  };
}

const of =
  (line: (r: Rng) => Row): Generator =>
  (r, n) =>
    distinctRows(r, n, line);

/** Every format above, one picked a row, with `FIELD_RULE_NAMES`. */
const FORMATS = [env, yaml, ini, json, jsonInString, shell, arrow];
const fieldNames = (r: Rng): Row => pick(r, FORMATS)(r, FIELD_RULE_NAMES);

export const REAL_FORMAT_GENERATORS: Record<string, Generator> = {
  'formats/env': of(env),
  'formats/yaml': of(yaml),
  'formats/ini': of(ini),
  'formats/json': of(json),
  'formats/json-in-string': of(jsonInString),
  'formats/shell': of(shell),
  'formats/flags': of(flags),
  'formats/arrow': of(arrow),
  'formats/field-names': of(fieldNames),
  'formats/key-spellings': of(keySpellings),
  'formats/log-lines': of(logLines),
  'formats/coloured-lines': of(colouredLines),
};
