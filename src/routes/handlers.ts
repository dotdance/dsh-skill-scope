import type { LayerPolicy } from '../policy/schema.ts'
import { validatePolicyInput } from '../policy/schema.ts'
import type { WorkspacePolicy } from '../policy/workspace-schema.ts'
import { EMPTY_WORKSPACE_POLICY } from '../policy/workspace-schema.ts'
import { validateWorkspaceInput } from '../policy/workspace-schema.ts'
import type { PolicyStore, SaveOutcome } from '../policy/store.ts'
import type { AgentStates } from '../agent/state.ts'
import { nonBlankString } from '../agent/lookup.ts'
import type { ConfiguredServer, McpRow, McpToolFace } from '../inventory/mcp.ts'
import {
  groupKeyOf,
  groupLabelOf,
  readGlobalSkills,
  sameSkillPlace,
  sourceLabelOf,
  type SkillInventory,
  type SkillRow,
  type SkillsServiceLike,
} from '../inventory/skills.ts'
import {
  globalBlacklist,
  upstreamModelInvocableOf,
  withoutNewUpstreamDisabled,
  workspaceToggles,
} from '../policy/upstream.ts'
import {
  maskedSetOf,
  readCompleteInventory,
  readMcpRows,
  readWorkspaceSkills,
  upstreamDisabledNames,
  upstreamDisabledSkillNames,
} from './inventory.ts'
import { resolveSession, type PluginContextLike, type SessionView } from './session.ts'
import { asRecord, readString } from '../shared/unknown.ts'

/** 面向前端的错误码。没有 `method-not-allowed`：只声明 POST，非 POST 由宿主返回 404。 */
export type ErrorCode = 'bad-request' | 'stale-revision' | 'unknown-session' | 'internal'

/** 统一信封：成功给 `value`，失败给 `{ code, message }`；HTTP 状态恒为 200（见 `register.ts`）。 */
export type Envelope<T> = { ok: true; value: T } | { ok: false; error: { code: ErrorCode; message: string } }

/** 路由依赖（结构性注入，便于纯内存测试）；`ctx` 只需会话解析所需的最小面。 */
export interface RouteDeps {
  store: PolicyStore
  states: AgentStates
  skills: SkillsServiceLike
  tools: McpToolFace
  configuredServers: () => Promise<readonly ConfiguredServer[]>
  logger: { warn(message: string): void }
  /** 会话解析所需的 ctx（sessionQuery / agents / agentPresets）。 */
  ctx: PluginContextLike
  /** 保存后立刻重新落地：策略写盘不发 `skills/change` / `tools/change`，缺这条调用时同会话内
   * 改策略要等新会话才生效。实现方已内置 try/catch + warn，调用方不必再包一层（会掩盖失败原因）。 */
  reapplyAfterSave: () => Promise<void>
}

/**
 * 一个 skill 行 + 服务端算好的来源分组。分组要靠 `path` 上卷到注册根、从
 * `node_modules/<包名>` 提取插件名，这套归一化只该有一份实现；前端只消费
 * `group`（排序/折叠用的稳定 key）与 `groupLabel`（显示名）。
 */
export type GroupedSkillRow = SkillRow & {
  /** 分组稳定 key：注册根绝对路径；provider 行是 `provider:<名字>`；无路径内置行为 `UNGROUPED_KEY`。 */
  group: string
  /** 分组显示名（插件名、provider 名或文件夹 basename）；无路径组为 `''`，由前端换成文案。 */
  groupLabel: string
  /** 真实来源标签：provider 名或注册根绝对路径；`null` 表示 runtime 注入，由前端换成文案。 */
  sourceLabel: string | null
  /** 上游真相：该 skill 自己在磁盘/注册时是否声明了「模型不可调用」。`modelInvocable` 是当前
   * 生效值——本插件是遮蔽器，被遮蔽的行读回来也是 `false`，那是本插件的痕迹；只有上游自己也
   * 禁用的行才显示成「开关不可用」，判定见 `upstreamModelInvocableOf`。 */
  upstreamModelInvocable: boolean
}

