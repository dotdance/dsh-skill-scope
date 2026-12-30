# dsh-skill-scope 设计文档

**基准**：DSH 0.4.1-alpha.1、cordis 4.3.1-alpha.1。本文描述当前实现与契约；不能从宿主源码直接读出的结论集中在 [dsh-runtime-facts.md](dsh-runtime-facts.md)，实现细节以源码为准。

## 1. 背景与目标

### 1.1 要解决的问题

DSH 的能力清单只有一层：装好的 Skill 与 MCP 对模型全局可见。用户需要两类控制：

- 这台机器上无论哪个工程都不常用的能力，统一关闭。
- 当前工程再关掉或打开个别能力。

### 1.2 目标

- 提供全局与工作区两层策略。全局给默认值，工作区逐项覆盖；未记录的名字跟随全局。
- 只改变模型可调用的视图：隐藏 Skill 的自动调用、MCP 的工具与说明段落；不改 Skill 文件、profile 或 MCP 配置。
- 隐藏 Skill 仍可由用户手敲 /名字 调用；用户手动调用的前提是 shadow 忠实复制原定义。
- 关闭 MCP 时同时屏蔽它的工具与 system prompt 说明；on-demand 加载入口同样要挡住。

### 1.3 非目标

创建、编辑或删除 Skill 文件；安装、发现或提供 Skill/MCP；改写 frontmatter；新增或连接 MCP；读取 .trash 或提供恢复；读取 Skill 正文用于展示（shadow 内部需要正文除外）。

## 2. 术语

| 术语 | 含义 |
| --- | --- |
| 策略 | 关闭能力的持久化声明，分全局与工作区两层。 |
| 全局清单 | 与工作区无关的 Skill/MCP，即无 cwd/scope 的视图。 |
| 工作区清单 | 某 Agent 在当前 cwd 实际可见的能力。 |
| 生效集 | 策略作用于当前清单后，模型实际可见的能力。 |
| shadow | 在 Agent 作用域注册同名 Skill，设 modelInvocable:false，压住外层同名项。 |
| restriction | 在 Agent 作用域调用 tools.restrict({deny}) 屏蔽工具名。 |
| restrictableNames | 当前 Agent 继承面上可被 restrict 合法屏蔽的工具名集合。 |
| loader-only | loader 行配置了 MCP，但没有可收窄工具，通常尚未启动成功。 |
| 非实时 | 没有 live Agent，工作区清单只能由全局层推测的视图。 |

## 3. 策略模型

### 3.1 两层与两个文件

全局策略保存在 `$DSH_HOME/skill-scope/global.json`（`dshHomePath('skill-scope','global.json')`），跨 profile 共享。工作区策略保存在 `<工程根>/.dsh-scope.json`。

对每个名字求值：

```text
isOpen(name) = 工作区表里有 name ? 工作区表的值 : 全局是否启用(name)
```

工作区表没有该名字表示跟随全局；有该名字表示本工程明确打开或关闭。全局是默认值，不是上限。

### 3.2 文件格式

全局策略：

```json
{
  "mode": "blacklist",
  "skills": ["md-word-count"],
  "mcps": ["codegraph"],
  "showOfficialSkills": false
}
```

工作区策略：

```json
{
  "workspace": {
    "skills": { "md-word-count": false, "writing-plans": true },
    "mcps": { "codegraph": false }
  }
}
```

- 全局数组是关闭名单；工作区是逐项表，值表示本工程的最终状态。工作区没有 mode。
- 文件没有 version 字段。工作区顶层其它键（如笔记工具写入的键）原样保留，本插件只读写 workspace 命名空间；全局文件只使用上述四个字段。
- 保存时剔除与全局同向的工作区条目，只保留真实差异；名字排序后写回，相同内容得到相同 sha256。
- 全局 mode 只有 blacklist 生效；default 宽松读取并归一为 blacklist，whitelist 非法并给迁移 warning。
- 读取不覆盖原文件：坏 JSON、非数组名单、非布尔 showOfficialSkills 或不受支持的 mode 会按可用部分降级并记 warning；全局文件的未知顶层键被忽略且不告警。全局的 skills/mcps 名单逐元素过滤，单个名单超过 512 项整份忽略；工作区逐项表超过 512 项时读取保留前 512 项并 warning，保存拒绝。保存前严格校验，非法请求整体拒绝为 bad-request。

