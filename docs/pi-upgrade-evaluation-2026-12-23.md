# pi 升级评估：1.1.0 → 1.11.0（2026-12-23）

> 带日期的评估与方案，不是现状。核对基线：`main` 提交 `9654594`，`pi.version` = 1.1.0；候选是 npm `latest` =
> `@earendil-works/pi-coding-agent@1.11.0`（2026-12-21T22:22Z 发布）。**本 PR 只交评估和方案，不升级 pi**；第 9 节写的改动在实现 PR
> 合入之前都不存在。流程依据 `runbooks/pi-upgrade.md`（下称手册），本文是它第 4 节第 1、5 步的预先核对，实现 PR 再把结果并进手册第 2 节。
> 每条结论标了依据：**实测**（本次真实跑过）、**静态**（两版安装包逐文件对比或读代码）、**未验证**（第 11 节汇总）。
>
> **12-23 订正**：pi 席位在 #1889 的裁定（同意一步升到 1.11.0）晚于合入，本次按它订正，改动处标「订正」或「pi 席位复测」。
> 订正了一处事实错误（第 4 节的 beta 值，原因见第 3 节）和三处写法（`/tmp` 的放行方式、去掉 `model` 段的写法、`model` 段内容的来源），
> 结论不变。
>
> **后续**：升级按第 9 节做完，实现时的核对结果在手册 2.7；当前版本以 `pi.version` 为准。

## 1. 结论

1. **建议升，一步升到 1.11.0。** 不停在中间版本：安全修复在 1.6.0 就齐了，但 1.8.0–1.11.0 之间没有任何一项对我们是破坏性的，
   停在中间只会让下一次再核一遍。
2. **为什么现在升**：
   - 安全：pi CLI 的 bundle 里内联的 `undici` 从 8.10.2（4 条 high，遗留 523）换成 8.12.4，内联的 `ws` 换成限制自动 pong 的版本，
     `minimatch`、`cross-spawn` 也过了我们的下限；这几份内联副本只有上游发版才能换，`overrides` 够不着（手册第 3 节）。
   - 运行时修复：`read`、`grep`、`edit` 不再把整个大文件读进内存（Worker 上限 2 GB）；`grep` 的上下文改由 ripgrep 给出；
     会话写失败不再留下指向不存在父条目的记录；压缩与分支摘要不再因固定输出上限失败；更多瞬时供应商错误自动重试；
     带中文全角空格或 `@` 开头的文件名能读写。
   - 拖得越久越贵：已经落后 10 个版本、75 天；每晚的漂移检测从 11-11 起一直红（issue #1095），平台自己的升级记录显示
     `incompatible`。红的原因只有一条测试，见第 3 点。
3. **兼容性**（实测，第 3 节）：`pnpm -r typecheck` 全过，生产代码不用改；`@nexttime/platform-extension` 750 / 751，
   `agent-host` 的 `bridge` / `host` / `model-refusal.sdk` 107 / 107，`llm-proxy` 的 `gen-models-json` / `outbound-policy` 23 / 23。
   失败的一条是白名单启动的文件访问用例：pi 从 1.5.x 起给自己的 `models-store.json` 加锁时改用异步 `realpath`，它逐级 `lstat`
   路径，于是多看了一眼 `/tmp` 这个目录本身。只是 `lstat`，不读内容、不加载任何东西。按手册第 4 节第 5 步，核对过它只查看不加载之后，
   只放行对 `tmp` 的 `lstat` 并写明理由（订正：不按路径整条放行，见第 9 节第 3 步）；在临时检出里按路径放行试过，该文件 23 / 23。
4. **没有新的自动发现或自动加载机制**（第 5 节）。内置扩展清单没变，资源加载器没有新的资源类型，白名单启动的开关都还在、语义没变。
   「pi 只作核心运行时，外层都由平台显式提供」这条决定不需要为这次升级加任何新开关。
