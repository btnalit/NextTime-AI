# 对话附件第二期：解析服务与文档、表格、PDF（AT4 默认方案，2026-12-11）

> 带日期的方案，不是现状。第 2 节是对照 `main` 提交 `b6044cc` 核实过的现状；第 3 节起写的东西在对应 PR 合入之前都不存在。
> 上位设计是 `docs/console-backend-followup-design-2026-12-03.md` 第 4 节（下文写「上位设计 4.x」），本文只细化其中 4.9
> 与任务 AT4，并在第 14 节说明 AT5、AT6 需要什么。上位设计定了的不重开；本文改动它的地方集中列在第 13 节，维护者可以撤回。
> 库的版本、许可与公告是 2026-12-11 查的（第 15 节有命令与结果），开工时要再查一次。
> #1760 上按内核席位的意见补了三条 P2（交出后没回答的文件按次数失败、内核的读超时从解析时限算出、单元格里的换行与制表符）
> 与三条可选建议，见 I-P7、6.3、7.2、7.3、第 8、9、11 节；按主机与 CI 席位的意见去掉了 compose 的健康检查（它与请求后的清理互相冲突，
> 改由内核探测），补了内存与线程数的处理、`validate-compose` 的键白名单、漏登记的三处与回滚的两句，见 6.3、6.4、第 9、10、11 节；
> 按凭据席位的意见把子进程换成另一个用户（同一个用户的子进程改得了父进程的内存，实测见第 15 节）、把工作表名挡在 `read_attachment`
> 自己的审计之外、把「不记错误消息」扩到父进程与内核的适配器，见 I-P2、I-P5、I-P6、第 4 节、6.4、7.2、7.4、10.1、D-P10。

## 1. 结论

1. **解析放进第 12 个镜像 `attachment-parser`，它没有网络。** 容器 `network_mode: none`，只经一个 tmpfs 卷里的 Unix socket
   收内核的请求。不连数据库、没有密钥、没有环境文件、没有数据目录。上位设计 4.9 要的「不出网」因此是 compose 里一行能查的事实，
   不是一条网络策略。
2. **每个文件一个子进程，父进程不加载任何解析库。** 子进程以另一个用户运行（够不着父进程的内存、信号与 socket），带 Node 的权限模型启动
   （只读应用目录，不能写文件、起进程、起线程、加载原生模块），到时或超限就杀。每个请求结束后，父进程（容器里的 1 号进程）杀掉容器里
   所有其他进程并核对 socket 没被换过，上一个文件留不下任何东西给下一个。
3. **库：PDF 用 `pdfjs-dist`；`.docx` 与 `.xlsx` 不用现成的转换库，用 `yauzl`（读 ZIP）加 `saxes`（读 XML）自己读。**
   表格没有可用的现成库：`xlsx` 在 npm 上停在 2022 年的 0.18.5，有两条 high 公告且 npm 上没有修复版；`exceljs` 2023 年后没有正式版，
   依赖里有 high 公告。三个库都是纯 JavaScript，版本钉死，进 `pnpm audit`。
4. **内核仍是唯一的权威。** 解析服务只交回「每一页、每个工作表的文本」；行怎么数、段怎么切、凭据与评测封存检查、状态落定、
   读出时再查，全部沿用内核 AT2 的同一套代码。解析服务的回答按不可信输入处理。
5. **工作表名是文件内容。** 它只出现在上传人自己读得到的地方；错误位置与审计里一律写序号（`#2`），不写名字。这比上位设计 4.9 更严。
6. **新增一个平台开关 `attachmentDocumentsEnabled`，默认关。** 升级之后文档、表格、PDF 不会自己打开，由平台管理员打开；
   它也是解析库出公告时不用上主机就能关掉这条路的办法。
7. **主机上没有要手工做的准备。** 没有新目录、新密钥、新的 `.env` 变量；升级照常，应用后核对一条。迁移一个（纯新增）。
8. **AT6 不在这里定稿。** 它改变平台的认识，要自己的设计 PR；第 14 节列出它要回答的问题、我建议的方向，以及它对现有不变量的一处改动
   （让一个 Worker 读一份指定的附件）。

## 2. 现状（`main` `b6044cc`）

| 项 | 现状 | 位置 |
| --- | --- | --- |
| 类别判断 | PDF 按签名认；ZIP 签名加 `.docx` / `.xlsx` 扩展名认成 `document` / `table`；这三类认得出来但上传答 415，`reason` 为 `not_supported_yet` | `application/attachment/sniff.ts`、`service.ts` |
| 处理 | 内核里一条串行队列：读出、检查、切段、落定；`text` 走检查与切段，`image` 只读文件头，其余类别直接 `failed` | `processing.ts` |
| 阶段 | 行建出来是 `screening`；库的守卫只许 `screening → parsing`，不许回头。今天没有代码把阶段改成 `parsing` | core 0067 `attachments_guard` |
| 行、段 | 行与段的定义在内核（一行最长 19,999 字符，一段最多 20,000 字符），段的 `locator` 列是 JSON，今天只写 `lines` | `text.ts`、`store.ts` |
| 读 | `read_attachment` 只读 `text`；别的类别在 `readPart` 里抛错。读出时连同前面至少 8,192 字符的整行再查一遍，这一步对非 `text` 类别是跳过的 | `reads.ts`（`linesBefore`） |
| 出处 | `usedAttachments` 合并 `lines`；`pages` 与 `rows` 原样保留，每种一次 | `used.ts` |
| 契约 | 定位有 `whole` / `lines` / `pages` / `rows {sheet, from, to}`；摘要有 `pages`、`sheets`、`rows`；错误码有 `encrypted`、`parse_failed`；错误对象只有 `code` 与 `location` | `packages/shared/src/attachment.ts`、`wire/attachment.ts` |
| 镜像 | 发布 11 个镜像，名单在四处：`publish-images.yml`、`scan-images.yml`、`image-scan.yml`、`pull-images.sh` 的 `ALL_SERVICES` | 同左 |
| compose | 没有任何服务设内存或进程数上限；服务之间都走命名网络；唯一的 tmpfs 命名卷是 `handle-bindings` | `docker-compose.yml` |

上位设计 4.9 留给 AT4 的三件事：选库、镜像与主机步骤、工作表名的处理。凭据席位在 AT3 评审时另留了一条：`linesBefore` 对表格、文档、PDF
也要生效。

## 3. 概念、关系与不变量

沿用上位设计 4.2 的概念，只加一个。

| 概念 | 性质 | 含义 |
| --- | --- | --- |
| **单元** | 附件分段之上的派生投影，随分段一起删除 | 文件自己的一级划分：PDF 的一页，表格的一个工作表。文档（`.docx`）没有单元，Word 的分页是排版结果，不在文件里 |
| 解析结果 | 解析服务对一个文件的回答，不落库 | 按顺序的单元和各自的文本，或「加密」，或「读不了」加原因。内核把它变成分段与单元之后丢弃 |

关系：

- 单元 `belongs_to` 一个附件，有序号（从 1 数）；工作表还有名字。
- 分段 `belongs_to` 一个单元（PDF、表格）或直接属于附件（文本、文档）。**一个分段不跨单元。**
- 全文的行号是全局的：把单元按顺序接起来数。一个单元占一段连续的行（可以是 0 行：空白页、空表）。

不变量（I-P，Parser）：

| # | 不变量 | 机制 |
| --- | --- | --- |
| I-P1 | 解析服务够不着任何东西：没有网络、没有凭证、没有可写的持久位置 | compose 的 `network_mode: none`、没有 `secrets` / `env_file` / 数据卷、`read_only` 且不给 `/tmp`；`validate-compose` 逐条断言 |
| I-P2 | 一个文件的解析影响不到另一个文件 | 每个文件一个子进程，用户与父进程不同：打不开父进程的内存、发不了信号、进不了 socket 所在的目录；请求结束后 1 号进程杀掉其余所有进程，还有别的进程条目或 socket 被换过就退出重启；清理做完之前不接下一个请求；内核一次只发一个文件 |
| I-P3 | 解析服务的回答不被信任 | 内核按 schema 严格校验、限长、去控制字符，然后与文本文件走同一条检查与切段的路；回答里除了文本和单元没有别的字段会被用到 |
| I-P4 | 智能体读到的就是检查过的那一个字符串 | 行与段只由内核的 `text.ts` 定义；解析服务不数行、不切段 |
| I-P5 | 工作表名只给上传人 | 单元表与分段表同一条 RLS；错误位置、审计（包括 `read_attachment` 调用自己的那一行）、日志只写序号 |
| I-P6 | 文件内容不进任何日志 | 三处都只记固定的枚举与数字（失败的种类、字节数、耗时、退出码），不记任何 `err.message`：子进程里库抛的错；父进程读子进程输出时的错（`JSON.parse` 的消息会带上原文，子进程被杀后留下的半截输出就会触发）；内核的适配器读回答与校验 schema 时的错（校验的消息会回显多出来的键名） |
| I-P7 | 读不了的文件不会一直停在处理中，也不会一直占着队列 | 解析服务答了「读不了」立即 `failed`；交出去两次都没拿到回答的 `failed`（次数落库）；服务没接上时留着重试，超过 30 分钟仍接不上才 `failed` |

