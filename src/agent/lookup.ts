import { getTraceable, type Context } from '@deepseek-ai/cordis'
import type { McpToolFace } from '../inventory/mcp.ts'
import type { SkillLookup, SkillsServiceLike } from '../inventory/skills.ts'
import { asRecord, readFunction, readString } from '../shared/unknown.ts'
import type { ShadowSkillsFace } from './skills.ts'
import type { AgentLike } from './state.ts'

/** 宿主里按 Agent 解析的服务名。 */
export type AgentServiceName =
  | 'agentPresets'
  | 'execHostPolicy'
  | 'skills'
  | 'systemPrompt'
  | 'tools'
  | 'workingDirectory'

/** 最小服务读取面：插件上下文与测试替身都满足它。 */
export interface ServiceGetter {
  get(name: string): unknown
}

/** 解析一个服务所需的最小 Agent 面：自己的 ctx 与宿主本体（`raw`）。 */
export interface AgentRef {
  ctx: { get(name: string): unknown }
  raw?: unknown
}

/** 工作目录在宿主上的位置：`cwd` 是生效目录（远程 host 时是 host 的 cwd），`host` 是远程 host id。 */
export interface LookupPlace {
  readonly cwd: string | null
  readonly host: string | null
}

/**
 * 把形状不符的未知值收成 `AgentRef`；`ctx.get` 不可调用时返回 `null`。
 *
 * 没有 `raw` 的入参本体就是 scope：`dsh-scope` 的层查找按对象身份索引，另造一个 `{ ctx }`
 * 会让 `scopeOf` 拿到复印件，`agentPresets.serviceFor` 与 skill 查找都找不到 Agent 层。
 */
export function readAgentRef(value: unknown): AgentRef | null {
  const record = asRecord(value)
  if (record === null) return null
  const ctx = record['ctx']
  if (!isAgentCtx(ctx)) return null
  return { ctx, raw: record['raw'] ?? record }
}

function isAgentCtx(value: unknown): value is AgentRef['ctx'] {
  return readFunction(value, 'get') !== null
}

/** 层查找要传的 scope：有宿主本体传本体，测试替身退回包装对象本身。 */
export function scopeOf(agent: AgentRef): unknown {
  return agent.raw ?? agent
}

function isSkillsService(value: unknown): value is SkillsServiceLike {
  return readFunction(value, 'snapshot') !== null
}

function isToolsService(value: unknown): value is McpToolFace {
  return (
    readFunction(value, 'visible') !== null
    || readFunction(value, 'names') !== null
    || readFunction(value, 'getAll') !== null
  )
}

function isShadowSkills(value: unknown): value is ShadowSkillsFace {
  return readFunction(value, 'snapshot') !== null && readFunction(value, 'get') !== null
}

/**
 * 按 Agent 解析服务：preset 隔离服务 → Agent 自己的 ctx → 插件根 ctx。
 *
 * preset 可以把 `skills`、`tools` 这样的服务 isolate 进自己的 realm，此时根 `ctx.get`
 * 读不到它；`agentPresets.serviceFor(agent, name)` 按 mount fiber 找到隔离实现。
 * `serviceFor` 返回裸实现，写操作里的 `scopeOf(this.ctx)` 会落到 preset 而不是 agent 层，
 * 所以用 `getTraceable` 把访问者绑回 agent.ctx。`getTraceable` 自己会跳过没有 tracker 的
 * 普通对象，不做 `instanceof` 判断（宿主与插件的 cordis 是两份副本，类身份并不同一）。
 * 没有 `raw` 的测试替身只走自己的 ctx 与根。
 */
export function agentService(
  get: ServiceGetter, agent: AgentRef, name: AgentServiceName,
  accepts: (value: unknown) => boolean = () => true,
): unknown {
  const presets = get.get('agentPresets')
  const serviceFor = readFunction(presets, 'serviceFor')
  if (serviceFor !== null) {
    const found = serviceFor.call(presets, scopeOf(agent), name)
    if (found !== undefined && found !== null && accepts(found)) {
      // `getTraceable` 只需要一个能当 `get` 接收者的访问者 ctx；`AgentRef['ctx']` 故意不引 cordis 的 `Context` 类型。
      return getTraceable(agent.ctx as Context, found)
    }
  }
  const ownGet = readFunction(agent.ctx, 'get')
  const own = ownGet === null ? undefined : ownGet.call(agent.ctx, name)
  if (own !== undefined && accepts(own)) return own
  // 根服务也可能带着根上下文的代理，写入前必须重新绑定消费方。
  return getTraceable(agent.ctx as Context, get.get(name))
}

