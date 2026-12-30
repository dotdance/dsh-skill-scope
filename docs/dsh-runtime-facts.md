# DSH 宿主运行时事实

本文只记录 dsh-skill-scope 依赖、且不能仅凭插件代码看出的宿主行为。基线为 DSH 0.4.1-alpha.1；结论来自已装 d.ts、升级文档与运行探针。宿主源码行号会漂移，引用时先按符号名 grep。

## 1. 文件写入与沙箱

- `ctx.get('fs')` 是给模型用的能力缝。沙箱围栏按**目标路径**检查，`workspace-write` 下可写根只有 workspaceRoot、`/tmp` 和 tmpdir()；`$DSH_HOME` 不在其中。
- 实测：带不带 sandboxPolicy 写工作区内都成功；写 `$DSH_HOME` 都报 `FS_SANDBOX_DENIED: cannot write "<path>": file access denied under workspace-write mode`。
- 官方包写自有配置同样走 `node:fs` + `@deepseek-ai/dsh-atomic-write` 的 `writeFileAtomic`/`withFileLock`。
- 本机 web profile 的 `danger-full-access` 只是用户配置，不是契约；插件不得依赖它写策略文件。

## 2. 工具层与 restrict

- 工具名注册在某一层；Agent own 层的工具对模型可见，但**不能 restrict**。判据是注册层，不是“是不是 MCP”或“哪个插件装的”。
- 两个 own 层实例：ACP 每会话 MCP（Agent 发布前经 `agentCtx.plugin(McpClient, config)` 注册）、子 Agent 的结构化输出工具。
- `tools.visible(scope)` 是纯层视图，restriction 已应用、不选 root；`tools.names(scope)` 返回 `{restrictable, known}`。两者在 0.4.1-alpha.1 仍是 TS private。
- `restrictable` 只含继承面（global 与祖先层，含 preset），不含 own 层；`known` 是 restriction 前的全集，含被挡或别的 Agent inclusion 才可见的名字，只能做最后一档兜底。
- `tools.getAll(scope)` 会 `selectRoot`；PTC root 下通常只剩程序入口（如 `run_code`），不能当可见面；没有 root registry 时抛 `TOOL_REGISTRY_UNAVAILABLE`。
- `restrict(filter)`：空过滤抛错；allow 中的未知名字抛错；保留传输名 `run_code` 在任意位置抛错；其余 deny 名字不校验、按名字惰性匹配。成功返回精确 disposer。**绝不用空数组调用。**
- `guard` 只拦调用、不遮列表；`checkGuards` 从远祖先到本层查首个 denial。本插件不实现 guard 降级。
- `toolLoading:'on-demand'` 只注册 loader 工具（通常为 `mcp__<server>__load_tools`，超长会被 `publicToolName` 加哈希截断）；加载出的工具注册进 Agent own 层，宿主豁免 restrict，**已加载的收不回来**。要挡它必须在加载前 deny loader 工具。

## 3. 事件与生效时刻

- `agent/created` 是 serial 派发并逐个 await，早于首次 `system-prompt/assemble` 与 `agent/pre-step`。在这里落地，首次装配就不含被禁工具。
- 监听器不能 void 或提前返回落地 Promise：宿主只 await 监听器本身。实测 void 会让首步读到未过滤的完整目录，后台过滤后再收到整份替换。监听器抛错会让会话创建失败，因此一律 fail-open。
- waterfall 事件（`system-prompt/assemble`、`agent/pre-step` 等）的监听器必须 `await next()` 并原样透传；不调用 next 会否决整条链。本插件不注册这两个事件。
- 装配是冻结快照；装配后新注册的工具在下一次装配才出现，不会出现“漏工具集”窗口。插件新增工具不需要踢重装配；要求本轮生效的插入点必须早于该次装配。
- 空白会话在 `session.create` 时已经创建 live Agent（`agents.enter` → `agents.announce`），所以保存策略可以立即重新落地，首个回合就按新策略。
- `turn/end` 是写进会话记录的条目，不是总线事件；`ctx.on('turn/end')` 永不触发。观察轮结束用 `agent/turn-stopping`。
- `skills/change` 监听器抛错不影响对话；写 Skill 文件后同步可见。`tools/change` 是未按作用域过滤的注册表通知，自身写入也会触发，必须按 key 早退避免自激。