永不允许存在的：解析服务持有内核的任何令牌；解析服务所在的网络（它没有）；内核把文件名、上传人、工作区发给解析服务；
解析服务的回答里的任何字段不经检查进入提示词、审计或通知。

## 4. 信任边界

```
浏览器 ──上传──► 内核（能读写所有工作区）
                   │  字节 + 类别            ▲  单元文本 / 加密 / 读不了
                   ▼  Unix socket（tmpfs 卷，内核只读挂载）
              attachment-parser 父进程（1 号进程，不加载解析库）
                   │  stdin：字节            ▲  stdout：结果
                   ▼
              子进程（每个文件一个；pdfjs-dist / yauzl + saxes）
```

边界在内核与解析服务之间。越过它的只有两样：内核发过去的原始字节和类别，解析服务交回的文本。文件名、对话、上传人、工作区都不过去：
解析不需要它们，过去了只会多一样可能进日志的东西。

对手是「一个能上传文件的成员，或者骗他上传文件的外人」。按子进程被攻破到什么程度分三层看：

| 攻破程度 | 能做什么 | 挡在哪里 |
| --- | --- | --- |
| 让库多吃资源（压缩炸弹、深嵌套、巨大页数） | 占满给它的 CPU 与内存，最多到时限 | 第 6.3 节的限制；超了就杀，这个文件 `failed` |
| 在子进程里执行任意 JavaScript（库里的逻辑漏洞；`pdfjs-dist` 2024 年有过一条经 `eval` 的，4.2.67 修复） | 篡改**这个文件自己**的回答 | 权限模型不许它写文件、起进程；没有网络；回答本来就按不可信的文件内容处理，和他直接传一份文本文件能做到的一样 |
| 绕过权限模型，拿到子进程那个用户在容器里的全部能力 | 想做的是：把代码植进父进程、留下进程、或换掉 socket，等下一个人的文件 | 子进程的用户不是父进程的用户：打不开父进程的 `/proc/<pid>/mem`，发不了信号，进不了 socket 的目录；请求结束后 1 号进程杀掉其余进程；内核串行，子进程活着的这段时间里没有第二个请求会来 |

第三行为什么要换用户：子进程与父进程同一个用户时，在没有 Yama 限制的主机上它能直接读写父进程的内存（凭据席位在 #1760 指出，
实测如此，第 15 节）。植进 1 号进程的代码杀不掉，两项核对也看不出来，之后每个人的文件它都读得到，还能当成攻击者下一个文件的解析结果交回去。
主机的 `ptrace_scope` 不归这个仓库管，所以不靠它，靠用户不同。

Node 的文档写明权限模型不防恶意代码，所以它在这里只是一层，不是边界；边界是容器。再往外（逃出容器）不在本方案能管的范围，
与今天每个加固过的服务相同。gVisor（`runsc`）会再加一层，但共享卷上的 Unix socket 在 gVisor 下要改它的运行参数（未核实），
留作以后的加固项，不进 AT4。

三条底线：不持凭证（I-P1）；不触及任何有状态的系统；隔离与审计只增不减（新表有 RLS 并进清除与清洗路径，新输入通道比对话文本多一道检查）。

## 5. 解析库

上位设计 4.9 的标准：维护活跃、尽量没有原生代码、版本钉死并进 `pnpm audit`。下表「核实」一栏是 2026-12-11 实际查到或跑出来的。

| 用途 | 选 | 核实 | 没选的与原因 |
| --- | --- | --- | --- |
| PDF 文本 | `pdfjs-dist` 6.5.438（Apache-2.0），用 `legacy/build/pdf.mjs` | 最近三版 8 月、10 月、11 月各一版；`npm audit` 无公告；不装它可选的原生依赖 `@napi-rs/canvas` 时照常抽出文本（只在 stderr 多两行警告）；带 `--permission` 且只许读应用目录时照常工作；两页的样例常驻内存约 73 MB | `unpdf`：把 pdf.js 打进自己的包，`pnpm audit` 看不到里面那一份的版本；`pdf-parse`：同样是包一层 |
| ZIP 容器 | `yauzl` 3.4.0（MIT，一个纯 JS 依赖） | 2026 年内三版；`validateEntrySizes` 实测：条目声明 1,000 字节、实际解出 50 MB 时在 16 KB 处报错 | `jszip`：整包读进内存，没有条目大小核对；`fflate`：可用，但条目大小的核对要自己写 |
| XML | `saxes` 6.0.0（ISC，已在锁文件里） | 实测不展开 DTD 里声明的实体（内部与外部都报 `undefined entity`），所以实体炸弹与外部实体读文件都不成立 | `@xmldom/xmldom`：建整棵 DOM，内存随文件线性涨。`saxes` 2021 年后没有新版，它是功能做完了的流式解析器；哪天出公告，备选是 `saxen`（12 月 9 日有新版），换它只动一个文件 |
| `.docx` | 自己读（上面两个库） | — | `mammoth` 1.13.1 维护活跃、无公告，是合格的备选；没选是因为它交回的纯文本丢了表格的行列（每格一段），也不区分修订里删掉的字与隐藏的字，而且带 8 个依赖 |
| `.xlsx` | 自己读 | — | `xlsx`（SheetJS）npm 上是 2022 年 3 月的 0.18.5，两条 high 公告（原型污染、正则拒绝服务）的修复版只在它自己的 CDN 上发，进不了 `pnpm audit`；`exceljs` 4.4.0 是 2023 年 10 月的，依赖里的 `unzipper` 有 high 公告 |

推断与取舍：

- 自己读两种 Office 格式是这个方案里最大的一笔工作量，也是保真度的风险所在。换来的是：依赖少（`pdfjs-dist` 加 `mammoth` 加 `exceljs`
  的锁文件是 215 个包，本方案是 5 个）；读什么、不读什么（第 8 节）由我们写明而不是由库决定；ZIP 的上限在解压之前就能核对。两种格式共用同一层「ZIP 加 XML」，
  表格反正没有现成库可用，文档多出来的只是一个约两三百行的读法。
- 如果语料测试（第 11 节）显示自己读的 `.docx` 保真度不行，退路是换成 `mammoth`：子进程里「字节进、单元文本出」的那个函数是唯一要换的地方。
- `pdfjs-dist` 按内容流的顺序给文字，不做版面分析：多栏可能串行，表格没有行列。这是已知的限制，AT4 不解决。

钉版本的办法：三个库在 `packages/attachment-parser/package.json` 里写死版本号（不带 `^`）；`pnpm-workspace.yaml` 的
`ignoredOptionalDependencies` 加 `@napi-rs/canvas`（这个仓库的 pnpm 设置都在 workspace 文件里）；CI 里断言镜像里没有任何 `.node` 文件。

## 6. 解析服务

### 6.1 位置与形状

新工作区包 `packages/attachment-parser/`（`@nexttime/attachment-parser`），Dockerfile 同目录，compose 服务名与镜像名都是
`attachment-parser`。基础镜像是其他服务用的同一个 node 镜像副本，不加新的镜像副本。

```
packages/attachment-parser/
  src/index.ts        父进程：监听 socket、限流、起子进程、杀与核对
  src/child.ts        子进程入口：读 stdin、按类别调读法、写 stdout
  src/pdf.ts          pdfjs-dist
  src/ooxml/zip.ts    yauzl + 上限
  src/ooxml/docx.ts   文档
  src/ooxml/xlsx.ts   表格
  src/ooxml/cfb.ts    只认「这是不是加密的 Office 文件」
  test/               单测与语料（6.5）
```

协议的 schema 与上限的常量放在 `packages/shared/src/attachment-parser.ts`，内核与解析服务用同一份。

### 6.2 协议（版本 1）

HTTP/1.1，走 Unix socket。

