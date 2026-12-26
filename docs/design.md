# dsh-skill-scope 设计文档

- 基准：DSH `0.4.0-alpha.1`（`@deepseek-ai/cordis` `4.2.2-alpha.3`）；声明兼容范围以 `package.json` 的 `engines.dsh` 为准。
- 状态：实现完成，本文件的机制与不变量是当前口径。
- 引用格式：`<包>/lib/<文件>:<行号>`，包根与复核方式见 §12。正文结论只引用已装官方包。

本文档只描述逻辑、机制与接口，不粘贴实现代码。

---

## 1. 背景与目标

### 1.1 要解决的问题

模型在一次会话里能看到的 Skill 与 MCP 工具越来越多，注意力被稀释。既有机制只覆盖一半：

| 能力 | 既有机制的状态 |
| --- | --- |
| 收窄范围 | 只有单一层（按工作区），**没有全局面板** |
| 作用域模型 | **不区分「全局」与「本工程」**，偏向「全机器」视图 |

两者能力互补但都不完整：收窄机制没有全局视图，作用域模型不区分全局与工作区。

### 1.2 合并后的目标

一个插件同时回答两个问题：

1. **全局**：这台机器上、无论哪个工程都能被模型调用的 Skill / MCP，要关掉哪些？
2. **本工程**：在当前工作区里，进一步关掉哪些？

并满足：

- 全局层给的是**默认值**，工作区层可以**逐项**跟随、打开或关闭（三态）。
  全局关掉的项在工作区面板里**仍然可见、可直接打开**；全局打开的也能在本工程单独关掉。
- 两层都不改文件、不改 profile、不改 frontmatter；只收窄「模型可调用」的能力视图。
- 「关掉一个 MCP server」必须**同时**收掉它的工具与它的 system prompt 说明段落：只收工具会留下「可以调用 `mcp__x__*`」的文字指引（5.4）。这一层同样不改任何文件，只是在本 Agent 作用域注册同名段落覆盖宿主那份。
- 用户手动 `/name` 调用 Skill 的行为不受本插件影响——**前提是 shadow 忠实复制原定义**（`content` 等字段原值透传，见 5.1）。「关闭 = 只对模型不可见，保留 `/name`」是显式产品决策（见 §11），不是实现限制。本插件从不写 Skill 文件。

### 1.3 非目标（明确不做）

| 不做 | 原因 |
| --- | --- |
| 创建 / 编辑 / 删除 Skill 文件 | 用户已明确选择「只做启停控制」（create / edit / delete 三个 tab 不做） |
| 安装、发现或提供 Skill / MCP | 插件只收窄既有能力视图 |
| 修改 DSH profile、loader 行、`cordis.yml` | 改配置属于安装期行为，不是运行时策略 |
| 改写 Skill frontmatter | frontmatter 是 Skill 作者的文件，启停是运行期策略，两者不混：改文件会把「模型可见性」变成磁盘上的持久状态，且在只读 Skill 目录上根本不可行；`userInvocable` 语义完全交给 Skill 自身 |
| 新增 / 连接 MCP server | 增删 MCP 只能改 loader 行或改 preset 组合（同属安装期行为）；本插件没有 MCP 注册面 |
| 读取 `.trash` 或提供恢复 UI | 与启停无关 |
| 读取 Skill 正文用于展示 | 面板只列摘要字段（但 shadow 内部需要正文，见 5.1） |

---

## 2. 术语

| 术语 | 含义 |
| --- | --- |
| 策略 | 一份持久化的「关闭哪些能力」的声明。分全局策略与工作区策略。 |
| 全局策略 | 存在 `$DSH_HOME/skill-scope/global.json`，对每个工作区生效。路径经 `dshHomePath('skill-scope','global.json')` 求得（优先级「显式配置 → `$DSH_HOME` → `~/.dsh`」，`dsh-home-paths/lib/index.js:101-106`、`:132`）。存储选型见 3.8。 |
| 工作区策略 | 存在 `<工程根>/.dsh-scope.json`，只对该工程生效。 |
| 名称 | Skill 的 `name`（`^[a-z0-9]+(?:-[a-z0-9]+)*$`）或 MCP 的 `serverName`（`[A-Za-z0-9_-]{1,32}`）。策略按名称取值，与来源无关。 |
| 全局清单 | 与工作区无关、任何 cwd 下都存在的 Skill / MCP 集合。 |
| 工作区清单 | 某个 Agent 在当前 cwd 下**实际能看到**的能力集合。 |
| 生效集 | 逐名字求值的结果：`工程层表里有这项 ? 表里的值 : 全局是否启用`。表里没有 = 跟随全局（见 3.1）。 |
| shadow | 在 Agent 作用域注册一个同名 Skill，`modelInvocable: false`，压住更外层同名 Skill。 |
| restriction | 通过 `tools.restrict({deny})` 在 Agent 作用域上屏蔽一组工具名。 |
| restrictableNames | 该作用域**继承面**上可被 `restrict` 合法屏蔽的工具名集合；`restrict` 只用它校验 `allow`，`deny` 接受任意名字（见 5.2）。取值走非 public 的 `tools.names(scope).restrictable`（0.4.0-alpha.1：`dsh-tools/lib/types/index.d.ts:138` 仍声明 `private names`）；公开的 `getRegistration` / `get` / `getAll` 只给可见面，不能替代它。本插件在自有的窄接口里把候选成员都声明为可选，由 `src/inventory/mcp.ts` 的 `restrictableNamesOf` 探测（事实与行号见 `docs/dsh-runtime-facts.md` §2）。 |
| loader-only server | 在 loader 行里配置了 `@deepseek-ai/dsh-mcp-client`、但没有产出任何 `mcp__` 工具（通常启动失败）的 MCP server。只能只读展示，不可用 `restrict` 关闭。 |
| 非实时视图 | 没有 live Agent 时（`agents.get(sessionId)` 取不到），用全局 registry 和可用的工作区策略拼出的**预演**视图；不等于该会话的实际生效集（见 6.3、7.2）。空白会话**不属于**这一情形，它已有 live Agent。 |
| fail-closed | 收窄动作失败时选择「保持关闭」并显式抛错，而不是静默放行。 |

---

## 3. 策略模型

### 3.1 两层与两个文件

```mermaid
flowchart TD
  G["全局层：$DSH_HOME/skill-scope/global.json（mode / skills[] / mcps[]）"]
  W["工作区层：工程根/.dsh-scope.json（workspace.skills{} / workspace.mcps{}）"]
  D["逐名判定：跟随全局 / 打开 / 关闭"]
  E["Agent 作用域上的实际生效集"]
  G -->|"默认值"| D
  W -->|"按名字覆盖"| D
  D --> E
```

求值顺序固定为：**先算全局，再逐名应用工程层的决定**。每个名字的开关是：

```text
isOpen(name) = 工程层表里有 name ? 表里的值 : 全局是否启用(name)
```

工程层表里**没有**这个名字 = 跟随全局；表里**有** = 工程层的明文决定 —— 可以打开全局关掉的项，也可以关掉全局打开的项。因此全局层是**默认值**，不是上限：工程层既能收窄也能放开。

### 3.2 文件格式

全局文件（新增）：

```json
{
  "version": 1,
  "mode": "blacklist",
  "skills": ["writing-skills", "get-baidu-index"],
  "mcps": ["codegraph"]
}
```

工作区文件（**路径不变**；存储形状见 §3.5，旧数组形态按兼容规则迁移）：

```json
{
  "workspace": {
    "skills": { "md-word-count": false, "writing-plans": true },
    "mcps": { "codegraph": false }
  }
}
```

`workspace.skills` / `workspace.mcps` 是 `名字 → 布尔` 的映射，语义是**绝对状态**：
`false` = 本工程关闭，`true` = 本工程打开（即使全局关着它）。

- **键不存在 = 跟随全局**。因此「改回跟随全局」在文件里表现为**删掉这个键**，而不是写一个与全局相同的值。
- 保存时**剔除与全局同向的条目**：文件恒等于「真实差异集」，写盘即自愈。代价是手写的同向条目会被静默删除（有意取舍）。
- 键排序写回，理由与全局层相同：同一逻辑策略必须产出同一份字节，否则 `revision`（`sha256(content)`）会假变更。
- 工作区层**没有 `mode`**。三态不是第四种 mode，它是「逐名字给定状态」这件事本身；再加一个 mode 字段就等于又把「同一份名单有两种相反含义」请回来（那正是白名单被删的原因，见 3.4）。
- 顶层允许存在其它工具写的未知键（如 `"note"`），保存时原样保留。本插件只用 `workspace` 这一个命名空间。

校验规则（zod，宽松读 + 严格写）：

- `mode` **只有 `blacklist` 一种生效语义**。宽松读取仍接受 `default`，但归一到 `blacklist`；`whitelist` 已不在合法取值内，读到它按非法处理并给迁移 warning。**缺失时两层都取该层缺省**（列表保留但无效）。口径统一为 fail-open。
- `skills` / `mcps` 为字符串数组；去重、排序后写回；单数组上限 512。
- 名称在写入前按类型各做一次正则校验；非法名称整体拒绝并回 400。
- 解析失败时**不覆盖**原文件，按「空策略」使用，并在响应中带上 `warning`。

### 3.3 名字键控与交叉语义

策略按名称生效，因此有一条必须写进 UI 文案的推论：

> 若某个名称同时存在于全局根与某个工程根，**两层对该名称的所有来源同时生效** —— 全局的默认值、以及工程层的覆盖，都不区分来源。

这是「按名字键控」的直接结果，不是缺陷。它有一个有用推论：同名 Skill 不需要逐来源开关，一次决定就够。

### 3.4 mode 语义

**只有黑名单一种语义**：

| mode | 列表含义 | 生效集 |
| --- | --- | --- |
| `blacklist` | 列表内为关闭项 | 清单 − 列表 |
| `default`（仅读取兼容） | 归一为 `blacklist` | 清单 − 列表 |

白名单被删除的理由：它让同一个 `skills` 数组在不同模式下**含义相反**（黑名单里在名单上
= 关闭，白名单里在名单上 = 启用），是「关掉一项反而把其他项打开」那类缺陷的温床；
且它有一个无法闭合的缺口——**未出现在名单里的名字不可枚举**，于是全局层关掉了什么，
工作区层无从如实反映（该模式下只能返回空集合，宁可多显示）。

删除后名单永远可枚举，「全局关了哪些」有确切答案。

工作区层**不再沿用黑名单**：它是逐项表（3.2），因此既不需要「全局关了哪些」这份补集，也不会把两种相反含义塞进同一个数组。两层各自只有一种读法：**全局的数组 = 关掉的名字；工作区的表 = 明文状态**。（不变量 1/2/3/27）

### 3.5 兼容与迁移

**文件名**：工作区策略文件为 **`.dsh-scope.json`**（`paths.ts` 的 `WORKSPACE_POLICY_FILE`）。

**文件形态（两种并存，读取都支持）**：

| 形态 | 谁写出的 | 怎么读 |
| --- | --- | --- |
| 旧：`{"default":{"mode":"blacklist","skills":[…],"mcps":[…]}}` | 旧数组形态（本机现存策略文件多为此形态） | 数组里每个名字都当作 `false`（旧数组的唯一含义就是「关」）；`mode` 丢弃（工作区层没有 mode） |
| 新：`{"workspace":{"skills":{…},"mcps":{…}}}` | 当前形态 | 直接读表；键不存在 = 跟随全局 |

**迁移是懒的**：只有该工程**真的写盘**时才发生（面板里改一项并保存）。理由有三条：
① 插件没有「所有工程」注册表 —— 工程文件路径由会话 `cwd` 算出来，批量迁移只能扫盘猜根目录或从 `~/.dsh/sessions/--…--/` 反解路径，两者都不可靠，且会在启动时就写盘；
② 懒迁移不需要用户做任何事，老工程下次打开照常工作；
③ 一次性批迁移会让「同一个逻辑策略」在不同工程里写出不同条数，难以解释。

**旧格式兼容分支永久保留**，不当过渡代码删：删掉它，任何半年没打开的工程下次打开时会静默丢掉全部设置。

**首次保存会「瘦身」**：写盘时剔除与全局同向的条目，因此旧文件里那些「全局早就关着、工程层又记了一遍」的重复条目会消失（本机实测：418 条 → 保留 54 条，丢弃 87%）。这不是丢设置 —— 那些条目的效果与「跟随全局」完全相同；面板上也不会出现任何未预期变化。

**并发写者**：`.dsh-scope.json` 的读写用模块级 promise 链串行化**进程内**的写，**不取文件锁**；读取则整份 JSON 解析，只取 `workspace` 字段，再整份写回（保留其它顶层键）。本插件读写该文件时不与其他插件协作；若有另一个写者同样读写它，同一次保存仍可能互相覆盖，这条边界要写进 README。

### 3.6 读写规则

- **写入走宿主侧 `node:fs`**（实测确定）：`ctx.get('fs')` 是**模型能力缝**，它的沙箱围栏按**目标路径**判定，可写根只有 `workspaceRoot`、`/tmp` 与 `tmpdir()`（`dsh-fs-sandbox/lib/index.js:157-166` 的 `checkedTarget`；集合在 `dsh-sandbox/lib/index.js:166-173` 的 `writableRoots`）。全局策略文件在 `$DSH_HOME/skill-scope/` 下，**永远不在可写根内**，所以在宿主默认的 `workspace-write` 模式下 `writeText` 必然抛 `FS_SANDBOX_DENIED` —— 实测「带 `sandboxPolicy`」与「不带」两种写法结果**完全相同**（证据见 `docs/dsh-runtime-facts.md` §1）。官方包先例同向：`dsh-plugin-manager`（写 `$DSH_HOME/profiles/**`）与 `dsh-credentials-local`（写 `~/.dsh/.credentials.yaml`）都用 `node:fs` + `writeFileAtomic` + `withFileLock`，已装官方包里**没有一个**用 `ctx.fs` 写自有配置文件。因此读写都由插件在宿主侧自己做，原子性交给 `@deepseek-ai/dsh-atomic-write` 的 `writeFileAtomic(filename, content, { mode })`（`mode` **必填**，`dsh-atomic-write/lib/types/index.d.ts:47-83`）：策略文件用 `0o600`，其父目录用 `0o700`。
- **陈旧性检查用内容哈希**：`FsWriteIntent` / `FsVersion` 是 `ctx.fs` 的概念，宿主侧写入用不上。改为：在 `withFileLock` 的临界区内读当前文件内容，取 `sha256(content)` 摘要作为该文件的 `revision` 返回给面板，保存时原样回传比较；不符即拒绝写入并回 `409 stale-revision`。因为「读 → 比较 → 原子替换」整体在文件锁的临界区内，不存在「先查后写」的窗口。`mtime` 不参与判定：同秒内两次写入会撞车，且不同文件系统的精度不一致。文件不存在时 `revision` 为 `null`，语义是「当前无策略」。
- 读取宽容（fail-open）：文件不存在 = 空策略；JSON 坏或 schema 不符 = 空策略 + `warning`，且**不自动修复**（自动修复会把用户的意图改掉）；全局 `mode` 缺失按 `blacklist` 之前先归一（列表保留但无效）。三者同一条口径：读不懂就什么都不关。工作区侧同样逐字段宽容：某个值不是布尔 ⇒ 该项按「跟随全局」并给 warning，**不整份丢弃**（其余条目照常生效）；`default` 与 `workspace` 同时存在 ⇒ 以 `workspace` 为准 + warning。
- 并发：进程内按文件路径串行化写操作；跨进程由 `@deepseek-ai/dsh-atomic-write` 的 `withFileLock(file, op, { waitMs? })`（`wx` 创建的 `<file>.lock` 兄弟文件，记录持有者 PID）覆盖读-改-写周期。读侧无需加锁：`rename` 提交是原子的。
- 目录不存在时按需创建（`$DSH_HOME/skill-scope/`）。路径来自官方 `@deepseek-ai/dsh-home-paths`（`resolveDshHome()` / `dshHomePath()`；优先级「显式配置 → `$DSH_HOME` → `~/.dsh`」，空白的 `$DSH_HOME` 视同未设置），不手工拼 `~/.dsh`。
- **sandbox 策略参数整体作废**：既然写入不走 `ctx.fs`，`sandboxPolicy.resolve({ session, mode })` 与「能取到就带上、取不到按后端默认并标注」这套口径就没有落点了 —— 宿主侧写入本来就在宿主权限内，与模型能力缝的沙箱模式无关。**一条会误导人的环境事实**：本机 `~/.dsh/profiles/web/cordis.patch.yml` 把 `dsh-permission-presets` 的 `defaultPreset` 配成 `danger-full-access`，所以在 web 会话里 `ctx.fs` 恰好也能写 `$DSH_HOME`；那是用户本机的 preset 配置，不是契约，插件不得依赖。