/**
 * 按 Agent 解析服务并校验形状：Agent 侧不合形状时退回兜底实现；兜底也不合形状返回 `null`
 * （`shadowSkillsOf` 的兜底还要额外有 `get()`，此时调用方跳过 shadow；`skillsOf`/`toolsOf` 的
 * 兜底是调用方给的静态降级实现，类型上已合形状）。
 */
function resolveService<T>(
  get: ServiceGetter,
  fallback: unknown,
  agent: AgentLike | null,
  name: AgentServiceName,
  accepts: (value: unknown) => value is T,
): T | null {
  const found = agent === null ? undefined : agentService(get, agent, name, accepts)
  if (accepts(found)) return found
  if (!accepts(fallback)) return null
  // 即使 preset 服务形状不兼容，兜底服务也必须把写入绑定到当前 Agent。
  return agent === null ? fallback : getTraceable(agent.ctx as Context, fallback)
}

/**
 * 该 Agent 的 skill 服务：preset 隔离实现优先，取不到退回调用方给的兜底实现。
 * 执行层与路由层共用这一个解析口径。
 */
export function skillsOf(get: ServiceGetter, fallback: SkillsServiceLike, agent: AgentLike | null): SkillsServiceLike {
  return resolveService(get, fallback, agent, 'skills', isSkillsService) ?? fallback
}

/** 该 Agent 的 tools 服务：preset 隔离实现优先，取不到退回调用方给的兜底实现。 */
export function toolsOf(get: ServiceGetter, fallback: McpToolFace, agent: AgentLike | null): McpToolFace {
  return resolveService(get, fallback, agent, 'tools', isToolsService) ?? fallback
}

/**
 * 遮蔽用的 skill 面：必须同时有 `snapshot` 与 `get`。按 Agent 解析，取不到退回兜底实现；
 * 两者都不满足时返回 `null`，调用方跳过 shadow 而不是把缺方法的服务当完整面用。
 */
export function shadowSkillsOf(
  get: ServiceGetter,
  fallback: SkillsServiceLike,
  agent: AgentLike | null,
): ShadowSkillsFace | null {
  return resolveService(get, fallback, agent, 'skills', isShadowSkills)
}

function invokeServiceMethod(target: unknown, method: string, ...args: unknown[]): unknown {
  const fn = readFunction(target, method)
  return fn === null ? undefined : fn.call(target, ...args)
}

/** 非空白字符串：原值或 `null`（判空口径在路由保存与执行层之间唯一）。 */
export function nonBlankString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/**
 * 宿主服务要的是真实 Session（`stateOf` 走 `session.readonlyView()`）。执行层的
 * `AgentLike` 是只读包装，`raw` 才是宿主本体；没有 `raw` 的测试替身退回包装本身。
 */
function sessionOf(agent: AgentLike): unknown {
  const raw = asRecord(agent.raw)
  const session = raw === null ? null : raw['session']
  return session !== null && typeof session === 'object' ? session : agent.session
}

function projectedCwd(directory: unknown, agent: AgentLike): string | null {
  return nonBlankString(invokeServiceMethod(directory, 'get', sessionOf(agent))) ?? nonBlankString(agent.session.header?.cwd)
}

/**
 * 当前工作目录（同步、无 I/O）：优先 `workingDirectory.get(session)`，读不到服务或
 * 读不到值时退回会话头的 `cwd`。`workingDirectory.get` 含默认目录，所以服务在册时
 * 结果通常非空；空值只来自无服务且会话头也没有目录的替身。空串保留 `null`。
 */
export function cwdOf(get: ServiceGetter, agent: AgentLike): string | null {
  try {
    return projectedCwd(agentService(get, agent, 'workingDirectory'), agent)
  } catch {
    // 服务查询失败与服务缺失同样退回会话头；创建监听器仍须继续按全局策略落地。
  }
  return nonBlankString(agent.session.header?.cwd)
}

/** 宿主 `execHostPolicy.canSwitchHosts` 为 false 表示这个 host 就是唯一机器。 */
function isOnlyMachineHost(get: ServiceGetter, agent: AgentLike): boolean {
  const policy = agentService(get, agent, 'execHostPolicy')
  return invokeServiceMethod(policy, 'canSwitchHosts', sessionOf(agent)) === false
}

/** 解析一份 host 记录（`{ id, cwd }`）：id 与 cwd 都读到才算有效。 */
function hostPlaceOfRecord(value: unknown): { id: string; cwd: string } | null {
  const host = asRecord(value)
  const id = readString(host, 'id')
  const cwd = nonBlankString(host?.['cwd'])
  return id === null || cwd === null ? null : { id, cwd }
}

/** 宿主 `workingDirectory.host(session)` 描述的位置。 */
function hostPlaceOf(workingDirectory: unknown, session: unknown): { id: string; cwd: string } | null {
  return hostPlaceOfRecord(invokeServiceMethod(workingDirectory, 'host', session))
}

