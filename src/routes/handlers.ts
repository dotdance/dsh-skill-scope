import type { LayerPolicy } from '../policy/schema.ts'
import { validatePolicyInput } from '../policy/schema.ts'
import type { WorkspacePolicy } from '../policy/workspace-schema.ts'
import { validateWorkspaceInput } from '../policy/workspace-schema.ts'
import type { PolicyStore, SaveOutcome } from '../policy/store.ts'
import type { AgentStates } from '../agent/state.ts'
import {
  classifyMcp,
  restrictableNamesOf,
  toolNamesOf,
  type McpRow,
  type McpToolFace,
} from '../inventory/mcp.ts'
import {
  groupKeyOf,
  groupLabelOf,
  readAgentSkills,
  readGlobalSkills,
  sourceLabelOf,
  type SkillInventory,
  type SkillRow,
  type SkillsServiceLike,
} from '../inventory/skills.ts'
import { hiddenNames, type EffectivePolicy } from '../policy/evaluate.ts'
import { resolveSession, type PluginContextLike, type SessionView } from './session.ts'
import { asRecord, readString } from '../shared/unknown.ts'

/** 面向前端的错误码。**没有 `method-not-allowed`**：只声明 POST，非 POST 由宿主返回 404（设计 6.2）。 */
export type ErrorCode = 'bad-request' | 'stale-revision' | 'unknown-session' | 'internal'

/** 统一信封（设计 6.2）：成功给 `value`，失败给 `{ code, message }`。 */
export type Envelope<T> = { ok: true; value: T } | { ok: false; error: { code: ErrorCode; message: string } }

/**
 * 路由依赖（结构性注入，便于纯内存测试）。
 * `ctx` 只需最小面：`handleWorkspace` 要用它解析会话。
 */
export interface RouteDeps {
  store: PolicyStore
  states: AgentStates
  skills: SkillsServiceLike
  tools: McpToolFace
  configuredServers: () => Promise<string[]>
  logger: { warn(message: string): void }
  /** 会话解析所需的 ctx（sessionQuery / agents / agentPresets）。 */
  ctx: PluginContextLike
  /**
   * 保存成功后的「立刻重新落地」入口（设计 `docs/design.md` §3.7「保存驱动」那条边）。
   *
   * 策略保存在宿主事件面**不发声**：`Store` 的 `fs.writeFile` 不触碰 Skill/Tool 注册表，
   * 因此不发 `skills/change` / `tools/change`。缺了这条显式调用，同一会话里改策略
   * 只有等新会话才生效（用户实测缺陷）。实现方已内置 try/catch + warn，
   * 调用方**不必**再包一层（重复兜底会掩盖真正的失败原因）。
   */
  reapplyAfterSave: () => Promise<void>
}

/**
 * 一个 skill 行 + 它的**来源分组**（服务端算好）。
 *
 * **为什么分组在服务端算**：分组要靠 `path` 上卷到注册根，还要从
 * `node_modules/<包名>` 提取插件名，无 `path` 的行还要退回 provider 名。这套归一化
 * 只该有一份实现；放前端会让「插件名怎么来的」「没有 skills 这一级怎么兜」这些细节
 * 漂移成两份。前端只拿到 `group`（排序/折叠用的稳定 key）与 `groupLabel`（显示名）。
 */
export type GroupedSkillRow = SkillRow & {
  /**
   * 分组的稳定 key：有 `path` 时是注册根绝对路径；没有 `path` 的插件 provider 行是
   * `provider:<名字>`（如 `provider:dsh-office`）；内置 provider 的无路径行用 `UNGROUPED_KEY`。
   */
  group: string
  /** 分组的显示名（插件名、provider 名或文件夹 basename）；无路径组为 `''`，由前端换成文案。 */
  groupLabel: string
  /**
   * 真实来源标签：插件 provider 名，或磁盘 skill 的注册根绝对路径。
   * `null` 表示该 skill 没有磁盘出处（runtime 注入），前端换成文案。
   * **它取代原先直接显示的 `source`**——`source` 的 `custom` 对用户没有信息量。
   */
  sourceLabel: string | null
  /**
   * **上游真相**：这个 skill 自己在磁盘/注册时是否声明了「模型不可调用」。
   *
   * 与 `modelInvocable`（当前生效值）不是一个东西：本插件的开关是**遮蔽器**，
   * 关掉一项只是在 Agent 作用域里叠一份 `modelInvocable: false` 的 shadow，
   * 于是已遮蔽的行读回来也是 `false`——那是本插件自己的痕迹，不是上游的事实。
   * 面板要区分二者：只有上游自己也禁用的行才该显示成「开关不可用」。
   *
   * 判定见 `upstreamModelInvocableOf`：全局清单里的行可以直采（全局层从不被遮蔽），
   * 只有「仅存在于 Agent 作用域」的行需要排除本插件的遮蔽集。
   */
  upstreamModelInvocable: boolean
}