### 3.7 生效时机：创建时落地 + 回合边界生效

一条规则：**策略在「回合边界」上生效——`agent/created` 时先按当时的全局策略与工作区策略落地一次收窄面；此后每次保存都对该会话的活跃 Agent 重新落地，从该会话的下一回合装配起生效。回合内不变，跨回合重读。**

**为什么不用「会话内锁定」**：锁定规则的前提是「空白会话没有 live Agent」，而实测证伪了它 —— `session.create` 时就已建 Agent，`agents.list()` 又能枚举活跃 Agent。前提一坏，锁定就产生自相矛盾的后果：**§7.2 的主用法（在空白会话的 chip 里改本工程策略）反而对它自己那个会话不生效**，因为该会话的 Agent 早在用户编辑之前就创建并冻结了。因此改为「回合边界生效」。**保留下来的实质是「回合内稳定」**：正在生成的这一回合不受影响，避免模型看到的工具列表在本回合中途改变。

**为什么挂在 `agent/created`**：不挂在 `system-prompt/assemble` 上，因为「只有装配上下文才拿得到 `cwd`」这个理由不成立 —— `cwd` 由 `workingDirectory.get(session)` 同步给出（取不到服务或为空时退回 `agent.session.header.cwd`），skill 查找的完整 `lookup` 由 `lookupOf(get, agent, signal?)` 经 `workingDirectory.host(session)` 与 `workingDirectory.ensure(agent, signal)` 构造（见 4.2）。选 `agent/created` 的决定性原因是**它能保证注册面早于该 Agent 的第一次装配**：该事件是 serial 派发、监听器被逐个 `await`（`dsh-agent/lib/index.js:734`），因此 5.1/5.2/5.4 的 shadow、restriction 与 prompt 段落覆盖都能在首次装配之前落地，不需要装配瀑布、不需要重跑。**包括 system prompt 那一段也一样**：段落是在装配时按「可见层后写的赢」取的，本插件在 `agent/created` 注册的覆盖层因此对该 Agent 的首次装配即生效（5.4）。这个保证**有前提**：监听器必须 `await` 落地本身，不能在启动 drain 之后提前返回（见 5.3 的「创建期屏障」）。代价是这里的监听器**绝不许抛错**（`api-catalog.js` 事件描述：会让会话创建失败），所以一律 fail-open。

| 场景 | 结果 |
| --- | --- |
| 在**空白会话**（从未发过消息）的工作区面板里改策略 | 该会话**已经有** live Agent（实测）；保存即对该活跃 Agent 重新落地，因此它**首个回合**的装配就按新策略 ⇒ 对该会话生效（7.2 的主用法因此成立） |
| 在**已发起过请求**的会话里改策略（任一层） | 当前回合不受影响；重新落地后自**下一回合**装配起生效（实测：对 live Agent 施加 `restrict` 后下一次装配即收窄；清单变化同样「下一个 pre-step 生效」） |
| 在运行中的会话里打开全局面板改全局策略 | 同上一行（全局策略是各会话下一次重读时的输入）；另影响此后新建的会话 |
| 会话进行中清单发生变化（provider 失效、文件增删、MCP 连接完成） | 隐藏集按当前清单重算，但**清单只决定「能不能贴」，不决定「要不要撤」**：新出现的、名字在关闭集里的 Skill 被补上 shadow；已有封条只在策略解除时才撤（逐名语义见 5.3） |

**没有任何东西被冻结**：每次触发都重读策略与清单。被固定的是**回合内稳定** —— 一次装配用同一份策略与同一份清单算隐藏集，回合中途不重算（见 5.3）。策略变化由保存驱动，保存成功后调用 reapply；该调用只负责排队一次重新求值。若同一 Agent 已有落地操作在进行，后续请求不会另起一轮，而是**共享那一轮的 in-flight Promise**，因此调用方等到的是「本轮 drain 真正结束」，不是「请求已入队」。后台 drain 仍按 per-Agent serial 队列收敛，`pending` 只用来标记「本轮之后还有新请求」。由此：`agent/created` 返回时 shadow/restriction 已落地（首个装配即按策略执行）；`reapply` 返回时本轮已收敛，但期间新到的请求可能还留了一轮。该等待是**必需**的——把这里改成 `void` 后，宿主会在过滤落地前完成会话创建，首个 `agent/pre-step` 读到未过滤的完整目录，随后再收到一份整份替换的目录（见 §5.3 的「创建期屏障」）。


该语义必须在 UI 上显式表达（见 7.3）。两条读路由**不返回**任何会话状态字段：没有 UI 读它们（7.3 的文案只讲「保存后何时生效」，不随会话状态变化）。

### 3.8 为什么全局策略是自己的一份 JSON

全局策略的存放位置由三个候选的比较得出（比较时用全库检索统计了本机 profile 中实际出现的写法）：

| 候选 | 实际用法 | 结论 |
| --- | --- | --- |
| `$DSH_HOME/skill-scope/global.json`（本项目选它） | 本机 profile 中多数已装包都这么放自己的状态文件；跨 profile 稳定；文件自可见、可备份 | ✅ 采用 |
| `ctx.settings`（写 `cordis.patch.yml`） | 官方包用它写**本 profile 的配置**：文档路径由 profile 决定（`dsh-settings/lib/index.js:400-401` → `$DSH_HOME/profiles/<name>/cordis.patch.yml`）。0.2.0 起已**移除** `settings.register`（`dsh-plugin-codegraph-project/lib/index.js:102-105` 记录该迁移），本仓库全库检索 `settings.define` 为 **0 命中** | ❌ 不用：策略是「与 profile 无关的机器级事实」，写进 patched 配置会让换 profile 失效，还会改动用户人写的 YAML |
| `ctx.storage`（KV hub） | 只有官方包在用（`dsh-workspace`、`dsh-session-projection-cache`、`dsh-schedule`），且其文档明确「unit 不负责串行化并发写」；根目录 `$DSH_HOME/storages`，需要注册 domain | ❌ 不用：为一个 2 KB 的策略引入 KV 域、版本与迁移成本 |

补充一条同类先例：本机已存在 `~/.dsh/dsh-skill-hub.json`（`{"version":4,"disabled":[…]}`，约 70 KB），形态正是「**$DSH_HOME 下的全局 Skill 禁用清单 JSON**」。可见「全局启停清单放 `$DSH_HOME` 下的一份 JSON」是这台机器上既有的选择。

---

## 4. 清单定义

修正内容：**全局清单只列全局可见的 Skill / MCP；工作区内部的 Skill / MCP 只在工作区层展示与控制。** 全局层因此不需要枚举任何会话的工作区，也不需要跨会话扫描。

### 4.1 全局层清单 = 与工作区无关的集合

依据是官方文件系统 provider 的根解析（`dsh-skill-filesystem/lib/index.js:149-186`）：

| 根 | 来源标记 | 何时出现 |
| --- | --- | --- |
| `<工程根>/.dsh/skills` | `project-dsh` | **仅当调用带 `cwd`**（:151） |
| `<工程根>/.agents/skills` | `project-agents` | **仅当调用带 `cwd`** |
| `customSkillDirs` | `custom` | **宿主给文件系统 provider 配了自定义目录时** |
| `$DSH_HOME/skills`（跳过 `.system`） | `user-dsh` | 总是 |
| `$AGENTS_HOME/skills` | `user-agents` | 总是 |
| `bundledSkillDir` | `bundled` | 配置或 `DSH_BUNDLED_SKILL_DIR` 存在时 |

所以 `skills.snapshot({})`（不传 `scope`、不传 `cwd`）恰好给出 `custom + user-dsh + user-agents + bundled`，即「无论哪个工程都存在」的集合。这就是全局清单，无需自建扫描器。

### 4.2 工作区层清单 = Agent 作用域视图

通过会话解析出 live Agent，再读它的作用域视图：

- `ctx.agents.get(sessionId)` 得到 Agent（`agent.id === agent.session.id`，见 `dsh-agent/lib/index.js:510-512`）。
- `skillsOf(get, fallback, agent).snapshot(lookup)` 得到该 Agent 在当前工作目录下的合并视图（global 层 + preset 层 + agent 层的最近层胜出结果）。`lookup` 由 `src/agent/lookup.ts` 的 `lookupOf(get, agent, signal?)` 构造：含 `scope`（Agent 本体 `raw ?? agent`）与 `cwd`；有远程执行主机时带 `host`（`host(session).id`）与 `hostIsOnlyMachine`（`execHostPolicy.canSwitchHosts(session) === false`），否则 `cwd` 来自 `workingDirectory.ensure(agent, signal)`；创建期透传 `signal`。`readAgentSkills`、`applySkillShadow` 的 `get` / `snapshot` 与 hooks 的 `planRound` 三处共用同一份 `lookup`。
- **`scope: agent` 不可省略**：`snapshot()` 的可见层**只由显式的 `options.scope` 决定**——`collectFresh` 用 `[global, ...chainLayers(options.scope)]` 拼层（`dsh-skill/lib/index.js:311-312`），而 `chainLayers(undefined)` 是空链，只剩 global 层（`dsh-scope/lib/index.js:162-169`，`:173` 的注释写作「undefined for the global view」）。`SkillRegistry` 只在**注册**时用 `scopeOf(this.ctx)` 落层（`dsh-skill/lib/index.js:206-228`，全文件仅此一处 `scopeOf` **调用**），**读取不会从 `this.ctx` 兜底**。因此「从 `agent.ctx` 上取到服务」这件事本身不构成读取作用域，必须显式传 `scope`。
- **服务按 Agent 解析，不能用插件自己的 `ctx.get(...)` 顶替**：preset 可以把 `skills`、`tools` 这样的服务 isolate 进自己的 realm，此时根部 `ctx.get(...)` 读不到。`src/agent/lookup.ts` 的 `agentService` 依次试 `agentPresets.serviceFor(agent, name)`（preset isolate 的实现，经 `getTraceable(agent.ctx, …)` 把访问者绑回 Agent ctx）→ `agent.ctx.get(name)` → 根 `ctx.get(name)`；`skillsOf` / `toolsOf` 用它取读写服务。`register()` / `restrict()` 还要检查自身调用上下文（非作用域上下文会抛 `tools.restrict() requires a scoped context (agent.ctx)`），因此写路径经 `makeScopedService` 用同一个 `agentService` 解析后再调用，根服务只作降级。
- **清单不按 `modelInvocable` 过滤**：面板呈现三态全量（开 / 关 / 上游禁用），因为「关掉一个 Skill」的手段就是把它遮蔽成 `modelInvocable: false`，用这个字段筛清单等于拿「关闭的结果」当「关闭的依据」（按该字段筛清单曾使可见项从 16 条掉到 2 条）。`SkillSummary.invocation` 是必填字段（见 12 节），官方谓词 `isModelInvocable`（`dsh-skill/lib/index.js:50` 定义、`:579` 导出）只用于判断「模型此刻能不能调用它」，不用于筛清单。
- **区分「当前值」与「上游真相」**：`modelInvocable: false` 有两种来源 —— 上游 frontmatter 自己写了 `disable-model-invocation: true`，或本插件遮蔽。前者无法被打开（本插件只做减法），所以这类行在面板上**只读 + 标注**，不提供开关。判定不能只看 `modelInvocable`，否则会把用户自己关掉的行误判成上游禁用而锁死；工作区路由因此额外返回 `upstreamModelInvocable`，算法见不变量 28。
- **读取清单前先检查完整性**：`snapshot().complete !== true` 时不改变当前生效状态、记录警告，并按「未知」而不是按「空清单」处理。官方 doc 明确这不完整观察**不会被缓存**，消费者应「保留 last-good 状态并在下一个请求边界重试」（`api-catalog.js` 服务 `skills.snapshot` 的描述）。
- 全局策略已关闭的名称**照样列出**（显示为关、可直接打开），不从清单里减掉：清单回答「有哪些东西」，策略回答「哪些开着」，两者分开（不变量 2、21）。

因此工作区层清单**天然覆盖**了 preset 层技能（preset 自带 `customSkillDirs`、preset 作用域 provider 注册）——该限制在本设计里被并进「工作区层视图」而消失。

### 4.3 MCP 清单

清单由两个来源并集得到，**两个来源的可写权限不同**：

1. **工具名来源（可关闭）**：可见工具面（0.4.0-alpha.1 是非 public 的 `visible(scope)`；`tools.getAll(scope)` **不是**等价物，它经 `selectRoot`，PTC root 下只剩程序入口，只当最后一档。统一走 `toolNamesOf`）里以 `mcp__` 开头的工具名，按 `mcp__<serverName>__<rawName>` 分组。
   - 工作区面板额外补回本插件的 `mcpDeny.keys() ∩ names(scope).restrictable`，使已隐藏的继承工具仍能重新开启。面板和执行层共用 `rosterOf`。已下发的工具沿用原 server 归属，解除该策略后按当前名册做最长前缀匹配，已移除且已解禁的历史名不参与重新分配。分组时把 `mcpHidden` 和由注册描述确认的 on-demand server 纳入已知名集合。普通工具仅凭 `__load_tools` 后缀不能判为 loader。历史记录只保留仍在可收窄面且被本插件隐藏的 loader，防止已移除的长名称抢占当前工具前缀。
   - **解析优先用「已知 server 名集合」做最长前缀匹配**：官方构造是 `` `mcp__${serverName}__${rawName}` ``，再按 DeepSeek 函数名契约（64 字符、`[A-Za-z0-9_-]`）做字符替换，改动过就截断并追加 12 位 SHA-256 前缀（`dsh-mcp-client/lib/index.js:621-628`，`HASH_LENGTH` 在 `:597`）。而 server 名的合法集合是 `/^[A-Za-z0-9_-]{1,32}$/`（`:1748`）——**允许下划线**，所以 `mcp__` 之后「第一个 `__`」并不必然是边界，纯正则解析在构造上就不唯一。已知 server 名有权威来源（第 2 类的配置来源：loader 行 + `mcpManager.list()`），用**最长前缀匹配**即确定；只有遇到未知 server 时才退化为「去掉前导 `mcp__` 后取到下一个 `__` 之前」的启发式（非贪婪取**最短**段）。这条启发式不额外记日志：它每轮 `tools/change` 都会走一遍，日志会淹没真正的失败；名册并集（见下）已经把它收窄到「配置名与上轮隐藏名都拼不出来」的场合。
   - 不要假设工具名里只有一个 `__`，也不要用「取第一个 `__` 之前」——那会得到 `mcp`。
2. **配置来源（只读）**：以 `ctx.mcpManager.list()` 为主（**Settings 里配的 server 只走这条**，不产生 loader 行；跳过 `configured: false` 的残留清理记录），loader 行兜底补充 manager 没列出的名字（`name === '@deepseek-ai/dsh-mcp-client'` 的 `options.config.serverName`）。同名时 `toolLoading` 优先从 loader 行的 `options.config.toolLoading` 读：`'on-demand'` 记为 `'on-demand'`，其余（含缺省）记为 `'eager'`；仅在没有 loader 行时用 `mcpManager.config.servers.get()[name].toolLoading` 兜底；两处都读不到的记为 `null`。这能覆盖「已配置但没有产出任何工具」的 server（典型是启动失败）。两条路径都读不到时按空列表处理（fail-open）。

**「策略里的这个名字现在存不存在」由三路并集判定**（`src/inventory/roster.ts` 的 `rosterOf`，`planRound` 每轮建一本，之后三处调用点只问它）：配置名（含经注册描述确认的 loader 所属 server）∪ 上轮已隐藏的名字 ∪ **策略名与工具前缀直接匹配**（`mcp__<name>__`）。最后一路覆盖 preset 挂载等「读得到工具、读不到配置名」的 server（它们根本不出现在配置名里），并专治含 `__` 的 server：配置名读不到时启发式会把它切成更短的名字（`foo__bar` → `foo`），拿策略名本身当前缀去验存在性就绕开了这次猜测，因为策略名来自用户配置。上轮隐藏名这一路保证任何一轮读空都不许悄悄放开。并集只增不减，因为每一路都会单独失手，而任何一路的缺口都会把已关的 server 判成「不存在」⇒ 隐藏集缩 ⇒ restriction 重建、说明段落重贴（即 §5.3 的「清单缩径」失效）。

不采用第四路「用启发式把工具名反推成 server 名（`serverNameOf(tool, knownServers)`）」：能反推出名字 `s` 就意味着某个工具以 `mcp__s__` 开头，只要 `s` 在策略里第三路也会收它；不在策略里，收进名册也没有用处——它加不进任何新名字，只让人以为它在承重。`serverNameOf` 仍是唯一的解析实现（`src/inventory/roster.ts`），面板分组与名册（`src/inventory/roster.ts` 的 `serverOf`）共用它；执行层不再自己拼解析入参，改问 `plan.roster`。