/** 一份查找参数的唯一构造函数：未命中的可选字段整体省略，不写空串。 */
function makeLookup(
  scope: unknown,
  cwd: string | null,
  signal: AbortSignal | undefined,
  host: { id: string; onlyMachine: boolean } | null = null,
): SkillLookup {
  return {
    scope,
    ...(cwd === null ? {} : { cwd }),
    ...(host === null ? {} : { host: host.id, hostIsOnlyMachine: host.onlyMachine }),
    ...(signal === undefined ? {} : { signal }),
  }
}

/**
 * 构造 skill 查找参数：口径与 `dsh-tool-skill` 的 `lookupFor` 一致。
 *
 * 有 `workingDirectory` 服务时走宿主的两条路径：有远程 host → `host(session)` 的
 * `cwd` 与 `id`（`hostIsOnlyMachine` 表示这个 host 就是唯一机器）；没有 host →
 * `ensure(agent, signal)`（目录缺失时由宿主恢复并提交）。服务缺失只发生在测试替身，
 * 退回会话头 `cwd`。返回值就是 `SkillLookup`，三处 skill 查找共用同一对象。
 *
 * `options.ensure === false` 是只读档：只读 `host`/`get` 投影，不调 `ensure`（`ensure` 会
 * 写 `workspace-root/change`），给面板等只读路径用。`ensure` 本身抛错时退回 `cwdOf`。
 */
export interface LookupOptions {
  /** 缺省 `true`；`false` 时只读投影，不触发 `workingDirectory.ensure`。 */
  ensure?: boolean
}

export async function lookupOf(
  get: ServiceGetter,
  agent: AgentLike,
  signal?: AbortSignal,
  options: LookupOptions = {},
): Promise<SkillLookup> {
  const scope = scopeOf(agent)
  let workingDirectory: unknown
  try {
    workingDirectory = agentService(get, agent, 'workingDirectory')
  } catch {
    return makeLookup(scope, cwdOf(get, agent), signal)
  }
  if (workingDirectory === undefined || workingDirectory === null) {
    return makeLookup(scope, cwdOf(get, agent), signal)
  }
  const host = hostPlaceOf(workingDirectory, sessionOf(agent))
  if (host !== null) {
    return makeLookup(scope, host.cwd, signal, { id: host.id, onlyMachine: isOnlyMachineHost(get, agent) })
  }
  if (options.ensure === false) {
    return makeLookup(scope, cwdOf(get, agent), signal)
  }
  let ensured: string | null = null
  try {
    ensured = nonBlankString(await invokeServiceMethod(workingDirectory, 'ensure', scopeOf(agent), signal))
  } catch {
    // 目录不可用或 signal 取消：退回只读投影，按已有位置继续（面板字节不因此变成 internal）。
  }
  return makeLookup(scope, ensured ?? cwdOf(get, agent), signal)
}

/** 一次 lookup 计划使用的位置。 */
export function placeOfLookup(lookup: SkillLookup): LookupPlace {
  return { cwd: lookup.cwd ?? null, host: lookup.host ?? null }
}

/**
 * 一条 `workspace-root/change` 事件描述的位置。
 *
 * 本机事件载荷是 `{ cwd }`；远程 host 载荷是 `{ cwd, host: { id, cwd } }`，其中顶层 `cwd`
 * 是会话记录目录、`host.cwd` 才是生效目录（`setHost` 只换 host 时顶层 `cwd` 不变）。
 * 读不到任何位置字段时返回 `null`。
 */
export function placeOfEvent(data: unknown): LookupPlace | null {
  const record = asRecord(data)
  if (record === null) return null
  const host = hostPlaceOfRecord(record['host'])
  if (host !== null) return { cwd: host.cwd, host: host.id }
  const cwd = readString(record, 'cwd')
  return cwd === null ? null : { cwd: nonBlankString(cwd), host: null }
}

/** 当前生效的位置（读投影、无 I/O）；没有 workingDirectory 服务时返回 `null`。 */
export function currentPlace(get: ServiceGetter, agent: AgentLike): LookupPlace | null {
  try {
    const directory = agentService(get, agent, 'workingDirectory')
    const host = hostPlaceOf(directory, sessionOf(agent))
    if (host !== null) return { cwd: host.cwd, host: host.id }
    if (readFunction(directory, 'get') === null) return null
    return { cwd: projectedCwd(directory, agent), host: null }
  } catch {
    // 投影暂时不可读，不能据此推断位置发生了变化。
    return null
  }
}

/** 两个位置是否相同；右值为 `null`（尚无上一轮）时恒为 false。 */
export function samePlace(left: LookupPlace, right: LookupPlace | null): boolean {
  return right !== null && left.cwd === right.cwd && left.host === right.host
}