/** 把清单里每一行挂上它的分组信息与真实来源标签。 */
function withGroups(
  rows: readonly SkillRow[],
  upstreamOf: (row: SkillRow) => boolean = (row) => row.modelInvocable,
): GroupedSkillRow[] {
  return rows.map((row) => {
    const group = groupKeyOf(row)
    return {
      ...row,
      group,
      groupLabel: groupLabelOf(group),
      sourceLabel: sourceLabelOf(row),
      upstreamModelInvocable: upstreamOf(row),
    }
  })
}

/**
 * 一行的上游真相（见 `GroupedSkillRow.upstreamModelInvocable`）。
 *
 * 两条分支来自清单的两个来源，**不能合并成一条公式**：
 * - **全局清单里的行**（`fromGlobal`）：全局层的 `snapshot({})` 从不经过本插件的
 *   shadow（shadow 只注册在 Agent 作用域），所以它的 `modelInvocable` 就是上游事实，
 *   哪怕这个值恰好是 `false`。
 * - **仅存在于 Agent 作用域的行**（如自注册的 `browser-skill`）：它可能正被本插件
 *   遮蔽，此时 `false` 是本插件的痕迹。判定可用的反向证据是「这一行在遮蔽集里」——
 *   在遮蔽集里 ⇒ 是本插件关的，按「上游未禁用」处理，让开关保持可用（用户得能再打开它）。
 *
 * 残余不确定性：某个 Agent 专属 skill **既**被本插件遮蔽、**又**自己声明了禁用时，
 * 这一行会显示成可切换。用户点开后遮蔽解除，下一次读取就会露出只读标记——自纠。
 * 实测本机 7 个 `disable-model-invocation: true` 的 skill 全在磁盘全局层（filesystem
 * provider），不落这条分支，所以它只是理论上的边界。
 */
function upstreamModelInvocableOf(
  row: SkillRow,
  fromGlobal: ReadonlySet<string>,
  masked: ReadonlySet<string>,
): boolean {
  if (fromGlobal.has(row.name)) return row.modelInvocable
  return row.modelInvocable || masked.has(row.name)
}

/**
 * 当前生效策略下**被本插件遮蔽**的 skill 名字。
 *
 * 与执行层同一个公式（`hiddenNames`，见 `src/agent/hooks.ts` 的 `computeHidden`），
 * 避免「面板以为没遮蔽、执行层已遮蔽」这类口径分叉。
 */
function maskedSkillNames(rows: readonly SkillRow[], effective: EffectivePolicy): ReadonlySet<string> {
  return new Set(hiddenNames({ skills: rows.map((row) => row.name), mcps: [] }, effective).skills)
}

/**
 * 「本插件遮蔽集」，带那道守卫：**只有活 Agent 才有 shadow**。
 *
 * 没有 Agent 时清单里任何一行的 `modelInvocable: false` 都是上游事实，所以返回空集；
 * 有 Agent 时用生效策略算一遍（纯内存，不额外读盘）。读视图与保存剔除共用这一份——
 * 守卫与注释原先各写一遍，改措辞时只改半边就是两个口径。
 */
function maskedSetOf(
  rows: readonly SkillRow[],
  view: SessionView,
  effective: EffectivePolicy,
): ReadonlySet<string> {
  return view.agent === null ? new Set<string>() : maskedSkillNames(rows, effective)
}

export type GlobalValue = {
  policy: LayerPolicy
  revision: string | null
  inventory: { skills: GroupedSkillRow[]; mcps: McpRow[] }
}

/**
 * 工作区面板返回体。
 *
 * **不再沿用 `GlobalValue` 的形状**：三态语义下，这个面板要同时回答三个问题——
 * 「全局怎么算的」「本工程怎么算的」「两项是否不同」。所以它带**两份策略**：
 *
 * - `global`：全局层（黑名单）。只读用途——客户端据此判断「这一项是否与全局不同」。
 * - `workspace`：本工程的决定（`名字 → 布尔`）。键不存在 = 跟随全局。
 *
 * 最终状态由客户端按 `workspace[name] ?? !global.includes(name)` 算出，
 * 与服务端 `openResolver` 同一公式（见 `src/policy/evaluate.ts`）。
 *
 * `revision` 是**工作区文件**的 revision（保存时的期望值），不是全局的。
 *
 * 旧字段 `disabledGlobally` / `inherited` 已删除：它们唯一的用途是把全局关闭项
 * 从清单里摘掉，而三态方案下**没有任何项会被摘掉**——全局关掉的东西必须留在
 * 面板上，否则用户没有入口把它打开。
 */