5. **三处行为变化要在实现 PR 里处理或由 pi 席位定**（第 6 节）：
   - 1.9.1 起 pi 在系统提示里多写一个 `model` 段（「You are powered by the model …」），自定义系统提示也带。建议保留，
     并用真实模型把入口提示词的对照用例重跑一遍；要去掉的话在 `before_agent_start` 里把 `systemPromptOptions.model` 置为 `undefined`
     （订正：改 `sections` 去不掉，见第 6 节）。
   - 1.5.0 起工具参数校验换成 pi-schema：普通 JSON Schema 工具（平台的工具都是）也会做类型转换（数字字符串转数字、
     单值包成数组），模型看到的校验报错文字换了写法。内核照旧自己校验，这是放宽，不是绕过。
   - 1.2.0 起 `before_agent_start` 对扩展自己触发的运行也触发，事件多了 `messageType`。平台扩展不触发这种运行，今天走不到，
     但入口逐轮工具投射挂在这个钩子上，实现 PR 要加一条断言守住。
6. **改动量**：五处版本号、两份锁文件、测试里一行加几条新断言、删三到四条 `overrides`、两份 pi 设置各加一行（可选）、文档。
   预计一个 PR，风险在运行时镜像，不带迁移，运行时契约仍是 3。
7. **回滚比上两次容易**（第 7 节）：会话文件格式两版都是 version 3，两个方向互相打开并续写都实测通过；运行时契约没变，
   所以这次可以只回滚运行时镜像（`rollback_runtime_image` 回到保留的 `:pi-1.1.0`），不必整版回滚。
8. **什么时候做**：实现 PR 现在就可以开，进下一个发版；主机在 RS1 复盘之后的下一次升级里带上，不在 RS1 进行中换运行时
   （系统提示多一段、工具行为有变化，中途换会让 RS1 的观察前后不可比）。这不挡其他开发。
9. **和 pi-memory-evolution（E4）的先后**：互不依赖。建议 pi 升级先合，E4-1 的兼容验证以 1.11.0 为准（第 10 节）。

## 2. 现状

- 钉住的位置：`pi.version`、`packages/platform-extension/package.json`（两处）、`packages/agent-host/package.json`、
  `deploy/worker-runtime/pi/package.json` 与它的锁文件，由 `scripts/check-pi-version-consistency.sh` 保证一致。
- 上游 1.1.0 之后的发版：1.2.0（10-12）、1.3.0（10-15）、1.4.0（10-21）、1.5.0（11-02）、1.5.1（11-09）、1.5.2（11-10）、
  1.6.0（11-20）、1.6.1（11-25）、1.7.0（11-27）、1.8.0（12-03）、1.9.0（12-09）、1.9.1（12-10）、1.10.0（12-11）、1.11.0（12-21）。
- 漂移检测：`pi-drift.yml` 对 1.5.1 还是通过（issue #551），11-11 起失败（issue #1095，至今 41 条「仍失败」评论），失败的一直是同一条
  用例；平台的 ReleaseChannel 记录因此是 `incompatible`、`sdkSuite: fail`，主机管理员智能体 12-23 读到的就是它。
  本机逐版试过：不带 `models.json` 直接起 pi 时 1.5.1、1.5.2、1.10.0、1.11.0 都会去看 `/tmp`，1.1.0 不会。
- 与这次升级有关的开放遗留：523（bundle 内联的 undici）、1080（升级时给 `entry.sdk.test.ts` 加一个 402 用例）、
  1168（等上游的那条）、703（每个依赖波次核对 fd）。

## 3. 核对方法与环境