**`deny` 的解析口径也用这份并集，不用会读短的配置名册**：工具名折回 server 名靠最长前缀匹配，而匹配依赖名册。配置名册缺项时，含 `__` 的 server 会被启发式切成更短的名字（`foo__bar` → `foo`），于是「本轮展开」与「上轮保留」双路同时认不出该工具，`deny` 变空，旧 restriction 被释放、工具重新可见。
   同时订阅 `ctx.mcpManager.watch(signal)`：`list()` 只保证「读的时候最新」，没人通知插件重读；新增/删除 server 既不产生 loader 行、也不发 `tools/change`。订阅必须走 `ctx.inject(['mcpManager'], …)` —— 本插件排在 `mcp-manager` 之前装配，同步 `ctx.get` 拿到 `undefined`（实测），订阅会静默不建立。

**deny 里的名字不做二次校验**：`restrict` 校验的是 `allow`，不是 `deny`。`dsh-tools/lib/index.js:580-581` 的原文是 `const unknown = (allow ?? []).filter((name) => !known.has(name))`，只对白名单报 `names unknown …`；`deny` 是纯名字集合，解析时只在匹配处取 `filter.deny.has(name)`（`:395`）。所以 deny 里留着**当前已不存在的工具名**是惰性的：不抛错，只在该名字重新出现时继续挡着。

因此 deny 的构成是两条，且**都不过 `restrictable` 门槛**：

- **本轮展开**：可收窄集（`names(scope).restrictable`）里属于隐藏 server 的工具名；
- **上轮保留**：`state.mcpDeny` 里仍属隐藏 server 的名字（`ServerRoster.keptOf`：归一成 server 名，仍命中隐藏集才留）。

两路取并集是必须的：覆盖式重算会在「工具面读短」时算出更小的 deny，而 `applyMcpRestriction` 是「先挂新层、后撤旧层」⇒ 被漏掉的那批工具在窗口内重新可见。并集让 deny 只随「策略解除」变小。

**deny 的成员不要求此刻存在**：第 1 类里只有「这一刻在可收窄集里」的工具名会被展开进来，第 2 类则会带上上一轮下发过、此刻可能已经消失的名字（惰性，见本节开头）。所以 deny 的语义是「**曾经**属于某个可关 server 的工具名」，不是「当前工具面」。这条与「本轮展开只以可收窄集为准」并不冲突：展开只看当前，保留只看隐藏集。

一个 server 若只有 loader 行、没有任何工具，它无法展开成工具名（因此也不该进 deny），却仍要出现在面板里：第 2 类来源负责「让用户看见」，第 1 类来源负责「真的挡得住」。

**on-demand server**：`toolLoading: 'on-demand'` 的 server 只先注册 loader 工具 `mcp__<server>__load_tools`，它也在可收窄工具面里，随隐藏 server 的前缀展开进 deny（不变量 11），因此 loader 工具本身被挡住。但 loader 之后加载出来的工具注册在 **Agent 自己的层**（own 层豁免 `restrict`），一旦加载就无法由本插件撤销。清单行带 `toolLoading` 字段（值来自 loader 行或 manager `config.servers.get()`，见第 2 类来源；作用域里没有配置来源的 server 由可见的 loader 工具反查），面板对 `on-demand` 行显示提示（`mcps.onDemandNotice`）。

- loader-only server 只能**只读展示**，不提供开关。**不渲染原因文案**：`toMcpRows` 只设 `readonly: true`，`readonlyReason` 从未实现（与 7.1 同口径）。

**两层清单不一定相同**：可见工具面由作用域决定，与 Skill 同理。全局层用插件自身的全局视图（不带 scope 的 `toolNamesOf(tools)`，不含任何 Agent 作用域）；工作区层用带 `agent` 的同一调用，它包含 preset / agent 作用域注册的 MCP。宿主**支持**作用域内 MCP：`dsh-mcp-client` 的 `activeServerNames` 注释（`:769-773`）说明 server 名预留是**按注册作用域隔离**的（「Agent-scoped MCP servers may reuse a namespace in another Agent」）；**但「作用域内 MCP」不等于「Agent 层注册」** —— 一个易犯的错误举例是：本机 `dsh-plugin-codegraph-project` 的 MCP 工具**注册在根 ctx（GLOBAL 层）**，因此**可以**被 `restrict` 收窄（见 §10）。它的 per-session 行为不是靠分层注册，而是靠「按工具名引用计数的**一份**全局注册」加「按 `agent.id` 路由 + **一个根 guard**」（`lib/agent-tools.js:233`、`:248`、`:299`、`:383`）。

因此工作区层清单里会出现三类行，UI 必须区分：**可关闭**（继承面：global / preset / 祖先作用域注册）、**只读-未加载**（loader 行配置了但没产出工具；行上无开关、也无标注）、**只读-本会话自有**（直接注册在 Agent 自带的那一层，`restrict` 从定义上就管不到，见 5.2）。
第三类**有真实实例**：凡是把工具注册进 `agentCtx` 的路径都落在这一层，本机至少两处 ——
①ACP 客户端的每会话 MCP 挂载：`dsh-acp/lib/index.js:216 mountAcpMcpServers(agentCtx, servers, sessionCwd)`，
其文档 `:212` 原文是「unpublished Agent scope that owns the MCP clients and tools」，
`:218 for (const config of configs) await agentCtx.plugin(McpClient, config)`，
调用点 `:657`（`setup: (agentCtx) => composeAgent(agentCtx, options)`）在 `:652` 的 `agents.create` 内、Agent 发布**之前**，挂载本身在 `:619`；
②`dsh-subagent/lib/index.js:1091 childCtx.tools.register({` 把结构化输出工具注册进**子 Agent 本层**，且它必须能被模型调用。
⇒ 这一类必须靠**逐名探测**判定，不得按插件类型推断（codegraph 就是被推错的例子）。

### 4.4 已确认的边界与交叉效应

| 情形 | 行为 | 说明 |
| --- | --- | --- |
| 名字既是全局 Skill 又是工程 Skill | 全局面板关闭它 → 两处都消失 | 名字键控，见 3.3 |
| 名字只存在于某个工程 | 全局面板不出现 | 在该工程的工作区面板里关闭；全局面板无「按名称添加」入口，因此**不能**全机器关闭一个只存在于某工程的 Skill |
| preset 层提供的 Skill | 全局面板不出现，工作区面板出现 | 同上：只能在对应工作区面板里关闭 |
| MCP（全局 loader 行或 Settings 注册） | 两层清单**分别**列出，不假设相同 | 可见面由作用域决定；清单来自工具名 ∪ `mcpManager.list()`（主）∪ loader 行（兜底），见 4.3 |
| MCP（preset / agent 作用域注册） | 只在工作区层出现 | 归属工作区层；全局层不跨会话枚举 |
| 配置了但没有工具的 MCP server（loader 行或 Settings） | 两层都可以只读展示，**都不能关闭** | 没有工具名可展开进 deny，见 4.3 |
| 直接注册在 **Agent 自带层**的 MCP / 工具（实例：ACP 每会话挂载的 MCP `dsh-acp/lib/index.js:216-218`、子 Agent 的结构化输出工具 `dsh-subagent/lib/index.js:1091-1124`；**不是** `dsh-plugin-codegraph-project`，它属全局层） | 只出现在工作区层，且**只读、不能关闭**（`guard` 可拦调用，见 5.2） | 它们进 `knownNames` 与 `visible`、但**不进** `restrictableNames`（own 层被排除）；「不能关闭」靠的是本插件不把非可收窄名放进 `deny`（不变量 11）与面板不提供开关，见 4.3、5.2 |
| 工作区面板里的 MCP 段 | 列**全部** server（全局关闭的也在内，开关为关）+「本作用域注册项」，**不显示关闭计数**（`tests/client/WorkspaceModal.spec.tsx` 明令该元素为 `null`） | 避免「明明有却看不到」的困惑 |

---

## 5. 执行机制

### 5.1 Skill：Agent 层 shadow（已核实）

**作用域证据链**（这是本设计最关键的一条）：

1. `dsh-agent-loop/lib/index.js:580-581`：`this.scope = createScope(loopCtx, this); this.ctx = this.scope.ctx;` —— Agent 的 ctx 就是它的作用域上下文。
2. `dsh-scope/lib/index.js:293-306`：`createScope` 用 `fiber.ctx.extend({ [kScope]: key })` 打标记；`:312-314` `scopeOf(ctx)` 即 `ctx[kScope]`。
3. `dsh-agent/lib/index.js:669`：carrier 为 `scopeTarget(agent, agent)` —— **Agent 本身是它自己的作用域 key**。
4. `dsh-skill/lib/index.js:206-228`：`register(skill)` 用 `scopeOf(this.ctx)` 决定落层；读取时按 `chainLayers` 从最近层向外合并、先到者胜（`collectFresh` 在 `:311-312`）。

⇒ 在 `agent.ctx.get('skills')` 上注册的同名 Skill 落在 **Agent 层**，是链上最近的一层，因此**压得住 preset 层与全局层**的同名 Skill。

> **已实测**：三条判定同时成立 —— ①Agent 层 `modelInvocable:false` 且全局视图未外溢；②**模型收到的技能目录消息不含该名字**（对照臂 `catalogMentionsProbeDemo:true` vs 实验臂 `false`）；③`skill` 工具调用抛 `skill "…" is not available for model invocation`。证据见 `docs/dsh-runtime-facts.md` §5。

> **承重约束：层查找按对象身份索引，传「字段相同的替身」等于传错作用域。**
>
> `dsh-scope` 的两条层查找都按对象身份做键：`peek(scope)` 走 `this.scoped.get(scope)`
> （`dsh-scope/lib/index.js:151-152`），`scopeChainOf(key)` 走 `scopeParents` 这个 **WeakMap**
> （同文件 `:239`、`:276-280`）。而本插件内部为了结构化处理，用 `asAgentLike()` 把宿主载荷
> 重包成 `{ id, ctx, session }` —— **这是一个新对象**，字段与原 agent 相同，但 `!==`。
> 拿它当 `snapshot({ scope })` 会查不到 Agent 层，静默退化成只读全局层。
>
> 实测（probe1 / 3131-3133，chat 工作区，`hidden=137`）：
> ```
> scope = 替身（ctor=Object）          → exposed=69   md-word-count 读回 modelInvocable=true
> scope = 本体（ctor=ReactLoopAgent）  → exposed=1    （只剩真漏的 browser-skill）
> [CHK-SCOPEKEY] agentAsScope_isSameAsScopeKey=false  scopeKeyCtor=ReactLoopAgent  agentCtor=Object
> ```
> ⇒ 遮蔽本身**是生效的**（136/137），此前看到的 69 全部是探针传错 scope 造成的假象。
>
> 因此 `AgentLike` 新增承重字段 `raw`（宿主原始对象本体），`asAgentLike` 原样保存；
> 复验路径必须用 `lookup.scope`（即 `scopeOf(agent)`，有宿主本体用本体）。**任何要读 Agent 层的调用都必须传这个本体**，
> 不能传任何重新构造的 `{ id, … }` 字面量。

支持 `registerProvider` 的宿主按 Agent 和来源分组注册遮蔽项，rank 取宿主允许的最小有限值 `-Number.MAX_VALUE`。即使位置不变，外部清单和手动调用都通过当前宿主的注册表和原 Agent 作用域解析。仅在内部读取原件时跳过本 Agent 自己的遮蔽项，保留 Agent 自有、preset 和全局的正常优先级。这样即使插件和宿主各自加载一份 `dsh-scope`，也不依赖插件副本的父层映射。找不到原件时目录保留禁用占位，正文返回空。

远端宿主每次 `get` 都会重新发现目录。通过宿主 `layers.peek(scope)` 确认的继承项直接使用清单摘要，手动调用再加载正文。Agent 自有项或无法确认归属时仍读取完整定义。内部策略扫描只需名称和模型权限，读取原件和判断模型权限分别使用独立的本地目录缓存。面板通过宿主透传的 `invocation` 上的非枚举标记恢复当前来源，再做官方过滤。

仅提供 `register` 的旧服务仍使用静态副本，无法动态切换正文。该接口的注册细节如下。

- `register()` 先 `validateRuntimeSkill`：名称必须匹配 `^[a-z0-9]+(?:-[a-z0-9]+)*$`；`description` 必须非空；否则抛错。
- 注册对象必须是**完整定义**：形如 `{ ...definition, invocation: { ...definition.invocation, modelInvocable: false, userInvocable: <原值> } }`。`definition` 只能来自 `skills.get(name, { scope: agent, cwd })`——`snapshot()` / `toSummary()` **不返回 `content`**（`snapshot` 在 `dsh-skill/lib/index.js:247-252`，`toSummary` 在 `:504-516`），而 `SkillRegistration` 的 `content` 是必填字段（`lib/types/index.d.ts` 的 `SkillRegistration = Omit<SkillDefinition,'invocation'|'provider'>`）。
- `content` 等字段必须原值透传**：`path` / `whenToUse` / `resourceBase` 不是「可选」，而是「有则原值复制」。`validateRuntimeSkill` 只校验名称、非空 `description` 与 `invocation` 布尔（`dsh-skill/lib/index.js:478-482`），**不校验 `content`**；漏复制不会报错，只会静默产出一个空技能。做法就是先整体取定义、再覆盖 `invocation` 两个布尔。
- 同一层已有同名 runtime 注册时，`register()` **只告警并返回空 disposer**（`dsh-skill/lib/index.js:206-228`，要点 `:210-212`）。因此**同一个名字重贴之前必须先释放它的旧封条**，否则新封条不会生效。逐名维护（5.3）只在 `applied` 里没有这个名字时才调用 `register()`，结构上已经避开这一条；绝不能退化成「整组先释放再整组重贴」。
- `userInvocable` **保留原值**（缺字段时归一成 `true`：`dsh-skill` 的默认就是「用户可调」，本插件不去改它），这是产品决策而不是实现细节：本插件的「关闭」定义为**只对模型不可见**，用户手动调用一律保留。机制上：目录侧只看 `isModelInvocable`（`dsh-tool-skill/lib/index.js:949`），斜杠菜单侧看 `isUserInvocable`（`dsh-api-session-controller/lib/index.js:3234`），两者都按「最近层同名胜出」取值，因此把 shadow 的 `modelInvocable` 置 `false`、`userInvocable` 透传原值，正好得到「模型看不见、`/name` 照旧」。**但这条只在字段忠实复制的前提下成立**：用户 `/name` 加载的正是 shadow 的定义，`content` 复制错了，手动调用就跟着错（不变量 7）。

### 5.2 MCP：`tools.restrict`

- API：`agent.ctx.get('tools').restrict({ deny: string[] }) → () => void`（0.4.0-alpha.1：`dsh-tools/lib/index.js:583` 的 `restrict`）。
- **挂点：`agent/created`（一次性、serial 等待）**。`agent/created` 是 **serial** 派发（`dsh-agent/lib/index.js:734`），监听器被逐个 `await`，因此在这里完成的 shadow、restriction 与 prompt 段落覆盖 **必然早于该 Agent 的第一次装配**；工作目录由 `workingDirectory.get(session)` 同步读取（取不到服务或为空时退回 `agent.session.header.cwd`）；skill 查找的完整 `lookup` 由 `lookupOf(get, agent, signal?)` 构造（有远程 host 时用 `host(session)`，否则 `workingDirectory.ensure(agent, signal)`），`agent/created` 的 `signal` 原样透传到 `planRound`。⇒ 不需要装配瀑布、不需要重跑、不需要 key 防重入。
  - **在 `agent/created` 里做注册面的唯一硬约束是「绝不许抛错」**：官方口径是 `agent/created` 的监听器抛错会让会话创建失败（`api-catalog.js` 事件描述）。因此这里的策略读取与注册全部 fail-open：任何异常都降级为「本会话按空策略运行」并记日志，绝不让会话创建失败。
- 每轮先用 `lookupOf` 完成目录恢复，再读当前目录的策略。异步读盘期间若目录已变，放弃旧策略并重新求值。清单读取后和 Skill 注册前还会核对远端 host 与目录，丢弃来自旧位置的待注册定义。收到目录事件时，收尾再与本轮位置比较，避免为 `ensure` 自己发出的同位置事件重复扫描。
- **后续变化靠通知，不靠步骤**：订阅 `skills/change`（技能清单变化）、`tools/change`（工具注册/注销或作用域 restriction 变化；它**故意不做作用域过滤**，全局变化也会到达）与 `session/event` 的 `workspace-root/change`（会话工作目录变化：按 session id 找到记录重新落地），在回调里按**当前重新读到的**策略重算并做差分更新。
  - `tools/change` 是我们自己的写入也会触发的通知 ⇒ 回调必须遵循「隐藏集 key 未变则不动」，否则会自激（每次 `restrict` 都会再次触发 `tools/change`）。