## 4. Prompt 段落

- `dsh-mcp-client` 把 server 说明注册为 `mcp:<server>` 段落，`text` 是无参闭包，宿主无法按 Agent 过滤。
- 同名 section 是覆盖：后写赢、只在本层生效、释放后回落原文。空文本在 renderPrompt 阶段才被过滤，assemble 阶段仍在 sections 中。
- 覆盖时用 `text: () => ''` 同时传 `replacement: ''`。只传空串不传 replacement，宿主会给已提交会话补“原指令不再适用”的通知；两者都空时已提交会话用空 system 更新就地替换，新会话没有更新。
- 段落退役时宿主会发通知：默认文案含内部 server 名，空串注册会抛错；需要传非空、通用的文案（本插件为 `RETIREMENT_NOTICE`）。
- 只覆盖 `mcp:<server>` 正文段；`mcp:<server>:tools` 目录段由宿主按可见性自愈，`## MCP resource servers` 名单和连接状态不归本插件。

## 5. Skill 注册与清单

- 写入可见 Agent 层时先尝试 `registerProvider`：provider 可用最小有限 rank 优先于同层 runtime，并可在同组里维护多个名字。只支持 `register` 的旧服务回退到 first-wins 的 runtime 注册。
- `snapshot({})` 不含工程 Skill；带 cwd 时才会加入 project-dsh/project-agents。`findProjectRoot` 从 cwd 向上找存在 `.git` 的祖先（只判存在），测试 fixture 需要 `.git`。
- `snapshot` 不完整（`complete !== true`）不缓存；消费者保留 last-good，在下一次请求边界重试。
- 遮蔽后名字仍留在清单里，变的只是 `invocation.modelInvocable`；复验判据是 `modelInvocable !== false`，不是“名字是否存在”。
- 读取层序为 `[global, ...chainLayers(scope)]`；`scope` 为空时只剩 global。Agent 层压 global，因此 shadow 能覆盖外层同名项。

## 6. 依赖装配与 MCP 订阅

- `apply()` 执行时待查服务可能尚未就绪；所需服务必须在 inject 声明，apply 里只挂监听器、探测与注册 disposer。
- `mcpManager` 比本插件晚挂载：必须用 `ctx.inject(['mcpManager'],...)` 订阅，不能同步 `ctx.get`。两代订阅各用独立 `AbortController`；共用会让新订阅失效。
- `mcpManager.list()` 的顺序是配置项 → 注册项 → 已移除但残留的清理失败记录；后者 `configured:false`，必须排除。`watch(signal)` 先给当前列表，之后每次变化给全量；按排序后的名字集合比较，不按状态或顺序重推。
- `McpManagedServerView` 只有 `{name, configured, status}`，没有 `toolLoading`。后者读 loader 行 `options.config.toolLoading`（缺省 eager）或 manager 配置；两处都有时 loader 优先。
- loader 行来自 `cordis.patch.yml`，启动时确定、没有变更通知，修改后要重启。Settings 与 register 条目只在 manager 里出现，两条来源都要读。
- `ctx.logger.info/warn` 在 dsh web 不进 stdout；诊断用环境变量 `DSH_SKILL_SCOPE_TRACE` 指定的文件。

## 7. 工具名解析

- MCP 工具名为 `mcp__<server>__<raw>`。已知 server 名用最长前缀匹配；server 名正则为 `^[A-Za-z0-9_-]{1,32}$`，名字本身可以包含 `__`。
- 权威 server 名集合是 loader 行、`mcpManager` 列表、上轮隐藏集合与策略名前缀匹配的并集；只靠 loader 行交叉校验会漏掉 Settings/register 条目。

## 8. 客户端运行时