### 3.3 名字键控

策略按名字键控，不区分 Skill 来源。同一名字同时存在于全局根与工程根时，两层对该名字的所有来源一起生效。

### 3.4 mode 语义

只有黑名单模式：全局数组里的名字关闭，其余可见。工作区层不用黑名单，用逐项表表达「跟随 / 打开 / 关闭」。白名单已删除，因为同一个数组在两种模式下含义相反，且未列入名字无法可靠枚举。

### 3.5 兼容与迁移

工作区文件名固定为 `.dsh-scope.json`。旧形态 `default.mode/skills[]/mcps[]` 中每个名字视为关闭，mode 丢弃；新形态读取 `workspace.skills/mcps`。两种形态并存时以 workspace 为准并给 warning。

迁移只在保存时发生：无旧格式批量迁移工具，扫描全部工程或反解会话路径都不可靠。旧格式读取分支保留。

### 3.6 读写规则

策略文件走宿主侧 `node:fs`，不走 `ctx.get('fs')`：`ctx.fs` 是模型能力缝，沙箱按目标路径检查，`$DSH_HOME` 在默认的 workspace-write 下不可写。写入用 `@deepseek-ai/dsh-atomic-write`：

- `writeFileAtomic(file, text, { mode: 0o600 })`，目录按需创建为 0o700。
- 进程内按文件路径串行化写；跨进程用 `withFileLock` 覆盖读—改—写。
- revision 是内容的 sha256；保存时回传比较，不一致返回错误码 stale-revision。文件不存在时 revision 为 null。
- 读取不自动修复：坏文件按空策略使用并给 warning，直到用户显式保存。

不写 profile 的 `cordis.patch.yml`，也不引入 `ctx.storage`；理由见 3.8。

### 3.7 生效时机

策略在回合边界生效：

- `agent/created` 时按当时策略落地一次，早于首次 system prompt 装配。
- 保存后对当前活跃 Agent 重新落地；当前回合不受影响，从下一回合装配起生效。
- 空白会话在 `session.create` 时已有 live Agent，保存后下一次求值即生效；它的首个回合就按新策略。
- 监听器必须 `await` 落地 Promise，不能 void 或提前返回；`agent/created` 监听器不能抛错，异常降级为空策略。
- 不用「会话内锁定策略」：那会让空白会话 chip 的修改对自身无效。

每次触发都重新读取两级策略与清单；只有「回合内稳定」是承诺。

### 3.8 为什么全局策略是一份自有 JSON

`ctx.settings` 写当前 profile 的 `cordis.patch.yml`，换 profile 失效；`ctx.storage` 是 KV 域，需要注册 domain 并承担版本成本。全局策略是跨 profile 的机器级事实，放 `$DSH_HOME` 下的普通 JSON 最简单，也便于备份。

## 4. 清单定义

### 4.1 全局层清单

调用 `skills.snapshot({})`：不传 cwd 与 scope，得到全局层 Skill（custom、user-dsh、user-agents、bundled），不包含 project-dsh/project-agents。不需要中性 cwd，也不自建扫描器。MCP 清单见 4.3。

### 4.2 工作区层清单

有 live Agent 时，用该 Agent 的服务解析路径取 `snapshot(lookup)`，lookup 显式带 `scope: agent`、cwd 与可选 host。preset 可 isolate skills/tools，因此解析顺序是 `agentPresets.serviceFor(agent,name)` → `agent.ctx.get(name)` → 根 `ctx.get(name)`，写路径经 `getTraceable(agent.ctx, raw)` 绑回 Agent 作用域。

清单不过滤 `modelInvocable:false`：被本插件隐藏的和上游自己禁用的都要列出。工作区路由额外返回 `upstreamModelInvocable`，供界面区分「skill 内已禁用」；只读、不参与覆盖。`complete !== true` 的快照不缓存、不改当前状态，只警告并重试一次。

没有 live Agent（例如 promote 间隙）时，工作区清单退回全局层，并标记「非实时」；有目录仍可读写工作区策略。

### 4.3 MCP 清单

两个来源必须合并，不能只读一个：