- 契约（官方 doc）：只过滤调用方作用域**继承**的工具（全局层与祖先层），不碰它**自己层**注册的；`restrict({})`（`allow` 与 `deny` 都没给）会抛错；`allow` 里的未知名字、作用域本地名字、保留的传输名会**抛错**。
  - **`deny` 的名字不做校验**（0.4.0-alpha.1：`dsh-tools/lib/index.js` 的 `restrict` 只对 `allow` 做 `const unknown = (allow ?? []).filter(...)`）。`deny` 只是「名字集合」，匹配时才用（`:395` 的 `filter.deny.has(name)`），因此挂着此刻不存在的工具名是**惰性**的：不抛错，只在同名工具重新出现时生效。这正是 5.3「deny 只增不减」的依据。
- 来源判定（`0.4.0-alpha.1` 源码核实）：`names(scope).restrictable` 只收 global 与祖先层；`own` 层（直接注册在该 Agent 层上的工具）既不进 `restrictable`，又恒在 `visible` 里（`dsh-tools/lib/index.js` 的 `visible(scope)` 与 `names(scope)`）。**preset 作用域挂载的 MCP 属祖先贡献，因此在可 restrict 之列**——这是 4.3 能把作用域内 MCP 纳入管理的前提；反过来，任何直接注册在 Agent 层上的工具都**关不掉**，遇到这种工具只能记入文档、不做开关。
- **deny 的展开必须基于可收窄集**：用 `restrictableNamesOf(tools, scope)`（读 `names(scope).restrictable`，见 `src/inventory/mcp.ts`）把 server 名展开成当前真实工具名（`ServerRoster.expand`，名册自己持有工具面）。loader-only server 绝不进 deny 集，只做只读展示。
  - **但「展开」与「保留」是两件事**：本轮展开只产出「此刻看得到的工具名」，上一轮已下发的名字不许因为这一刻看不到就被删掉（见 5.3）。把两者混在一起（`kept` 也要过 `restrictable`）时，工具面读短会算出更小的 `deny`，于是「先挂新层、后撤旧层」把漏掉的那批工具短暂放开。
  - **这个访问器不是公开面**：`names` 在 `0.4.0-alpha.1` 类型里仍是 `private`；公开的 `getRegistration` / `get` / `getAll` 只给可见面，比 `restrictable` 多出「本层注册的工具」、少掉「被 restriction 挡住的工具」，语义不同，不能替代。本插件在**自有的、窄的**接口类型里把候选成员声明为可选，运行时探测，不假设存在。
  - **兜底只有一条：`restrict()` 抛错时保持现状**。注意「即使过滤有偏差，`restrict` 也会在写入前抛错」只对 `allow` 成立。本插件只用 `deny`（见 `src/agent/mcp.ts`），`deny` 里的名字不校验，所以写进去的偏差**不会**被宿主拦下。真正拦住「多关/少关」的是本层的三条判据：展开只以可收窄集为准、保留只按隐藏集过滤、隐藏集只由策略决定。`restrict` 仍可能因为其他原因（例如本次写入的形状非法）抛错：插件捕获、记日志、**不宣称该 server 已关闭**，并在日志里写明是哪一轮、哪些名字——`restrict` 没有 UI 通道（面板只读策略文件，不显示落地状态），所以「宣告失败」的载体就是这条日志与不退的状态字段。
- **不是所有 MCP 都能关**：能不能关取决于**该工具注册在哪一层**。`restrictableNames` 只收 global 与祖先层；**判据是「该名字注册在哪一层」，而不是「它是不是 MCP」，也不是「哪个插件装的」**。注意不要拿 `dsh-plugin-codegraph-project` 当「Agent 层注册」的例子 —— 它的 MCP **注册在根 ctx**，属 GLOBAL 层，**可关**；`lib/index.js:268` 的 `agent.ctx` 只用于会话记账，`lib/pool.js` 更是纯传输层客户端池、**不注册任何工具**（该包已从本机卸载，这几行按符号名复读）。仍然成立的部分：**直接注册在 Agent 自带那一层上的工具关不掉**，只能按**只读行**展示，不渲染原因文案（见 7.1）。这一层的判据原文（0.4.0-alpha.1：`names(scope)` 在 `dsh-tools/lib/index.js:613-623` —— `:616` 的 `inheritedLayers` 用 `filter((layer) => layer !== own)` 把 **own 层排除在 `restrictable` 之外**，`:620` 的 `known` 才把 own 的名字补回来；`visible(scope)` 在 `:591-605` —— `:597` 的 `if (layer === own) continue;` 让 own 跳过 restriction 求交，`:602` 再把 own 的候选直接并入可见面）。**本机实例**：ACP 每会话 MCP（`dsh-acp/lib/index.js:216-218`，发布前挂载）、子 Agent 结构化输出工具（`dsh-subagent/lib/index.js:1091-1124`）。preset 作用域挂载的 MCP 属**祖先**贡献，仍可关 —— 那条「preset 挂到 agent 平面之后成了祖先贡献、于是子级 filter 静默失效」的历史注释在当前装机副本里 grep 不到（`grep -rn 'agent plane\|ANCESTOR' dsh-tools/lib/index.js` 无命中），因此这里只按 `visible`/`names` 的实际行为（`:591-605`、`:612-623`）复述，不复读旧注释。

因此在实现上必须**逐名探测**，不得推断：读 `restrictableNamesOf(tools, scope)`（`names(scope).restrictable`，非公开面，见下条）。**不能用「拿一个未知名字调 `restrict` 看它抛不抛」来探测这一行走开关还是只读**：当前宿主抛错只针对 `allow`，而探测一个行不行要拿**行自己的**工具名去试，那涉及 `allow` 语义之外的取舍，失败也分不清「这行不可收窄」与「这名字不存在」。要探，读 `restrictableNamesOf`。

  > 注意这里说的是**探测某行能不能收窄**，不是「`deny` 会不会被校验」：当前宿主（0.4.0-alpha.1）`restrict` 只校验 `allow`，`deny` 里的名字不校验。

**探测到不可收窄时的候选退化路是 agent 作用域的 `guard`（本插件未采纳，见 §9 不变量 26）**：`dsh-tools` 的 `guard(guard)` 文档原文是「Register a monotonic denial in the calling scope」（0.4.0-alpha.1：类型声明 `guard(guard: ToolGuard): () => void` 在 `dsh-tools/lib/types/index.d.ts:260`，`checkGuards(exec)` 在 `:266`），即**按调用方作用域生效** ⇒ 在 `agent.ctx` 上注册只作用于该 Agent；判定由执行管线里的 `checkGuards` 汇总 ⇒ **agent 级 guard 确可生效**。注意能力差异，UI 必须如实告知：**`restrict` 遮的是模型可见列表，`guard` 只拦调用、不遮列表**。

> 旁证（不属本设计范围，但直接影响上一条的写法）：`dsh-plugin-codegraph-project/lib/agent-tools.js:362-369`（该包已从本机卸载，只能按符号名复读）的注释称「经 `agent.ctx` 挂 guard 在 DSH 里不可达，所以只能用一个根 guard」。该说法**不成立**：它引用的症状是属性式 `ctx.tools` 缺 `inject` 时的报错，而 `agent.ctx.get('tools')` 是可达的（实测 `restrict` 成功），其上挂 `guard` 也按 `:800` 只作用于该 Agent（判定汇总在 `:808` 的 `checkGuards`）。该插件用根 guard 是**自选**，不是平台所迫。
- **多次 restrict 是相交而不是替换**，所以每次变更必须 `dispose` 旧的 restriction 后再注册新的。
- **为什么不能挂在装配瀑布里**：若把注册面留在装配内部，就只能「进瀑布时注册 → 重跑一次装配 → 把重跑的装配作为监听器返回值返回」，代价是整条重跑链。而工具 schema 在广播瀑布**之前**就已生成（`assemble()` 先收集 `toolProviders`（`dsh-system-prompt/lib/index.js:645`）并 `orderTools`（`:679`），**最后**才广播 `system-prompt/assemble`（`:685`））。把注册面提到装配之前，这一整条代价链就消失了。**注意这条只约束工具面**：system prompt 的段落覆盖不需要进装配瀑布——同名段落本身就按可见层「后写的赢」在装配时被取用（5.4），在那里注册等于在瀑布外面就把结果改好了。
- **为什么也不能挂在 `agent/pre-step`**：`preStep()`（`dsh-agent-loop/lib/index.js:706`）先 `assemble()`（`:718`）再派发 `agent/pre-step`（`:724`），并用**自己的局部变量** `assembly` 覆盖 pre-step 结果里的同名字段⇒ 那里注册的 restriction 只能影响下一步；而且装配期之后没有任何环节会重算工具（`refreshContext` 的文档明确「sections、tools 与插值变量的 provider 与瀑布不再重跑」（`dsh-system-prompt/lib/index.js:558-559`）；`step()` 直接把 `assembly.tools` 交给 `buildRequest`，`dsh-agent-loop/lib/index.js:884`、`:1034`）。
- **重入与幂等**：没有重跑，所以不再需要「key 未变即 `next()`」这种重入终止条件；保留的只是**幂等判据**——隐藏集 key 未变时什么都不做（既避免 `tools/change` 自激，也避免不必要的注册面抖动）。
- **专家逃生口（不默认启用）**：`system-prompt/assemble` 的监听器可以返回替换后的 `PromptAssembly`（含 `tools`），这是官方文档给出的「一次性重写本步工具列表」通道。若确认存在「工具在首次装配之后才注册」的窗口且不可接受，就在那里做一次补偿，而不是恢复整条重跑链。
- **挂在 waterfall 事件上的监听器必须 `next()` 透传**（由探针事故反推得出）：cordis 的 `EventsService.dispatch(type, args)` **不按 `type` 过滤**监听器（type 只用于广播 `internal/dispatch`，`@deepseek-ai/cordis/lib/index.js:862-871`），所以 `ctx.on(name, fn)` 注册的回调会参与该名字的**每一种**派发模式；而 `waterfall` 的语义原文是「不调用 `next()` 的监听器否决链的其余部分，包括内建行为」（`:923-931`）。`agent/pre-step`（`dsh-agent-loop/lib/index.js:724` 的 `dispatch.waterfall`）与 `system-prompt/assemble` 都是 waterfall ⇒ 上面这个逃生口只能写成「`const result = await next()`，再返回改造后的 `result`」，**不能**自己造一个 `PromptAssembly` 返回，也**不能**只观察而不 `next()`。实测代价：一个只观察、既不 `next()` 也不返回值的监听器会让宿主在 `step_start` 之前崩于 `Cannot read properties of undefined (reading 'contexts')`（隔离实验见 `docs/dsh-runtime-facts.md` §4）。同理，5.3 那条「本插件不注册 `agent/pre-step` / `system-prompt/assemble`」是硬要求，不是风格偏好。

### 5.3 生命周期、差异更新与并发

- **释放只做一次（`releaseOnce`）**：`agent/disposed` 会在本轮落地**途中**同步触发——`register` / `restrict` / `section` 内部就派发事件——宿主的处理函数立刻 `releaseState` 放掉上一轮的全部句柄并清空状态（宿主 disposer 本身是一次性的：`@deepseek-ai/cordis/lib/index.js:557-564` 的 `if (!runner.epoch) return …; runner.epoch = false`，二次调用是 no-op）；落地调用返回后，晚到分支又遍历本轮结果再放一遍（逐名维护下 `applied` 承接旧 Map，必然含上一轮的句柄）。**宿主 disposer 自带一次性守卫**（`ctx.effect` 包装的 epoch 守卫，第二次调用直接返回），所以重复释放目前是 no-op——但那是宿主实现细节，不是可依赖的契约：`dsh-system-prompt` 的段落 undo 是 `registrations.splice(registrations.indexOf(registration), 1)`（`dsh-system-prompt/lib/index.js:492`），第二次调用 `indexOf` 得 `-1`，会删掉同层最后一项。因此 `src/agent/dispose.ts` 的 `releaseOnce` 用 `WeakSet` 在**调用侧**数一次：同一 disposer 第二次进来直接返回。插件层面 `releaseOnce` 的**调用点有 5 处**：`hooks.ts` 的 `releaseOne`（一个函数，被 6 处调用，覆盖 skill shadow / mcp restriction / prompt suppression 三种 label）、`mcp.ts` 的 `releasePrevious`，以及 `prompt.ts` 的三处（半注册回滚 / 组闭包 / `releasePrevious`）。`prompt.ts` 那三处的承重并不均等：**半注册回滚处的 `releaseOnce` 包装**是纯防御（句柄在回滚路径上只注册一次、不存在二次释放；把 `releaseOnce(release)` 换成裸调 `release(release)` 全量仍绿）——但**回滚调用本身不是防御**，删掉它 `tests/agent/prompt.spec.ts` 的「rolls back a half-registered round and rethrows」会红，那是另一件事，组闭包与 `releasePrevious` 互为冗余（任一层单独就能挡住重复释放；两层都改回裸调时由「releases a prompt section handle only once when disposal lands during a rebuild」变红）。`skills.ts` 的逐名 `release(name)` **有意例外**：它承诺「释放失败留在 `applied` 里下一轮重试」，而 `releaseOnce` 是先登记后调用（抛错后不会重试），套上去会把失败记成成功、封条再也撤不掉。
- **段的入口守卫只保留必要那一条，其余是加固**：`applyRound` 进入 MCP 段前刚判过 `isActive()` 且中间没有 `await`，所以 MCP 段入口不再判（写了也测不出来）；prompt 段入口必须判——`agent/disposed` 可能在本轮 MCP 段落地途中到达，那时已经没有理由再往宿主注册段落（这一条有承重用例）。`applySkillPhase` 里给 `applySkillShadow` 的 `scoped.register` 包装守卫（`src/agent/hooks.ts` 的 `applySkillPhase`）、`applyRound` 里 **skill 段之后**那条 `if (!isActive())`、以及 `planRound` 之后的判断属**加固**：删掉它们全量仍绿，因为三段各自的晚到分支（skill / mcp / prompt）已经收尾；保留它们是为了在更早的位置止损，不是「改掉就会红」的必要条件。**例外**：`src/agent/hooks.ts` 的 `drainAgent` 里 `evaluate` 之后、`planRound` 之前那条是承重的——删掉它，已 disposed 的 Agent 还会再读一次目录，「does not evaluate at all when the agent was disposed first」会红。承重与不可断言的完整清单见下一条 bullet（本段只说「为什么不判」；下一条按「加固 / 承重 / 不可断言」三段各自列全，**三段合起来才是全部**）。

  本节三类守卫按**失效形态**区分，不要互相套用（行号随重构漂移，按符号名复核）：
  - **加固**：删掉后全量测试仍绿。其中一部分同时是**类型守卫**——删掉后 `tsc --noEmit` 会报 `TS2345` / `TS18047` / `TS2322` / `TS2722`。它们不是死代码，不得当未使用代码清理。
  - **承重**：删掉会有具名用例变红，例如 `onCreated` 对畸形载荷的早退（「监听器绝不抛错」的第二道防线）、`evaluate` 之后 `planRound` 之前那条 `isActive()` 判断。
  - **不可断言**：失败形态不是具名的红，只能靠评审。实测三种：①**忙循环挂死**——打满 CPU、一条用例报告都不出，`testTimeout` 对它不生效（`vitest.config.ts` 有注记）；②**全绿且退出码 0**——`serial()` 把 `tail.then(operation, operation)` 退化成单 handler，日志里连 `unhandled` 都没有；③**`exit 1` 但零条 `×`**——只报 `Unhandled Error`、`Worker exited unexpectedly with signal SIGABRT`。
  - 条件字段（如 `asAgentLike` 只在 `cwd` 是字符串时才带上 `header.cwd`）不属于守卫：删掉会直接改变载荷形状，归类上没有取舍空间。