export type WorkspaceValue = {
  /** 全局层策略（黑名单），供客户端判断「与全局不同」。 */
  global: LayerPolicy
  /** 本工程的决定：键不存在表示跟随全局。 */
  workspace: WorkspacePolicy
  /** 工作区策略文件的 `sha256`；`null` 表示文件不存在。 */
  revision: string | null
  cwd: string
  policyPath: string
  exists: boolean
  live: boolean
  inventory: { skills: GroupedSkillRow[]; mcps: McpRow[] }
}

/**
 * 读 `revision`：三态，不能压成 `string | null`。
 * - 缺键 / `undefined` → `undefined`（「没说」，等价于「期望还没有文件」）
 * - 显式 `null` → `null`（「我期望文件尚不存在」）
 * - 字符串 → 原值（「我期望文件是这个 revision」）
 * - 其它类型 → `undefined`（当作没说，交给 store 的守卫处理，而不是假装它合法）
 */
function readRevision(source: Record<string, unknown> | null): string | null | undefined {
  if (source === null) return undefined
  const value = source['revision']
  if (value === null) return null
  return typeof value === 'string' ? value : undefined
}

/**
 * 读会话 id：只接受非空字符串。用于 `handleGlobal` / `handleGlobalSave` 的可选 `sessionId`。
 */
function readSessionId(source: Record<string, unknown> | null): string | null {
  const value = readString(source, 'sessionId')
  return value !== null && value !== '' ? value : null
}

/** 把一个异常折成 `internal` 信封。绝不外泄原始异常对象，只带可读消息。 */
function internal(error: unknown): Envelope<never> {
  return { ok: false, error: { code: 'internal', message: `路由处理失败：${String(error)}` } }
}

/**
 * 读 MCP 清单。
 * `configuredServers()` 可能 reject（loader 注册表本身可能读不出来）——那不是致命错误，
 * 记一条 warning 并按空列表继续，否则「读一次面板」会因为一个诊断信息失败而整片失败。
 */
async function readMcpRows(deps: RouteDeps): Promise<McpRow[]> {
  let configuredServers: string[] = []
  try {
    configuredServers = await deps.configuredServers()
  } catch (error) {
    deps.logger.warn(
      `dsh-skill-scope: 读取已配置 MCP server 列表失败（loader 行 + mcpManager，按空列表处理）：${String(error)}`,
    )
  }
  // 宿主 `tools` 的面跨代漂移（见 `src/inventory/mcp.ts` 的 `McpToolFace`）：这里只做
  // 探测、不做假设。探测失败**不致命**——面板要能画出「有这些 server，但开关只读」，
  // 而不是整片 `internal`（用户实测报错：`deps.tools.schemas is not a function`）。
  const scopeToolNames = toolNamesOf(deps.tools)
  if (scopeToolNames === null) {
    deps.logger.warn(
      'dsh-skill-scope: 宿主 tools 服务既无 getAll/schemas，读不到可见工具清单（MCP 面板按空清单展示）',
    )
  }
  const restrictableNames = restrictableNamesOf(deps.tools)
  if (scopeToolNames !== null && restrictableNames === null) {
    deps.logger.warn(
      'dsh-skill-scope: 宿主 tools 服务既无 names/view，读不到可收窄工具集（MCP 开关退化为只读）',
    )
  }
  return classifyMcp({
    scopeToolNames: scopeToolNames ?? [],
    restrictableNames: restrictableNames ?? new Set<string>(),
    configuredServers,
  })
}

/**
 * 读会话语境的工作区路由入参：解析 `sessionId` → 解析会话。
 *
 * 读取路由与保存路由的这段**逐字符相同**（两个 `unknown-session` 分支也一样），
 * 收成一处后两条路由的拒绝语义不可能分叉。
 * 返回信封而不是抛错：调用方直接把 `error` 回给前端。
 */
async function resolveWorkspaceSession(
  deps: RouteDeps,
  payload: Record<string, unknown> | null,
): Promise<
  | { ok: true; sessionId: string; view: SessionView }
  | { ok: false; error: { code: ErrorCode; message: string } }