| 做了什么 | 怎么做的 |
|---|---|
| 静态对比 | 1.1.0 与 1.11.0（另装 1.5.1、1.5.2、1.10.0 定位）各装进仓库外的临时目录（`npm install --ignore-scripts`），逐文件 diff 手册第 2 节点名的 `dist/*.js` / `*.d.ts`，对比两版 `pi --help`，通读 1.2.0–1.11.0 的 `CHANGELOG.md`。**订正**：`pi-coding-agent@1.1.0` 对兄弟包写的是 `^1.1.0`，这样装出来的 `pi-ai`、`pi-agent-core`、`pi-codemode` 其实是 1.11.0，所以原先对 `pi-ai` 的对比是 1.11.0 比 1.11.0。订正时用 `npm pack` 取了 `pi-ai` 两版各自的发布包重做（第 4 节 `outbound-policy.ts` 一行）。`pi-coding-agent` 自己的 `dist/` 与 bundle 是真正的 1.1.0：bundle 内联了同版的 `pi-ai`（1.1.0 的 bundle 里没有 1.11.0 才有的 beta 值），跑 CLI 的实测和仓库里按 pnpm 锁文件装的测试都不受影响。实现 PR 做静态对比时用仓库锁住的那份或 `npm pack` |
| 候选版本上的仓库测试 | 在 `main` 的临时检出里把五处版本号改成 1.11.0、重生成两份锁文件，跑 `check-pi-version-consistency.sh`、`pnpm -r typecheck`、手册第 5 节里与 pi 有关的测试。不推送 |
| 真实 RPC 进程 | 两版 CLI 各按 `entrypoint.sh` 的开关（`--mode rpc --session-dir --system-prompt <文件> --append-system-prompt "" --no-context-files --no-extensions --no-skills --no-prompt-templates --no-themes --no-mcp --no-approve -e <替身扩展>`）、镜像的 `pi-settings.json`、与 `gen-models-json.ts` 同形的 `models.json` 起一遍：`get_commands`、两轮对话（第二轮含一次工具调用）、`switch_session`、再一轮、`abort`。上游是本地假模型，环境变量干净 |
| 出网 | 同一套运行放在只记录、一律拒绝的代理后面；另在 `strace -e trace=connect` 下各跑一轮，带与不带 `PI_OFFLINE=1` |
| 会话文件 | 用 1.1.0 打开 1.11.0 写的会话并续写一轮，再反过来 |

环境是开发机 Linux + node 22.24，不是镜像里的 node 24；测试与真实进程跑的是 bundle（CLI）和模块化运行时（SDK 测试）两份同源代码。
镜像内的行为留给实现 PR 的 staging 演练（第 9 节）。探针脚本在共享文件夹 `pi-upgrade-1.11.0/`，实现线程和 pi 席位可以复跑。

## 4. 耦合面逐行结论

取值同手册 2.1：**未变**、**要适配**（实现 PR 要改）、**需镜像内确认**。行的顺序同手册第 2 节的表。