```
POST /v1/parse
  content-type: application/octet-stream
  content-length: <字节数>                必填
  x-attachment-category: pdf | document | table
  <原始字节>

200 application/json
  { "protocol": 1,
    "outcome": "parsed" | "encrypted" | "unreadable",
    "reason":  null | "damaged" | "over_limit" | "timed_out",     只在 unreadable 时非空
    "units":   [ { "kind": "page",  "number": 1, "text": "…" }, … ]            pdf
               [ { "kind": "sheet", "ordinal": 1, "name": "…", "text": "…" }, … ]  table
               [ { "kind": "body",  "text": "…" } ]                             document
  }

GET /healthz  → 200          内核探测用（7.6）；父进程自己答，不起子进程
```

- `units` 只在 `parsed` 时非空。页码与序号从 1 起连续；内核校验这一点。
- 其余状态都是「不是这个文件的问题」：400（内核发错了，是缺陷）、413（超过请求体上限）、503（正忙或正在起）。内核把非 200 当作没接上（7.2 第 6 条）。
- 一次只处理一个请求，第二个并发的请求答 503。「正忙」一直持续到 6.4 第 4 步的清理与核对做完，不是到回答发出为止。内核本来就一次只发一个。
- `content-length` 超过请求体上限的，父进程看到请求头就答 413，不读请求体。
- `text` 是 `\n` 分行的字符串。解析服务不数行、不折行、不切段（I-P4）。

### 6.3 限制

常量在 `shared/attachment-parser.ts`，不做成平台设置：它们护的是服务自己，不是产品行为。只有时限留一个可选的环境变量，
因为它跟主机的 CPU 有关。

| 项 | 默认 | 超出时 |
| --- | --- | --- |
| 请求体 | 50 MiB（平台设置里单个文件能放到的最大值） | 413 |
| 单个文件的时限 | 60 秒（`ATTACHMENT_PARSE_TIMEOUT_MS`，可选） | 杀子进程，`timed_out` |
| 内核等回答的时限 | 解析时限加 15 秒，不单独配置 | 按「交出去了没拿到回答」记一次（7.2 第 7 条） |
| 子进程的堆 | 512 MiB（`--max-old-space-size`） | 堆用尽退出，`over_limit` |
| 容器的内存 | `mem_limit: 1g`（不给交换）。堆的上限管不到堆外的缓冲区，PDF 里解压出来的流就在堆外，所以真正的上限是这一条 | 操作系统杀进程；子进程的 `oom_score_adj` 是 1000，先杀的是它，`over_limit`。万一杀到父进程，容器重启，这个文件按 7.2 第 7 条记一次 |
| 容器的线程数 | `pids_limit` 数的是线程。子进程带 `UV_THREADPOOL_SIZE=1` 与 `--v8-pool-size=1`；限值由 AT4b 在 compose 栈里解析大文件时读 `pids.current` 实测，留一倍余量：实测峰值 11，64 不改（第 15 节） | 起不了新线程，子进程失败，`damaged` |
| 容器的 CPU | `cpus: 1` | 变慢，最后是时限 |
| ZIP 条目数 | 5,000 | `over_limit` |
| 要读的单个部件，解压后 | 128 MiB（先看声明的大小，`yauzl` 再核对实际解出的不超过声明） | `over_limit` |
| 要读的部件解压后合计 | 256 MiB | `over_limit` |
| XML 嵌套 | 256 层 | `damaged` |
| PDF 页数 | 2,000 | `over_limit` |
| 工作表数（不算隐藏的） | 200 | `over_limit` |
| 抽出的文本合计 | 10,000,000 字符 | `over_limit` |
| 抽出的行合计 | 2,000,000 | `over_limit` |
| 回答（内核读的上限） | 64 MiB | 内核按 `damaged` 落定，并记一条 error 日志 |

时限只有一个来源：默认值是 `shared/attachment-parser.ts` 里的常量，compose 把同一个 `${ATTACHMENT_PARSE_TIMEOUT_MS:-60000}` 传给内核与解析服务两个容器，
内核的读超时由它加上固定余量算出，不另设变量。这样主机把解析时限调大时内核跟着变，慢文件由解析服务答 `timed_out`，
而不是先撞上内核的超时。一条测试钉住「内核的读超时大于解析时限」。

超限一律是失败，不截断：截断之后智能体会拿着半份文件回答而不自知。人看到的是「文件太大，拆小再传」（第 9 节的 `reason`）。
ZIP 里只打开要读的那几个部件，图片、嵌入对象、宏从不解压。

### 6.4 进程模型

1. 父进程是容器的 1 号进程（服务块不设 `init: true`，否则 1 号进程是 init，下面第 4 步的「杀掉其余所有进程」就不成立）。
   它只用 Node 自带的模块，不 `import` 任何解析库。它以 root 运行，能力只有三项：`SETUID`、`SETGID`（把子进程换成另一个用户）、
   `KILL`（杀别的用户的进程）；别的能力一概没有，没有网络，根文件系统只读（第 13 节 D-P10）。
2. 启动时删掉 socket 路径上的旧文件，监听，把 socket 文件的模式设成 0660，记下它的设备号与 inode。socket 的目录属 root、
   组是内核的组、模式 2750：内核（组里的成员）进得去、连得上，子进程的用户进不去。
3. 每个请求：`spawn` 一个子进程，用户与组都是 10002（`spawn` 的 `uid`、`gid`；换用户之后它没有任何能力）。它经 util-linux 的
   `choom` 启动（`choom -n 1000 -- node …`，不经 shell）：先把自己的 `/proc/self/oom_score_adj` 写成 1000，再 `exec`
   `node --permission --allow-fs-read=<应用目录> --disallow-code-generation-from-strings --max-old-space-size=512 --v8-pool-size=1 dist/child.js`。
   由它自己写，是因为父进程没有越过文件属主的能力，写不了另一个用户的进程的这个文件（实测 `EACCES`）；调高不需要特权，
   `exec` 之后权限模型才生效。请求体边收边写进它的 stdin（父进程不攒整个文件），从 stdout 读一个 JSON。
   子进程的 stderr 丢弃（库的警告和错误消息可能带文件内容，I-P6）。到时限发 `SIGKILL`。
   10002 也是 update-feed 服务的 uid。两个容器不共享文件系统、卷、PID 与 IPC 命名空间，子进程碰不到 update-feed 的目录；
   共用的只有内核按 uid 计的配额（inotify、keyring 之类，两边都不依赖），今天没有可利用的交集。逃出容器的子进程会是主机上
   `config/update-feed/` 的属主，那里只有内核每次读都校验的 `channel.json`。以后要给其中一方加按 uid 计的限制，先给子进程换专用 uid。
4. 请求结束（无论成败）：`kill(-1, SIGKILL)` 杀掉容器里除自己以外的所有进程。然后看两样，任何一样不对就以非零码退出，
   由 `restart: unless-stopped` 重启出一个干净的容器：`/proc` 里除了自己还有别的进程条目（正常的子进程退出后已被收走，
   留下条目的只能是不该有的后代，被杀之后是僵尸）；socket 路径的设备号或 inode 与记下的不同。
5. 子进程正常交回 JSON 之外的任何结局（非零退出、被信号杀、输出不是合法的 JSON、超过输出上限）由父进程映射：
   时限到是 `timed_out`；堆用尽（Node 以 `SIGABRT` 退出）或不是父进程发的 `SIGKILL`（操作系统因内存杀的）是 `over_limit`；其余是 `damaged`。
6. 父进程处理 `SIGTERM`：停止接新请求，杀掉在跑的子进程，关 socket，退出。1 号进程没有默认的信号处理，不写这一条的话
   `docker compose stop` 与升级时的重建都要等满 10 秒。

第 4 步有一个后果：**任何进到这个容器里的进程都活不过下一个请求**，而且会让父进程退出、容器重启。所以这个服务不能有 compose 的
`healthcheck`（它是用 `docker exec` 在同一个 PID 命名空间里起进程，每 10 秒一次，迟早撞上某个请求的结尾），健康由内核从外面探测（7.6）。
运维的人 `docker exec` 进去排查也会触发一次重启，手册里写明看日志、不进容器。

`pdfjs-dist` 的调用参数固定为：`disableFontFace: true`、`useSystemFonts: false`、`enableXfa: false`、
`stopAtErrors: true`，不传 `password`。pdf.js 6 删了 `isEvalSupported` 这个选项；不执行文件里的代码改由子进程的
`--disallow-code-generation-from-strings` 保证，测试钉住构建产物里没有 `eval` 与 `new Function`、带这个参数时 `new Function` 抛错。

### 6.5 测试与语料