> {
  const sessionId = readSessionId(payload)
  if (sessionId === null) {
    return { ok: false, error: { code: 'unknown-session', message: '工作区路由需要 sessionId' } }
  }
  const view = await resolveSession(deps.ctx, sessionId)
  if (view === null) {
    return { ok: false, error: { code: 'unknown-session', message: `未找到会话：${sessionId}` } }
  }
  return { ok: true, sessionId, view }
}

/**
 * 把 store 的写失败折成信封：只有 `stale-revision` 保留原名，其余一律 `internal`。
 * 两个保存路由共用，避免错误码映射漂移。
 */
function saveFailure(
  saved: Extract<SaveOutcome, { ok: false }>,
): { ok: false; error: { code: ErrorCode; message: string } } {
  return {
    ok: false,
    error: { code: saved.code === 'stale-revision' ? 'stale-revision' : 'internal', message: saved.message },
  }
}

/**
 * 读全局策略 + 全局清单，拼出 `GlobalValue`。全局读路由与全局保存路由共用。
 *
 * **每次调用都重读 store.loadGlobal()**。策略是外部同步可读状态，任何跨请求缓存
 * 都会让用户在别处改过的文件在面板上不可见（设计 3.7 的「策略不冻结」）。
 *
 * **官方 Skill 是否出现，跟全局策略的展示开关 `showOfficialSkills` 走**：关（缺省）时
 * 这些行整行不出现；开时按普通行列出，可逐项关闭。这是本函数**唯一**按行过滤的规则，
 * `modelInvocable === false` 的行仍然全部保留（见下）。
 *
 * **全局清单列宿主全部 Skill，不做 `modelInvocable` 过滤**（用户明确要求）。
 * 理由是全局层是**决定开关的地方**：若在此隐藏 `modelInvocable === false` 的能力，
 * 用户就再也找不到入口把它们重新打开。工作区的界面清单同样列全部（三态覆盖，见
 * `buildWorkspaceView`；v1.5~1.9 期间这里曾是「工作区层才做收窄」）。
 */
async function readGlobalValue(deps: RouteDeps): Promise<GlobalValue> {
  const loaded = await deps.store.loadGlobal()
  /*
   * 全局文件的读取期 warning **不在这里记**：`loadGlobal` 自己就记（`PolicyStore.reportGlobalWarning`，
   * 按 `revision + warning` 去重）。放在这里只能覆盖「用户打开了面板」这一条路径，
   * 而真正需要它的执行路径是 `agent/hooks` 的 `evaluate`——那里也会读全局文件。
   * 在唯一的数据源处记，三个消费方（本函数、`buildWorkspaceView`、`hooks.evaluate`）
   * 一次覆盖，且内容不变时不会重复刷日志。
   */
  const skills = await readGlobalSkills(deps.skills, {
    showOfficialSkills: loaded.policy.showOfficialSkills,
  })
  const mcps = await readMcpRows(deps)
  return {
    policy: loaded.policy,
    revision: loaded.revision,
    inventory: { skills: withGroups(skills.rows), mcps },
  }
}

/**
 * `POST /api/skill-scope/global`：全局策略 + 全局清单。
 */
export async function handleGlobal(body: unknown, deps: RouteDeps): Promise<Envelope<GlobalValue>> {
  try {
    return { ok: true, value: await readGlobalValue(deps) }
  } catch (error) {
    return internal(error)
  }
}

/**
 * `POST /api/skill-scope/global/save`：写入全局策略。
 *
 * 入站体走 `validatePolicyInput`（严格），失败即 `bad-request`，且 `message` 里必须带
 * 出问题的字段或名字——用户只能看到这一句，指不到具体条目就没法自助修复。
 */
export async function handleGlobalSave(body: unknown, deps: RouteDeps): Promise<Envelope<GlobalValue>> {
  try {
    const payload = asRecord(body)
    const validated = validatePolicyInput(payload)
    if (!validated.ok) {
      return { ok: false, error: { code: 'bad-request', message: validated.message } }
    }
    /*
     * 上游自己禁用模型调用的 skill 不再写进黑名单：写了也不影响模型能否调用，
     * 只是留一条死条目。读取侧仍容忍历史条目（不迁移、不删除）。
     * 清单读不清（抛错 / `complete !== true`）时 `disabled` 为 `null`，一律不剔键。
     */
    const disabled = await upstreamDisabledNames(deps)
    const previous = await deps.store.loadGlobal()
    const policy =
      disabled === null
        ? validated.policy
        : withoutUpstreamDisabledNames(validated.policy, disabled, previous.policy)
    const saved = await deps.store.saveGlobal(policy, readRevision(payload))
    if (!saved.ok) return saveFailure(saved)
    // 保存后返回**重新读出来**的视图，而不是回显入参：这样 revision 与规范化后的名单
    // 都是磁盘事实，前端可以直接拿它当下一轮保存的期望值。
    //
    // `reapplyAfterSave` 必须在**回读之前**调用：它会把新策略落到每个存活 Agent 的
    // shadow/restriction 上，而下面的读取仍读磁盘（不读落地结果），顺序对读值无影响；
    // 但放在这里能让「写入 → 落地 → 回读」在同一条 try 里，异常语义一处可见。
    await deps.reapplyAfterSave()
    return { ok: true, value: await readGlobalValue(deps) }
  } catch (error) {
    return internal(error)
  }
}

