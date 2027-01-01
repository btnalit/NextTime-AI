# 脱敏验收（redaction-fuzz）

脱敏换边界设计（`docs/redaction-boundary-design-2026-11-27.md`）§4.4、§7 阶段 1a、§8 的验收工具。
只是测试代码：不进 `src`、不进 dist，也不在内核的 `pnpm test` 里——它要读上一发布版的源码，由 `run.mjs` 取。

## 怎么跑

```sh
node packages/kernel/test/redaction-fuzz/run.mjs                     # CI 的小样本：每个生成器 2,000 行 × 种子 7、8
node packages/kernel/test/redaction-fuzz/run.mjs --seeds 1,2,3,4,5 --rows 20000   # 席位跑全量
node packages/kernel/test/redaction-fuzz/run.mjs --generators formats/yaml,kernel/kv9 --report /tmp/r
node packages/kernel/test/redaction-fuzz/run.mjs --mutations         # 逐个打变异补丁，每个都必须让验收失败
node packages/kernel/test/redaction-fuzz/run.mjs --list              # 生成器与变异的名字
node packages/kernel/test/redaction-fuzz/run.mjs --write-corpus-baseline   # 重写真实格式语料的基线（下文）
node packages/kernel/test/redaction-fuzz/run.mjs --write-stream-baseline   # 重写流与整段的基线（下文）
```

参数见 `run.mjs` 开头的注释。基线默认是上一发布版：不比 `.release-please-manifest.json` 的版本新的最新 tag
（release PR 已经写了它要发的版本，那个 tag 还不存在，所以和前一个比）。

`run.mjs` 用 `git archive` 把这个 tag 的 `packages/kernel/src`、`packages/shared/src` 取到 `.baseline/<tag>/`（已忽略），
本地没有这个 tag 就先从 origin 取。目录放在包里而不是系统临时目录：那里的 `zod`、`jose` 要能沿目录向上找到。
`vitest.config.ts` 把基线里的 `@nexttime/shared` 指到同一个 tag 的 shared，不用这次检出的。

## 量什么

每个生成器写出 `Row = { t, req?, spans? }`：`req` 是文本里要藏的值（每处出现都算），`spans` 是值写在哪里（真实格式语料用）。
同一行交给这次检出与上一发布版各读四遍：

| 读法 | 是什么 |
|---|---|
| 整段（whole） | `scrubSecretValues` |
| 实时流（stream） | `createSecretStreamScrubber`，按行自己的种子切：两组各 1–6 刀，再加一组每 1–4 个字符一刀（像真实的 `textDelta`）；两边切点相同 |
| 存量（stored） | 上一发布版整段读出的结果，再由各自的存量改写（`repairSplitQuotedMasks`，然后 `STORED_REWRITE_SECRET_PATTERNS`）读；`stored/` 组的行本身就是以前版本存下的形式，直接交给存量改写，只读这一遍 |
| 再读（reread） | 各自整段读出的结果，再由自己整段读一遍 |

`stored/records-…` 几组的行是工具结果（pi 交来的一个文本部分），按工具调用记录读：各自存下的记录（`buildToolCallRecord`
的结果预览）算整段那一列，上一发布版存下的记录再由各自的存量改写（`rescrubStoredToolCallResult`，`scrub-raw-secrets` 的
`toolCallRecords`）读算存量那一列，见下文「工具调用记录」。