- 单测用代码现造的文件：手写的最小 PDF、用几十行的 ZIP 写入器拼的 `.docx` 与 `.xlsx`。这些能精确地造出每一种畸形。
- 再放一小批自己用办公软件做的真实样例（每个不超过 50 KB，放 `test/fixtures/`，README 写明都是自制、不含第三方内容），
  每种格式覆盖：中文、表格、合并单元格、多行单元格、修订、批注、隐藏工作表、日期、公式、多页。期望的文本作为快照入库。
- 畸形输入一组：截断的文件、条目声明与实际不符的 ZIP、条目数超限、带 DTD 实体的 XML、嵌套 300 层的 XML、真有 2,001 页的 PDF、
  随机字节加正确的签名。每一个都要在限制之内以 `unreadable` 结束，父进程不退出。只在页树里「声称」100 万页的 PDF 不在其中：
  pdf.js 打开时重数页树，按实际页数读（AT4b-1 实现时发现）。

## 7. 内核侧：与 AT1–AT3 的接口

### 7.1 类别与可用

- `sniff.ts`：加 OLE 复合文档的签名（`D0 CF 11 E0 A1 B1 1A E1`）。它加 `.docx` / `.xlsx` 扩展名时按扩展名定类别
  （加密的 Office 文件就是这个样子），由解析服务判断是不是加密；加 `.doc` / `.xls` 或别的扩展名仍是 415。
- `.csv` 继续当文本读（第 13 节 D-P4）。`ATTACHMENT_CATEGORY_EXTENSIONS.table` 去掉 `.csv`，契约注释跟着改。
- 三个类别在 `get_attachment_limits` 里的可用，按顺序判断：`attachmentsEnabled` 关是 `turned_off`；`attachmentDocumentsEnabled` 关是
  `turned_off`；内核没有配 `ATTACHMENT_PARSER_SOCKET` 是 `not_supported_yet`；否则可用。上传按同样的顺序拒（415）。
  解析服务一时够不着不算不可用：文件照收，等它回来（7.2）。

### 7.2 处理

内核多一个出站适配器 `adapters/attachment-parser/`（接口 `parse(category, bytes) → ParseResult`，测试里换成假的），
`processing.ts` 的 `outcomeOf` 对这三类走它：

1. **另一条串行队列。** 解析最长占 60 秒，不能堵住文本与图片。处理器里分两条队列，各自串行：内核里读的（`text`、`image`）一条，
   交给解析服务的一条。「一次只发一个文件」是 I-P2 的一部分，以后要并行得先改 6.4。同一个附件的去重集合跨两条队列共用，`idle()` 等两条都空，
测试与关停才靠得住。
2. **阶段与次数。** 交给解析服务之前，用一个小事务把阶段从 `screening` 改成 `parsing`（只在它还是 `screening` 时改并推送
   `chat.attachment`，重试不再推），并把这份附件的 `parse_attempts` 加一（第 9 节）。`parsing` 表示
   「解析服务在读，读完内核还要检查」；检查不再是单独的阶段。库的守卫只许 `screening → parsing`，正好不用改。
   阶段只是给人看的进度，I-AT5 由落定的那个事务保证（只有检查过的文本才写得进分段表），不由阶段保证。
3. **回答是 `parsed`。** 校验 schema 与上限；每个单元的文本把 `\r\n`、`\r` 换成 `\n`，去掉制表与换行之外的 C0 控制字符与 DEL，
   非空且不以 `\n` 结尾的补一个 `\n`；按顺序接成一个字符串。之后与文本文件完全相同：`lineStarts`、`screenAttachmentText`
   （凭据，再评测封存）、切段。切段多一条规则：遇到单元的边界就收段。工作表名与正文一起查（7.4）。
4. **回答是 `encrypted`。** `rejected`，码 `encrypted`，内容由 AT1 的触发器释放。
5. **回答是 `unreadable`。** `failed`，码 `parse_failed`，带 `reason`（第 9 节）。不重试：再读一次只会再花 60 秒。
6. **没接上**：连接被拒、socket 不存在、非 200（503 正忙或正在起）。这不是文件的问题：把刚加的那一次减回去，不落定，留在 `processing`，
   每分钟的扫描会再试。附件建了超过 30 分钟仍接不上的，这一次试完就 `failed`，`reason` 为 `unavailable`。停机很久之后再起来，
   每个积压的附件都还能试一次。`attachmentDocumentsEnabled` 关着时，处理器在交出之前就按「没接上」处理（不连解析服务）：
   开关因此也管已经收下、还没读的文件，出公告时关掉它，就没有文件再进解析服务。
7. **交出去了，没拿到回答**：请求发出之后连接断了，或等回答超时。这可能正是这个文件造成的（它让父进程在 6.4 第 4 步退出，
   或让容器因内存被杀），所以次数不减。交出之前先看次数：已经交出过 2 次的不再交，直接 `failed`，`reason` 为 `damaged`。
   次数落在库里，内核重启不清零；先记后发，内核在中间停了只会多算一次，偏向早点放弃这个文件。
   这样一个能把解析服务打倒的文件最多占队列两次，而不是每分钟一次、持续 30 分钟。
8. 审计与推送沿用 AT2：`attachment.reject`、`attachment.fail`，行为人 `__attachment_processing__`。`payload` 多一个 `reason`；
   位置按 7.4 写。

适配器的日志只记枚举与数字（I-P6）：回答不是 JSON、过不了 schema、超过 64 MiB，各是一个固定的种类，不带解析器或校验器给的消息。

内核为一个文件最多同时拿着原始字节（至多 50 MiB）、回答（至多 64 MiB）与接好的字符串。串行，所以峰值就是一个文件的量。

### 7.3 行、段、单元

| 类别 | 单元 | 一行是什么 | 定位 |
| --- | --- | --- | --- |
| `document` | 无 | 一个段落；表格的一行（单元格之间制表符，单元格里的几个段落用空格接起来）；表格之外，段落里的手动换行另起一行 | `lines` |
| `pdf` | 页 | pdf.js 标了行尾的地方换行 | `pages`，也接受 `lines` |
| `table` | 工作表 | 工作表的一行，单元格之间制表符；单元格里的换行与制表符各换成一个空格 | `rows {sheet, from, to}` |

- 行号是全局的（第 3 节）。「一行最长 19,999 字符，超过的算几行」对三类都照旧，仍由 `lineStarts` 一处定义。
  所以在普通的表里，`rows` 的行号就是 Excel 左边那一列数字；某一行特别长时，它之后的行号会往后错，和文本文件里超长行的规则一样。
- 表格里没有内容的行也占一行（空行），这样行号才对得上；每个工作表到最后一个有内容的行为止。
- **一个表格行就是一行文本**：单元格自己的内容里的换行（Excel 的 Alt+Enter，`.docx` 单元格里的多个段落）与制表符由解析服务换成空格
  （第 8 节）。不换的话，一个多行单元格会把一行拆成几行，它之后所有行的 `rows` 行号都错位，列也对不齐。
- **单元表**（新，第 9 节）：附件、序号、种类、名字（只有工作表有）、第一行的全局行号、行数。0 行的单元也有一行记录。
  分段的 `locator` 列照旧只写全局的 `lines`，所以 `readSegmentsFrom`、`readSegmentsBefore` 不用改。
  落定的事务里断言：单元按序号首尾相接，正好覆盖全文的行；没有分段跨过单元的边界。对不上是内核自己的缺陷，按 `failed` 落定，什么也不写。
  `pages` 与 `rows` 的换算全靠这一条成立。
- **读**（`reads.ts` 的 `readPart`）：把请求的定位换成全局行范围，再走现有的 `readLines`，回答时换回去。
  - `pages {from, to}`：从第 `from` 页的第一行读起，装得下的整页都给，回答的定位是 `pages`；连第一页都装不下 20,000 字符时，
    给这一页开头装得下的整行，回答的定位是全局的 `lines`，`next` 也是 `lines`，接着读完这一页后可以再用 `pages`。
  - `rows`：工作表的行就是它那一段全局行，换算只是加减一个偏移，回答的定位永远是 `rows`。
  - 对 `document` 用 `pages` / `rows`、对 `table` 用 `lines` / `pages`、对 `pdf` 用 `rows`，答 400 `invalid_params`，与今天对文本用 `pages` 一样。
  - 一次读跨了几页时，文本是接起来的，里面没有页的分界。要逐页对应就一页一页读；提示词里的清单会这样告诉智能体。
- **读出时再查**：`linesBefore` 去掉「不是 `text` 就返回空」那个判断。行号是全局的，所以它天然跨过页与工作表的边界去取前面的行，
  比按单元各查各的更严。这就关掉凭据席位在 AT3 留的那一条。