- loader 行：`cordis.patch.yml` 中 `options.name` 为 `@deepseek-ai/dsh-mcp-client` 的行，server 名在 `config.serverName`。启动时确定，改了要重启。
- `mcpManager`：`list()` 与 `watch(signal)` 覆盖 Settings 与 register 条目；元素为 `{name,configured,status}`。`configured:false` 的残留记录必须排除。

`toolLoading` 从 loader 行或 manager 配置读取，loader 优先；读不到按未知处理。列表按排序后的名字集合比较，不因状态或顺序变化重推。

`mcpManager` 比插件晚挂载：必须用 `ctx.inject(['mcpManager'],...)` 订阅，不能同步 `ctx.get`。两代订阅各用独立 `AbortController`，共用会让新订阅失效。`ctx.logger.info/warn` 在 web 不进 stdout；诊断用环境变量 `DSH_SKILL_SCOPE_TRACE` 指定的文件。

MCP 工具名来自 `mcp__<server>__<raw>`。解析时以已知 server 名做最长前缀匹配；已知名集合取 loader 行、manager 列表、上轮隐藏集合与策略名前缀匹配的并集，不能只靠 loader 交叉校验。

## 5. 执行机制

### 5.1 Skill shadow

隐藏一个 Skill 的机制是在 Agent 作用域放一个同名副本：

- 正常路径用 `registerProvider`：provider 以最小有限 rank 优先于同层 runtime，能覆盖同一 Agent 层里先到的同名 Skill；同一来源的多个名字共用底层 provider 注册，但每个名字仍有独立释放函数。
- 只支持 `register` 的旧服务回退到该调用；同层同名 first-wins，后到的副本会被丢弃，此时只能警告。
- shadow 只改 invocation：`modelInvocable:false`，`userInvocable` 保留原值（缺字段归一 true）；content、path、whenToUse、resourceBase 等原样透传。
- 按名字逐项维护。释放的唯一理由是名字离开隐藏集（策略解除）；清单变短不释放，也不按「快照里没有」释放。
- 已生效的封条不重贴：只有名字离开隐藏集才释放；注册前批量读取定义，避免每注册一条都让宿主清空收集缓存。
- 注册或复验失败只警告，保留其余封条，不回滚、不抛错。复验用注册后的全新 snapshot，判据是 `invocation.modelInvocable !== false`。
- 不采用每轮先撕后贴：那会让 revision 每次加 2N、清空收集缓存，并与 prompt cache 冲突，也不解决同层优先级问题。

### 5.2 MCP：`tools.restrict`

在 Agent 作用域调用 `tools.restrict({ deny })`，返回精确的释放函数。

- 只过滤继承工具（global 与祖先层，含 preset）；直接注册在 Agent own 层的工具不可收窄。判据是「注册在哪一层」，不是「是不是 MCP」或「哪个插件装的」。
- restrictableNames 取 `tools.names(scope).restrictable`（TS private，类型未公开）；可见面按 `visible → names(scope).known → getAll` 逐档探测，全部失败返回未知，调用方警告并放弃本轮，不能当空清单。`getAll` 在 PTC root 下只返回程序入口，不能代替可见面。
- restrict 只校验 allow 中的未知名字；除保留名 run_code 外，deny 中的名字不做存在性校验。插件只 deny `mcp__*`，空数组绝不传入。
- deny 是并集：本轮可收窄集展开出的隐藏 server 工具，加上上轮仍属隐藏 server 的名字。新工具出现会再次展开；隐藏集变空时释放整个 restriction。成员不再经过 restrictable 过滤。
- 隐藏集未变（同一个 key）不重写 restriction。`tools/change` 未按作用域过滤，自身写入也会触发；必须用 key 早退避免自激。
- 安装新层后再释放旧层；安装失败保留旧层；空状态返回 `{key, release:null}`，不能返回 `null`。
- loader-only server 不可收窄，不进 deny，只读展示。
- on-demand server 的已加载工具注册在 Agent own 层，宿主豁免 restrict，已加载的收不回来：要挡它必须在加载前 deny 其 loader 工具（通常为 `mcp__<server>__load_tools`，超长会被截断；随前缀展开覆盖）。
- 不实现 guard 降级：guard 只拦调用、不遮列表；本插件只使用 restrict。

### 5.3 生命周期、差异更新与并发