- **没有执行步骤钩子**：Skill shadow 与 MCP restriction 都在 `agent/created` 一次性落地，之后由 `skills/change` / `tools/change` / `session/event` 的 `workspace-root/change` 触发重落地。插件**不注册** `agent/pre-step`，也**不注册** `system-prompt/assemble`。
  - Skill 侧为什么不需要 pre-step：模型可见的技能目录不是 system-prompt 段，而是 `agent/pre-step` 阶段现算并注入的一条 **user 消息**（`dsh-tool-skill/lib/index.js:939-969`，`:949` 用 `snapshot().skills.filter(isModelInvocable)` 过滤，`renderCatalogMessage` 定义在 `:971`）。只要 shadow 在**该步开始之前**已在册（`agent/created` 一次性落地 + `skills/change` 增量维护），目录消息里就不会出现它——不需要在 pre-step 里抢注，也就避免了「注册晚于 `next()` ⇒ 固定晚一步」的坑。
  - MCP 侧为什么不需要 assemble：见 5.2 的挂点论证。
  - 两侧都从事件载荷拿到 Agent，工作目录由 `workingDirectory.get(session)` 同步读取（取不到服务或为空时退回 `agent.session.header.cwd`）。取到后先过一道 `cwdOf`：**缺失、空串或全空白一律当「没有工作区」**（判空用 `trim()`，返回值仍是原值——`'/proj '` 这种带尾随空格的真实目录不能被 trim 掉指向；这半边有定向用例：`tests/agent/hooks.spec.ts` → 「passes a path with a trailing space through untouched, instead of trimming what it reads」，把返回值改成 `cwd.trim()` 只红它一条）。注意两侧的处置相同：**`agent/created` 也 `await` 落地**（`src/agent/hooks.ts` 的 `onCreated` 缺 cwd 时只记一条警告，仍把这次请求排进落地链），每轮按「只有全局策略」求值（`src/agent/hooks.ts` 的 `evaluate` 里 `if (cwd === null) return { global: global.policy, workspace: null }`）——不留下不 `await` 的旁路，否则首次装配会读到未过滤的目录（见上一条的创建期屏障）。**空串/空白串都不能当路径传下去**——策略侧 `loadWorkspace('')` 会 `join('', '.dsh-scope.json')` 解析到进程当前目录，凭空读进一个别人的工作区策略；清单侧同理，宿主的 `dsh-skill-filesystem/lib/index.js:162` 判 `cwd !== void 0`、`:163` 的 `findProjectRoot(resolve(cwd), …)` 会把空串解析成进程当前目录。所以**两侧都省略 `cwd` 字段**（`src/agent/lookup.ts` 的 `makeLookup` 在 `cwd` 为 `null` 时不带该字段、`src/routes/handlers.ts` 的 `buildWorkspaceView` 空则用 `EMPTY_WORKSPACE_POLICY` 且 `policyPath: ''`）（`tests/agent/hooks.spec.ts` → 「treats an empty cwd as no workspace, instead of reading some other root」）。
- **首次落地点 = `agent/created`**：在这里把两级策略（3.7）算成隐藏集并落地；此后每次策略保存都对**活跃 Agent 重新落地**，自下一回合装配起生效。
  - **创建期屏障（不得改成 `void`）**：`onCreated` 必须 `await requestAgentApply(state, 'agent/created')`。宿主 `dsh-agent` 的 `announce()` 是 `await ctx.serial(carrier, 'agent/created', …)`，监听器返回的 Promise 就是「落地早于首次装配」的唯一屏障。改成 `void` 之后实测出现：会话创建立即放行 → 宿主首个 `agent/pre-step` 读到**未过滤的完整目录**（150 条）→ 后台过滤落地 → 宿主发现 digest 变化，再注入一份整份替换的目录（7 条）。模型上下文里于是同时留下两份互相矛盾的清单，且第一回合实际可调用的范围是错的。真实会话记录里 34 个会话出现过这种「≥100 条 → ≤20 条」的跳变，13 个会话首条目录即全量。
  - 空白会话（7.2 的主用法）**已有 live Agent**：`session.create` 时就建 Agent，所以不能在 `agent/created` 之后就把策略当成不可变 —— 那样 chip 里保存的策略对它自己那个会话不生效。改为「保存即重新落地」后，空白会话的**首个回合**即按新策略装配。
  - 落地的对象是**活跃 Agent 的枚举结果**（`agents.list()`，`dsh-agent/lib/types/index.d.ts:365`）；子 Agent 是否也算「同会话」需按 `isOwnedBy` 过滤（`dsh-agent/lib/types/index.d.ts` 里没有 `roots()`），这一点**尚未实测**（见 11 节）。
- 状态与调度：`AgentStates` 实例持有的 `Map<agentId, Map<scope, AgentRecord>>`，一条记录 = `{ state, chain, schedule, creation? }`：状态（`{ agent, policy, skillShadows, mcpSeal, promptSeal, mcpDeny, mcpHidden, lastLookup, lastPolicyCwd, onDemandServers }`，字段名 `policy` 是**最近一次读到的**策略、不是不可变快照；`lastLookup` 是最近一轮 `lookupOf` 解析出的位置 `{ cwd, host }`，`workspace-root/change` 同时比较此位置和策略目录 `lastPolicyCwd`，防止远端位置不变时漏读本地策略）、该 Agent 的串行链、以及 `{ applying, pending, disposed, inFlight }` 调度标记。创建期间的 `creation` 记录等待人数、最新取消信号、已用扫描次数和重试状态，跨 HMR 保留，最后一个创建监听器退出时清理。状态、串行链与调度标记同生共死，**摘除只走 `take` / `takeAll`**（`Map.delete` 只出现在这两个方法里）：分成三张表时「释放时删哪几张、清零哪些字段」要在 `agent/disposed` 与插件卸载两个出口各写一遍，漏一张的行为是「下一轮为已释放的 Agent 重装封条」，只在时序上偶发。落地入口 `requestAgentApply` 收的是**记录**而不是状态，所以「已摘除的记录」根本拿不到，这一路结构上不会复活已释放的 Agent。**句柄而非「key + dispose」两个字段**：`Seal = { key, release: (() => void) | null }`，`release: null` 表示「这一轮没有要装的东西」但 key 已知（隐藏集为空）。只把句柄置 `null` 会把「已知的空状态」退化成「尚未装配」，于是每轮都判定有变化、每轮重装——实测自激到 worker OOM（`SIGABRT`，见 5.3 末的预算说明与 `tests/agent/seal.spec.ts` 的「releases the previous seal but keeps the key when there is nothing to install」）。四个集中点分别承重：
  - `skillShadows: Map<name, dispose>` —— 当前**逐名**生效的封条；这是 Skill 侧的唯一真相，没有「整组 key」。
  - `mcpDeny: Map<toolName, serverName>` —— 上一轮真正下发过的 deny 名单及对应的 server；`mcpSeal.key` = `${hiddenMcps.join(',')}|deny=${deny.join(',')}`（`mcpSeal.release` 是工具掩码的释放句柄），`mcpHidden` 是上一轮的隐藏 server 名单。三者分工：`mcpDeny` 供下轮并集保留（只增不减），`mcpSeal.key` 决定这一轮是否重建层，`mcpHidden` 则保证任何一轮读空都不许悄悄放开已关的 server。`mcpHidden` 还有第二个作用：它是 server 名册（`roster`）的**持久记忆**——名册三路里的「上轮已隐藏」那一路，就是读它；删掉这一路，短读拼不出 server 名时藏起来的名字会从名册消失、`deny` 随之收窄。
  - `promptSeal` —— `key` 只取 server 名列表（不含 deny 展开），`release` 是段落覆盖的释放句柄。
- 每次触发（`agent/created`、保存策略、`skills/change`、`tools/change`、`session/event` 的 `workspace-root/change`）：读两级策略（见 3.7）→ 用该次读到的策略与**当前清单**算一份 `RoundPlan`（隐藏集来自 `deniedNames`——它**不对清单求交**；求交那份 `hiddenNames` 只服务面板展示，执行层不调它）（`deniedSkills` / `presentSkills` / `hiddenMcps` / `lookup` / `roster`）→ **逐名**收敛，而不是「算 key 再整组重建」。**策略本身不再冻结**：每次触发都重读，被固定的是「同一个回合内不变」。
  - 为什么放弃「整组 key」：若把隐藏集定义成「策略 ∩ 当前清单」，清单在目录重扫期间会缩水，于是目标集缩水 ⇒ 整组释放 ⇒ 按残缺清单重贴。这条路径上出现过真实事故（catalog 149 → 37，137 个封条一起消失，遮蔽失效 7 分 44 秒，UI 无异常）。**清单只决定「能不能贴」，不决定「要不要撤」**。
  - **Skill 侧：逐名维护，两类动作分开**。①**释放**的唯一理由是「这个名字离开了 `deniedSkills`」（策略解除）；②**注册**只在「`deniedSkills` 里有、`presentSkills` 里也有、`applied` 里没有」时发生，`presentSkills` 变短不触发任何释放。调用方只在快照自报完整时才进入本函数（不完整的轮次在上一段就整轮放弃），所以这里没有「不完整」这个输入。释放失败的名字**留在 `applied` 里**下轮重试——删掉它会被同名注册的空 disposer 静默丢弃。**注册失败只跳过那一个名字**（记一条警告，其余照贴）：若上抛，本轮 `applied` 整张丢掉，已贴好的封条不在状态里，下一轮对同层重名只能拿到空 disposer（先到先得），遮蔽从此静默退化（`tests/agent/skills.spec.ts` 的「skips the one name the host refuses to register, and keeps the rest of the round」）。**「跳过」不是「放弃」**：注册失败、`skills.get` 抛错、注册表给不出定义（`definition === undefined`）这三条路都只跳过当前这一轮，下一轮照样再试一次——写成「记住失败名字、以后不再注册」时其余断言全部成立。三条路各有一条单元层用例：注册失败 → `tests/agent/skills.spec.ts` 的「retries a name the host refused to register, instead of giving up on it forever」（轮级再由 `tests/agent/hooks.spec.ts` 的 `registerAttempts` 抓一次，`ghost` ≥2 次、`demo` 恰 1 次）、`skills.get` 抛错 → 「retries a name whose definition could not be read, instead of giving up on it」、`definition === undefined` → 「retries a name the registry only later learns how to describe」（后两条各自独立承重：只把其中一条路写成永久放弃，另一条的用例仍绿）。
  - **读定义与注册必须分成两段，不要写回逐名交错**：先把本轮缺的定义全读完，再统一注册。宿主的 `register()` 每落一条都会 `invalidateCache()`——`revision += 1` **并且清空整个 `collectCache`**（`dsh-skill/lib/index.js` 的 `new ScopedLayers(..., () => this.invalidateCache())` 与 `invalidateCache`），而 `collect()` 的缓存键含 `revision`。逐名交错（取一条 → 立刻注册一条）会让**每一次** `get()` 都 miss，`collectFresh` 重扫全部 skill 根并逐条重读 `SKILL.md`、重解析 frontmatter，N 个封条 = N 次全盘扫描；这段又整个压在 `agent/created` 里（宿主 `announce()` await 该监听器）⇒ 新建会话被拖住。实测（227 条 catalog、137 个封条）：逐名交错 2212ms，两段式 63-99ms，稳态轮（零次 `get`）24-30ms。两段式不改任何语义：仍在 `denied ∩ present ∖ applied` 上读、仍逐名 try/catch、仍不因清单变短释放；代价只是本轮的定义副本同时驻留（137 份 × 平均 6KB）。
  - **不按「快照里没有这个名字」释放**：封条本身就会在 agent 层提供同名 skill，宿主 `snapshot()` 按名字去重、最近层胜出，留下的正是这条封条行 ⇒「快照里还有没有它」永远为真，缺席计数永远 +1 不到，那条「连续两次完整缺席就回收幽灵封条」的路径在生产上**不可达**。原件被删而策略仍禁用时，封条一直保留。支持 `registerProvider` 的宿主在找不到同名原件时禁用手动调用。只有仅支持 `register` 的旧服务仍可用 `/name` 调用副本。解除策略即释放。
  - **不变量守卫**：一轮结束后，若某个名字「策略仍禁、清单仍列、上一轮有封条、这一轮没了」，记 `遮蔽不变量被破坏` 警告并列出前 10 个名字。这条只为「实现回归」报警，正常路径不会触发；逐名维护下它的判据与释放条件互斥，**结构上不可达，因此没有（也不可能有）用例**——它是一颗哨兵，不是保修的断言。
  - **实现按三段切开**：`applyRound` 只是编排者，`applySkillPhase` / `applyMcpPhase` / `applyPromptPhase` 各自返回本轮是否落了东西，外层按「任一段落了就再跑一轮」汇总。三段共用 `applyRound` 内的同一条 `serial()` 链（只保证**本轮**三段先后；跨轮、跨事件的串行由外层 `chainFor(agentId)` 负责——**不要把 `chainFor` 传进 `applyRound`**，那会把三段排到自己后面而自锁），失败语义各自独立（技能侧只 warn、MCP 侧可 rethrow、prompt 侧必抛），所以**不要再合回一个函数**——「一段的失败把另一段的状态也带走」正是缩径的来源。
  - **MCP 侧：deny 只增不减，按 `mcpSeal.key` 重建**。新 deny = 本轮展开结果 ∪ 上轮仍在隐藏集里的名字，因此只有「策略解除」（隐藏集里不再有这个名字所属的 server）才会让它变小；可收窄集读到空集不算解除，见本节末的「空集」口径。restriction 是「相交」语义，重复注册会叠加出错误的交集，所以每轮先挂新层、**再**撤旧层（顺序不能反：反过来会在「已撤旧层、未挂新层」的窗口里让被禁工具全部可见，缩径的同型风险；`tests/agent/mcp.spec.ts` 的「keeps the old restriction alive when the new layer cannot be registered」把顺序钉住）；写入本身会触发 `tools/change`，key 未变时必须早退（否则自激）。
  - **两个通道的句柄交接协议只有一处实现**：`src/agent/seal.ts` 的 `swap({ previous, key, install })`——同 key 复用 → `install` 返回 `null` 表示空集即释放 → 先装新后放旧 → 装失败不动旧句柄（旧层继续有效）。`applyMcpRestriction` / `applyPromptSuppression` 只交「怎么装」的适配器（前者一次 `restrict`、后者每 server 一段），装到一半的自回滚留在 prompt 通道自己那段（异常抛出去后调用方拿不到句柄）。**不要在两个通道里各写一份**：这四条顺序会被只改一处的改动打破，而破坏方式是「被隐藏的能力在窗口内重新可见」，测试很难抓到。
  - **为什么并集里不许再过滤 `restrictable`**：过滤等于「这一刻看不到就不 deny」，而读短（`tools/change` 期间只读到一部分工具）正好制造这种假象 ⇒ `deny` 变小 ⇒ 重建层 ⇒ 漏掉的那批工具在窗口内重新可见。`kept` 只按**隐藏集**过滤（`ServerRoster.keptOf` 判它属不属于仍被隐藏的 server；解析不出来就当「不属于」，因为 `deny` 里只会有 `mcp__<server>__<tool>` 形状），不按当前工具面过滤。代价是层里可能挂着此刻不存在的工具名（惰性、无害，见 5.2）；收益是工具回来时不必等一轮重建就已经被挡住。