| 行 | 结论 | 证据 |
|---|---|---|
| `platform-extension/package.json` 等版本号 | 要适配 | 五处改成 1.11.0 后 `check-pi-version-consistency.sh` 通过，`pnpm install` 正常（1.11.0 发布已满一天，`minimumReleaseAge` 不拦） |
| `index.ts` 默认导出 | 未变 | 实测：SDK 测试与真实 CLI `-e` 都加载成功 |
| `modes/{entry,worker}.ts`、逐轮工具投射 | 未变；加断言 | 实测：`typecheck` 无需改代码，`entry.sdk.test.ts`（含 per-turn projection）、`worker.sdk.test.ts` 全过。钩子收到的字段：`before_agent_start` 的事件多 `messageType`，`systemPromptOptions` 多 `model`，其余六个钩子的事件与 `ctx` 字段集合两版相同。1.2.0 的两条破坏性变更（扩展触发的运行也触发 `before_agent_start`；运行启动期间会话算忙，`pi.sendUserMessage` 要带 `deliverAs`）今天都走不到：平台扩展不调 `pi.sendMessage(…, {triggerTurn})`，Worker 的 `sendUserMessage` 在 `session_start` 里、会话空闲 |
| `tool-schema.ts` | 未变；行为放宽 | 实测：工具注册与调用通过。1.5.0 起参数校验换成 pi-schema，见第 6 节 |
| `{entry,worker}.sdk.test.ts` 用到的 SDK 面 | 未变 | 实测：具名导出都在，测试全过。新增 `ModelRuntime.dispose()`（1.11.0），测试可以用上，不是必须 |
| `bindExtensions` 的坑 | 未变 | 实测：Worker 模式的 SDK 测试与 `runtime-whitelist` 里三种模式的启动都过。1.6.0 修了 RPC 换会话时 `session_start` 触发两次（静态：`rpc-mode.js` 去掉了换会话后的 `rebindSession()`） |
| `Dockerfile` 安装方式 | 未变；需镜像内确认 | 静态：`bin.pi` 仍是 `dist/bundle/cli.js`，`engines.node` 仍 `>=22.19.0`，包仍不带 shrinkwrap；`npm install --ignore-scripts` 装出来的 CLI 能跑。bundle 8.9 MB → 11 MB。新增内部包 `pi-schema`、`pi-telemetry`（只有类型与内存指标，没有网络代码），去掉 `chord` |
| CLI 开关 | 未变 | 实测 + 静态：手册 2.6 表里的开关都在、语义没变。`pi --help` 的差异只有新增 `--agent-dir`、`--export` 多一个可选参数、几条说明改写、去掉 `PI_TELEMETRY`、加 `PI_SELF_UPDATE_COMMAND` |
| `entrypoint.sh`、配置目录 | 未变 | 实测：真实脚本 + 1.11.0 CLI 的 `runtime-whitelist.test.ts` 除第 1 节第 3 点那条外全过；`defaultTools` 仍整体替换默认集，发给模型的工具是 7 个内置加平台工具，没有 `codemode` / `tool_search` |
| `bridge.ts` 事件词表 | 未变；fixture 补字段 | 实测：两版事件类型序列逐条相同。字段差异：`usage.cost` 多 `totalFromProvider`；带工具调用的助手消息 `message_start` 时 `content` 是空数组（1.1.0 是带 `partialArgs` 的半成品）；系统消息 `sections` 多 `model`。`bridge.ts` 读的字段都在 |
| `modelRefusalOf` | 未变 | 实测：`model-refusal.sdk.test.ts` 用 1.11.0 的 pi-ai 全过，三种 api 的错误文字形状没变 |
| `host.ts` 命令与响应 | 未变 | 实测：`prompt`、`switch_session`、`abort`、`get_commands` 的响应都回显 `id`。静态：1.6.0 起客户端还会收到 `session_start` 处理函数里发出的事件（如 `entry_appended`），`translatePiEvent` 对不认识的类型返回 `none`；1.5.1 起扩展在空闲时调 `ctx.shutdown()` 立即生效（平台扩展用 `process.exit`，不受影响） |
| `container-io.ts` 分帧 | 未变 | 静态：`jsonl.js` 只改了扫描方式（长行不再重复扫描），仍是 LF 分帧。1.7.0 起非法 `models.json` 的诊断写 stderr，不进 stdout |
| spawn spec 与环境变量 | 未变 | 静态：`PI_CODING_AGENT_DIR`、`getAgentDir`、`models.json` 路径不变；实测从软链的 `models.json` 选中模型 |
| `gen-models-json.ts` | 未变 | 实测：同形的 `models.json` 被 1.11.0 读入，`$CAPABILITY_HANDLE` 模板解析成功。静态：新增的都是可选字段（`type: classifier / image`、`*ModelOverrides`、几个 `compat` 键）。1.8.0 改名的 `openrouter-images` 我们不写 |
| `skill.ts` 校验规则 | 未变 | 静态：`validateName` / `validateDescription` 与 64 / 1024 上限没变 |
| `driver.mjs transcript-stats` | 未变 | 实测：会话条目的类型与它读的字段都在（第 7 节） |
| `outbound-policy.ts` | 未变；白名单不加新值 | 静态（订正，用两版各自的发布包）：pi-ai `anthropic-messages.js` 里的 beta 值 1.1.0 是 8 个，1.11.0 是 9 个，多出的 `message-threads-2026-08-12` 只在消息线程打开时发（第 6 节），平台的地址不触发，llm-proxy 的白名单里也没有它，不要加进去；`tool_addition` / `tool_definition` / `tool_reference` 在 `anthropic-messages.js` 里的出现次数两版相同。实测：`outbound-policy.test.ts` 过。pi 席位复测：真正的 1.1.0 与 1.11.0 各发一次请求（不带推理的模型、一个工具），三种 api 的 URL 与请求体逐字节相同，只差 `User-Agent` 和 `openai-responses` 的一个会话头名，这两个 llm-proxy 都不转发 |
| 请求前的地址核对（`model-address.ts`，手册 2.6） | 未变 | pi 席位复测（本地、假模型、真实启动脚本与真实 pi 1.11.0）：`openai-completions` 与 `anthropic-messages` 正常对话，压缩照常；地址或 `api` 与只读 `models.json` 不符时在请求发出前退出，压缩作为第一个请求时也一样 |
| 文档里的版本号 | 要适配 | 手册第 2 节最后一行列的位置 |

## 5. 自动发现与白名单启动（升级门槛）

手册第 4 节第 5 步：新版有没有新增自动发现的资源，中和不了就不升。结论是没有新增。