门槛是「由遮变露」0 行：某个值的字符这次检出露了、上一发布版遮了。上一发布版读的时候去掉下限的例外名单（`FLOOR_EXCEPTIONS`）里的规则：
它自己的规则表和它的下限（冻结的 v0.70.0）里，表达式与标志相同的规则就地拿掉（`readers.ts` 的 `withoutFloorExceptions`），
拿掉了几条打印在表头，`harness.test.ts` 钉住。名单里的规则是这次检出明确不再守的（遗留 906 第 2 步：旧格式平台 API key 的裸形状），
上一版只靠它遮住的，这次可以露。字符算不算露，按输出与输入对齐来定
（`measure.ts` 的 `keptChars`）：输出按 `[redacted]` 切开，各段按顺序放在输入里最早能放的位置，一处遮可以遮住 0 个字符
（空的带引号的值写成 `"[redacted]"`）；对不上的输出，它的值的字符全部算露。`stored/` 组的行不对齐：存量改写会把
`[redacted]"…\"` 写成 `\"[redacted]\"`，不是「输入的一些段换成遮罩」。这些行按片段量（`shownInRuns`）：值里任意连续 8 个字符
（值不到 8 个字符就是整个值）原样出现在输出里，这几个字符就算露。别的生成器的行也一样：上一发布版写下的文本由两边的存量改写
各读一遍，只要有一边的结果和那段文本对不上，两边都按片段量。不这样量，上一发布版的修复写成整体的那一边会被算成全露，
去掉修复的一边就显不出多露（凭据席位评审 #1639）。

第二道门是「流与自己的整段不同」的行（表里的 `str≠w`，这次检出:上一发布版）：某组切点下流读出的文字与同一边
整段读出的文字不逐字相同。流比整段多遮也算在这里——「由遮变露」只数露，量不到它（内核席位评审 #1619：去掉引号后空白的扣留，
流只会多遮，原来的验收原样放过）。超过扣留上限的长行两边都与整段不同（流放一个 `[redacted]` 停下）。
这道门按 `stream-baseline.json` 卡，见下一节。

第三道门量去掉存量修复以后会露的（表里的 `rep`，两个数，凭据席位对提案 F1' 的评审）：`pastRepair`（m2）是这次检出写下的
（整段；记录行是存下的记录）露了、v0.70.1 写下同一行再经它自己的存量改写遮住的值字符；`repairShape`（(i)）是这次检出写下的
文本单跑 v0.70.1 的 `repairSplitQuotedMasks` 会多遮住的值字符，即还写出修复读的形状、里面有值。两边都按片段量（`shownInRuns`）。
比的固定是 v0.70.1（`settings.ts` 的 `REPAIR_RELEASE`，`run.mjs` 每次都取它的源码），不跟 `--tag` 变：它是最后一个存量里
有些值只靠修复遮住的版本，遗留 919 第 2 步去掉修复，承诺相对它说。CI 小样本上两个数都卡在 0；更大的样本只报告，配对的
转义字符串后面跟着没有名字的值（形状 B）在那里会出现，按凭据席位的判断不修，919 第 2 步把它算进自己的数。

第四道门量计数和文本对不对得上（表里的 `count`，这次检出）：文本改了而计数是 0，或者没改而计数大于 0，都要 0 行。审批和拒收只看计数大不大于 0，
对不上就会放过或拦错（设计 `docs/redaction-write-entry-design-2027-01-01.md` §5 第 2 条）。

其余的数只报告、不设门槛：两边各有多少行露、这次多遮的行、整段输出不同的行、流比自己的整段多露的行、再读会变的行、
存量改写又改了自己写出的行、存量改写改了的行（`rewr`，这次检出:上一发布版）、记录改写后算「收尾未证明」的行（`tu`）、
对不上的输出。

### 工具调用记录

遗留 967 之前，pi 把长的工具结果按字符数截断，在后面隔一个原样换行接一行说明（`truncateToolResult`）；截点常落在 JSON
字符串中间。上一发布版读到末尾也没找到这个字符串的收尾引号，把说明一起当成字符串，解不开转义，就按原文读：`\nPGPASSWORD=…`
里转义的字母和名字连成一个词，名字认不出，值留在记录里。阶段 1b 让没收尾的字符串停在第一个原样的控制字符，前面解码后读，
说明留给原文那一遍；解码出来的最后一行以密钥名后带引号、到截点都没收尾的值结束时（截点截在带引号的值里），从引号遮到截点，
截点后面这个字符串里没有东西，遮不到别的（`openValueAtTheCut`）。这两处都不是尾部检查：前一处只找字符串在哪里结束，后一处
只在已知的截点上收尾，都不往后读。存量改写因此会改写这类旧记录（凭据席位评审 #1629 选的做法），三道门把改写的范围卡住
（`rec` 列，twice/needless/left，都要 0）。