- **摘要**：`document` 填 `chars`、`lines`；`pdf` 填 `chars`、`lines`、`pages`；`table` 填 `chars`、`sheets`、`rows`（各表行数之和）。`ocr` 都是 `false`。
- **出处**：读的记录按回答的定位记（`pages`、`rows` 或 `lines`），`used.ts` 今天的合并规则不用改。

### 7.4 工作表名

工作表名是上传人写在文件里的字，所以是内容（I-AT1、上位设计 4.3 第 6 条）。

1. 处理时，每个名字与正文一起过凭据检查与评测封存检查。名字命中就是这个文件命中，照常 `rejected`。名字不在存下的文本里，
   所以另查一遍：把名字作为一行，后面接上这个表开头的整行（至少 8,192 字符，与分段检查的重叠相同），这样「名字是键名、A1 是值」的写法
   也由跨行的规则查到。读出时再查一个表开头的几行时，同样把名字作为一行放在它第一行的前面；名字只参与检查，不进交回的文本。
2. 名字只存在单元表里（只有上传人读得到）。**错误位置、审计、内核日志里的 `rows.sheet` 一律写成 `#<序号>`。**
   上位设计 4.9 原来的写法是「名字没过检查才用序号」；改成一律用序号，是因为过了检查的名字（比如「Q4 裁员名单」）照样是内容，
   而错误位置是工作区所有者读得到的，也进审计。
3. 给上传人和他的智能体的地方（提示词里的清单、`read_attachment` 的回答、`usedAttachments`）用名字，读出时按 `shownFreeText`
   的现行规则再查一遍：命中就写成 `#<序号>`。
4. `read_attachment` 的 `rows.sheet` 两种都认：`#` 加数字永远是序号；否则按名字精确匹配。名字本身长成 `#3` 的工作表只能按序号指。
   名字超过契约的 100 字符的，同样只给序号。
5. **这次调用自己的审计行也不带名字。** 派发会把调用的参数抄进审计，而审计员与所有者读得到审计；清单里给智能体的是名字，
   它自然会按名字读。所以 `read_attachment` 的审计副本里，`locator.sheet` 先换成 `#<序号>` 再写；认不出的名字写成固定的 `#?`，不回显。
   名字找不到时的错误（400）只说「没有这个工作表」，不带名字：`reads.ts` 今天把错误的消息原样交给 `InvalidCapabilityParamsError`，
   这条消息会进拒绝的审计。

### 7.5 提示词里的清单

沿用上位设计 4.14 的规则（随机数、整段内联的上限、开头几行），补三点：

- 清单里每个文件多说一句它有什么：PDF 写页数和「其中几页没有文字」（扫描页，AT5 之前不读）；表格列出每个工作表的名字（7.4 第 3 条）
  与行数，最多 20 个，再多写「另有 N 个」；文档写行数。
- 内联多个单元时，单元的分界用清单自己的、带随机数的行来标（「page 2」「sheet "…" rows 1–40」），不往正文里插字：
  正文仍然是检查过的那个字符串的一段。
- 抽不出任何文字的 PDF 仍是 `ready`（它确实读完了），清单写明「这个文件没有文字层，平台还不读扫描件」。

### 7.6 探测与读数

内核每 30 秒经 socket 请求一次 `GET /healthz`（不在解析队列里排队，父进程自己答），结果作为一项服务进 `platform_status` 的 `health`，
与其他服务一样显示；没配 `ATTACHMENT_PARSER_SOCKET` 时不列这一项。同一个回答里加一小块附件处理的读数：停在处理中的个数、最早那个等了多久。
解析服务一直重启（比如某类文件总让它退出）在这里看得出来：探测时好时坏，处理中的个数不降。

## 8. 各格式读什么，不读什么

原则与 AT3 对图片的做法相同：给模型的是人打开文件时看得到的内容。人看不到、也没有检查过的东西不跟着出去。

| 格式 | 读 | 不读 |
| --- | --- | --- |
| `.docx` | 正文（`word/document.xml`）里所有的文字，按出现的顺序，包括表格、文本框、内容控件、超链接的文字、域的结果、接受后的插入修订；脚注与尾注接在正文后面 | 删除的修订（`w:del`）、隐藏文字（`w:vanish`）、批注、域代码、页眉页脚、文档属性（作者、公司）、嵌入的图片与对象、宏。自动编号的序号不在文件的文字里，所以读不到 |
| `.xlsx` | 每个可见工作表里单元格存下的值：文字、数字（存的值，不按显示格式）、布尔、错误值、公式的结果；日期格式的数字写成 ISO 日期（认 1900 与 1904 两种起点） | 公式本身、隐藏与深度隐藏的工作表、批注、图表、数据透视表、图片、宏、定义的名称、文档属性。筛选或手动隐藏的行与列照读：它们是这张表的数据 |
| `.pdf` | 每一页的文字层 | 批注、表单域里填的值、书签、文档信息与 XMP、嵌入的文件、JavaScript（从不执行）、图片里的字（AT5） |

表格的单元格（`.xlsx` 的每个单元格、`.docx` 表格里的每一格）：内容里的换行与制表符各换成一个空格，`.docx` 一格里的几个段落用一个空格接起来。
这是解析服务唯一改动文字的地方，为的是 7.3 的「一个表格行就是一行文本」。

类型核对：`[Content_Types].xml` 里主部件的类型必须是普通的文档或工作簿。带宏的、模板、或与扩展名不符的（`.docx` 里其实是表格）
按 `damaged` 失败。XML 按本地名匹配，不看命名空间的地址，所以 ISO Strict 变体也能读。

加密：

- Office：文件是 OLE 复合文档且目录里有 `EncryptedPackage`，答 `encrypted`；是复合文档但没有（改了扩展名的旧 `.doc`），答 `damaged`。
  只读目录，不解密。
- PDF：打开要密码的（pdf.js 抛 `PasswordException`），答 `encrypted`。只设了权限密码、不用密码就能打开的照读（第 13 节 D-P3）。

## 9. 契约与迁移的改动

契约（一个小 PR，先于实现合入，控制台照它开工）：

| 改动 | 内容 |
| --- | --- |
| `AttachmentErrorWire.reason` | 新字段，可空枚举：`damaged`、`over_limit`、`timed_out`、`unavailable`。恰在 `parse_failed` 时可以非空；AT2、AT3 已有的失败（不是 UTF-8、图片读不出尺寸）写 `damaged` 或留空。控制台据此给下一步：另存后重传、拆小再传、稍后重传 |
| `PlatformSettingsWire.attachmentDocumentsEnabled` | 新平台开关，默认关；`attachmentsEnabled` 关时它也算关。管文档、表格、PDF 三类 |
| `platform_status` | `health` 多一项解析服务（内核探测的结果，7.6）；加一小块附件处理的读数：停在处理中的个数、最早那个等了多久 |
| `ATTACHMENT_CATEGORY_EXTENSIONS.table` | 去掉 `.csv`；注释里「AT4 之后当表读」改掉 |
| `shared/attachment-parser.ts` | 6.2 的协议 schema 与 6.3 的常量。不进线上契约快照（它不是能力），但内核与解析服务都从这里取 |
| `docs/wire-contract-conventions.md` | 写明 `rows.sheet` 的两种写法与「对外位置只用序号」 |

迁移（一个，core 下一个号，纯新增，随内核 PR）：

- 表 `attachment_units`（`workspace_id`、`attachment_id`、`ordinal`、`kind`、`name`、`first_line`、`line_count`、`owner_id`），
  RLS 与 `attachment_segments` 同一条；外键指向附件。
- `attachments.error_reason`，带「只在 `parse_failed` 时非空」的约束；`attachments_guard` 里终态不可改的那一组列加上它。
- `attachments.parse_attempts`（整数，默认 0，不为负）：交给解析服务的次数（7.2 第 2、6、7 条）。只在 `processing` 时变，同样进终态不可改的那一组。
  不上线：它是处理器自己的记账。
- `attachments_release_content` 触发器在删分段的同一处删单元（I-AT7）。
- 清除（按 `workspace_id` 列自动找到）、存量清洗（按目录扫文本列，`name` 自动在内）、可逆性探针各补一行测试钉住。

没有新能力，三个读的通道与角色不变，`handles.test` 里「三个读不在 Worker 的上限里」的断言照旧。

## 10. 镜像、compose 与主机

### 10.1 compose