- 复验：Skill 侧只要本轮有生效封条（`applied.size > 0`）就复验。新增或释放封条后使用全新的 `snapshot(input.lookup)`。稳态轮的两次扫描都用于取清单时，新增遮蔽仍同步落地，写后复验使用下一次请求取得的首份完整快照，不追加定时扫描。首次读取不完整或位置变化导致重试时，若封条没有变化，则用重试取得的完整清单复验，避免额外扫描。其他轮次单独读取快照（生产路径恒传 `verifyStillVisible: true`），因此**不变轮次也会复验**（`tests/agent/hooks.spec.ts` 的「re-verifies through the host scope even on a round that changes nothing」把这条钉住）；若仍有被禁 Skill 可见，则**记 warning 并保留其余生效项**，不回滚、不抛错；复验读快照本身抛错（宿主抖动）同样只记一条警告，封条照常留在这轮的结果里（`tests/agent/skills.spec.ts` 的「keeps the seals when the verification snapshot itself throws」）。
- 清单不完整（`snapshot().complete === false`，例如 watcher 启动失败）时，**不改变**当前生效状态，并记录警告；不把「不完整」当成「已关闭」。逐名维护下这条就是 `planRound` 里那句 `return null`：**整轮不落地**（连策略解除也推到下一轮），因为残缺清单既不能当「谁还在」的依据，也不该让「策略解除」在残缺视野下发生；`applySkillShadow` 因此只接受完整快照，没有 `complete` 形参。可收窄集读不到（`restrictableNamesOf` 返回 `null`）时同样整轮放弃，旧 restriction 保持原样；读到**空集**（`Set()`）不是「读不到」——那是一个合法结论，只是此刻确实没有可收窄的工具，求值照常（`deny` 仍按并集保留，不因此缩小）。 同轮内只**立即重读一次**（`drainAgent` 的 `retriedUnreadable`），避免 `agent/created` 被持续读不全的 provider 永久挂起；重读仍不全就等下一次通知。**上面两条放弃路径（清单不完整、可收窄集读不到）共用这一份单次预算**（这两条用例的失败信号是 worker OOM/abort，不是一条可读的红——预算被改成「无限重读」时 hooks.spec 的 worker 会 `SIGABRT`，整跑 exit 1 但没有指名断言）：同一次 `drainAgent` 里只重读一次，不论先碰到哪一条——否则一个「清单完整但工具面读不到」的 provider 会绕开预算继续挂住创建（`tests/agent/hooks.spec.ts` 的「retries a round whose tool face cannot name a single restrictable tool, exactly once」与「shares one re-read budget between an incomplete inventory and an unreadable tool face」各钉一半：前者钉次数，后者钉「两条原因共用同一份预算」这一组合——注意它**不是独立承重点**：`planRound` 只返回 `null`、不报告放弃原因，构造不出「只给清单不完整、或只给工具面一次预算」这类变异，能表达的变异都会连带杀掉前一条）。名册读失败是**第三条**、但它不是放弃路径：生产实现的 `configuredServers()` 两路各自 `try/catch`、只读短不抛错，`planRound` 里那层 `try/catch` 只是防御，命中时按「名册为空」继续，靠 `state.mcpHidden` 与策略名前缀两路维持隐藏集（`tests/agent/hooks.spec.ts` 的「still seals skills and keeps the restriction when the roster read throws」）。
- 稳态扫描预算耗尽且最后一次读取失败时，尚未得到读取机会的并发策略保存或配置更新在同一 in-flight Promise 内另起稳态批次（每批最多两次）。普通清单通知不追加预算。创建期扫描预算以 `agent/created` 监听器返回为界，最多四次。注册后复验仍取新快照；注册引发的通知可在同一作用域、位置和取消信号下复用这次复验结果一次。后续技能变更、读取失败或清单不完整会使它失效。前三次扫描均失效时，第四次仍在创建返回前完成遮蔽，写后诊断延至创建返回后。若预算已用尽且最近清单完整，后续通知与目录变化仍在创建返回前重新求值并刷新工具面，逐名查询尚缺的策略项，不再请求全量快照。本地和远端补查在支持 collect 的宿主上共用一次目录发现，仅限当批 get。收到外部 `skills/change` 后，即使只解除限制也要检查补查结果的完整性。补查清单不完整时保留已有遮蔽。若复验失败时并发收到 `tools/change` 且扫描预算已耗尽，工具通知仅按已经生效的隐藏名单追加新工具的 deny，不读取新策略来解除已有限制。会话销毁或新一轮接管后跳过过期诊断。
- HMR 交接表按 Cordis 根上下文隔离，以宿主 Agent 对象本体为键。旧实例停止接收新请求，已开始的阶段可提交句柄。若首次创建仍在等待，接管前由旧实例继续完成首次落地，发生接管后创建监听器继续等待新实例落地。新实例沿用记录与串行链，替换调度标记。Agent 身份不变但宿主替换了 skills、tools 或 systemPrompt 的底层 `layers` 时，先在新注册表安装，再释放旧句柄。清单读取期间更换注册表会丢弃旧计划，复验缓存也只在原注册表复用。新表暂缺仍禁用的同名技能时保留旧句柄，切回旧表时复用，释放失败下轮重试。成功枚举后释放未被接管的记录。仍在存活名单中但暂时无法读取的对象保留交接记录，下次通知重试。枚举失败后，保存、清单变动或工作目录事件会重试枚举。暂存的句柄仍由 Agent 销毁或普通卸载回收。同 id 的新对象重新安装全部限制，新旧对象可同时持有各自的记录直至销毁。销毁时按宿主对象身份核对，旧对象迟到的事件不会释放新对象的句柄。
- teardown：插件普通卸载时 `ctx.effect` 注销五个订阅（含 `session/event`），并用一次 `takeAll` 取走全部记录、逐条释放；每个 Agent 结束时 `agent/disposed` 用一次 `take` 取走它的记录再释放 shadow、restriction 与 prompt 段落覆盖（覆盖层一旦撤掉，宿主原文自动回到可见链上）。两条出口都是「先取走记录、再释放」，所以不存在「释放了一半、表里还留一条」的中间态；disposer 调用统一包 `try/catch`，失败只记日志。
- 观测口：`AgentStates.inspect(agentId)` 交 `AgentInspection`（`{ agent, policy, sealedSkills, mcpKey, deniedTools, mcpDeny, hiddenMcps, onDemandServers, promptKey }`，由纯函数 `inspectAgent` 投影）。**测试与将来任何观测入口只读这个投影，不读 `state` 字段**：字段改一次名，改的是一处函数而不是几十处断言。投影里 `null` 一律表示「尚未装配或已释放」，空串/空数组表示「已装配但这一轮没东西要装」——两者必须能分开，`mcpKey` 的 `''` 与 `null` 之差就是「已知的空的」与「还不知道」（见 5.3 的自激重装教训）。
- 并发：插件内所有 Skill registry 操作、`restrict` 调用与策略文件读改写走同一条 promise 链；跨进程的读-改-写由 `withFileLock` 兜（见 3.6）。**请求合并**用 per-Agent 的 `inFlight: Promise | null`：已有 drain 在跑时，调用方共享同一个 Promise（等的是「本轮真正结束」），`pending` 只标记「本轮结束后还要再来一轮」。若直接 `Promise.resolve()` 提前返回，等于告诉调用方「等过了」，而它请求的那次过滤还没发生——这是创建期竞态的另一半。**「提前返回」这半边是可断言的**：把 `return running` 改成 `Promise.resolve()`，`tests/agent/hooks.spec.ts` 的「shares the in-flight application with a concurrent request instead of resolving early」干净红一条（它把 `snapshot` 卡住再断言 `secondFinished === false`，不依赖超时）。**「不共享」那半边不可断言**：改成各跑各的之后 `do/while` 会在已结算的 Promise 上打转、自激重建，实测形态是**静默挂死**——全量跑到 25 个文件、`tests/agent/hooks.spec.ts` 一条报告都不出，worker 97–100% CPU（RSS 恒定约 100 MB），只能靠外部超时杀掉（`--testTimeout` 不起作用，定时器排不上）。若连 `drainAgent` 入口的 `applying` 守卫一并去掉，则全量全绿（当时 526 条，现 537 条）、完全不可观测。**单独去掉那条 `applying` 守卫也全绿**——它自己没有用例，只在与「共享 `inFlight`」同时存在时才决定「挂死还是静默」 ⇒ 这半边只能靠代码评审守住。注意这与「提前返回」的干净红不是一回事；而**单独**去掉 `schedule.applying` 那半边是全绿的（见本节末尾的分类）。

### 5.4 Prompt 侧：顶掉被隐藏 server 的说明段落

**问题**：`tools.restrict` 只删工具，**不删文字**。MCP server 的说明文字由 `dsh-mcp-client` 注册成 system prompt 的一个段落，其 `text` 是**无参闭包**：

```ts
// @deepseek-ai/dsh-mcp-client/src/server-context.ts:35-39
inner.systemPrompt.section({
  name: `mcp:${server}`, order: getSectionOrder('MCP_SERVERS'), interpolate: false,
  text: () => connection.instructions(),   // ← 拿不到 scope
})
```

闭包拿不到 `scope`，宿主因此**无法按 Agent 过滤**这段文字：只要连接成功，它每轮都进 prompt，与被隐藏的工具名一起成为「可以调用 `mcp__stitch__*`」的错误指引。同理，on-demand 的目录段落 `mcp:<server>:tools` 的 `text: () => this.catalog()` 是无参闭包、拿不到 `scope`；宿主在渲染时经 `guidanceText` 查工具的 `getRegistration` 过滤「不可见就丢」，工具被 `restrict` 掉之后这一段会自己变空串 —— **这一段宿主能自己处理，本插件不注册也不覆盖它**。真正残留的是正文段。

本插件管一段、明确不管三处：

| 位置 | 谁负责 | 说明 |
| --- | --- | --- |
| `mcp:<server>`（说明正文） | **本插件**（5.4） | 宿主无参闭包，只能由本插件在当前 Agent 作用域注册同名段落顶掉 |
| `mcp:<server>:tools`（on-demand 目录） | 宿主自愈 | 宿主 `tool-loading` 在 `offered.size === 0` 时返回空串；本插件不注册这一段 |
| `## MCP resource servers` 名单 | 不归本插件 | `dsh-mcp-resources/src/index.ts:62-74` 只看层、不看工具可见性，名字照列 |
| `read_mcp_resource(server: …)` 调用 | 不归本插件 | 该工具属于全局层，可被 `restrict` 收窄；但那是 5.2 的事 |

**机制：同名 section 是覆盖，不是追加**。`systemPrompt.section()` 的可见层按 `[global, ...scopeLayers]` 叠加，装配时 `sectionByName.set(name, registration.definition)` **后写的赢**（`dsh-system-prompt/src/index.ts:705-714`）；`layers.effect` 里 registration 是各自 `push`/`splice` 的，只有数组空了才 `layer.sections.delete(name)`（同文件 `dsh-system-prompt/src/index.ts:556-563`）⇒ 同名多注册可以各自独立释放，**先注册新的再释放旧的**是安全的，释放后自动回落到宿主原文。

**正文段覆盖成空串：一个字符都不留**。空文本在 `renderPrompt` 里被过滤（`dsh-system-prompt/src/index.ts:350-356`），该段落对模型而言整段不存在。这里**不写**「原指令作废」这类声明句 —— 那会把 server 名留在 prompt 里每轮复述一遍（「这个 MCP 的一切信息都消失」才是目标，见不变量 29）。

但只给空串不够，还得传 `replacement: ''`。`assembleSystemAdmission` 会给「committed 文本变了」的段落补一句通知（`dsh-system-prompt/src/admission.ts:134-139`；bundle `dsh-system-prompt/lib/index.js:107-108`）：

| 覆盖写法 | 已提交过原文的会话会收到 | 新会话 |
| --- | --- | --- |
| 非空声明句（被否决） | 宿主一句「The following replaces the earlier instructions from mcp:stitch.」**加上**本插件那句声明，两行 | 一行声明句（凭空出现，无对象可作废） |
| 空串，不传 `replacement` | 宿主自动补「The earlier instructions from mcp:stitch no longer apply.」（带内部段落名） | 不产生更新 |
| **空串 + `replacement: ''`（采用）** | 一条内容为空的 system 更新，旧节点就地替换、旧文字消失 | **完全不产生更新，零痕迹** |

⇒ 静默撤下要求两件事同时成立：`text: () => ''` 与 `replacement: ''`。前者让段落从渲染结果里消失，后者压掉宿主的自动通知位。实测见 `docs/dsh-runtime-facts.md` §4。

**落地规则与另外两条并列**（`src/agent/prompt.ts`）：

- 与 `restrict` 同轮、同作用域，在 restriction 之后执行；`key` = 隐藏 server 名列表，**key 未变则不重注册**（重注册会追加一层新覆盖，旧层 disposer 不在手里，释放就不完整）。
- **先注册新的、再释放旧的**。反过来做，注册抛错时旧覆盖已撤、状态里还留着旧 key ⇒ 下一轮算出同样的 key 会复用**已释放**的句柄，此后永不撤销。
- 半注册（多 server 时前几段成功、后段抛错）**自己回滚再 rethrow**：异常抛出去后调用方拿不到句柄，剩下的层就永久留在可见链上。
- 释放逐层 `try/catch`：一层炸掉不能让别人永久可见。`onReleaseError` 的日志措辞**必须与另外两条不同**（「撤销 prompt 段落失败」vs「撤销 mcp restriction 失败」），同句会让「哪一侧没接线」不可判。
- 排序值从宿主读（`getSectionOrder('MCP_SERVERS')`），取不到退化为 `0`。**不硬编码 `3100`**：位置错了不出事（本层的输出是空串），但硬编码会把仓库与宿主的 `SECTION_ORDERS` 焊死。

**为什么不把 `systemPrompt` 写进 `inject`**：`inject = ['skills','tools','agents']` 保持不变。会话里可能没有 `systemPrompt` 服务（`docs/dsh-runtime-facts.md:362` 有 `"systemPrompt":"absent"` 的探针数据），写进 `inject` 会让插件在没有该服务的 profile 里**停在 waiting**、连带 skills/tools 两条主路径一起不落地。因此与另外两条同形：按 Agent 惰性解析（`agentService` 的三级序：`agentPresets.serviceFor` → `agent.ctx.get` → 根 `ctx.get`；写路径经 `makeScopedService`），取不到就 warn + no-op，段落登不上只算功能降级。

**这个覆盖只作用于本插件的 Agent 作用域**：它不需要、也不会改动宿主注册的那份全局段落，因此同一 profile 里未被本插件管理的会话不受影响。

---

## 6. 传输与 API

### 6.1 通道选型

采用官方 `ctx.connection.fetch.register`（`dsh-client-connection/lib/index.js:634`、`:679-695`）：

- 路由挂在共享的 `/api` Fetch 处理器上，**自动继承** launch token → 签名 cookie 的登录态，以及 Host/Origin 防 DNS-rebinding 闸门（同文件 `:640-652` 的 `requestRejection` / `admit`）。因此不需要自写 loopback 围栏、Origin 校验或配对凭据。
- 约束（`assertFetchRoute`，`:585`）：`path` 必须能被 `endpointFromPath("/api", path)` 解析（即落在 `/api` 之下）、`methods` 非空且不重复；`requestBody` 由调用方在路由对象上声明（`'buffered' | 'streaming'`）。
- 重复注册同一路径抛错（`:686`）。
- `connection` 用**可选嵌套注入**（`ctx.inject(['connection'], c => …)`）。headless profile 里没有 `connection` 时，只运行策略、不注册路由，不报错。

### 6.2 路由表

统一前缀 `/api/skill-scope/`，全部 `method: POST`（GET 无请求体，无法携带 `sessionId`），响应统一 `cache-control: no-store`，信封统一：

```jsonc
成功：{ "ok": true, "value": … }
失败：{ "ok": false, "error": { "code": string, "message": string } }
```

| 路由 | 请求体 | 响应 `value` |
| --- | --- | --- |
| `POST /api/skill-scope/global` | `{ sessionId? }` | `{ policy, revision, inventory: { skills[], mcps[] } }` |
| `POST /api/skill-scope/global/save` | `{ mode, skills[], mcps[], revision? }` | `{ revision }` |
| `POST /api/skill-scope/workspace` | `{ sessionId }` | `{ cwd, policyPath, exists, policy, revision, inventory: { skills[], mcps[] } }` |
| `POST /api/skill-scope/workspace/save` | `{ sessionId, expectedCwd?, workspace, showOfficialSkills?, revision? }`（面板必传读取时的目录，首次写入前复核目录，变更时拒绝保存，开始写入后固定原目录，兼容旧调用方省略） | `WorkspaceValue` |

**读路由不返回会话状态字段**。理由不是语义，而是**没有消费者**：7.3 的生效提示已改写为不随会话状态变化的固定文案，UI 从不读这两个字段，服务端也就没有必要计算它们。`/global` 仍接收可选 `sessionId`（影响工作区层求值），只是返回值与是否传 `sessionId` 无关。

错误码：`bad-request`（400）、`stale-revision`（409）、`unknown-session`（404）、`internal`（500）。上限：请求体 64 KiB，单数组 512 项。

**关于 405**：本插件**不实现** `method-not-allowed`（405）。依据 `dsh-client-connection` 的分发器行为：共享处理器的路由匹配是 `route?.methods.has(request.method) === true`，不匹配时**根本不进我们的 handler**，而是落到 channel interceptor，未命中就返回 `404 not found`（`dsh-client-connection/lib/index.js:664-676`）。也就是说，只要路由只声明 `POST`，非 POST 请求在到达我们之前就已被处理成 404；要在自己的代码里返回 405，反而必须先声明一个我们不支持的方法再拒绝它，属于无谓的接口面。因此：**只声明 POST，不实现 405**。

### 6.3 会话解析

工作区两条路由按下列顺序解析 `sessionId`：

1. `ctx.get('sessionQuery').observeSession(sessionId, { projectionMode: 'all' })` 取 `header.cwd`、`projections.values.workingDirectory` 与 `agentPreset`；observation 用后 `dispose`。取不到 `workingDirectory` 投影时退回 `header.cwd`。
2. live Agent 优先：`ctx.get('agents').get(sessionId)`；取到后 `cwd` 由 `workingDirectory.get(session)` 重新读取，skill 与工具面经 `skillsOf` / `toolsOf` + `lookupOf(ctx, agent, undefined, { ensure: false })` 读取（只读档不调 `ensure`；scope 与 host 口径见 4.2）。
3. 取不到 live Agent（会话未处于活动状态）时，清单取自全局层（没有可按 preset 解析隔离服务的 scope），有目录时仍可读写工作区策略，并标记该视图为「非实时」。

### 6.4 client 取数

浏览器侧用同源 `fetch('/api/skill-scope/<route>', { method: 'POST', headers: { 'content-type': 'application/json' }, body })`。