- `agent/created` 是串行派发并逐个 await；插件在这里完成 Skill shadow、MCP restriction 与 prompt 覆盖，首次装配就看不到被禁项。
- 每个 Agent 的记录包含当前策略、各段句柄、上轮 deny 名单、隐藏 MCP 与调度状态。摘除只走 take/takeAll，不会让已释放 Agent 复活。
- 保存后对活跃 Agent 重新落地。每个 Agent 的 `inFlight` Promise 共享给同时到来的调用方，`pending` 只标记本轮后再跑一轮；调用方等本轮收敛。提前返回会让首个 pre-step 读到完整目录。
- 清单变化按最新策略重算：Skill 逐名补封条，MCP 按 key 比较，prompt 按隐藏 server 名列表比较。策略和清单都不冻结。
- 快照不完整或可收窄集读取失败时整轮不落地；同一轮只立即重试一次，避免创建会话挂起。创建期全量扫描预算为 ≤4 次，稳态轮 ≤2 次。
- 插件卸载与 `agent/disposed` 都先取走记录再释放全部 shadow、restriction 与 prompt 覆盖。同一 disposer 只放一次（`releaseOnce`）；Skills 的逐名释放是例外，失败后保留句柄下轮重试。
- HMR 交接由新实例先接管、旧实例后停止：活跃封条先转移到新实例，不能先释放再等待；普通卸载才释放全部。
- 读路由不返回装配状态；UI 不显示生效提示。回合边界生效是服务端行为，不依赖界面文案。

### 5.4 Prompt 侧：屏蔽 MCP 说明段落

`dsh-mcp-client` 把 server 说明注册成 `mcp:<server>` 段落，`text` 是无参闭包，宿主无法按 Agent 过滤。插件在 Agent 作用域注册同名段落覆盖它。

- 同名 section 是覆盖：后写赢，只在本层生效，释放后回落宿主原文。
- 正文用 `text: () => ''`，并同时传 `replacement: ''`。只给空串不传 replacement 时，宿主会给已提交会话补「原指令不再适用」通知；两者都空时已提交会话用空 system 更新就地替换，新会话没有更新。
- 只覆盖 `mcp:<server>`，不覆盖 on-demand 的 `mcp:<server>:tools` 目录段，也不管 `## MCP resource servers` 名单或连接状态。
- 段落退役（覆盖注册销毁且同名没有可见注册）需要非空通用文案；宿主默认文案含内部 server 名，空串会在注册时抛错，文案用 `RETIREMENT_NOTICE`。
- key 未变不重注册；先注册新段再释放旧段；半注册失败要回滚后抛出。`systemPrompt` 不进入 inject（没有该服务的 profile 会让插件一直 waiting），按 Agent 惰性解析，取不到只警告。

## 6. 传输与 API

### 6.1 通道

路由注册到 `ctx.connection.fetch.register`，位于共享的 `/api` Fetch 处理器内；自动继承启动 token、签名 cookie 与 Host/Origin 防 DNS-rebinding。没有 connection 服务时插件照常运行，只不注册路由。

全部路由只声明 POST。宿主对未匹配方法返回 404，不需要实现 405；工作区路由需要 sessionId，只能走 POST，全局读取忽略请求体。响应统一 `cache-control:no-store`，成功信封 `{ok:true,value}`，失败信封 `{ok:false,error:{code,message}}`。

### 6.2 路由表

`GlobalValue = {policy, revision, inventory:{skills, mcps}}`；`WorkspaceValue = {global, workspace, revision, cwd, policyPath, exists, live, inventory:{skills, mcps}}`。

| 路由 | 请求 | 响应 |
| --- | --- | --- |
| `POST /api/skill-scope/global` | 无（忽略请求体） | `GlobalValue` |
| `POST /api/skill-scope/global/save` | `{mode,skills,mcps,showOfficialSkills?,revision?}` | `GlobalValue` |
| `POST /api/skill-scope/workspace` | `{sessionId}` | `WorkspaceValue` |
| `POST /api/skill-scope/workspace/save` | `{sessionId,expectedCwd?,workspace,showOfficialSkills?,revision?}` | `WorkspaceValue` |

插件业务错误始终是 HTTP 200，只在信封里返回 `code`：`bad-request`、`unknown-session`、`stale-revision`、`internal`；宿主的认证或未匹配路由仍可能是 401/404。请求体上限 64 KiB，全局名单与工作区两个域各有 512 项上限。