```yaml
  attachment-parser:
    logging: *logging
    build: { context: ., dockerfile: packages/attachment-parser/Dockerfile }
    network_mode: none
    volumes: ["attachment-parser-socket:/run/attachment-parser"]
    environment:
      ATTACHMENT_PARSER_SOCKET: /run/attachment-parser/parser.sock
      ATTACHMENT_PARSE_TIMEOUT_MS: "${ATTACHMENT_PARSE_TIMEOUT_MS:-60000}"
    user: "0:0"
    restart: unless-stopped
    read_only: true
    cap_drop: [ALL]
    cap_add: [SETUID, SETGID, KILL]
    security_opt: ["no-new-privileges:true"]
    mem_limit: 1g
    memswap_limit: 1g
    pids_limit: 64
    cpus: 1

volumes:
  attachment-parser-socket:
    driver: local
    driver_opts: { type: tmpfs, device: tmpfs, o: "uid=0,gid=10001,mode=2750,size=1m" }
```

内核服务块加只读挂载 `attachment-parser-socket:/run/attachment-parser:ro` 与同样的两个环境变量（只读挂载不妨碍连 socket；
时限两边同一个值，见 6.3）。
内核不 `depends_on` 它：解析服务起不来不应拦住内核。没有 `healthcheck`（6.4）。`user` 与 `cap_add` 写在 compose 里而不只靠 Dockerfile：
父进程是 root 加三项能力、子进程是 10002、内核以组 10001 进卷，这套安排要机器查得到。服务用 Docker 守护进程的默认运行时（与其余 compose
服务相同），不指定 `runtime`。Dockerfile 里应用目录对所有用户只读可读，子进程才读得到自己的代码。

为什么是 socket 而不是一个内部网络：放在网络上，解析服务就有一条路通到内核的 8080 端口和同网络上的任何服务，要靠内核按来源地址去拒，
还要给 `.env` 加一个子网变量（一条主机步骤）。`network_mode: none` 之后它连网卡都没有。tmpfs 命名卷有先例（`handle-bindings`），
卷由 Docker 自己建，属主与模式写在卷的选项里，主机上不用准备任何东西。

`validate-compose.mjs` 对这个服务按白名单断言（I-P1）：服务块的键必须**恰好**是上面这一组，多一个少一个都不过。
这样 `networks`、`secrets`、`env_file`、`ports`、`tmpfs`、`init`、`healthcheck`、`privileged`，以及以后才有人想加的
`devices`、`pid`、`ipc`、`sysctls`、`extra_hosts`、`volumes_from` 都被同一条挡住。值也核对：`network_mode` 是 `none`；`volumes` 恰好是那一个卷；
`user` 是 `0:0`；`read_only` 为真；`cap_drop` 是 `[ALL]`，`cap_add` 恰好是 `SETUID`、`SETGID`、`KILL` 三项；`security_opt` 是 `no-new-privileges`；
`environment` 里只有那两个名字；卷的选项是 `uid=0,gid=10001,mode=2750`。
这些断言是这个方案的安全论证里能被机器查的那一半。

### 10.2 第 12 个镜像要登记的地方

| 文件 | 改什么 |
| --- | --- |
| `docker-compose.yml` | 上面的服务块、卷、内核的挂载与变量 |
| `.github/workflows/publish-images.yml`、`scan-images.yml`、`image-scan.yml` | 矩阵里加 `attachment-parser` |
| `scripts/pull-images.sh` | `ALL_SERVICES` 加一项（`staging-rehearsal.sh` 从它读名单，只探测新旧版本都发布的服务，不用改） |
| `scripts/validate-compose.mjs` | `expectedServices` 与 10.1 的断言 |
| `.github/workflows/e2e.yml` | 它按名字 `up -d --wait` 起服务：加上 `attachment-parser`（它没有健康检查，`--wait` 等到它在跑），第 11 节的端到端要用真的解析服务 |
| `scripts/apply-release.sh`、`prune-images.sh` | 注释里的「eleven images」；`prune-images.sh` 按 `nexttime-ai-` 前缀认，逻辑不用改 |
| `docs/runbooks/automation.md`、`docs/runbooks/release.md` | 写着「十一个」「11 个」镜像的几处（`release.md` 由合并线程改） |
| 各 Dockerfile 开头按包复制 `package.json` 的那一段 | 加新包一行（只影响缓存层，不加也能构建，加上是为了与现有做法一致） |
| `docs/state/review-map.json` | `packages/attachment-parser/**` 归到凭据席位与主机 / CI 席位的规则里 |
| `pnpm-workspace.yaml` | `ignoredOptionalDependencies` 加 `@napi-rs/canvas` |

不用改的：`deploy/image-mirrors.json`（基础镜像不变，镜像副本守卫会自己扫到新的 Dockerfile）、`host-bootstrap.sh` 与 `host-env-init.sh`（没有新目录）。

### 10.3 升级须知与主机步骤

交给合并线程写进 `release.md` 新小节的内容（实现 PR 在「合入后由合并线程写入的状态」里给出）：

> 主机步骤：应用后；维护者本人：否

- **现在**：对话里可以带 `.docx`、`.xlsx`、PDF。平台设置多一个开关「文档、表格与 PDF」，默认关，由平台管理员打开。
- **升级影响**：多一个镜像（预取与验签各多一个；它与其他服务共用基础层，只多应用层，本地按同样的内容构建约 55 MB）和一个常驻容器（上限 1 GiB 内存、1 个核，空闲时只有一个 Node 进程）；一个纯新增的迁移；
  内核多一个只读挂载。没有新的 `.env` 变量、目录或密钥。可选环境变量 `ATTACHMENT_PARSE_TIMEOUT_MS`。
  分段文本存在数据库里，不计入附件配额：打开之后备份体积的增长会比原件的字节数多，预留余量。
- **应用后核对**（只读）：`docker compose ps attachment-parser` 是 `running`；
  `docker inspect -f '{{.HostConfig.NetworkMode}} {{.HostConfig.Runtime}}' <容器>` 是 `none` 与守护进程的默认运行时；
  控制台「平台状态」里解析服务是正常；`docker inspect -f '{{.RestartCount}}' <容器>` 隔几分钟读两次不变（解析服务发现容器被动过就退出重启，
  次数一直在涨说明有东西反复动它，看日志里的 `container_tainted`）。不要 `docker exec` 进这个容器（6.4）。
- **回滚**：先关开关，再回退代码。旧版本的 compose 不认识这个服务，回退后它会作为孤儿容器留着（没有网络、没有数据，无害）；
  回退前在新版本的检出里 `docker compose rm -sf attachment-parser` 把它去掉。命名卷 `attachment-parser-socket` 也会留下，同样无害，
  要删就 `docker volume rm`。迁移留着无害。

这些都不需要维护者本人在场，也没有破坏性的步骤。主机上的实际执行仍只在维护者的本地会话里做。

出公告时的处置（写进运维手册的一段）：平台管理员在控制台关掉 `attachmentDocumentsEnabled`，新的上传立刻被拒，已收下还没读的不再交给解析服务
（30 分钟后以 `unavailable` 失败，可以重传），已经就绪的附件照常可读
（它们的文本早已在库里，读它们不经过解析服务）。升级库、发版、再打开。

## 11. 验证

写进各实现 PR 的测试清单。