- **内置扩展**（静态）：`dist/extensions/index.js` 两版逐字相同，仍是 llama.cpp、codemode、tool-search、mcp 四个，`--no-extensions` 一并关掉。
- **资源加载器**（静态）：`core/resource-loader.js` 的差异只有路径比较方式（真实路径、大小写）和「包装不上时给一条警告」，
  没有新的目录、文件名或资源类型；`trust-manager.js` 只改了路径比较。1.5.0 修了一个对我们有利的问题：存过「不信任」的项目，
  即使没有需要信任的资源，也不再被自动当成受信。
- **文件访问**（实测）：`runtime-whitelist.test.ts` 的文件访问用例在 `/workspace` 与 `/tmp` 下只多出 `tmp` 本身一条（第 1 节第 3 点）；pi 席位复跑，这条用例唯一多出的调用是对它的 `lstat`。
- **新的开关与设置**（静态），都不构成新的加载入口：
  - `--agent-dir`：命令行版的 `PI_CODING_AGENT_DIR`。命令行由 `entrypoint.sh` 写死，智能体改不了。
  - 扩展包的更新日志（1.5.0）：只对经 pi 包管理装的扩展包生效，`--no-extensions` 下没有这种包。
  - `PI_SELF_UPDATE_COMMAND` / `selfUpdateCommand`：只有 `pi update` 会用，RPC 模式不跑。
  - 会话目录仍由 `--session-dir` 决定，它优先于 `PI_CODING_AGENT_SESSION_DIR` 和 `sessionDir` 设置。
- **真实运行的最终核对**（实测）：发给模型的系统提示是平台的提示文件加 pi 自己的 `model`、`cwd` 两段，工具是 7 个内置加平台工具，
  `get_commands` 没有平台之外的命令（`runtime-whitelist.test.ts` 的种资源用例全过）。

`model` 段是这次唯一「平台没给、pi 自己加进提示」的新内容，它和已有的 `cwd` 段同类，说的是运行事实，不是另一层提示词：内容是模型 id
与 provider 名 `platform`。订正：原文写「智能体写不进去」说满了。内容取自 pi 配置目录里的 `models.json`，那个目录在容器里可写，
靠的是每次启动重建和换会话时恢复，所以断言要比对整段内容而不只是段名。处理办法见第 6 节。

## 6. 要处理的行为变化

| 变化 | 版本 | 对我们的影响 | 建议 |
|---|---|---|---|
| 系统提示多一个 `model` 段，换模型时随之更新 | 1.9.1 | 实测：自定义系统提示也带。入口提示词（#1874）的对照是在没有这一段时做的 | 保留（pi 席位同意）。实现 PR 在 `runtime-whitelist.test.ts` 里把「平台提示之外只有 `model`、`cwd` 两段」写成断言，并比对 `model` 段的整段内容；真实模型演练时重跑入口提示词的对照用例，结果变差再在 `before_agent_start` 里把 `systemPromptOptions.model` 置为 `undefined`。订正：改 `systemPromptOptions.sections` 不起作用，`core/system-prompt.js` 只看 `model` 是否有值，`sections` 里的空值被忽略（静态；pi 席位直接调 1.11.0 的提示构建函数试过） |
| 工具参数校验换成 pi-schema | 1.5.0 | 平台工具的参数先被转换再进 `execute()`；校验不过时模型看到的文字从 `must have required properties …` 变成 `- path: missing` 这种 | 不用改。内核对每次调用照常校验。若有测试或提示词引用了旧报错文字，随 PR 更新（本次跑过的测试里没有） |
| `before_agent_start` 对扩展触发的运行也触发 | 1.2.0 | 今天走不到。入口逐轮工具投射和 E4 都挂这个钩子 | `entry.sdk.test.ts` 加一条：`messageType` 是 `user` 时才按用户消息处理 |
| `find` 的路径模式改为相对搜索目录 | 1.6.0 | `src/*.ts` 不再匹配 `pkg/src/a.ts`，要写 `**/src/*.ts`。只影响智能体怎么写模式 | 不用改；内置 Skill 或提示词里若教过旧写法，随 PR 更新 |
| `grep` 加 `--no-config`，上下文取自 ripgrep | 1.4.0、1.5.1 | 只读 Worker 的 `rg` 包装脚本仍在 `PATH` 最前面；镜像的 rg 13.0.0 支持这些参数 | 镜像构建时的 `selfcheck-search-tools.mjs` 会核对；见第 8 节 1168 |
| 缓存保温默认从 `streaming` 改成 `idle` | 1.5.1 | `idle` 会在两次运行之间由 pi 自己发模型请求。静态：前提是模型带 `promptCache` 配置，`gen-models-json.ts` 不写，所以不触发；实测空闲 8 秒没有多余请求（保温间隔是分钟级，这条实测只算旁证） | 在两份 `pi-settings*.json` 里显式写 `"cacheWarming": "off"`，不再依赖「没写 `promptCache`」这个间接条件。pi 席位同意，并指出理由更强：provider 与 pi 内置的同名时，平台没列出的内置型号仍留在 pi 的目录里，地址是 llm-proxy，而且带 `promptCache` |
| Anthropic 消息线程：请求只发新消息，由供应商接着上文 | 1.5.1 | 这是把对话状态放到供应商一侧。静态：只在 `compat.supportsMessageThreads` 为真或 `baseUrl` 含 `api.anthropic.com` 时开；平台的 `baseUrl` 是 llm-proxy，且对应的 beta 值不在 llm-proxy 的白名单里 | 不开。手册里记一条：`gen-models-json.ts` 不写这个 `compat` 键；真实模型演练时看一眼请求仍带完整历史 |
| 更多瞬时错误自动重试；压缩摘要用模型的输出上限 | 1.2.0–1.8.0、1.4.0 | 同一轮里的模型请求可能变多，压缩一次的输出可能变长。用量照旧由 llm-proxy 计，预算照旧生效 | 不用改；真实模型演练对比一轮的请求数与用量 |
| 换模型时丢掉上一个模型的 thinking 块 | 1.3.0 | 对多模型工作区是修正 | 无 |

