import type { SkillLookup } from '../inventory/skills.ts'
import { cwdOf, lookupOf, readAgentRef } from '../agent/lookup.ts'
import type { AgentLike } from '../agent/state.ts'
import { asRecord, readFunction, readString } from '../shared/unknown.ts'

/**
 * 路由层需要的最小 Context 面（结构性类型，不 import cordis 的 `Context`）：
 * 只声明本层用到的 `get` 与 `logger.warn`，替身对象无需伪造整个 Context。
 */
export interface PluginContextLike {
  get(name: string): unknown
  logger: { warn(message: string): void }
}

/** 一个会话在传输层的只读视图。`agent` 为 `null` 表示该会话当前没有 live Agent。 */
export interface SessionView {
  sessionId: string
  cwd: string
  agentPreset: string | null
  agent: AgentLike | null
  live: boolean
  lookup?: SkillLookup
}

/**
 * 释放会话观察体。lease 只有 `[Symbol.dispose]`、没有 `.dispose()`
 * （`@deepseek-ai/dsh-session-query/lib/index.js:467` / `:502`）。取该 symbol 前必须确认它
 * 存在：老运行时上是 `undefined`，`record[undefined]` 会退化成读字符串键 `"undefined"`。
 * 释放失败只 warn，不让它顶掉会话视图。
 */
function releaseObservation(ctx: PluginContextLike, observation: unknown, sessionId: string): void {
  try {
    const record = asRecord(observation)
    const symbol = Symbol.dispose
    if (record !== null && typeof symbol === 'symbol') {
      const dispose = (record as Record<symbol, unknown>)[symbol]
      if (typeof dispose === 'function') (dispose as () => void)()
    }
  } catch (error) {
    ctx.logger.warn(`dsh-skill-scope: 释放会话观察失败（sessionId=${sessionId}）：${String(error)}`)
  }
}

/**
 * 把一个 `sessionId` 解析成传输层视图。顺序固定：先 `observeSession(id, {projectionMode:'all'})`
 * 拿 workingDirectory 投影、会话头 cwd 与 preset（投影失败时回退 `none`，preset 为 null），
 * 再 `agents.get(id)` 取 live Agent；live 时 cwd 读该 Agent 的 `workingDirectory.get(session)`。
 * observation 必须在 `finally` 里释放：宿主为每次观察保留订阅，漏一次就是长期泄漏。
 * 两者都取不到返回 `null`（未知会话）；无 live Agent 时用 `agent: null` + `live: false` 表示非实时。
 */