/**
 * `POST /api/skill-scope/workspace`：某会话的工作区策略 + 该会话的清单。
 *
 * **清单是全量并集，不再按全局状态摘除任何行**（三态方案的直接结果）：
 * 全局从「硬上限」退化为「默认值」，被全局关掉的项必须仍然列在这里，
 * 否则用户就没有入口把它在工作区打开。
 *
 * 这与旧实现相反。旧实现有三条组装规则（全局未关闭 / Agent 可见 / 本工作区已关闭
 * 但全局未关闭），起点是「全局未关闭」，全局关掉的整条摘除。那套规则在
 * 「工作区只能收窄」的年代是自洽的，但换成三态后每一条都会把可选项删掉。
 *
 * `modelInvocable === false` 的项仍然不过滤：这类 skill 的 frontmatter 写了
 * `disable-model-invocation: true`（「只给用户手动调用」），面板照样列出，
 * 靠行内标注区分。理由是**授权**与「AI 能否调用」是两件事。
 *
 * **组装工作全部委托给 `buildWorkspaceView`**：本函数只负责解析会话与拒绝未知会话。
 * 保存路由共用同一个函数，因此两条路由的清单口径不存在分叉的可能。
 */
export async function handleWorkspace(body: unknown, deps: RouteDeps): Promise<Envelope<WorkspaceValue>> {
  try {
    const resolved = await resolveWorkspaceSession(deps, asRecord(body))
    if (!resolved.ok) return { ok: false, error: resolved.error }
    return { ok: true, value: await buildWorkspaceView(deps, resolved.view) }
  } catch (error) {
    return internal(error)
  }
}

/**
 * 工作区面板的 Skill 清单：**全局清单 ∪ 会话可见清单**。
 *
 * 这是一个真实缺陷的修复，不是重构顺带的整理。
 *
 * 旧实现以 `readGlobalSkills` 为起点。它读的是**全局注册表**，而 `browser-skill`
 * 这类能力是 Agent 启动时**自注册**的——它不在全局注册表里，只出现在会话作用域的
 * 清单中。于是它从一开始就不在面板上：用户想为某个工程单独打开它，找不到入口。
 * 旧实现之所以没暴露这个问题，是因为当年工作区**只能收窄**，面板上「看不到」与
 * 「不能开」是一回事；三态下「能不能开」成了用户要回答的问题，缺行就是缺功能。
 *
 * 所以清单必须取并集：
 * - `readGlobalSkills`：全局注册表全量行（提供描述、来源、分组等行数据）；
 * - `readAgentSkills`：会话作用域的活清单（补上自注册项）。
 *
 * 去重按 `name`，同名时**以全局行为准**（来源信息更完整），会话侧只补缺。
 * `complete` 取两者之**与**：两份清单都完整，并集才完整。它不进回包（`InventoryValue`
 * 只有 skills / mcps），消费方只有保存路径——`upstreamDisabledSkillNames` 拿它判断
 * 「这次能不能下『上游禁用』这个结论」。UI 不读该字段。
 *
 * `showOfficialSkills` 在本函数内部只有一个值：同一份入参同时喂给全局清单与会话清单，
 * 否则会出现「全局面板里有、工作区面板里没有」这种同一条事实两种呈现的分叉。
 *
 * **这个「同一口径」只约束本函数**，不约束所有读清单的地方：保存路由为求「上游禁用」
 * 名字集会**故意**读全量（`showOfficialSkills: true`，见 `upstreamDisabledSkillNames`），
 * 因为剔除判据依赖的是磁盘真相，与用户「是否展示官方 skill」的偏好无关。
 *
 * 返回值多带一个 `fromGlobal`（全局清单里出现过的名字）：行组装要靠它区分
 * 「上游真相可直接采信」与「可能被本插件遮蔽」，见 `upstreamModelInvocableOf`。
 * 它是并集过程的副产物，不必再读一遍清单。
 */