### 6.3 会话解析

1. `sessionQuery.observeSession(sessionId,{projectionMode:'all'})` 读取 header.cwd、workingDirectory 投影与 agentPreset；用完释放 observation。
2. 优先 `ctx.agents.get(sessionId)` 取 live Agent，并从 `workingDirectory.get(session)` 重新读 cwd；清单走该 Agent 的作用域与 host。
3. 取不到 live Agent 时，清单退回全局层，有目录时仍可读写工作区策略，并标记非实时。

`expectedCwd` 用于保存前复核目录：已传入且与当前读取位置不同时拒绝保存，写入期间固定原目录。

### 6.4 client 取数

浏览器同源 `fetch('/api/skill-scope/<route>', {method:'POST', headers:{'content-type':'application/json'}, body})`；请求带超时，失败显示可重试错误态。面板不缓存列表，重新挂载重新取数。

## 7. UI 设计

### 7.1 全局面板

侧栏项注册到 `sidebar.panellist`（id `skill-scope`，order 30），主页面注册到 `main`（key `skill-scope`）；导航调用 `ctx.layout.selectPanel('skill-scope')`。

- 顶部是视图过滤器：全局为全部 / 已启用 / 已禁用，工作区另加「与全局不同」；它只影响前端显示，不写策略。
- 两个分段 Skills / MCP 共用一个搜索框；每段逐项开关；标题显示已启用数/总数，计数取过滤和搜索后的同一批可见行。
- 来源标记：custom、user-dsh、user-agents、bundled。MCP loader-only 只读无开关；上游自禁用的 Skill 只读并带锁形标注。
- 官方 Skill 默认不显示；「显示官方 Skill」是全局开关，存 `showOfficialSkills`，两个面板读取同一个值。
- 无批量按钮、无确认框、无按名称添加入口；列表只操作清单里已有的名字。

### 7.2 工作区入口

空白会话输入卡右侧注册 `conversation.input.right`（id `skill-scope-workspace`，order 30）的 chip，仅在 `useSession(s=>s.blank)` 时显示；弹层注册到 `shell.overlay`（id `skill-scope-workspace-modal`，order 50）。

弹层列完整工作区清单：全局关闭的项也在其中（开关为关），否则用户无法在工程里打开它。与全局当前状态不同的行显示红色「与全局不同」；同向行不标。上游自禁用的 Skill 只读、标注、不参与 override，计入分母不计分子。非实时标记只在没有 live Agent 时显示。弹层不显示 Skill 正文，不提供文件写入口。

### 7.3 交互与文案

- 开关即保存，无提交按钮；失败回滚本地状态并提示。
- 每项保存带 sessionId、expectedCwd、workspace、revision，仅展示设置变化时附 showOfficialSkills；客户端只合并响应里的 revision 与 workspace。
- 回合边界生效由服务端负责；界面不显示生效提示，读路由不返回会话状态。
- 工作区 intro 的当前文案是用户确认的措辞：初始默认继承全局配置；你可以在这里修改 skill 开关，逐项覆盖全局配置，改动只对本 workspace 新开的会话生效。真实文案在 `src/client/locales.ts`，改动需同步两个 locale。

## 8. 工程形态

### 8.1 包元数据与兼容性

- 包名 `@dotdance/dsh-skill-scope`，MIT，ESM；`exports` 的 `.` 指向 `lib/index.js`，`./client` 指向 `lib/client.js`。
- engines 只有 `node: ^22.19.0 || >=24.0.0`；不声明 `engines.dsh`，peerDependencies 也没有 `@deepseek-ai/dsh` 或 `@deepseek-ai/dsh-*`，因此任意 DSH 运行时通过兼容性门禁。
- peerDependencies：`@deepseek-ai/cordis >=4.3.1-alpha.1 <5.0.0-0`、`react ^18.2.0 || ^19.3.1`。
- dependencies：`zod`、`@deepseek-ai/dsh-home-paths`、`@deepseek-ai/dsh-atomic-write`，后两者范围为 `>=0.4.1-alpha.1 <0.6.0-0`，不参与 app-boot 的 DSH 版本门禁。
- bundle：`dsh.bundle.patch` 指向 `cordis.patch.yml`，插入一行 `dsh-skill-scope`。
- client：`dsh.client={platform:'web',inject:['@deepseek-ai/dsh-client-connection','@deepseek-ai/dsh-client-ui-renderer','@deepseek-ai/dsh-client-ui-conversation','@deepseek-ai/dsh-client-ui-layout','@deepseek-ai/dsh-client-locale','@deepseek-ai/dsh-client-ui-primitives']}`。inject 是信息性包名，不是 cordis 服务注入；ui-renderer 提供 slots 服务，ui-primitives 的 `/client` 子路径被客户端 import，二者都要列出。不声明 external，也不使用非契约的 `dsh.dynamic`。