export async function resolveSession(ctx: PluginContextLike, sessionId: string): Promise<SessionView | null> {
  let cwd: string | null = null
  let agentPreset: string | null = null
  let observed = false

  const sessionQuery = asRecord(ctx.get('sessionQuery'))
  const observe = readFunction(sessionQuery, 'observeSession')
  if (observe !== null) {
    let observation: unknown
    try {
      // 两条契约缺一都表现为 `unknown-session`：
      // ① 必须 `await`——`observeSession` 是 `async`（`dsh-session-query/lib/index.js:354`
      //    声明为 `async read(...)`）。不 await 时 Promise 会被 `asRecord` 当普通对象收下，
      //    `observed` 为 true 而 cwd 恒 null，且未知会话走 reject，非 await 的 catch 接不住。
      // ② 必须绑定 `this`——`read()` 内部读 `this.ctx` / `this.cache`（`index.js:356` 起），
      //    故用 `observe.call(sessionQuery, ...)` 而不是 `observe(...)`。
      try {
        observation = await observe.call(sessionQuery, sessionId, { projectionMode: 'all' })
      } catch (error) {
        // all 会因投影失败整体 reject，none 能独立取得 header lease；
        // 但会话不存在时不重试，避免把缺失误当成投影故障。
        if (readString(asRecord(error), 'code') === 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
        ctx.logger.warn(`dsh-skill-scope: 读取会话投影失败，回退无投影观察（sessionId=${sessionId}）：${String(error)}`)
        observation = await observe.call(sessionQuery, sessionId, { projectionMode: 'none' })
      }
    } catch (error) {
      // 未知会话在这里 reject，但不致命：agent 侧仍可能给出答案。
      ctx.logger.warn(`dsh-skill-scope: 观察会话失败（sessionId=${sessionId}）：${String(error)}`)
      observation = undefined
    }
    // `try` 必须包住读取本身：`projections` 可能是会抛错的 getter，那种失败同样欠一次释放。
    try {
      const record = asRecord(observation)
      if (record !== null) {
        // 置位必须早于任何字段读取：读 header 抛错时也已经欠一次释放。
        observed = true
        try {
          cwd = readString(asRecord(record['header']), 'cwd')
        } catch (error) {
          ctx.logger.warn(`dsh-skill-scope: 读取会话头失败（sessionId=${sessionId}）：${String(error)}`)
        }
        const values = asRecord(asRecord(record['projections'])?.['values'])
        // workingDirectory 投影由 `workspace-root/change` 维护，比会话头 cwd 新；缺失时退回旧字段。
        cwd = readString(values, 'workingDirectory') ?? cwd
        // 投影缺失时留 `null`，由 UI 显示默认预设。
        agentPreset = readString(values, 'agentPreset')
      }
    } catch (error) {
      // 投影读失败只降级 preset，不能让整个会话解析失败。
      ctx.logger.warn(`dsh-skill-scope: 读取会话投影失败（sessionId=${sessionId}）：${String(error)}`)
    } finally {
      if (observed) {
        // 漏释放会让每次冷读新增一个 pinned 条目（`entry.refs += 1` 只加不减）。
        releaseObservation(ctx, observation, sessionId)
      }
    }
  }

  const agent = asAgent(ctx.get('agents'), sessionId)

  // 两边都没下落：未知会话。
  if (!observed && agent === null) return null
  // live Agent 以 workingDirectory 服务为准（与执行层 `evaluate` 的 `cwdOf` 同源）；没有 live
  // Agent 时用观察到的投影值，最后才退回会话头。
  const policyCwd = (agent === null ? cwd : cwdOf(ctx, agent)) ?? ''
  // 读策略前固定清单位置，所有重试和保存回读都使用该位置。只读查询不能触发 ensure。
  const lookup = agent && await lookupOf(ctx, agent, undefined, { ensure: false })
  return {
    sessionId,
    cwd: policyCwd,
    ...(lookup ? { lookup } : {}),
    agentPreset,
    agent,
    live: agent !== null,
  }
}

/**
 * 调 `agents.get(sessionId)` 并做形状校验（宿主返回值不保证是 `AgentLike`）。
 * 必须传 `agents` 服务本体作 `this`：宿主实现是 `@deepseek-ai/dsh-agent/lib/index.js:594`
 * 的 `get(id) { return this.store.get(id)?.agent }`，丢 `this` 会抛 TypeError 并被下面的
 * catch 吞掉，结果每个会话都被判成无 live Agent，工作区视图静默退化成全局清单。
 */
function asAgent(agentsService: unknown, sessionId: string): AgentLike | null {
  const get = readFunction(agentsService, 'get')
  if (get === null) return null
  let raw: unknown
  try {
    raw = get.call(agentsService, sessionId)
  } catch {
    return null
  }
  const record = asRecord(raw)
  if (record === null) return null
  const session = asRecord(record['session'])
  if (session === null || typeof record['id'] !== 'string' || typeof session['id'] !== 'string') return null
  // `ctx.get` 校验与 lookup.ts 的 `readAgentRef` 共用：cordis 的 `ctx.get` 走 `this.registry`，
  // 丢 `this` 就取不到该 agent 的作用域层。
  // 必须原样返回 `agents.get()` 的对象本体，不可重造或包 Proxy：调用方把它当
  // `snapshot({ scope: agent })` 的 scope key，`dsh-scope` 的 `scopeChainOf(key)` 用它作
  // `scopeParents`（以对象身份为键的 WeakMap）的键查父链；身份一换就查不到，链退化为空数组，
  // 工作区清单静默变成未收窄的全局清单。故这里只做只读校验，不就地改 `record['ctx']`。
  // `id` / `session.id` 的校验必须保留：它们决定 `live` 标记与 `cwd` 兜底。
  if (readAgentRef(raw) === null) return null
  return raw as AgentLike
}