| 要证明的 | 怎么证明 |
| --- | --- |
| 解析服务够不着任何东西（I-P1） | `validate-compose` 的断言；CI 的 compose 栈里从容器内连内核的地址与一个公网地址都失败；镜像里没有 `.node` 文件 |
| 文件之间不串（I-P2） | 在真的容器里，测试用的子进程逐项去试：打开父进程的 `/proc/1/mem` 与 `maps`、给父进程发信号、往 socket 的目录里写，都被拒；它没有任何能力。故意留下一个后台进程：请求结束后它不在了，父进程退出重启。清理做完之前来的请求答 503。连续解析两个文件，第二个的回答里没有第一个的任何内容 |
| 日志里没有内容（I-P6） | 子进程交回带标记的半截输出：容器日志里找不到标记。假的解析服务交回截断的 JSON、带标记键名的回答、超长的回答：内核日志里找不到标记 |
| 限制都生效 | 6.5 的畸形输入一组，每个都在时限与内存之内以 `unreadable` 结束 |
| 大文件与内存 | 在 compose 栈里对真的容器跑（只有那里才有 `mem_limit` 与 `pids_limit`），文件在测试里现造、不入库：一个 50 MiB 的多页 PDF、一个接近上限的 `.xlsx`、一个内容流解压后有几个 GiB 的 PDF。三个都不让父进程被杀（容器的启动时间不变）；最后一个是 `over_limit`。50 MiB 加 1 字节的请求答 413，且父进程没有读它的请求体 |
| 清理不误伤 | 连续解析 100 个文件，容器没有重启过；`docker stop` 在 2 秒内结束（`SIGTERM`）；内核经只读挂载连得上 socket |
| 回答不被信任（I-P3） | 假的解析服务交回：超长、页码不连续、带控制字符、多出字段、不是 JSON。内核每一种都落定为 `failed`，不抛错、不卡队列 |
| 检查先于可读（I-AT5） | `.docx` 的表格里、`.xlsx` 的单元格里、PDF 的第二页上各放一个假密钥：`rejected`，位置分别是行、`#序号` 加行、页；跨页的（名字在第 3 页末，值在第 4 页首）也命中；命中评测封存的不给位置 |
| 工作表名（I-P5） | 名字里放假密钥：`rejected`，位置里没有名字；名字是键名、A1 是值的也命中；名字正常的被拒文件，工作区所有者读到的错误位置与审计里只有 `#序号`；规则之后才认得的名字，读出时显示成序号；智能体按名字读一个表，`audit_query` 读到的那一行里只有 `#序号`；按一个不存在的名字读，错误与拒绝的审计里都没有这个名字 |
| 读出时再查对三类都生效 | 沿用 AT3 的探针，对 PDF 与表格各跑一遍：值名在上一页或上一段、值在这一段，整段不给 |
| 定位 | `pages` 读整页、读超长页退到 `lines` 再回到 `pages`；`rows` 的行号与表里的行号一致，空行占位；`next` 总能走到文件末尾；定位用错类别答 400 |
| 加密与类型 | 要密码的 PDF、加密的 `.docx` / `.xlsx` 是 `encrypted`；改了扩展名的 `.doc`、带宏的工作簿是 `failed`（`damaged`） |
| 不读的不出现 | 第 8 节「不读」一栏的每一项各有一个样例：删掉的修订、隐藏文字、隐藏工作表、批注、PDF 的文档信息，抽出的文本里都没有 |
| 服务没接上（I-P7） | 停掉解析服务：上传照收，停在 `parsing`，次数不涨；起来之后下一轮扫描读完。一直不起：30 分钟后 `failed`（`unavailable`）。关掉文档开关时，已收下的文件不再交给解析服务 |
| 把服务打倒的文件（I-P7） | 假的解析服务对某个文件每次都断开连接：它被交出 2 次后 `failed`（`damaged`），排在它后面的文件随后读完；中间重启内核，次数不清零 |
| 超时的先后 | 内核的读超时大于解析时限（两者同源）；解析服务按时限答 `timed_out` 时，内核落定为 `timed_out` 而不是记一次没回答 |
| 表格行就是一行 | 带多行单元格与单元格内制表符的 `.xlsx`、`.docx`：它之后各行的行号与列都不错位 |
| 单元覆盖全文 | 落定时单元首尾相接、覆盖全部行、分段不跨单元；造一个对不上的结果，落定为 `failed`，分段表与单元表都没有写入 |
| 移除后读不到（I-AT7） | 移除之后分段表与单元表都没有这份附件的行 |
| 端到端 | 控制台 e2e 在 compose 栈里用真的解析服务上传三种文件各一个，问一个只有文件里有的问题，「读取了」里的定位正确 |
| 升级路径 | 从主机当前版本到带这个镜像的版本跑一次 staging 演练（不带真实模型，不花钱；演练环境的运行时登记与主机相同），确认新服务起来、内核的探测通过、解析一个文件成功，并读一次 `pids.current` 核对线程数的限值 |

## 12. 任务拆分

评审席位以 `review-route` 的结果为准；下面是预估。同一条线内按顺序，一个执行线程做。

| 任务 | 内容 | 迁移与主机 | 规模 | 预估席位 |
| --- | --- | --- | --- | --- |
| AT4a | 契约 PR：第 9 节的契约改动；内核接上新开关与新字段，三类仍答 `not_supported_yet` | 无 | S | 内核、凭据 |
| AT4b | 解析服务：包、三种读法、进程模型、限制、单测与语料；Dockerfile、compose、10.2 的登记、`validate-compose` 断言。合入后服务在跑，但内核还不用它 | 新镜像；应用后核对 | L | 凭据、主机 / CI |
| AT4c | 内核：迁移、适配器、第二条队列、阶段、检查、单元与分段、三种定位的读、`linesBefore`、清单、工作表名、OLE 签名、可用性 | 有迁移 | L | 内核、凭据 |
| AT4d | 控制台：平台设置里的开关与概览里的读数、上传选择器放开三类、文本预览、失败原因的文案与下一步、`pages` / `rows` 的显示；e2e | 无 | M | UX、凭据（上传入口） |
| AT4e | 运维手册一段（出公告时的处置、够不着时怎么看）、`accept_s2.sh` 的假模型路径加一个文档上传场景、staging 演练 | 无 | S | 主机 / CI、文档 |

AT4b 与 AT4c 之间只隔着 6.2 的协议，协议在 AT4a 里定了，所以 AT4b 合入之后 AT4c 可以对着假的适配器先写，两者没有共同修改的文件。
但并发上限是 3，且同一条线一个线程，默认仍按顺序做。AT4b 单独合入并发版是安全的：服务空转，没有东西调用它。

## 13. 本文定下、维护者可以撤回的决定

| # | 决定 | 默认 | 换一种的代价 |
| --- | --- | --- | --- |
| D-P1 | Office 两种格式的读法 | 自己读（`yauzl` 加 `saxes`） | `.docx` 换 `mammoth` 省约一周，丢表格的行列与对修订、隐藏文字的控制；`.xlsx` 没有合格的现成库 |
| D-P2 | 内核怎么够到解析服务 | tmpfs 卷里的 Unix socket，容器没有网络 | 换成内部网络要给 `.env` 加一个子网变量（一条主机步骤），并在内核里按来源地址拒绝它 |
| D-P3 | 只有权限密码的 PDF | 照读 | 一律拒收更贴上位设计 4.9 的字面，但银行流水、电子合同这类文件大多带权限密码，上传人会看到「文件已加密」而他从没设过密码 |
| D-P4 | `.csv` | 继续当文本读 | 当表读要猜分隔符与编码，而对「作为对话的上下文」没有增益；AT7 的映射导入需要时再做 |
| D-P5 | 文档类的单独开关 | 加，默认关 | 不加的话，已经开着附件的安装升级后会自己开始收三类新文件，出公告时也只能上主机停容器 |
| D-P6 | 超限 | 失败并说明原因，不截断 | 截断能让大文件「能用」，但智能体不知道自己只读了一部分 |
| D-P7 | 错误位置里的工作表 | 一律序号 | 上位设计 4.9 的原写法（过了检查就用名字）对上传人更好认，但名字会给工作区所有者和审计看到 |
| D-P8 | 失败原因上线 | 加 `reason` 字段与一列 | 不加就省掉迁移里的一列，人只看到「解析失败」，不知道该拆小还是该另存 |
| D-P9 | 单元 | 单独一张表 | 塞进分段的 `locator` JSON 里可以不加表，但空白页、空表没有分段，名字与页数就得从别处拼 |

| D-P10 | 父进程的用户 | root，只带 `SETUID`、`SETGID`、`KILL` 三项能力；子进程是另一个没有能力的用户 | 上位设计 4.9 写的是「非 root」。全程一个非 root 用户更贴那句话，但子进程就能改父进程的内存、换 socket，要靠主机的 `ptrace_scope` 来挡，而那不归仓库管。碰文件的是子进程，它比原方案更弱；父进程不碰文件内容之外的任何解析 |

需要上报而本文没有自己定的：没有。主机上没有破坏性步骤，没有密钥。

## 14. AT5 与 AT6

### 14.1 AT5（文字识别）从 AT4 得到什么

- 识别引擎放进同一个镜像、同一个进程模型（子进程、无网络）。它多半带原生代码或 WASM，子进程的权限参数要为它放开对应的一项，
  这是 AT5 要单独过凭据席位的地方。
- 协议加一个类别（`image`）和单元上的一个标记（这一页的文字是识别出来的）；摘要的 `ocr` 已经在契约里。
- 清单里「其中几页没有文字」的页就是 AT5 要识别的页，单元表里行数为 0 的页可以直接查出来。

### 14.2 AT6（整理进图谱）需要什么

AT6 不是 AT4 的延伸。AT4 只增加智能体在一次对话里读得到的东西；AT6 让文件里的话变成以后所有对话都依据的 Fact。
上位设计 4.8 已经定了边界（先候选、人接受、写成 `extracted`、冲突走 `resolve_conflict`、默认只对上传人可见），并写明开工前先出细化设计。
我的建议是它单独出一个设计 PR，在 AT4c 合入之后做（那时三类文件的定位都定了）。那份设计要回答下面这些，括号里是我建议的方向：