/**
 * 把清单里每一行挂上它的分组信息与真实来源标签。
 *
 * `upstreamOf` 必须由调用方给出，没有默认值：两种清单的上游真相判定不同——全局清单的行
 * 从不经过本插件的 shadow，`modelInvocable` 就是真相；工作区清单里只存在于 agent 层的行
 * 可能正被遮蔽，要扣掉遮蔽集。给一个「看起来通用」的默认值，等于让下一个调用方静默拿到
 * 错的那一种。
 */
function withGroups(
  rows: readonly SkillRow[],
  upstreamOf: (row: SkillRow) => boolean,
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

export type GlobalValue = {
  policy: LayerPolicy
  revision: string | null
  inventory: { skills: GroupedSkillRow[]; mcps: McpRow[] }
}

/**
 * 工作区面板返回体。带两份策略：`global`（全局黑名单，只读用途）与 `workspace`
 * （本工程的决定，键不存在 = 跟随全局）。最终状态由客户端按
 * `workspace[name] ?? !global.includes(name)` 算出，与服务端 `openResolver` 同一公式
 * （`src/policy/evaluate.ts`）。全局关掉的项必须留在清单里，否则用户没有入口把它打开。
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
 * 读 `revision`：三态，不能压成 `string | null`。缺键 = 没指定；显式 `null` = 期望文件
 * 尚不存在；字符串 = 期望该 revision；其它类型按 `undefined` 交给 store 的守卫。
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
 * 读会话语境的工作区入参：解析 `sessionId` → 解析会话。读取与保存路由共用，
 * 拒绝语义因此不会分叉。返回信封而不抛错，调用方直接把 `error` 回给前端。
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
 * 读全局策略 + 全局清单，拼出 `GlobalValue`。每次调用都重读 `store.loadGlobal()`：
 * 策略是外部可改的状态，跨请求缓存会让别处改过的文件在面板上不可见。
 * 官方 Skill 是否出现只跟 `showOfficialSkills` 走；`modelInvocable === false` 的行一律保留
 * ——全局层是决定开关的地方，隐藏它们用户就找不到入口重新打开。
 */
async function readGlobalValue(deps: RouteDeps): Promise<GlobalValue> {
  const loaded = await deps.store.loadGlobal()
  // 读取期 warning 由 `loadGlobal` 自己记（`reportGlobalWarning`，按 revision + warning
  // 去重）；三个消费方（本函数、`buildWorkspaceView`、`hooks.evaluate`）一次覆盖。
  const skills = await readGlobalSkills(deps.skills, {
    showOfficialSkills: loaded.policy.showOfficialSkills,
  })
  const mcps = await readMcpRows(deps, null, { global: loaded.policy, workspace: null })
  return {
    policy: loaded.policy,
    revision: loaded.revision,
    // 全局清单的行从不经过本插件的 shadow（shadow 只挂在 Agent 作用域），所以 `modelInvocable`
    // 就是上游真相，不需要再扣遮蔽集。
    inventory: { skills: withGroups(skills.rows, (row) => row.modelInvocable), mcps },
  }
}

/**
 * `POST /api/skill-scope/global`：全局策略 + 全局清单。
 */
export async function handleGlobal(_body: unknown, deps: RouteDeps): Promise<Envelope<GlobalValue>> {
  try {
    return { ok: true, value: await readGlobalValue(deps) }
  } catch (error) {
    return internal(error)
  }
}

/**
 * `POST /api/skill-scope/global/save`：写入全局策略。入参走 `validatePolicyInput`（严格），
 * 失败即 `bad-request`，`message` 必须指出具体字段或名字（用户只能看到这一句）。
 */
export async function handleGlobalSave(body: unknown, deps: RouteDeps): Promise<Envelope<GlobalValue>> {
  try {
    const payload = asRecord(body)
    const validated = validatePolicyInput(payload)
    if (!validated.ok) {
      return { ok: false, error: { code: 'bad-request', message: validated.message } }
    }
    // 上游自己禁用的 skill 不新增黑名单条目（写了只是死条目，读取侧仍容忍历史条目）；
    // 清单读不清时 `disabled` 为 `null`，一律不剔键。
    const disabled = await upstreamDisabledNames(deps)
    const previous = await deps.store.loadGlobal()
    const policy =
      disabled === null
        ? validated.policy
        : withoutNewUpstreamDisabled(validated.policy, disabled, previous.policy, globalBlacklist)
    const saved = await deps.store.saveGlobal(policy, readRevision(payload))
    if (!saved.ok) return saveFailure(saved)
    // 回读磁盘视图而不是回显入参：revision 与规范化后的名单都是磁盘事实，可当下一轮
    // 保存的期望值。`reapplyAfterSave` 放在回读之前，让「写入 → 落地 → 回读」同处一条 try。
    await deps.reapplyAfterSave()
    return { ok: true, value: await readGlobalValue(deps) }
  } catch (error) {
    return internal(error)
  }
}

/**
 * `POST /api/skill-scope/workspace`：某会话的工作区策略 + 该会话的清单。
 * 清单是全量并集，不按全局状态摘除任何行（三态下全局从「硬上限」退化为「默认值」），
 * `modelInvocable === false` 的行照列——授权与「AI 能否调用」是两件事。
 * 组装全部委托 `buildWorkspaceView`，保存路由共用同一函数。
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
 * 工作区视图的唯一组装口径（读取与保存路由共用）。顺序是逻辑不是风格：先读工作区
 * 策略与作用域清单（scope 必须传会话解析出的 Agent 本体，替换对象会让 `dsh-scope`
 * 按身份查不到层、静默退化成全局层），再读全局策略作三态默认值与并集基底，最后组装
 * 清单——除 `showOfficialSkills` 关掉的官方 skill 外不排除任何项。
 * 本函数只读；调用方（保存路由）必须先完成写盘与 `reapplyAfterSave`。
 */
async function buildWorkspaceView(deps: RouteDeps, view: SessionView): Promise<WorkspaceValue> {
  // 空 cwd 必须当「没有工作区」，不能当路径下传：`workspacePolicyPath('')` 得到相对路径，
  // 会读写进程当前目录的 `.dsh-scope.json`。与执行层 `cwdOf` 同一判据。
  const cwd = nonBlankString(view.cwd)
  const loaded =
    cwd === null
      ? { policy: EMPTY_WORKSPACE_POLICY, revision: null, exists: false, path: '' }
      : await deps.store.loadWorkspace(cwd)
  // 读取期的 warning（旧格式并存、字段被回退）不当错误：记一条日志，面板照常打开。
  if (loaded.warning !== undefined) deps.logger.warn(`dsh-skill-scope: ${loaded.warning}（${loaded.path}）`)
  const global = await deps.store.loadGlobal()
  // 读取也重试：一次残缺就渲染会出现「面板凭空少行、保存仍按它剔键」的不对称；
  // 两次都读不清时照样按残缺清单渲染（比空白页有用），代价写进日志。
  const readInventory = (): Promise<SkillInventory & { fromGlobal: ReadonlySet<string> }> =>
    readWorkspaceSkills(deps, view, global.policy.showOfficialSkills)
  const skills =
    (await readCompleteInventory(deps, readInventory, '本次面板按残缺清单渲染，可能缺少条目')) ??
    (await readInventory())
  const masked = maskedSetOf(skills.rows, view, { global: global.policy, workspace: loaded.policy })
  return {
    global: global.policy,
    workspace: loaded.policy,
    revision: loaded.revision,
    // 空串 = 这个会话没有工作区（读数一律走空策略，不碰磁盘）；面板据此显示空项目名。
    cwd: cwd ?? '',
    policyPath: loaded.path,
    exists: loaded.exists,
    live: view.live,
    inventory: {
      skills: withGroups(skills.rows, (row) => upstreamModelInvocableOf(row, skills.fromGlobal, masked)),
      mcps: await readMcpRows(deps, view.agent, { global: global.policy, workspace: loaded.policy }),
    },
  }
}

/**
 * `POST /api/skill-scope/workspace/save`：写入某会话的工作区策略。
 * 入参是 `payload.workspace`（`{ 名字: 布尔 }` 表），不是全局那套 `{ mode, skills[], mcps[] }`。
 * 顶层可带 `showOfficialSkills`：它存在全局策略文件里，这里只改那一个键
 * （`setGlobalShowOfficialSkills` 在锁内读—改—写），不要求调用方持有全局 revision。
 * 写入顺序是先全局开关、后工作区策略：开关失败则整体失败；工作区失败（如 stale-revision）
 * 时开关已落盘，面板整体回滚并以磁盘为准。回读与组装共用 `buildWorkspaceView`。
 */
export async function handleWorkspaceSave(body: unknown, deps: RouteDeps): Promise<Envelope<WorkspaceValue>> {
  try {
    const payload = asRecord(body)
    const resolved = await resolveWorkspaceSession(deps, payload)
    if (!resolved.ok) return { ok: false, error: resolved.error }
    const cwd = nonBlankString(resolved.view.cwd)
    if (cwd === null) {
      // 没有工作目录就没有可写的策略文件：空串会被当成相对路径写进进程当前目录。
      return { ok: false, error: { code: 'bad-request', message: '该会话没有工作目录，无法保存工作区策略' } }
    }
    // revision 只标识内容，两个空工程的 revision 都是 null。旧 API 调用方可省略目录。
    const expectedCwd = payload?.['expectedCwd']
    const stale = { ok: false, error: { code: 'stale-revision', message: '会话工作区已变更，请重新加载面板' } } as const
    if (expectedCwd !== undefined && expectedCwd !== cwd) return stale
    const validated = validateWorkspaceInput(payload?.['workspace'])
    if (!validated.ok) {
      return { ok: false, error: { code: 'bad-request', message: validated.message } }
    }
    // 同上：上游禁用的名字不落新键（历史键保留在磁盘上，读取侧已忽略）。
    const previousGlobal = await deps.store.loadGlobal()
    const previousWorkspace = await deps.store.loadWorkspace(cwd)
    const disabled = await upstreamDisabledSkillNames(deps, resolved.view, {
      global: previousGlobal.policy,
      workspace: previousWorkspace.policy,
    })
    const workspacePolicy =
      disabled === null
        ? validated.policy
        : withoutNewUpstreamDisabled(validated.policy, disabled, previousWorkspace.policy, workspaceToggles)
    const display = payload?.['showOfficialSkills']
    if (display !== undefined && typeof display !== 'boolean') {
      return { ok: false, error: { code: 'bad-request', message: 'showOfficialSkills 必须是 true 或 false' } }
    }
    // 清单读取可能跨过切目录或 Agent 交接。首次写盘前再次确认，之后两次写入都绑定原目录。
    const current = await resolveSession(deps.ctx, resolved.sessionId)
    if (!current || current.cwd !== cwd || current.agent !== resolved.view.agent
      || !sameSkillPlace(current.lookup ?? {}, resolved.view.lookup ?? {})) return stale
    if (display !== undefined) {
      // 复用上面那次 `loadGlobal`（此前没有再写过全局文件）；值没变就不写，避免白改 revision。
      if (previousGlobal.policy.showOfficialSkills !== display) {
        const written = await deps.store.setGlobalShowOfficialSkills(display)
        if (!written.ok) return saveFailure(written)
      }
    }
    const saved = await deps.store.saveWorkspace(cwd, workspacePolicy, readRevision(payload))
    if (!saved.ok) return saveFailure(saved)
    // 策略文件不触发 `skills/change` / `tools/change`，这条显式调用是「同会话内立即生效」
    // 的唯一来源；放在回读之前无副作用（回读读磁盘），但让「写入 → 落地 → 回读」同处一条 try。
    await deps.reapplyAfterSave()
    return { ok: true, value: await buildWorkspaceView(deps, resolved.view) }
  } catch (error) {
    return internal(error)
  }
}