只在那个控制字符是原样换行、它前面也没有没收尾的私钥块时才这样分开读（凭据席位评审 #1631）。值规则和尾部检查按行读，
换行处分开，两边的行界和整段读时一样；私钥块是唯一跨行的规则，单独排除。别的控制字符（名字和值之间的制表符）或跨着换行的
私钥块，分开读会让名字碰不到值、正文离开 BEGIN 行，整个字符串照 v0.70.1 留给原文那一遍。今天的截点（旧截法、遗留 967 的
`characterCut`）后面都是原样换行，这个限制不影响它们。

- twice：改写过的记录再改写一遍又变了，或者这次检出自己存下的记录被改写改了。改写每次升级都跑，必须到一次就停。
- needless：改写改了一行，却没有多遮住任何一个原来露着的值字符，或者把截断说明那一行吃掉了（设计 D3 不让尾部检查进存量，
  怕的就是从值一直遮到说明文字）。
- left：改写后记录里仍露着值，算不算进「收尾未证明」（`storedToolCallResultTailUnproven`）都算。旧截法留下的值，带引号
  被截开的也在内，都要由改写遮住。

| 组 | 截点 | CI 小样本（种子 7、8 各 2,000 行） |
|---|---|---|
| `cut-after-value` | 字符串里、值和它的收尾引号之后 | 上一发布版的记录露值 73、85 行，改写全部遮住，没有别的行被改 |
| `cut-in-value` | 值里面，至少留下 8 个字符；带引号的值引号没收尾 | 露值 553、536 行，改写全部遮住：不带引号的值由写法规则遮，引号被截开的从引号遮到截点。「收尾未证明」从 987、991 行降到 458、478 行，剩下的是上一发布版已经遮了值、只留下开引号的记录（`API_TOKEN="[redacted]` 接截点），里面没有值，是多数的 |
| `cut-elsewhere` | 没截、截在字符串收尾之后、截在值之前 | 两边都不露，改写 0 行；截在开引号后面、值还没开始的行算进「收尾未证明」（17、9 行，里面没有值，是多数的） |
| `open-control` | 结果文字本身不是合法 JSON（原样转发的命令输出、按字节截断的文件）：最后一个字符串到末尾没收尾，前面有转义，名字和值隔着原样制表符，或私钥块跨着原样换行；另有一行自成一行、后面接原样换行的名值对 | 两边都不露，改写 0 行；值已遮住、后面接 `\" x` 的记录算进「收尾未证明」（128、124 行，引号后面到末尾只有一个词，里面没有值，是多数的）。撤掉 #1631 的修复，这次检出存下的记录露值 1,229、1,248 行 |

这次检出自己存下这些结果时都遮住了（实时读法有尾部检查）。

## 生成器