## 7. 出网、凭据、会话文件、回滚

- **出网**（实测）：RPC 模式下，两版、带与不带 `PI_OFFLINE=1`，进程 `connect` 过的地址都只有模型地址一个；记录代理一次请求都没收到。
  静态：1.7.0 删掉了安装上报（`/api/report-install`）和 `PI_TELEMETRY`；其余 pi.dev 地址（版本检查、安装器、OAuth、会话分享）两版相同，
  都在交互模式或子命令里。镜像仍应保留 `PI_OFFLINE=1`（遗留 523 的前提），这次升级不改它。
- **凭据**：Handle 不进容器这一点与 pi 无关。实测 `apiKey: "$CAPABILITY_HANDLE"` 仍解析成固定标记并放进 `Authorization`。
  pi 自己的 `auth.json`、`models-store.json` 仍只在每次重建的 `/tmp/pi-agent` 里；1.5.x 起加锁用真实路径（就是多看 `/tmp` 的那一处）。
- **会话文件**（实测）：两版的会话头都是 `version: 3`。1.1.0 打开 1.11.0 写的会话、1.11.0 打开 1.1.0 写的会话，都能 `switch_session`、
  读出全部历史并续写，发给模型的消息序列一致。新版只多可选字段（`totalFromProvider`、`sections.model`）。内核只把会话文件路径记成
  Source URI，不解析内容。
- **运行时契约**：容器的挂载、环境变量、启动自检都不用改，`ai.nexttime.runtime-contract` 仍是 3。
- **回滚**：
  1. 只回滚运行时镜像：保留 `nexttime-ai-worker-runtime:pi-1.1.0` 并留在 `WORKER_IMAGE_ALLOWLIST` 里，`rollback_runtime_image`
     或 `set_active_runtime_image` 切回去，入口容器在下一轮对话时重建（手册第 7 节）。契约相同，所以这次这条路可用。
  2. 代码回滚：`git revert` 实现 PR（版本号、锁文件、`overrides`、测试一起回退），重新构建镜像。
  3. 整版回滚：按 `release.md`，演练里照常覆盖。

## 8. 依赖与镜像

| 包 | pi 1.1.0 钉的 | pi 1.11.0 钉的 | 我们的下限 | 处理 |
|---|---|---|---|---|
| `undici` | 8.10.2 | 8.12.4 | 8.12.2 | 删两处 override；关遗留 523 |
| `minimatch` | 10.2.6 | 11.0.13 | 11.0.8 | 删两处 override |
| `cross-spawn` | 7.0.6 | 7.1.2 | 7.1.0 | 删两处 override |
| `ws` | 传递依赖 | 传递依赖，解析到 8.23.4 | 8.23.0 | `deploy/worker-runtime/pi` 那份可删；根目录那份还管内核与 agent-host，留着 |
| `semver` | 7.8.5 | 7.8.5 | 7.8.6 | 两处 override 都留着 |