- 同源绝对路径 `/api/...` 在本机客户端里可用（宿主自身的客户端资源即如此）；若将来出现子路径部署（`<base href="./">`）导致绝对路径打不到，属于 Review Focus 里的独立风险项，与插件机制无关。
- 请求必须带超时（`AbortSignal.timeout`），失败时面板显示可重试的错误态。

---

## 7. UI 设计

保留两个入口，各管一层（用户选择 B 方案）。

### 7.1 全局面板（侧栏 → 原生中栏页）

- 注册点：`ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'skill-scope', order: 30, label }, Entry))` 与 `ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'skill-scope' }, Panel))`；导航用 `ctx.layout.selectPanel('skill-scope')`（未注册该 main key 时它抛错；`dsh-client-ui-layout/lib/client.js` 被压成 2 行（`wc -l`），按符号名 `selectPanel` grep），因此侧栏按钮只在 main 面板注册成功后才调用它。
- 结构：顶部**视图过滤器**（全部 / 已启用 / 已禁用）；两个分段 `Skills` 与 `MCP`，每段有搜索框与逐项开关；每个分段标题上带一个「启用量/总量」计数。
  - 两个分段**都没有**「全部启用」「全部禁用」批量按钮，也没有 `confirm` 弹窗（`confirm` 的唯一触发点随批量按钮一并消失）。若将来要加，那是新增功能，不是「补回缺失」。
  - 计数取**同一批可见行**（视图过滤与搜索之后）的 `启用数/总数`，分区标题与来源分组头共用一份实现（`src/client/parts.tsx` 的 `countText`）。写成 `2/2` 而不是只给总数 `2`，是为了让**被关掉的项在数字里仍然可见**；只给总数会让「关掉一项」在视觉上无迹可寻。分子按该行的**最终状态**算（三态求值结果），不是按「名字是否在黑名单里」。`data-testid` 为 `skill-count` / `mcp-count`（工作区弹层加 `ws-` 前缀）。
  - 该过滤器**只是前端列表谓词**（`PolicyView`，纯组件状态，不进策略文件、不触发保存）——它与「mode 选择器」的关键区别正在这里：模式切换会按模式重写名单，即一次有真实后果的策略写入。
- 列表只能操作清单里已出现的名字；无「按名称添加」入口。
- 列表字段：名称、描述（单行截断）、来源标记（`custom` / `user-dsh` / `user-agents` / `bundled`）、当前开关态。
- MCP 段里 loader-only server 显示为**只读行**（行内无开关）。**不渲染原因文案**：只读来源有三种
  （loader-only / `restrictable: false` / 上游自禁用，见不变量 28），只有第三种带标注。
- 标题明确写出语义：**「全局能力 · 与工程无关，对所有工作区生效」**。
- 写入后提示「已保存」。**不显示**「本会话首个回合生效 / 当前回合不受影响」这类按装配状态分支的提示：服务端不返回装配状态，界面也没有可分支的依据。

### 7.2 工作区入口（空白会话输入卡右侧 chip）

- 注册点：`ctx.slots.inject('conversation.input.right', () => ctx.slots.register({ name: 'conversation.input.right', id: 'skill-scope-workspace', order: 30 }, Chip))`，仅当 `props.useSession(s => s.blank)` 时渲染；弹层用 `shell.overlay`（`ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'skill-scope-workspace-modal', order: 50 }, Modal))`）。
- 该槽位的标准 props 由 `dsh-client-ui-session` 的声明合并给出：`sessionId`、`useSession`（读 `SessionSnapshot.blank`）、`useProjection`（`dsh-client-ui-session/lib/types/client/index.d.ts:71-85`）。因此「空白会话才渲染」可以直接判 `blank`，不需要额外订阅服务。
- **该入口走 live 路径，不再是「非实时视图」**：空白会话**已经有** live Agent（实测：`session.create` 时就建 Agent），因此面板直接用 `agent.ctx` 取真实可见集（6.3 的 live 路径），不需要「非实时」标记。**仅当** `agents.get(sessionId)` 取不到 Agent（promote 尚在进行的窗口）时才退回 6.3 的退化路径（清单只读全局层，读不到 preset 隔离服务），**那时**必须显示「非实时」标记。是否在非空白会话以只读形式保留入口，留待实施时决定。
- 结构：顶部为标题（含工程名）与一段说明；退化路径时另有「非实时」标记。两个分段 Skills / MCP；搜索、逐项开关。MCP 段顶部**没有**「继承自全局」汇总行，本作用域注册的 MCP 与继承来的 MCP 在视觉上不加区分。
  - 顶部**没有**「工程路径 · 已有策略/未创建，保存后创建」这一行；`cwd` 只在标题的工程名里出现。
  - 那段说明的**终态全文**为 `初始默认继承全局配置；你可以覆盖修改 skill 开关状态，改动只对本 workspace 新开的会话生效。`（真实文案见 `src/client/locales.ts` 的 `workspace.intro`；这是与用户确认过的措辞，不要按「已有会话的下一回合也会生效」这类未实测的推论去改）。它**不再**带任何「被全局关闭 N 项」计数。
- 被全局关闭的名字**照样出现在列表里**：工作区层是三态覆盖（4.2、不变量 5），服务端的 `inventory` 不做任何开关态过滤，列表照常渲染每一行、只是开关处于关闭位置；**UI 不报关闭项数**。loader-only MCP server 仍作只读展示（无开关、无原因标注，见 7.1）；上游自己禁用模型调用的 Skill 行同样列出，但只读并带锁形标注（不变量 28）。
- 标题：**「本工程能力 · 只影响 <工程名>」**。

### 7.3 交互与文案要点

- 开关即保存，无需「提交」按钮；失败时回滚本地状态并提示。
- **回合边界生效是服务端行为，不依赖界面文案。** 界面**不显示**生效提示：没有对比对象时它是噪声，服务端也不返回装配状态。本条只保留行为要求（3.7、不变量 20）。
- 工作区面板的「非实时」标记与 6.3 的实际取数路径一致，不得在无 live Agent 时声称实时。**空白会话不触发这条**。
- 面板不做内容缓存，重新挂载即重新取数。
- **面板内没有需要二次确认的动作**（`src/` 下不存在 `confirm(` 调用 / 二次确认对话框；`panel-state.ts` 里的 `confirmed` 是状态字段名，不是弹窗）。逐项开关是唯一写入口，它在**两个方向上都可逆**（关掉 = 名字进名单，打开 = 移出名单），且每次只影响一项、保存失败时前端回滚，因此不需要二次确认。将来若增加破坏性动作，需**重新引入**确认机制——不要假定它还在。
- 工作区弹层列出**完整清单**（与全局面板同一份来源），全局关闭的项也在其中、开关为关。三态（3.1）要求如此：若把全局关闭项从列表里摘掉，用户在工程里就**没有入口**把这项打开 —— 那是「一排按不动的死按钮」的反面，同样不能用。
  - 反面做法：把这些名字从清单里摘掉（顶部写「下面是未被全局禁用的项」）。三态下它会让用户在本工程里**没有入口**把该项打开——同类项曾「彻底消失，既看不见、也没有入口重新打开」。清单与文案必须一起改，只改一边就会出现不一致。
  - **仍然不显示任何计数**：不出现「另有 N 项被全局关闭」这类内部记账（`data-testid="globally-closed"` 必须不存在）。完整清单 ≠ 把记账摊给用户看。
  - 跨层差异标记只有一件事：**这一项与全局的当前状态不同**。同向（跟随全局）不标。标记是红色 `Tag`，文案「与全局不同」，`title` 同位；红色表达的是「这与全局不一样」，不表示错误。状态本身仍由开关位置表达（开关开 = 全局关着而你在本工程打开了它），因此色弱用户不依赖颜色也能读懂。
  - 「明令打开」与「明令关闭」不各配一种颜色：那会引入第三个视觉通道去说一件开关位置已经说清的事。
- 保存请求体包含 `sessionId`、`expectedCwd`、`workspace` 表（`{skills:{…},mcps:{…}}`）与 `revision`，仅当展示设置变化时附带 `showOfficialSkills`，不发 `mode`；响应是完整视图，客户端**只合并 `revision` 与 `workspace`**，不整体替换（`exists` / `cwd` 是写盘前采集的旧值）。
- 测试里「不标红」的断言必须配一条「真的改过就要标红」的正向用例，否则在完全没有标记实现时它也会通过。

- 面板不展示 Skill 正文；不提供任何文件写入口。

---

## 8. 工程形态

### 8.1 包元数据与兼容性声明

| 项 | 值 |
| --- | --- |
| 包名 | `dsh-skill-scope`（与仓库同名） |
| 许可 | MIT |
| 模块形态 | `type: "module"`，`exports`: `.` → `lib/index.js`，`./client` → `lib/client.js` |
| engines | `node: "^22.19.0 || >=24.0.0"`；`dsh: ">=0.4.0-alpha.1 <0.6.0-0"`（下限 `0.4.0-alpha.1`：本版实现以该代的 `workingDirectory`、`SkillLookupOptions` 与 `serviceFor` 为准；上界 `<0.6.0-0` 挡住 0.6 的接口变化） |
| 兼容性 | **`engines.dsh`** 与 **`peerDependencies` 里的 `@deepseek-ai/dsh-*` 区间**都是被消费的机制，由 `dsh-app-boot` 的 `evaluatePluginCompatibility` 判定。**二者不是并存关系：一旦声明 `engines.dsh`，它单独决定，`peerDependencies` 里的 dsh 项被完全忽略**（`dsh-app-boot/README.md:52`：「When the manifest declares `engines.dsh`, that range alone decides and `peerDependencies` are ignored.」）。`peerDependencies` 里**非 dsh 的项**（`@deepseek-ai/cordis`、`react`）不受影响，仍照常生效。两条声明必须用**同一区间**：声明了 `engines.dsh` 的宿主看前者，未实现该判定机制的宿主只看 `peerDependencies`。不存在的 `dsh.engines.dsh` / `dsh.compatibility.dshReleases` 仍不采用。 |
| bundle | `dsh.bundle.patch` → `./cordis.patch.yml`（`insert` 一行 `dsh-skill-scope`） |
| client | `dsh.client = { platform: 'web', inject: ['@deepseek-ai/dsh-client-connection', '@deepseek-ai/dsh-client-ui-conversation', '@deepseek-ai/dsh-client-ui-layout', '@deepseek-ai/dsh-client-locale', '@deepseek-ai/dsh-client-ui-primitives'] }`，**不声明 `external`**（字段语义见 `@deepseek-ai/dsh-package-manifest/lib/types/types.d.ts:75-92`：`inject` 只是信息性包名依赖，**不是** cordis 服务注入；`external` 只列 baseline 之外、来自**别的插件**的 client 半边，本插件没有这类依赖）。`ui-primitives` 必须写在 `inject` 里，因为客户端 import 的正是它的 `/client` 子路径 |
| 不采用 | `dsh.dynamic`（那是某个插件开发回路的私有约定，官方 `dsh-client-modules` 不读，因此不是可用契约） |

### 8.2 client bundle 契约

client 半必须精确复刻官方输出形态，否则宿主会抛 `client-modules: bundle … loaded without registering "…" via __ModuleLoader__.load`：

```js
window.__ModuleLoader__.load({
  id: "dsh-skill-scope",
  factory: (require) => { var module = { exports: {} }; var exports = module.exports;
    /* body */
    exports.apply = apply; exports.inject = inject; return module.exports; } });
```

- `entryFileNames: 'client.js'`，format CJS，platform browser，`dts: false`，`clean: false`。
- neverBundle：当前只有一项 `@deepseek-ai/dsh-client-ui-primitives/client`（`tsdown.config.ts` 的 `CLIENT_NEVER_BUNDLE`）。**它不等于 `dsh.client.external`，两者是不同集合**（实测纠正）：`neverBundle` 是**构建期**指令（命中的模块不解析、不内联，产物里留 `require(...)`）；`external` 是**运行期**声明（只列 baseline 之外、来自别的插件的 client 半边）。`react` / `react/jsx-runtime` / `@deepseek-ai/cordis` 由 tsdown 按 `peerDependencies` 自动外部化，不必重复列入 `neverBundle`；`ui-primitives` 不在本仓库 `dependencies`/`peerDependencies` 里，所以必须显式 neverBundle，否则 `tsconfig.json` 的 `paths` 会让**测试替身被打进发布产物**。
- 官方 `packages/client/tsdown.client.ts` preset **不随包发布**，所以仓库外必须自己复刻上述 banner/intro/footer。
- `require('react')` 得到宿主单例；`require('@deepseek-ai/dsh-client-ui-primitives/client')` 由宿主 client runtime 装载（`dsh.client.immediately` 的动态插件包，loader 的 `stripClientSuffix` 把 `/client` 归一成包 id），**直接 require**，不要写成 external。
- client bundle 内 `export const inject = ['slots','layout','locale']` 是 **cordis 服务名**，与 `package.json` 的 `dsh.client.inject`（包名图）是两件事。
- CSS：用 `.module.css` + 主题变量 `--dsw-*`，由构建注入 `<style data-plugin="dsh-skill-scope" data-plugin-css="dsh-skill-scope/styles.module.css">`。**两个属性都要写**：宿主 `window.__ModuleLoader__` 卸载模块时按 `style[data-plugin=<id>]` 找到元素、再用其 `data-plugin-css` 判定归属（客户端 bundle 已压缩：这两个包里 grep 不到 `data-plugin-css` 的字面量，该性质以「本机构建产物里 `<style>` 带两个属性、卸载时按归属清理」的实测为准，不复读行号）；首方样板见 `dsh-client-ui-chat/lib/client.js`（`tag.dataset.plugin = '<pkg>'; tag.dataset.pluginCss = '<pkg>/X.module.css'`）。
- 槽位注册必须走官方两段式 `ctx.slots.inject(key, () => ctx.slots.register({...}, Component))`（首方先例：`dsh-client-ui-chat`、`dsh-client-ui-layout`、`dsh-client-ui-session` 均为该写法）；`register` 做装载期校验并可抛出，卸载级联由它自己管理。
- client 半边的官方参考文档是**运行时内置**的：宿主 `cordis_inspect` 暴露 `clientApi()/clientSlots()/clientSlot('sidebar.panellist')/clientEvents()/clientTypes()` 查询面（`dsh-cordis-client-runner/lib/client.js` 的 `CLIENT_SLOT_API` 表）；据此可核对每个槽位的 kind/props/occupantKind，不必依赖任何第三方产物。
- i18n：`ctx.locale.register(ns, {zh, en})` 必须写在 `ctx.effect` 内，否则卸载不注销。

### 8.3 依赖