| 组 | 来源 |
|---|---|
| `author/` | 内核作者验收 #1597、#1600 用的五个（release.md §3.220、§3.221）；`author/starts` 是内核席位评审 #1650 要的「名字字符 + `.`/`_` + `--flag` + 空白与 `=`/`:`」：分隔符来了以后前面那串字符、`.` 和 flag 是一个更长的名字，流在分隔符之前被截开时要从那串字符起扣住；还有「名字字符 + `.`/`-` + 大写 env 名 + `=`」（凭据席位评审 #1650）：带 `HANDLE` 的整个键按字段规则不是密钥名（`handle` 只在单独或跟在 `capability` 后面时算），env 名按 env 行规则是；带 `TOKEN` 的两条规则都认，是对照 |
| `design/` | 设计 §5 实测用的四种权重的随机拼接与 JSON |
| `credentials/` | 凭据席位评审 #1593–#1600 时写的生成器 |
| `kernel/` | 内核席位评审 #1593–#1600 时的 kvgen4、7、8、9、10（从 Python 移植：同样的表与形状，不是同样的行） |
| `long/` | 内核席位评审 #1619 要的长行：行首前缀长于 8 个字符（带引号与不带），值长到 L（3,584）附近、扣留上限（4,096）附近和更长，带引号与不带；PEM 私钥（换行、CRLF、字符串里的 `\n`）。一行流式读一遍要一两秒，每个种子只读 6 行、8 行 |
| `stored/` | 同一评审要的「以前版本会写下的形式」：遗留 916、918 拆开的 `\"…\"` 值（`API_TOKEN=[redacted]"<值>\"`，`repairSplitQuotedMasks` 修的那种），遗留 950 的遮罩后面紧跟文本（`password="[redacted]"<值>` 及各种引号）；`stored/records-…` 是遗留 967 之前截断的工具结果，按工具调用记录读（凭据席位评审 #1629，上文「工具调用记录」）；`stored/records-open-control` 是本身不是合法 JSON、字符串里有原样控制字符的工具结果（凭据席位评审 #1631）；`stored/records-twice` 是字符串字段里装着另一个工具 JSON 输出的工具结果，再编码一到三层，值在输出的一行上（遗留 917） |
| `formats/` | 真实格式语料第一批：`.env`、YAML、INI、JSON、JSON 写在字符串里、shell 赋值与 `--flag`、PHP 与 Ruby 的 `=>`，名字都是值规则认得的；`formats/field-names` 每行从这七种里挑一种，名字换成只有字段规则认得的（`passphrase`、`password_confirmation`、`secret_key_base` 等，设计 §7 阶段 2 第一项）；`formats/key-spellings` 是 JSON 的键照编码器的写法带着转义（路径的 `\/`、Windows 路径与注册表键的 `\\`、名字后面的 `\\v2`、非 ASCII 的 `\uXXXX`，写在字符串里时再转义一层）和引号不配对的键（`"token\":`、`\"token":`；也有只靠最后一段名字认的 `session\\handle\":` 一类），遗留 938、943；`formats/flags` 是命令行的 `--flag` 带着分隔符文法里的各种写法（空白、`=`、`:`、`:=`、`=>`，符号两边可以有空白，`--token = x`、`--token: x`），遗留 994，不在 `formats/field-names` 挑的七种里，别的格式的行不变；`formats/log-lines` 是命令输出里夹着的一行日志（JSON 日志、字段里再装一层、logfmt），消息有好几行，换行按字符串的写法转义，凭证在其中一行上，遗留 1016 第一类（设计 `docs/redaction-write-entry-design-2027-01-01.md` §3）；`formats/coloured-lines` 是同样几种行带着终端的样式码（整行、整个词、词里的几个字符，或把空格写成移动光标；`ESC` 原样写、按脚本的写法写，或者丢了、被换成别的写法；直接是输出，或写在工具结果、日志行的字符串里），遗留 1273 |

随机数是 mulberry32，按种子；比较前去重，报告里的行数是去重后的。真实格式里的值是运行时随机生成的，不在文件里。

## 真实格式语料的基线

`corpus-baseline.json` 记每种格式在 CI 小样本上这次检出整段读法露值的行数与字符数，验收要求不多于它。
设计的门槛是 0 个字符（§4.4 第 2 条），阶段 1b 与阶段 2 每降一次就重写这个文件：

```sh
node packages/kernel/test/redaction-fuzz/run.mjs --write-corpus-baseline
```

只许变小：重写时有一行变大，`run.mjs` 拒绝写并列出那几行，要写得加 `--allow-baseline-growth`；变大说明有回退，评审时看这个文件的 diff。加一种格式：在 `generators/real-formats.ts` 加生成器，重写基线。

## 流与整段的基线

设计 I-R3 (b)（§8）要「流与整段不同的行不多于上一版」。main 在阶段 1a 时做不到：13 个生成器 main 比 v0.70.1 多 1 到 23 行
（每个生成器 4,000 行），多出来的归遗留 920。门先按 main 卡：
`stream-baseline.json` 记每个生成器在 CI 小样本上这次检出的行数（`rows`）和上一发布版在同样的行上的行数（`atRelease`），
验收要求 `rows` 不变多。