- 实测：`deploy/worker-runtime/pi` 的锁文件在只留 `semver` 一条 override 时 `npm audit` 为 0 条。
- 静态：1.11.0 的 bundle 里能找到 `maxPendingAutoPongs`（内联的 ws 已是修复版）；undici 仍内联，版本以上游 CHANGELOG 1.6.0 为准，
  实现 PR 按手册第 3 节的 `grep` 再确认一次。`semver` 仍内联 7.8.5。
- `fd` 与 `rg`：pi 找的命令名没变。镜像构建时 `selfcheck-search-tools.mjs` 用装进去的 pi 真跑 `find` / `grep`，不符就构建失败，
  这一步要在实现 PR 的演练里看到通过（需镜像内确认）。遗留 703 照常：顺手核对 fd 有没有新版与公告。
- **遗留 1168**（只读 Worker 对少数文件的显示）：上游 1.5.1 的改动覆盖了它记的情形，在 1.11.0 上直接调 pi 的搜索工具实测过，
  细节在共享文件夹的 `security/` 下。建议实现 PR 给 `selfcheck-search-tools.mjs` 补上对应的断言，合入后由 pi 席位确认关闭。

## 9. 升级方案（实现 PR）

一个 PR，按手册第 4 节。每步后面是验证。

1. 版本号：`pi.version`、`platform-extension`（两处）、`agent-host`、`deploy/worker-runtime/pi/package.json` 改成 1.11.0；
   `cd deploy/worker-runtime/pi && npm install --package-lock-only --ignore-scripts`；`pnpm install`。
   → `pnpm ci:guards`、`pnpm -r typecheck` 绿。
2. `overrides`：按第 8 节的表删。→ 两份锁文件重生成后 `pnpm audit` 与 `deploy/worker-runtime/pi` 的 `npm audit` 都没有 high。
3. `runtime-whitelist.test.ts`：只放行对 `tmp` 的 `lstat`，注释写明是 `models-store.json` 加锁时 `realpath` 逐级 `lstat`、只查看不加载。
   订正：`KNOWN_PI_PATHS` 只比路径，直接加 `/^tmp$/` 会连以后的 `readdir('/tmp')` 一起放过；`fs-trace.mjs` 已经记了调用名，按调用名放行。
   加一条断言：平台提示之外 pi 只加 `model`、`cwd` 两段，`model` 段比对整段内容。→ 该文件全过；去掉任何一个启动开关仍有用例失败（手册 2.6 的做法）。
4. 补测试：`entry.sdk.test.ts` 加一个 402 用例（遗留 1080）和 `messageType` 的断言；`bridge.test.ts` 的 fixture 补
   `totalFromProvider`、`sections.model`、空 `content` 的 `message_start`。→ `pnpm --filter @nexttime/platform-extension test`、
   `pnpm --filter @nexttime/agent-host test` 全过。
5. `pi-settings.json`、`pi-settings-read-only.json` 加 `"cacheWarming": "off"`（pi 席位已同意）；`selfcheck-search-tools.mjs`
   补 1168 的断言（pi 席位用镜像同版本的 `rg`、`fd` 与同参数的包装脚本复测过，同意合入后关闭）。→ 镜像构建通过。
6. 文档：手册第 1 节、第 2 节表的版本号，新增「2.7 1.1.0 → 1.11.0 核对结果」（把本文第 4–8 节并进去，行号换成实现时核对的），
   第 3 节的 override 说明；手册第 2 节最后一行列出的其他位置。
7. staging 演练（`runbooks/staging-rehearsal.md`）：先不带真实模型，从 v0.74.0 升到 PR 头，含两种回滚，再加一步「只回滚运行时镜像到
   `:pi-1.1.0`」；通过后带真实模型跑一轮，看入口提示词的对照用例、一轮的请求数与用量、请求仍带完整历史。花费按约定只记 `docs/private/`。