async function readWorkspaceSkills(
  deps: RouteDeps,
  view: SessionView,
  cwd: string,
  showOfficialSkills: boolean,
): Promise<SkillInventory & { fromGlobal: ReadonlySet<string> }> {
  const global = await readGlobalSkills(deps.skills, { showOfficialSkills })
  const fromGlobal = new Set(global.rows.map((row) => row.name))
  if (view.agent === null) return { ...global, fromGlobal }
  const scoped = await readAgentSkills(deps.skills, view.agent, cwd, { showOfficialSkills })
  const extra = scoped.rows.filter((row) => !fromGlobal.has(row.name))
  return { rows: [...global.rows, ...extra], complete: global.complete && scoped.complete, fromGlobal }
}

/**
 * **工作区视图的唯一组装口径**（读取路由与保存路由共用，调用方不许各自再拼一遍）。
 *
 * 抽出来的理由不只是「少写几行」：这段逻辑原先在两条路由里**逐段复制了两份**，
 * 而它的正确性依赖「两条路由的组装口径完全一致」。两份副本已经造成过一次用户可见的
 * 缺陷，所以这里收敛成一处：只要这个函数是对的，两条路由就都是对的。
 *
 * 顺序要求（**步骤顺序是逻辑，不是风格**）：
 * 1. 先读工作区策略与作用域清单——后者的作用域**必须传会话解析出的 agent 本体**，
 *    替换对象会让 `dsh-scope` 按身份查不到层、静默退化成全局层。
 * 2. 再读全局策略与全局清单。它们不再用来「摘除」任何行，只提供两件事：
 *    ①三态里「跟随全局」的取值来源（`global` 字段）②清单并集的基底。
 * 3. 组装 skill 清单与 MCP 清单——除全局展示开关（`showOfficialSkills`）关掉的
 *    官方 skill 外，**两者都不排除任何项**。
 *
 * 调用方（保存路由）必须在调用本函数**之前**完成写盘与 `reapplyAfterSave`：
 * 本函数只读，不负责落地。
 */
async function buildWorkspaceView(deps: RouteDeps, view: SessionView): Promise<WorkspaceValue> {
  const cwd = view.cwd
  const loaded = await deps.store.loadWorkspace(cwd)
  // 读取期的 warning（旧格式并存、字段被回退）不当错误：记一条日志，面板照常打开。
  if (loaded.warning !== undefined) deps.logger.warn(`dsh-skill-scope: ${loaded.warning}（${loaded.path}）`)
  const global = await deps.store.loadGlobal()
  /*
   * 读取也重试：保存侧已经「重试再降级」，读取侧若一次残缺就渲染，就会出现
   * 「面板上这一行凭空消失、而保存仍在按它剔键」的不对称。两次都读不清时照样渲染
   * —— 残缺清单也比空白页有用，代价写进日志（`complete` 不进回包，UI 无法区分）。
   */
  const readInventory = (): Promise<SkillInventory & { fromGlobal: ReadonlySet<string> }> =>
    readWorkspaceSkills(deps, view, cwd, global.policy.showOfficialSkills)
  const skills =
    (await readCompleteInventory(deps, readInventory, '本次面板按残缺清单渲染，可能缺少条目')) ??
    (await readInventory())
  /*
   * 遮蔽集只在**有活 Agent** 时存在：没有 Agent 就没有 shadow，此时清单里任何一行的
   * `modelInvocable: false` 都是上游事实。用生效策略算一遍不花钱（纯内存），
   * 但前提是「这份策略真的已经落到某个 Agent 上」——`view.agent === null` 时不成立。
   */
  const masked = maskedSetOf(skills.rows, view, { global: global.policy, workspace: loaded.policy })
  return {
    global: global.policy,
    workspace: loaded.policy,
    revision: loaded.revision,
    cwd,
    policyPath: loaded.path,
    exists: loaded.exists,
    live: view.live,
    inventory: {
      skills: withGroups(skills.rows, (row) => upstreamModelInvocableOf(row, skills.fromGlobal, masked)),
      mcps: await readMcpRows(deps),
    },
  }
}