阶段 1b（尾部检查进流、流读扣住的文本不带上文）之后全部生成器合计从 196 行降到 17 行（v0.70.1 在同样的行上 105 行），
每个生成器都不多于 `atRelease`；17 行里 14 行是超过扣留上限的长行（两边都与整段不同），其余 3 行是流比整段多遮。
遗留 990（尾部检查从值规则认名字的地方认名字）之后降到 14 行，只剩 `long/` 的长行：流比整段多遮的 3 行在 `author/keys`、`author/mix`，名字前面是 `.`（`.--token`、`.…_TOKEN=`），整段现在也读到行尾。
流比自己的整段多露的行（`str>w`）这次检出 0 行，v0.70.1 13 行。门仍按 `rows` 卡，比和上一版比更严。

```sh
node packages/kernel/test/redaction-fuzz/run.mjs --write-stream-baseline    # 只认 CI 小样本、全部生成器
```

只许变小（`rows` 变大时同样拒绝写，`atRelease` 只记不卡）；加生成器时一起重写，新生成器的行不算变大。
验收量不到、在单测里钉成已知用例的流与整段不同，见 `secret-stream.test.ts` 里标着遗留 920 的用例。阶段 2 第一项以后，那里钉的五个名字（`api_key`、`password` 等）紧跟在遮住的 key 后面时，每个切点都和整段一样；还钉着的是 `Cookie`、`Authorization` 两个头紧跟在 key 后面、值是转义引号的情况：流和整段一样，但整段读第二遍会多遮（不是不动点）。

## 变异

`mutations/*.patch` 每个对 `src` 做一处小改动（相对仓库根，`git apply` 能打上）。`--mutations` 逐个打上、跑验收、再撤回：
每个都必须让验收失败，否则说明某种读法没被量到。补丁打不上（源码变了）报 stale，同样算失败，按新源码重做补丁。
不带 `--mutations` 的每次运行（包括 CI 的 `redaction`）先查每个补丁都还打得上，有打不上的就直接以 1 退出、什么都不跑：
要么是补丁 stale，要么是变异留在了源码里（手工打上没撤，或者在 `--mutations` 跑着时提交了工作区，把正打着的变异提交了进去，
遗留 919 第 2 步出过一次）。后一种用 `git apply -R` 撤回。`--mutations` 跑着时不要在同一个检出里提交。