8. 评审：`node scripts/review-route.mjs` 算席位，预计 pi、凭据、主机/CI；合并走 `pr-gate`。

**验收标准**：上面各步的验证全绿；`pi-drift.yml` 下一次运行转绿并自动关闭 #1095；平台升级记录不再是 `incompatible`。

**主机**：随下一次主机升级，按手册第 6 节最后一段：发版应用（`build-images.sh` 构建带 `pi-1.11.0` 标签的镜像）→ 运行层页
「pi 运行时」一键升级常驻智能体 → S1–S4 与真实模型回归。保留 `:pi-1.1.0` 镜像一个发布周期。

**不在这个 PR 里做**：用新能力（第 10 节）；E4 的任何代码；去掉 llm-proxy 白名单里只为 `:pi-0.99.2` 留的那个旧 beta 值（可以另提）。

## 10. 时间、先后与用得上的新能力

- **时间**：评估 PR 评审通过后开实现线程，改动一天内能出 PR，另加演练与席位评审。进下一个发版。
  主机在 RS1 复盘之后的那次升级里带上；RS1 期间主机留在 pi 1.1.0。
- **和 E4 的先后**：适配方案线程在 1.1.0、1.10.0、1.11.0 三个版本上都跑通了上游 0.13.0 的单测、真实宿主测试和嵌入原型，
  上游声明的最低宿主是 0.85.1，自己的开发依赖钉 1.10.0。所以两件事互不依赖。建议 pi 升级先合：E4-1 也要动 `entrypoint.sh`、
  `runtime-whitelist.test.ts` 和镜像构建，先后合比同时改少一次冲突；上游在 pi 1.8 以上会用 `pi.appendUsage` 往会话文件里写用量条目，
  先升 pi 可以少验一种形态。这个顺序已写进 E4 方案 6.3（#1888）。回滚到 pi 1.1.0 镜像时带这种条目的会话能不能打开，适配方案线程
  实测过：1.11.0 下写出 `usage` 条目的会话，换 1.1.0 用 `switch_session` 打开并续写一轮，没有报错，条目原样保留
  （脚本在共享文件夹 `e4-memory/prototype/rollback.mjs`）。
- **以后用得上、这次不做的**：`pi.appendUsage`（1.8.0，E4 的后台学习用量）；`ToolDefinition.directCallError`（1.11.0，
  模型直接调用本轮没有的工具时可以给出自定的报错，可能适合逐轮工具投射里被停用的门工具，没验证）；`pi.exec` 的 `maxBuffer`（1.5.0）；
  `models.json` 的几个 `compat` 键（1.5.1，给挑剔的 OpenAI 兼容端点用）；`ModelRuntime.dispose()`（1.11.0）。

## 11. 风险与未验证项

| 项 | 状态 | 在哪一步补 |
|---|---|---|
| 镜像内行为（node 24、rg 13.0.0、fd 10.5.2、构建自检） | 未验证，本次都在开发机 | 第 9 节第 7 步 |
| 真实模型、真实内核、egress 代理下的一轮 | 未验证 | 第 9 节第 7 步与主机验收 |
| `anthropic-messages`、`openai-responses` 两种 api 的真实请求形状 | `anthropic-messages` 的真实进程在假模型下已跑（pi 席位复测，第 4 节）；`openai-responses` 的真实进程和真实模型仍未验证 | 真实模型演练 |
| 压缩（compaction）路径 | 假模型下已跑（pi 席位复测，第 4 节）；真实模型下未验证 | 真实模型演练里触发一次 |
| `model` 段对入口提示词效果的影响 | 未验证 | 真实模型演练重跑对照用例 |
| bundle 里内联 undici 的确切版本 | 以上游 CHANGELOG 为准，没有从 bundle 里读出版本号 | 实现 PR 按手册第 3 节确认 |
| 1.11.0 发布才两天 | 上游可能很快出补丁版 | 实现 PR 开工时看一眼 `latest`；若已是 1.11.x，只补核这一小段差异 |

风险判断：改动集中在运行时镜像，不碰内核状态机、凭据与迁移；出问题的表现是智能体容器起不来或对话卡住，演练与主机 S1–S4 能看到，
回滚是切回上一个镜像。最需要人看的是 `model` 段这类「能跑但行为变了」的差异，所以把真实模型对照列为合入前的步骤。