/**
 * 「上游自己禁用了模型调用」的 skill 名字集合（两条保存路由共用）。
 *
 * **为什么保存要读清单**：这类 skill 的开关写不写都改变不了模型能否调用它
 * （`modelInvocable: false` 是上游 frontmatter 的硬上限，本插件只做减法），
 * 所以面板不再提供开关，保存时也不该**新增**键——新键只会成为一条死偏好。
 * **已经在磁盘上的键原样保留**：读取侧已经忽略它们（行只读，值无意义），
 * 删掉等于替用户做决定，也让「上游哪天放开后旧偏好复活一次」这条约定失效。
 * 因此剔除的判据是「上游禁用 **且** 上一版策略里没有这个名字」。
 *
 * 清单口径必须是**全量**（`showOfficialSkills: true`），与执行层的遮蔽集同源：
 * 官方 skill 若被上游禁用，同样要踢掉它的键，哪怕面板当前不列它。
 *
 * **读不清就不剔**：清单读取抛错、或快照 `complete !== true` 时返回 `null`，调用方据此
 * 不剔任何键并记一条 warning。两个理由各管一头——保存是用户唯一的写入口，不能因为
 * 一次枚举抖动而整体失败；而「按空集处理」会把该剔的键静默留下，等于替上游断言
 * 「这些名字都允许」（`docs/design.md:261`：不完整观察按「未知」，不按「空清单」）。
 *
 * 本函数是**全局侧**（黑名单是数组）；工作区侧同口径但键是表，见 `upstreamDisabledSkillNames`。
 */
/** 清单读取的尝试次数。理由见 `readCompleteInventory`。 */
const INVENTORY_ATTEMPTS = 2

/**
 * 读一份**完整**清单：失败或残缺时再试一次，两次都不行才放弃（返回 `null`）。
 *
 * 为什么不直接降级：降级会把新键原样落盘，而下一次成功保存会因为「键已存在」把它
 * 当成**历史键**永久保留 —— 一次 provider 抖动就换一条永不消失的死偏好，上游哪天
 * 放开还会静默复活。重试把代价压到「连续两次都读不清」，成本只是一次额外的读取。
 */
async function readCompleteInventory<T extends SkillInventory>(
  deps: RouteDeps,
  read: () => Promise<T>,
  consequence = '本次保存不剔除上游禁用项（按未知处理）',
): Promise<T | null> {
  // 记录**最后一次**失败的原因：两次可能是不同种类（先抛错、再不完整），
  // 把第一次的异常当成结论写进日志会误导排查。
  let last = '清单读取不可用'
  for (let attempt = 1; attempt <= INVENTORY_ATTEMPTS; attempt += 1) {
    try {
      const inventory = await read()
      if (inventory.complete) return inventory
      last = '清单快照不完整'
    } catch (error) {
      last = `读取清单失败：${String(error)}`
    }
  }
  deps.logger.warn(
    `dsh-skill-scope: ${last}（连续 ${String(INVENTORY_ATTEMPTS)} 次），${consequence}`,
  )
  return null
}

async function upstreamDisabledNames(deps: RouteDeps): Promise<ReadonlySet<string> | null> {
  const upstream = await readCompleteInventory(deps, () =>
    readGlobalSkills(deps.skills, { showOfficialSkills: true }),
  )
  if (upstream === null) return null
  return new Set(upstream.rows.filter((row) => !row.modelInvocable).map((row) => row.name))
}

async function upstreamDisabledSkillNames(
  deps: RouteDeps,
  view: SessionView,
  cwd: string,
  previous: EffectivePolicy,
): Promise<ReadonlySet<string> | null> {
  // 清单读取是保存时**顺带**做的卫生工作，不能让它成为保存的必经之路：
  // `skills.snapshot` 抖一下就让用户存不下任何开关，是把附属品变成了前置条件。
  const skills = await readCompleteInventory(deps, () => readWorkspaceSkills(deps, view, cwd, true))
  if (skills === null) return null
  const masked = maskedSetOf(skills.rows, view, previous)
  return new Set(
    skills.rows
      .filter((row) => !upstreamModelInvocableOf(row, skills.fromGlobal, masked))
      .map((row) => row.name),
  )
}

/**
 * 工作区策略：剔除**新写入**的上游禁用名字（键不存在 = 跟随全局，剔除即恢复默认）。
 *
 * `previous` 是**写盘前**从磁盘读到的策略：已经在里面的键保留原值，不删。
 */
function withoutUpstreamDisabledSkills(
  policy: WorkspacePolicy,
  disabled: ReadonlySet<string>,
  previous: WorkspacePolicy,
): WorkspacePolicy {
  if (disabled.size === 0) return policy
  const skills = Object.fromEntries(
    Object.entries(policy.skills).filter(
      ([name]) => !disabled.has(name) || Object.hasOwn(previous.skills, name),
    ),
  )
  if (Object.keys(skills).length === Object.keys(policy.skills).length) return policy
  return { ...policy, skills }
}