| 补丁 | 改了什么 | 应在哪一列失败 |
|---|---|---|
| `whole-floor-off` | `withFloor` 不再用 v0.70.0 的读法兜底 | 整段 |
| `stream-name-not-held` | 流不再扣住还没等到值的密钥名 | 实时流 |
| `stored-named-values-as-written` | 存量改写不再读「遮罩后面还跟着词的其余部分」（遗留 937 的存量形式） | 存量 |
| `stream-bound-releases-raw` | 流到扣留上限时原样放出扣着的文本，而不是一个 `[redacted]` | 实时流（`long/`） |
| `tail-stream-forgets-name` | 尾部检查在流里不再回看已经放出的文字，名字和分隔符分在两段时认不出这一对 | `str≠w`（流与整段不同的行多于基线，几乎每个生成器都是；值仍由写法规则遮住） |
| `stream-json-key-not-held` | 流不再扣住行尾可能还是 JSON 键的引号串 | 实时流 |
| `stream-pem-not-held` | 流不再从没有 `-----END` 的 `-----BEGIN` 起扣住 | 实时流（`long/pem`） |
| `stored-split-masks-not-repaired` | `repairSplitQuotedMasks` 什么都不做 | 存量（`stored/split-masks`） |
| `json-open-string-read-to-end` | 没收尾的 JSON 字符串又读到文本末尾（撤掉阶段 1b 对凭据席位评审 #1629 的修复） | `rec` 的 left（`stored/records-cut-after-value`、`cut-in-value`） |
| `json-open-value-at-the-cut-kept` | 截点处开引号的值不再遮到截点（`openValueAtTheCut` 什么都不找） | `rec` 的 left（`stored/records-cut-in-value`） |
| `json-open-string-cut-at-any-control` | 没收尾的字符串在任何原样控制字符处分开读（撤掉凭据席位评审 #1631 的修复） | 整段，即这次检出存下的记录（`stored/records-open-control`） |
| `json-encoded-text-read-once` | 字符串解码后本身又是 JSON 文本时不再按 JSON 读，只解码一层（撤掉遗留 917 的修复） | `rec` 的 left（`stored/records-twice`） |
| `tail-bare-names-value-rule-only` | 尾部检查认不带引号的名字又只用值规则（撤掉阶段 2 第一项的 `namesASecretInText`） | 整段（`formats/field-names`） |
| `tail-quoted-key-last-run-only` | 尾部检查读整个带引号的键时，又只认它最后一段名字字符（撤掉阶段 2 第二项对键整个的判断） | 整段（`formats/key-spellings`） |
| `tail-key-last-run-at-end` | 键的收尾引号前反斜杠比开头多时，键末尾多出的反斜杠前那段名字又认不出（撤掉内核席位评审 #1648 的修复） | 整段（`formats/key-spellings`） |
| `tail-name-starts-own-chars` | 尾部检查的名字又只在前面不是名字字符时起：`.--flag`、`_--flag`、`.ENV_NAME=`、`-ENV_NAME=` 不算名字（撤掉遗留 990 的修复） | `str≠w`（`author/keys`、`author/mix` 的流与整段不同的行多于基线） |
| `tail-pending-from-match` | 尾部检查在一个名字正好结束在已到文字末尾时，又只从这个名字起接着读：`a.--password ` 在 `=` 到来之前就从 `--password` 起，`a.--password = ` 这个更长的名字认不出（撤掉内核席位评审 #1650 的修复） | `str≠w`（`author/starts` 的流与整段不同的行多于基线） |
| `tail-env-name-at-end` | 尾部检查又不认键末尾 `.`、`-` 后面的大写环境变量名（撤掉凭据席位评审 #1650 第 5 节的修复） | `rep` 的 pastRepair（`author/starts`） |
| `tail-outer-close-ignores-split-shape` | 外层引号收尾之后不再看修复读的形状（撤掉 F1'：`splitShapeAfter` 不跑） | `rep` 的 pastRepair（`credentials/plainjson`） |
| `separators-flag-narrow` | `--flag` 的分隔符又只有 `=` 或空白（撤掉遗留 994：`FLAG_SEPARATOR` 改回旧写法，值规则、尾部检查和流一起） | 整段（`formats/flags` 露的行多于基线） |
| `value-rules-start-not-after-escape` | `Bearer`、`Basic` 的值规则又不从字符串转义后面起（撤掉遗留 1016 片 2a 的这一处，下面四个同） | 整段（`formats/log-lines` 露的行多于基线） |
| `value-header-start-not-after-escape` | 请求头的值规则又不从转义后面起 | 整段（`formats/log-lines`） |
| `tail-name-keeps-escape-letters` | 尾部检查认不带引号的名字时又连着转义的字母一起认 | 整段（`formats/log-lines`） |
| `stream-scheme-not-held-after-escape` | 流扣住 `Bearer`、`Basic` 时又只往前看 7 个字符，看不全转义 | `str≠w`（`formats/log-lines`） |
| `tail-stream-keeps-one-before` | 尾部检查在流里接着读时，前面又只留 1 个字符 | `str≠w`（`formats/log-lines`） |
| `codes-not-read-past` | 带样式码的文字又只按原样读（撤掉遗留 1273 的整段和存量） | 整段（`formats/coloured-lines`） |
| `codes-move-not-apart` | 移动光标的码和样式码一样去掉，不换成一个空格 | 整段（`formats/coloured-lines`） |
| `codes-only-with-esc` | 只认还带着 `ESC` 的样式码，不认 `ESC` 丢了或换成别的写法的 | 整段（`formats/coloured-lines`） |
| `stream-codes-not-read-past` | 流又只按原样读带样式码的文字 | 实时流与 `str≠w`（`formats/coloured-lines`） |
| `stream-code-to-come-not-held` | 流不扣住没写完的样式码 | 实时流与 `str≠w`（`formats/coloured-lines`） |
| `codes-result-not-read-again` | 两遍读法合起来以后，尾部检查不再读一遍 | `str≠w`（`formats/coloured-lines`） |
| `codes-text-as-it-came-not-read` | 只读去掉样式码的文字，不读原样的 | `str≠w`（`formats/coloured-lines`） |
| `stream-name-not-held-after-escape` | 流扣住不带引号的名字时，不再去掉转义的字母认一遍 | `str≠w`（`formats/log-lines`） |