### 8.2 client bundle 契约

发布产物必须让宿主能通过 `__ModuleLoader__.load` 注册：

```js
window.__ModuleLoader__.load({
  id: '@dotdance/dsh-skill-scope',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    // bundled body
    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
  meta: () => ({ stylesheets: { 'src/client/styles.module.css': { text: () => css } } }),
})
```

- entryFileNames 为 `client.js`，CJS，platform browser，dts:false，clean:false。
- `CLIENT_NEVER_BUNDLE` 当前只有 `@deepseek-ai/dsh-client-ui-primitives/client`；neverBundle 是构建期不解析、不内联，不等于运行期 `external`。react、react/jsx-runtime、cordis 由 tsdown 按 peerDependencies 自动外部化；ui-primitives 不在 deps/peers，必须显式 neverBundle，否则测试替身会打进发布产物。
- 宿主会剥掉 specifier 的 `/client` 后缀；client runtime 按包 id 装载。宿主样式系统按模块 `meta().stylesheets` 安装 `<style data-plugin data-path>` 并在模块刷新/销毁时回收；插件不得自建 `<style data-plugin-css>`。类名与 CSS 文本必须来自同一次 lightningcss 编译。
- 槽位使用两段式 `ctx.slots.inject(key, () => ctx.slots.register({...}, Component))`。i18n 的 `ctx.locale.register` 必须写在 `ctx.effect` 内，否则卸载不注销。

### 8.3 依赖与工具

dependencies 见 8.1。peer 保持 cordis 与 react；devDependencies 含宿主类型与集成测试包（`@deepseek-ai/dsh-skill`、`@deepseek-ai/dsh-scope`）、tsdown、lightningcss、typescript、vitest、coverage、jsdom 与 Testing Library。

### 8.4 脚本

`build=tsdown`；`typecheck=tsc --noEmit`；`test=vitest run`；`check=typecheck && build && test`；`deploy=pnpm run build && dsh plugin --profile web add .`。

### 8.5 开发与部署

动态热测使用独立 profile：

```sh
dsh --profile skilldev --from-default-profile web
dsh plugin --profile skilldev add .
```

不拿日常 web profile 当试验田。上线由用户执行 `dsh plugin --profile web add .`，并确认同一时刻没有其他插件同时读写 `.dsh-scope.json`。策略文件路径与格式不要求迁移数据。

## 9. 不变量