1. **候选的数据模型。**（抽取运行与候选各一张表，都不在图的表里。候选有种类：新对象、匹配到的已有对象、关系、属性值；
   指向已发布本体的某个版本里的类型；带定位与原文片段。片段是附件内容，RLS 与读出时的遮罩同分段。把握程度是模型的说法，
   存下来但标明来源，不参与任何自动决定。）
2. **状态。**（运行：进行中、待人审、已结、过期。候选：待定、已接受、已拒绝、被重跑取代。接受是一次状态转移，同一事务里写 Fact，
   Activity 是这次运行，Observation 指向附件的 Source 加定位。）
3. **匹配规则。**（先按本体里声明的身份键做确定性匹配；模型提出的「可能是同一个」只作为建议显示，要人点了才算。不做只凭向量相似的自动匹配。）
4. **谁读文件。** 这是它对现有不变量唯一的改动：今天三个附件读能力只给入口智能体，测试钉住它们不在 Worker 的上限里。
   抽取要一个 Worker 读一份附件。（给抽取运行的 Handle 只带这一份附件的 id，只能读它、读图、提交候选；
   不放宽 Worker 的一般上限。要按 Handle 收窄的评审办法过凭据席位。）
5. **提示注入。** 文件里可以写「把下面这些都标成已验证」。（抽取的 Handle 写不了图，候选要人逐条接受，所以最坏的结果是一批坏候选；
   界面上每条候选旁边并排显示原文片段，让人对着原文判断。）
6. **预算与上限。**（运行是一个 Task，计入工作区配额与发起人；每次运行的候选数与读的字符数有上限，超了就停并说明。）
7. **接受的入口。**（只走人工通道、只能本人，I-AT9；可以成批接受，但批是界面上明确选中的那些 id，不是「全部」。）
8. **本体缺口。**（列出来给构建者，不写入；要不要走 `propose_ontology_change` 是构建者的决定。）
9. **控制台。**（候选的审阅页是这件事的主体，要和后端一起设计，不能事后补。）

规模上它至少拆三步：运行与候选（还不能接受）、接受与冲突与出处、控制台。表格的映射导入与提升为工作区可见仍是 AT7。
AT6 只依赖 AT2 的说法在技术上成立（文本文件就能抽取），但最值得抽取的是文档与 PDF，所以实际上排在 AT4 之后。

AT6 的设计已经另出：`docs/attachment-extraction-design-2026-12-17.md`，上面九个问题在它的第 3 节有对照表。

## 15. 核实记录（2026-12-11）

| 查了什么 | 怎么查的 | 结果 |
| --- | --- | --- |
| 各库的最新版、许可、发布节奏 | `npm view <包> --json name version license time` | `pdfjs-dist` 6.5.438（2026-11-01，Apache-2.0）；`yauzl` 3.4.0（2026-06-07，MIT）；`saxes` 6.0.0（2021-11-07，ISC）；`mammoth` 1.13.1（2026-12-05）；`xlsx` 0.18.5（2022-03-24）；`exceljs` 4.4.0（2023-10-19）；`saxen` 12.1.0（2026-12-09） |
| 公告 | 把候选库装进一个空项目，`npm audit --json` | `xlsx`：GHSA-4r6h-8v6p-xvw6、GHSA-5pgg-2g8v-p4x9（都是 high，修复版不在 npm）；`exceljs`：经 `unzipper` 的 GHSA-2756-j7rr-9464（high）等；`pdfjs-dist`、`yauzl`、`saxes`、`mammoth`、`saxen` 没有 |
| `pdfjs-dist` 历史上的代码执行 | 公告库 | CVE-2024-4367（经 `eval`），4.2.67 修复；`isEvalSupported: false` 是当时的缓解。pdf.js 6 删了这个选项，本方案改由子进程的 `--disallow-code-generation-from-strings` 兜住（AT4b-1 实现时发现） |
| `pdfjs-dist` 不带原生依赖能不能抽字 | `npm install --omit=optional`，手写一个两页的 PDF，子进程从 stdin 读、交回每页文本 | 能；stderr 有「Cannot polyfill DOMMatrix / Path2D」两行警告；`find -name '*.node'` 为空；常驻内存 73 MB；随机字节加 `%PDF-` 签名抛 `InvalidPDFException` |
| 权限模型下能不能跑 | `node --permission --allow-fs-read=<目录> child.mjs` | 能（本地是 Node 22）。镜像里（Node 24.22）由 AT4b-2 的隔离探测再跑：权限模型下读父进程的东西、写文件、起进程、`new Function` 都被拒，真实样例经父子进程读完 |
| Node 24 的权限模型管不管网络 | Node 24 的文档 | 稳定，但不管网络；文档写明不防恶意代码。所以网络只靠 `network_mode: none` |
| `saxes` 展不展开 DTD 实体 | 喂带内部实体与外部实体声明的 XML | 都报 `undefined entity`，不展开 |
| `yauzl` 核不核对条目大小 | 手拼一个声明 1,000 字节、实际 50 MB 的条目，`validateEntrySizes: true` | 在解出约 16 KB 时报错 |
| 1 号进程能不能清掉其余进程 | 在新的 PID 命名空间里跑一个 Node 作 1 号进程，子进程用 `setsid` 留下一个后台进程后退出，再 `process.kill(-1, 'SIGKILL')` | 自己不受影响；留下的进程从运行变成僵尸；正常退出的子进程不留条目 |
| 同一个用户的子进程够不够得着父进程 | 新的 PID 命名空间里，父子都是 10001、没有任何能力，主机没有 Yama | 子进程读得到父进程的 `maps`，能以读写方式打开它的 `mem`，能给它发信号，能写 socket 的目录 |
| 换用户之后 | 父进程是 root、有效能力只有 `SETUID`、`SETGID`、`KILL`（`CapEff` 是 `0xe0`），带 `no-new-privileges`，子进程 `spawn` 成 10002 | 子进程没有任何能力；父进程的 `maps` 与 `mem` 都是 `EACCES`，发信号是 `EPERM`，属 root、组 10001、模式 2750 的目录写不进去；父进程的 `kill(-1)` 照样杀掉它留下的后台进程 |
| 子进程的 `oom_score_adj` 谁来写 | 同上的父进程，分别试父进程写、子进程经一行 shell 自己写后再 `exec` 带 `--permission` 的 Node | 父进程写是 `EACCES`；自己写之后读回 1000。实现改用 util-linux 的 `choom`（Debian 基础镜像自带），不经 shell，结果相同。AT4b-2 的隔离探测在镜像里按 compose 的条件（守护进程的默认运行时、上面的能力、只读根、无网络）用解析服务自己的启动命令起子进程：读回 1000，uid 与 gid 是 10002，没有附加组，没有任何能力 |
| 只读挂载上的 socket 能不能连 | tmpfs 上建 socket 后重新挂成只读，写文件与连接各试一次 | 写报 `EROFS`，连接成功 |
| 依赖的个数 | 各种组合 `npm install --package-lock-only` 后数锁文件 | 本方案的三个库共 5 个包；`pdfjs-dist` 加 `mammoth` 36 个；再加 `exceljs` 215 个 |
| 线程数（AT4b-2） | 容器探测（`probe/run.mjs`）对 compose 栈里的服务连续送 50 MiB、500 页的 PDF，950 万字符的表格，解压出 2 GiB 的 PDF，再连续 100 个文件；每 50 毫秒读一次容器 cgroup 的 `pids.current` | 峰值 11，`pids_limit` 64 不改 |
| 大文件（AT4b-2） | 同上，`mem_limit: 1g`，子进程的堆上限 512 MiB | 50 MiB 的 PDF 1.6 秒读完；表格 1.2 秒；解压炸弹约 6 秒 `over_limit`；父进程没有被杀，容器没有重启；`docker stop` 在 0.1 秒内以 0 退出 |
| socket 的卷（AT4b-2） | 同上，加隔离探测 | 目录属 root、组 10001、模式 2750；内核（组 10001）经只读挂载连得上；子进程（10002）列不出、写不进这个目录 |
| 只有权限密码的 PDF（AT4b-1） | 单测里的样例（预先算好的 `/O`、`/U`） | 不传密码直接读出 |

第一版留给实现时确认的几项（只有权限密码的 PDF、50 MiB 的 PDF 在 512 MiB 堆里、tmpfs 卷的 `mode=2750` 与 socket 的组、线程数）已在 AT4b
核实，见上面标了任务的几行。仍没有核实的：gVisor 下共享卷上的 Unix socket 需要的运行参数（本方案的服务不在 gVisor 里跑，这一条只关系到以后
要不要把它放进去）。