| 类型 | 包 |
| --- | --- |
| dependencies | `zod`、`@deepseek-ai/dsh-home-paths`、`@deepseek-ai/dsh-atomic-write`（`writeFileAtomic` 负责原子替换、`withFileLock` 覆盖跨进程读-改-写；写入是宿主侧 `node:fs`，**不**走 `ctx.get('fs')`，见 3.6） |
| dependencies（放弃的方案） | 不引入 `ctx.storage`：宿主没有第三方使用该机制的先例（现有使用者 `workspace` / `session-projection-cache` / `schedule` 都是首方）。理由见 §3.8 |
| peerDependencies | `@deepseek-ai/cordis`、`@deepseek-ai/dsh-skill`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-agent`、`@deepseek-ai/dsh-client-connection`、`@deepseek-ai/dsh-host-webserver`（区间按基准版本），以及 `react` |
| devDependencies | `@deepseek-ai/cordis`、`@deepseek-ai/dsh-scope`（宿主集成测试）、`tsdown`、`lightningcss`、`typescript`、`vitest`、`@vitest/coverage-v8`、`jsdom`、`@testing-library/react`、`@testing-library/user-event`、`@types/node`、`@types/react`、`@types/react-dom`、`react`、`react-dom`（与实施计划的依赖白名单一致） |

### 8.4 脚本

| 脚本 | 命令 |
| --- | --- |
| `build` | `tsdown` |
| `typecheck` | `tsc --noEmit` |
| `test` | `vitest run` |
| `check` | `typecheck && build && test` |
| `deploy` | `pnpm run build && dsh plugin --profile web add .` |

### 8.5 开发与部署

- 开发用独立 profile：`dsh --profile skilldev --from-default-profile web`，再 `dsh plugin --profile skilldev add .`；不拿现有 `web` profile 当试验田。
- 动态热测走独立 profile 的插件开发回路。
- 上线（由用户执行，本插件不改 profile）：`dsh plugin --profile web add .`，并确认 `web` profile 的 bundles 中没有其他插件同时读写 `.dsh-scope.json`（3.5 记录了并发写者边界）。
- 策略文件格式与路径不变，因此无需迁移数据，但同一时刻只应有一个写者。

---

## 9. 不变量清单（可测）

1. 策略按名称取值，与 Skill 来源无关。
2. 全局层先于工作区层求值；**工作区层可以启用被全局关闭的名字**，也可以关闭被全局启用的名字。两层的唯一关系是：工程层表里没有的名字按全局的值定。
3. 工作区层的存储是逐项表（`名字 → 布尔`），**没有 `mode`**；「跟随全局」只能由「表里没有这个键」表达，不得写一个与全局相同的值来表达（保存时同向条目会被剔除）。
4. 全局面板只列 `snapshot({})` 的条目（无 `cwd`、无 `scope`），因此不含任何工程 Skill。
5. 工作区面板只列 live Agent 作用域视图，**读取必须显式传 `scope: agent`**（省略即退化为仅 global 层）；清单**不过滤** `modelInvocable` 为 `false` 的条目，三态全量呈现（见不变量 28）。
6. 面板不提供任何文件写入口；只写两个策略文件。
7. 隐藏 Skill 时只改 `modelInvocable`；`userInvocable` 保持原值（**唯一例外**：原定义里缺这个字段时归一成 `true`，即宿主默认；`src/agent/skills.ts` 的 `invocation?.['userInvocable'] !== false` 就是这个意思）；`content` 与 `path` / `whenToUse` / `resourceBase` 原值透传（漏复制不会被校验拦住）。
8. 同一个名字**重贴前**必须先释放它的旧封条（不是整组先放再装）。同层重名是 **first-wins + 无效 disposer**（`dsh-skill/lib/index.js:206-228`，要点 `:210-212`），所以必须先撕再贴；逐名维护下这件事只发生在该名字自己身上，清单变短不触发任何释放。
9. 隐藏后必须用一次全新 snapshot 复验（`verifyStillVisible: true`，生产路径已启用）；**复验失败只记警告并保留其余生效项，不回滚、不抛错**。
10. 读清单不完整（`complete === false`，含**根本没有 `complete` 字段**）时不改变当前生效状态。
11. restriction 每次隐藏集变化都重建（不得依赖替换语义，`tools.restrict` 的语义是追加求交）；deny 集 = 本轮从可收窄集展开的名字 ∪ 上轮仍属隐藏 server 的名字，并集成员**不再过 `restrictable` 门槛**（当前宿主 `restrict` 只校验 `allow`，`deny` 里的名字不校验、是惰性的）；隐藏集自身为空时释放旧层（`applyMcpRestriction` 在 deny 为空时走 `swap` 并交出 `release: null`；空数组永远不进 `restrict`）；可收窄集读不到（`restrictableNamesOf` 返回 `null`）时**整轮不落地**；隐藏集 key 未变时**不写 restriction**（`tools/change` 是全局未过滤通知，写成循环会自激）。
12. 无 `connection` 服务时插件正常工作、不注册路由、不报错。
13. 无 live Agent 时工作区路由在目录可用时仍可读写策略，并标记为非实时。执行层的工作目录来自 `workingDirectory.get(session)`（服务在册时返回投影值或默认目录，通常非空；取不到服务时退回 `agent.session.header.cwd`）；`nonBlankString`（`src/agent/lookup.ts`）把**缺失、空串或全空白**判成 `null`，按「没有工作区」处理（空串当路径会让 `loadWorkspace('')` 解析到进程当前目录，读进别人的工作区策略）。`cwd` 为 `null` 时**不跳过创建期的落地链**（`src/agent/hooks.ts` 的 `onCreated` 记一条警告后仍 `await requestAgentApply`；用例断言所有 lookup 的 `cwd` 为 `undefined`），此时每轮**只读全局策略**（`src/agent/hooks.ts` 的 `evaluate`）。
14. `revision` 不匹配时拒绝保存并回 `409`，不写入。
15. 插件卸载与 `agent/disposed` 后不留 shadow、restriction 与 prompt 段落覆盖；同一个宿主 disposer 只释放一次（`src/agent/dispose.ts` 的 `releaseOnce`，`skills.ts` 的逐名释放是有意例外）。
16. 所有策略文件写入是原子的，且不会在解析失败时覆盖原文件。
17. 收窄面在**该 Agent 创建时（`agent/created`）**首次落地；插件装配时还必须枚举并重新覆盖当前 live Agent，恢复热重载前释放的状态。HMR 交接期间旧实例把活跃封条转移给新实例，不能先释放后等待新实例落地；普通卸载仍释放全部封条。此后本会话内每次保存都重新落地（回合边界生效，见不变量 18）。`agent/created` 监听器**绝不抛错**（抛错会让会话创建失败），任何异常都降级为「本会话按空策略运行」。
18. 策略在**回合边界**生效：保存后对活跃 Agent 重新落地，从该会话**下一回合**的装配起生效；**当前回合不受影响**。空白会话的「下一回合」就是它的**首个回合**，所以 §7.2 的用法成立。空白会话在 `session.create` 时就已有 live Agent。
19. 清单变化时按**当时最新读到的策略**重算隐藏集：策略**不冻结**（每次触发都重读全局与工作区策略、重新求值后 `reground`），清单也不冻结（逐名维护；MCP 侧的 key 未变时不写 restriction，Skill 侧没有整组 key，清单变短既不改写该关谁、也不触发释放）。
20. 策略保存一律在**回合边界**生效：当前回合不受影响，下一次装配起生效（3.7）。**这是服务端行为，不依赖界面文案**：面板不显示任何生效提示（没有对比对象时是噪声），两条读路由也不返回会话状态字段。
21. 面板只操作清单中已出现的名字，无任何按名称写入的入口。
22. loader-only MCP server 不进 deny 集，只在 UI 只读展示。
23. Skill shadow 按**最新策略**逐名维护：释放的唯一理由是名字离开隐藏集（策略解除），清单变短不释放、也不做缺席记账（见 5.3 的已知限制）。MCP restriction 按 `mcpSeal.key` 比较决定是否重建，deny 并集只增不减。
24. 工作区面板的「非实时」标记由**数据来源**驱动（`live` 标志）：无 live Agent 时不得声称是实时视图。**空白会话不属于这一情形**，它已有 live Agent、走实时路径；该标记只用于 `agents.get(sessionId)` 取不到 Agent 的窗口，例如 promote 尚在进行中。
25. 策略文件的读写走宿主侧 `node:fs`：写入经 `writeFileAtomic(file, text, { mode: 0o600 })`，跨进程读-改-写经 `withFileLock`。**不得**经 `ctx.get('fs')` 写 `$DSH_HOME` —— 该服务的沙箱围栏按目标路径判定，`$DSH_HOME` 不在可写根内，必然失败（见 §3.6）。
26. 只有 global 层与祖先层（含 preset 作用域）的工具可被 `restrict`；直接注册在 Agent **自带层**上的工具不进 `restrictableNames`，因此**在工作区面板里只读、不提供开关**。实例：ACP 每会话挂载的 MCP（`dsh-acp/lib/index.js:216-218`）、子 Agent 的结构化输出工具（`dsh-subagent/lib/index.js:1091-1124`）。**可收窄性必须逐名探测**（读 `restrictableNames`），不得按插件类型推断。

    本插件**不实现** `guard` 降级：对这类工具它只是不给开关，不做任何调用拦截。`dsh-tools` 确实支持经 `agent.ctx` 注册只作用于该 Agent 的 `guard`（`guard(guard)` 在 `dsh-tools/lib/index.js:800`，类型声明 `guard(guard: ToolGuard): () => void` 在 `dsh-tools/lib/types/index.d.ts:233`），但本插件未使用它。

27. 三态的求值公式唯一：`isOpen(name) = 工程层表里有 name ? 表里的值 : 全局是否启用(name)`。服务端（`src/policy/evaluate.ts` 的 `openResolver`）与客户端（`WorkspaceModal` 的取值闭包）必须逐字同构；界面的「与全局不同」标记当且仅当「表里有这个键且值与全局当前状态不同」。旧格式（`default.skills[]`）读入时每个名字视为 `false`，`mode` 丢弃。

28. **上游自己禁用模型调用的 Skill 行只读、可标注、不参与 override**。上游写 `disable-model-invocation: true` 时，遮蔽与否都改变不了模型能否调用它（不变量 7 的 shadow 只是把同一个字段置 `false`），因此：① 面板不给开关，行上同时标出原因（**锁形图标 + 短文案**，短文案必须自带「谁禁的」——「skill 内已禁用」，只说「不可由模型调用」会让收起态与「用户亲手关掉的行」长得一样；完整理由进 `title` 与展开区——`title` 需要悬停、且挂在不可聚焦的 `span` 上，触屏与读屏只有展开区）；② 该行状态恒为「关」，并且**计进分母、不计进分子**，使段头数字与可见卡片数一致；③ 不挂「与全局不同」——它的状态不是本工程的决议。两级判定：工作区路由额外返回 `upstreamModelInvocable`（`src/policy/upstream.ts` 的 `upstreamModelInvocableOf`），全局清单行直接采信 `modelInvocable`；**只存在于 agent 层的行**会被本插件的 shadow 覆盖成 `false`，所以要先算「本插件遮蔽集」（`src/routes/inventory.ts` 的 `maskedSkillNames` = `hiddenNames` 对当前清单与生效策略的结果）把这一类排除。**残留键**：读取侧忽略它们（行只读，值无意义），保存侧剔除新键（`withoutNewUpstreamDisabled` + 形状适配器 `workspaceToggles` / `globalBlacklist`：同一规则「不新增、不删旧」只写一遍，两份策略文件只差一层容器形状），历史键保留不删 —— 用户曾经的决定仍可追溯，代价是上游哪天放开时旧偏好会复活一次。

29. **被隐藏 MCP server 的 system prompt 说明段落必须被顶掉**（5.4）。`mcp:<server>` 的 `text` 是无参闭包（`dsh-mcp-client/src/server-context.ts:39`），宿主无法按 Agent 过滤 ⇒ 由本插件在当前 Agent 作用域注册同名段落覆盖它：正文段**写成空串，并同时传 `replacement: ''`**——空串让段落从渲染结果里消失，`replacement: ''` 压掉宿主自动生成的「上一版不再适用」通知（否则那句会带着内部段落名 `mcp:<server>` 每轮复述），合起来的效果是「该 MCP 的一切文字痕迹都消失」——新会话零更新，已提交过原文的会话收到一条内容为空的 system 更新把旧节点就地替换。**第二条路径是段落退役**：覆盖注册本身被销毁、且同名已无其他可见注册时，宿主按 `retirement` 发通知；不传就用默认文案（含内部段落名 `mcp:<server>`），传空串会让宿主注册时直接抛错 ⇒ 必须传非空且不含 server 名的通用文案（`src/agent/prompt.ts` 的 `RETIREMENT_NOTICE`）。声明支持范围内（≥0.4.0-alpha.1）该字段都有。隐藏集 key 未变时不重注册；**先注册后释放**；半注册必须回滚再抛。`systemPrompt` 不进 `inject`（无该服务的 profile 会停在 waiting），按 Agent 经 `agentService`（preset `serviceFor` → `agent.ctx.get` → 根 `ctx.get`，写路径经 `makeScopedService`）惰性解析，取不到则 warn + no-op。本插件**不管** `## MCP resource servers` 名单里的 server 名（`dsh-mcp-resources` 只看层），也不改变该 server 的连接状态与计费。

---

## 10. 风险与已知限制

| 风险 | 现状与对策 |
| --- | --- |
| MCP 名字解析有歧义 | 工具名形如 `mcp__<server>__<raw>`，解析规则是「去掉前导 `mcp__`，取到下一个 `__` 之前」；写成「第一个 `__` 之前」会得到 `mcp`。`serverName` 允许含下划线（`^[A-Za-z0-9_-]{1,32}$`），因此还要用策略名前缀与 `configuredServers()` 的并集交叉校验，见 §4.3 |
| 同层 Skill 的优先级冲突 | 支持 `registerProvider` 的服务中，遮蔽项优先于 runtime。同层其他 provider 若同时使用最小有限 rank 并先注册，宿主按注册顺序裁决。仅提供 `register` 的旧服务仍受同层先到先得限制。 |
| 每轮重装遮蔽副本与 prompt cache 冲突 | 「每轮 `agent/pre-step` 先撕后贴 + 回读复验」的代价是每轮 `revision += 2N` 并清空 `dsh-skill` 的 `collectCache`，与 prompt cache 直接冲突，且并未解决上一条的实测案例。本插件**不采用**；改为 `applySkillShadow` 的 `verifyStillVisible` 复验（判据为读回 `invocation.modelInvocable !== false`），生产路径传 `true` |
| 复验失败时的语义 | **只记 warning 并保留其余生效项**，不回滚、不抛错。「回滚 + 抛错」会落进 `onCreated` 的 catch 即 fail-open，导致一个 Skill 都关不上 |
| 客户端 bundle 未做页面级实测 | `slots.inject` 两段式注册、`data-plugin-css` 归属均按官方先例实现并通过 typecheck，但「宿主能否消费手工复刻的 bundle」只有发布前手测能确认 |
| 可见面规模 | MCP 工具多时清单需要分组；结果按隐藏集 key 缓存，只在隐藏集变化时重算 |
| 多会话并发保存 | 同进程按会话串行化 + revision 检查覆盖 |
| 符号链接 Skill | 可列出、可启停；本插件不做文件操作，因此不存在「原子改写替换符号链接」的问题 |
| `deny` 里的名字不校验 | 当前宿主（0.4.0-alpha.1）`restrict` 只校验 `allow`；`deny` 里的名字只在匹配时使用，挂着此刻不存在的名字是惰性的。写进去的偏差不会由宿主拦下，靠本层的「展开只以可收窄集为准、保留只按隐藏集过滤、隐藏集只由策略决定」三条判据保证 |

### 10.1 宿主 API 残余风险

- 上游当前发布到 `0.4.0-alpha.1`：本设计的接口判定全部基于已安装 `0.4.0-alpha.1` 的 `.d.ts`、升级文档与包文档，不含上游未来意图。
- `tools.visible` / `tools.names` 都是 TypeScript `private`（`0.4.0-alpha.1` 类型里仍是）；旧 `view` 访问器已不在当前类型中。上游若改成真正的 internal 或删掉，探测链退化到「未知代」（记 warn、不崩）。
- `mcpManager` 只核对过 web-app 与 sdk-app 两份挂载；headless profile 未实测。`ctx.get('mcpManager')` 读不到时返回空数组，不抛错。
- `retirement` 只覆盖「段落彻底消失」这一路，且是通用文案；按 server 定制退役说明需要重新设计，且**不得**传空串（宿主注册时直接抛错）。
- 客户端产物只确认了安装与下发，**没有**浏览器断言面板真的渲染出来：slot 渲染与主题钩子（`useTheme` 等）未实测。
- `watchManagerServers` 只对 manager 的 server 清单敏感：在 `~/.dsh/cordis.patch.yml` 里增删 `mcp-client` 行仍需重启（loader 行在启动时确定）；订阅的首个快照被当作基线丢弃，窗口极窄、实际不可达。
- `usePolicyPanel` 的读取 effect 依赖 `[nonce, load, refresh]`：调用方必须传稳定引用，写成内联箭头会无限重读。
- 探测链末档 `names(scope).known` 是 `restrict` **之前**的全集（含本插件自己挡掉的名字）。若上游删掉前四档，被隐藏的名字会重新出现在面板上——`deny` 仍按并集保留、不抛错，所以是显示回退而不是崩溃。


## 11. 未决问题

1. 工作区面板是否需要「本工程策略与全局面板联动打开」的跳转（当前设计为各自独立）。

已定（不再开放）：只做启停控制；**关闭 = 只对模型不可见（`modelInvocable: false`），保留 `/name` 手动调用**；清单两层分工（全局只列全局可见项）；全局面板无「按名称添加」入口；策略**创建时落地、回合边界生效**；**不做「同一回合内立即生效」**，因为那会让模型看到的工具列表在本回合中途改变；全局策略用 `$DSH_HOME` 下的自有 JSON（见 §3.8）。

## 12. 参考

宿主包根（下称 `<PKG>`）：`/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/<name>`。已安装的第三方插件在 `~/.dsh/profiles/web/node_modules/`。

宿主源码行号随版本漂移，**不要按行号跳**：先 `grep -n '<符号名>' <PKG>/<包>/lib/index.js` 定位，再读周围代码。本设计依赖的每条宿主结论、对应的符号名与已核实的行号，收在 [dsh-runtime-facts.md](dsh-runtime-facts.md) 的「宿主符号索引」一节。

客户端 bundle 已被压缩（`dsh-client-modules/lib/client.js` 只有 2 行），`CLIENT_SLOT_API`、`layout.selectPanel`、`data-plugin-css` 之类只能按符号名 grep，不能按行号跳。