1. 策略按名字取值，与 Skill 来源无关；全局先于工作区求值，缺键才跟随全局；保存剔除与全局同向的工作区条目。
2. 全局清单只列 `snapshot({})`；工作区清单只列 live Agent 作用域视图，读取显式传 `scope:agent`，不过滤 `modelInvocable:false`。
3. 面板只操作清单已有名字，不提供按名称添加或文件写入口；只写两个策略文件，不展示 Skill 正文。
4. 隐藏 Skill 只改 `modelInvocable`，其余定义透传；已生效的封条不重贴；同层重名 first-wins，失败只警告。
5. shadow 复验使用注册后的全新 snapshot；失败只警告并保留其余；快照 `complete !== true` 不改状态。
6. MCP deny 是本轮与上轮隐藏 server 名字的并集；只以可收窄集展开；空数组永不调用 restrict；隐藏集未变不重写。
7. 先安装新 restriction 再释放旧层，安装失败保留旧层；空状态释放句柄为 `release:null`，不是 `null`。
8. loader-only 不进 deny；own 层工具不进 restrictableNames；on-demand 已加载到 own 层的工具不能撤回。
9. 被隐藏 server 的 `mcp:<server>` 段落用空串加 `replacement:''` 覆盖；释放后回落原文；退役文案非空且不含 server 名；不覆盖 `mcp:<server>:tools`。
10. `agent/created` 监听器必须 await 且不能抛错；保存后对活跃 Agent 重新落地，下一回合装配起生效；空白会话已有 live Agent。
11. 同一 Agent 的 in-flight 落地共享；`pending` 只触发下一轮；不能 void 掉落地 Promise。
12. 无 connection 服务时插件正常工作、不注册路由；路由只接受 POST；响应 `no-store`。
13. 策略写入原子且 revision 为内容 sha256；revision 不匹配返回 stale-revision；解析失败不覆盖原文件。
14. 插件卸载与 `agent/disposed` 后不留 shadow、restriction 或 prompt 覆盖；同一 disposer 只释放一次，Skill 逐名释放失败可重试；HMR 交接先新后旧。
15. 工作区非实时标记只由 live Agent 是否存在驱动；空白会话有 live Agent，不显示非实时。
16. 三态公式只有 `isOpen(name)=工作区表有 name ? 表值 : 全局是否启用`；服务端与客户端逐字同构。
17. 上游 `disable-model-invocation:true` 的 Skill 只读、恒关、不计入已启用、不标「与全局不同」；两级判定分别由工作区路由与全局清单提供。
18. 任何状态下都不跳过 `agent/created` 的落地链；cwd 为空时只读全局策略，仍 await。
19. MCP manager 订阅必须经 `ctx.inject`；两代订阅各用独立 AbortController；配置残留 `configured:false` 必须排除。
20. `tools/change` 不按作用域过滤；自身写入也会触发，key 未变必须早退，避免自激。

## 10. 风险与已知限制

- MCP 名解析存在下划线歧义，解析依赖已知 server 名集合；集合错误会误判前缀。
- 同层 Skill 优先级：`registerProvider` 遮蔽优先于同层 runtime；若其他 provider 用更小 rank 先注册，遮蔽可能被顶掉。旧 `register` 路径同层 first-wins。
- 每轮先撕后贴会与 prompt cache 冲突；现实现只在策略或清单触发变化时改写，稳态轮只读书、不重贴。
- 快照不完整或可收窄集读不到时保守放弃本轮；不完整清单不能当作「都已关闭」。
- on-demand MCP 已加载到 Agent own 层的工具无法撤销：隐藏只能阻止后续加载，不能回收当前会话已加载的工具。
- 客户端 bundle 按官方形态手工复刻，已有产物与类型检查验证，但尚未做浏览器级面板渲染实测。
- 多会话并发保存依赖进程内串行与 revision 冲突检测；本插件不与其他读写同一工作区策略文件的插件协作，外部写者不遵守同一锁仍可能覆盖。
- 符号链接 Skill 可列可启停，本插件不写文件；loader 行的 MCP 变更需要重启；web 日志不输出到 stdout，诊断依赖 trace 文件。

### 10.1 宿主 API 残余风险

- `tools.visible` 与 `tools.names` 仍是 TypeScript private（0.4.1-alpha.1 类型未公开）。探测链末档 `names(scope).known` 是 restriction 前全集，若上游移除前面的探测，被隐藏名字可能重新出现在展示面；restriction 仍按并集保留，不会崩溃。
- `mcpManager` 的挂载时序依赖 `ctx.inject`；首个 watch 快照作为基线丢弃；改动 `cordis.patch.yml` 的 mcp-client 行需要重启。
- 宿主对 `agent/pre-step`、`system-prompt/assemble` 的 waterfall 要求 `await next()` 并原样透传；本插件不注册这两个事件。

## 11. 未决问题

工作区面板是否需要「与全局面板联动打开」的跳转（当前各自独立）。

已定不再开放：只做启停；关闭只影响模型自动调用、保留 /name；全局清单与工作区清单分工；全局面板无按名添加；策略创建时落地、回合边界生效；全局策略使用 `$DSH_HOME` 自有 JSON。

## 12. 参考

- 宿主安装根：`/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/<name>`。
- 本机第三方插件：`~/.dsh/profiles/web/node_modules/`。
- 宿主结论与接口约束：[dsh-runtime-facts.md](dsh-runtime-facts.md)。
- 不要按行号跳宿主源码；客户端 bundle 多为压缩产物，按符号名 grep。