- 客户端 bundle 必须通过 `window.__ModuleLoader__.load({id,factory,meta})` 注册。`meta` 是 `ClientModuleMeta`，类型在 `@deepseek-ai/dsh-package-manifest/lib/types/client-module.d.ts`。
- 宿主 `DocumentStyles` 读取模块 `meta().stylesheets`，安装 `<style data-plugin data-path>` 并在模块刷新/销毁时回收；插件不得自建 `data-plugin-css`。本插件由构建期同一次 lightningcss 编译同时产出类名与 CSS 文本。
- specifier 的 `/client` 后缀会被宿主剥掉；`@deepseek-ai/dsh-client-ui-primitives/client` 归一到包 id。bundle 必须显式 `neverBundle` 该请求，否则测试替身会进入发布产物。
- 0.4.1-alpha.1 的共享前端模块由 `@deepseek-ai/dsh-client-ui-react` 提供；`dsh-web-frontend` 只内联 `dsh-client-store`。
- 槽位用两段式 `ctx.slots.inject(key, () => ctx.slots.register({...}, Component))`；`ctx.locale.register` 必须放在 `ctx.effect` 内，否则卸载不注销。

## 9. 隔离 web 启动验证

验证真实 web 行为时不要重启日常 profile，它会杀掉当前会话进程。复制一份 home 到独立目录并换端口：

```sh
mkdir -p /tmp/dsh-verify && cd /tmp/dsh-verify
cp -a ~/.dsh/profiles ./profiles
cp -a ~/.dsh/cordis.patch.yml ./cordis.patch.yml
# 本地插件若是相对符号链接，复制后必须改绝对，否则启动会跳过该 bundle
ln -sfn /Users/go/proj/dsh-skill-scope ./profiles/web/node_modules/@dotdance/dsh-skill-scope
DSH_HOME=/tmp/dsh-verify dsh --profile web --no-open --port 3099
```

验证时的接口事实：

1. 无 cookie 的 `GET /api/...` 返回 401；`GET /?token=<启动日志 token>` 返回 303 并设置 `dsh-auth-*` cookie（HttpOnly、SameSite=Strict）。带签名 cookie 后才能访问 API。
2. 本插件的路由只认 POST；`GET /api/skill-scope/global` 落入宿主 404，不是路由未注册。
3. 客户端产物在 `/plugins/`；`__DSH_BOOT__` 中的条目形如 `plugins/??<包名>/client.js&rev=<rev>`，`entry.inject` 来自 `package.json` 的 `dsh.client.inject`。

## 10. 0.4.1-alpha.1 适配面

- `WorkingDirectoryService`：`get(session)` 读投影值，缺省退回 defaultDirectory；`host(session)` 返回远程 `{id,cwd}` 或 undefined；`ensure(agent,signal?)` 走 `working-directory/access`；目录变化通过 `session/event` 的 `workspace-root/change` 观察。
- `SkillLookupOptions` 含 `{cwd?,host?,hostIsOnlyMachine?,signal?}`；`SkillViewOptions` 再加 `scope?`。host 存在时 snapshot 不走缓存。
- preset 可在 isolate realm 提供 skills/tools；根 `ctx.get` 读不到。按 Agent 解析顺序为 `agentPresets.serviceFor` → `agent.ctx.get` → 根 `ctx.get`；写路径必须用 `getTraceable(agent.ctx, raw)` 绑回 Agent 作用域。
- `agent/created` 载荷为 `{agent, source, signal?}`；创建期 signal 原样透传给 `workingDirectory.ensure` 与 `skills.snapshot`。
- on-demand MCP 的 loader 工具名为 `publicToolName(serverName, 'load_tools')`；已加载工具在 own 层，不能 restrict。
- 0.4.1-alpha.1 的 `dsh-tools` 公开面包含 `register/include/restrict/getRegistration/get/getAll/setRoot/setHosts/execute/guard/checkGuards`；`visible` 与 `names` 仍未公开。`restrict` 只校验 allow 的未知名字，deny 按名字惰性匹配（保留名 `run_code` 除外）。
- 0.4.1-alpha.1 的升级指南没有命中本插件：未使用 `recompose`、`agentLoop.create`、`ctx.std.timer`、`writeText/writeBytes`、`CordisError`、`fiber.uid` 或 bail 语义。