/** 全局策略：同样的「不新增、不删旧」口径，只是形状是黑名单数组。 */
function withoutUpstreamDisabledNames(
  policy: LayerPolicy,
  disabled: ReadonlySet<string>,
  previous: LayerPolicy,
): LayerPolicy {
  if (disabled.size === 0) return policy
  const skills = policy.skills.filter((name) => !disabled.has(name) || previous.skills.includes(name))
  if (skills.length === policy.skills.length) return policy
  return { ...policy, skills }
}

/**
 * `POST /api/skill-scope/workspace/save`：写入某会话的工作区策略。
 * 与全局保存同形，只是换到 `saveWorkspace(cwd, …)`，并且必须先从会话解析出 cwd。
 *
 * 入参是 `payload.workspace`（`{ skills: {名字: 布尔}, mcps: {...} }`），
 * 不是全局那套 `{ mode, skills[], mcps[] }`——两层形状已分家，混用会在校验处被拒。
 *
 * 顶层还可以带 `showOfficialSkills`（布尔，可选）：工作区面板也展示这个**全局**开关，
 * 而它存在全局策略文件里。这里只改那一个键（`store.setGlobalShowOfficialSkills`
 * 在锁内读—改—写，名单按磁盘现值保留），不要求调用方持有全局 revision——工作区面板
 * 本来就没有它。写入顺序是「先全局开关、后工作区策略」：开关写失败就整体失败，
 * 不会留下「工作区已改、开关没改」的半截状态；反之工作区写失败（如 stale-revision）时
 * 开关已经落盘——面板会整体回滚并提示刷新重试，以磁盘为准。
 *
 * **组装与读取路由共用 `buildWorkspaceView`**，本函数只保留属于「保存」的几步：
 * 校验入参 → 读两层磁盘前值并算出「上游禁用」名字集（读不清则跳过剔除）→ 剔除新键 →
 * 写全局展示开关（如有）→ 写工作区策略 → 重新落地 → 回读。
 */
export async function handleWorkspaceSave(body: unknown, deps: RouteDeps): Promise<Envelope<WorkspaceValue>> {
  try {
    const payload = asRecord(body)
    const resolved = await resolveWorkspaceSession(deps, payload)
    if (!resolved.ok) return { ok: false, error: resolved.error }
    const validated = validateWorkspaceInput(payload?.['workspace'])
    if (!validated.ok) {
      return { ok: false, error: { code: 'bad-request', message: validated.message } }
    }
    // 同上：上游禁用的名字不落新键（历史键保留在磁盘上，读取侧已忽略）。
    const previousGlobal = await deps.store.loadGlobal()
    const previousWorkspace = await deps.store.loadWorkspace(resolved.view.cwd)
    const disabled = await upstreamDisabledSkillNames(deps, resolved.view, resolved.view.cwd, {
      global: previousGlobal.policy,
      workspace: previousWorkspace.policy,
    })
    const workspacePolicy =
      disabled === null
        ? validated.policy
        : withoutUpstreamDisabledSkills(validated.policy, disabled, previousWorkspace.policy)
    const display = payload?.['showOfficialSkills']
    if (display !== undefined && typeof display !== 'boolean') {
      return { ok: false, error: { code: 'bad-request', message: 'showOfficialSkills 必须是 true 或 false' } }
    }
    if (display !== undefined) {
      // 复用上面那次 `loadGlobal`：本函数此前没有再写过全局文件，两次读必然是同一份。
      // 值没变就不写：避免只改一项名单时也去动全局文件（会白白改掉它的 revision）。
      if (previousGlobal.policy.showOfficialSkills !== display) {
        const written = await deps.store.setGlobalShowOfficialSkills(display)
        if (!written.ok) return saveFailure(written)
      }
    }
    const saved = await deps.store.saveWorkspace(resolved.view.cwd, workspacePolicy, readRevision(payload))
    if (!saved.ok) return saveFailure(saved)
    // 保存成功后立刻对该会话的存活 Agent 重新落地：策略文件不触发 `skills/change` /
    // `tools/change`，这条显式调用是「同一会话内改策略立即生效」的唯一来源。
    // 放在回读之前无副作用（回读读磁盘），但让「写入 → 落地 → 回读」同处一条 try。
    await deps.reapplyAfterSave()
    return { ok: true, value: await buildWorkspaceView(deps, resolved.view) }
  } catch (error) {
    return internal(error)
  }
}