阶段 1b 去掉了 `stream-quote-blanks-not-held`（流不再扣住引号后面的空白）：尾部检查进了实时流以后，这一处扣住不再改变输出。
打上它，验收照样通过；定向探针把引号、空白、分隔符、值和前面没收尾的值组合成 34,560 行，在每个切点比流与整段，
打补丁前后都是 0 行不同。代码留着，按设计 §7 阶段 3 过覆盖核对后再删。

阶段 2 第一项没有给流的扣留加变异：把 `secretNameStart` 认不带引号的名字改回只用值规则（字段规则只认带引号的），验收照样通过。
定向探针把 15 种前缀、14 个名字、5 种分隔符、5 种值组合成 5,250 行，在每个切点比流与整段：改回以后只有名字紧贴在遮住的 key 后面的 21 行不同
（key 的词连着名字被字段规则认作名字，遗留 920 的形状），验收不生成这种行。这一处由 `secret-stream.test.ts` 里标着遗留 920 的那条钉住，改回后它的五个名字都失败。

遗留 994 没有给尾部检查的行尾规则加变异：带名字式分隔的 `--flag`（`--token = x`、`--token: x`、`--token= x`）裸值后面同一行还有字时遮到行尾（`toLineEnd`）。
把它改回只有行首那一对遮到行尾，对 v0.70.1 的验收照样通过（这些行 v0.70.1 也露），只有和遗留 993 合入后的代码比才多露 3 行（`credentials/quotes` 2 行，如 `--password= k: <密钥>`；`design/valueName` 1 行）。
这一处由 `separators.test.ts` 第 3 条钉住，改回后它失败。

遗留 1016 片 2a 有两处没有加变异，验收量不到，由 `escaped-lines.test.ts` 钉住：值规则的 env 行与 `--flag` 从转义后面起
（实时读法里尾部检查也认，只有存量改写单靠它；改回后「the stored rewrite」一条失败），尾部检查的 `--flag` 从转义后面起
（值规则先遮住值，差别只在值收尾之后的文字；改回后「the whole text」一条失败）。流对名字的扣留没有跟着改：改与不改，
约 9 万行在每行 4 组切点下输出相同，尾部检查在流里已经扣住。
同一片里厂商 key 的起点和平台 key 对齐（`_` 后面也起），语料里没有这种写法，由 `secret-values.test.ts` 的「in JSON text and URL encoding」钉住。

一个补丁要算「验收抓到了」，必须：打上后 `test/redaction-fuzz/tsconfig.json` 类型检查通过、每个测试文件都加载了、
`harness.test.ts` 通过、至少一个 `acceptance-*.test.ts` 的断言失败。编译不过、文件没加载或 harness 失败记为 broken，
和 stale 一样让 `--mutations` 以非 0 退出（内核席位评审 #1619 第 2 条）。

## 已知的局限

- 对齐取最早能放的位置。一段保留的文本如果在输入里出现两次，可能被放在前一处；生成器的值是长随机词，影响很小。
- 存量读法的输入是上一发布版写出的行，加上 `stored/` 组手写的旧形式；本 PR 写出的行再用存量读法读，记在「存量改写又改了自己写出的行」里，文本行不设门槛，工具调用记录的行卡在 twice。
- 工具调用记录的行只用一个不声明密钥键的工具名读（任何工具都适用的键规则）；声明了键的工具走同一条路，只是多认几个键。
- `long/` 每个种子只读几行：门槛对它们照样是 0，但覆盖靠的是行的种类，不是行数。全量跑（`--rows 20000`）也只多读种子数倍的行。
- 名字的覆盖只量到一半：语料里的名字都是名字规则认得的（`harness.test.ts` 核对），`formats/field-names` 专门用只有字段规则认得的名字（阶段 2 第一项），`formats/key-spellings` 量键照编码器的写法带着转义（阶段 2 第二项）；两条规则都不认的名字归设计阶段 2 的名字文法。键里用 `\u` 转义写的 ASCII 字母（`"pass\u0077ord"`，常见的编码器不这样写）没有量，按原文读时也不认。
