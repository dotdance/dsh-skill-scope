import { describe, expect, it } from 'vitest'
import { resolveSession, type PluginContextLike } from '../../src/routes/session.ts'
import { makeFakeCtx } from '../support/fake-ctx.ts'

/** 一个最小 live agent。resolveSession 只把它透传出去，不需要任何真实能力。 */
const liveAgent = {
  id: 's1',
  ctx: { get: () => undefined },
  session: { id: 's1', header: { cwd: '/home/user/proj/demo' } },
}

/**
 * 造一个只暴露 sessionQuery / agents 的 ctx。替身必须逐条复刻宿主契约，否则测的是假阳性：
 * `observeSession` 是 `async` 方法、内部读 `this.ctx` / `this.cache` 依赖 `this`、
 * 释放钩子是 `[Symbol.dispose]` 而**不是** `.dispose()`。
 */
function makeCtx(options: {
  /** 额外加到 observation 上的字段（如会抛错的 `projections` getter）。 */
  observation?: Record<string, unknown>
  /** 覆盖默认的 header。 */
  header?: unknown
  observeThrows?: boolean
  agent?: unknown
}): { ctx: PluginContextLike; disposed: () => boolean } {
  let observationDisposed = false
  const observation = {
    header: options.header ?? { cwd: '/home/user/proj/demo' },
    projections: { values: { agentPreset: 'standard' } },
  } as Record<string, unknown>
  // 用 defineProperty 而非展开：额外字段可能带 getter，展开会立刻求值，把它变成「构造时抛错」，
  // 就测不到 resolveSession 的 finally。
  for (const [key, descriptor] of Object.entries(
    Object.getOwnPropertyDescriptors(options.observation ?? {}),
  )) {
    Object.defineProperty(observation, key, descriptor)
  }
  // 只给 `[Symbol.dispose]`，**故意不提供 `.dispose()`**：提供它会让「用错释放钩子」的实现照样通过。
  Object.defineProperty(observation, Symbol.dispose, {
    value: () => {
      observationDisposed = true
    },
    enumerable: false,
  })
  const sessionQuery = {
    // 用独立标记证明 `this` 绑定：只有 `this` 就是 sessionQuery 才返回观察体，否则抛错；
    // 摘出方法当普通函数调 → `this === undefined`。
    observeSession: async function (this: unknown, _id: string, mode: { projectionMode: 'all' | 'none' }) {
      if (this !== sessionQuery) {
        throw new Error(`observeSession called with wrong this: ${String(this)}`)
      }
      if (options.observeThrows === true) throw new Error('EIO: projection read failed')
      // 原样返回同一个对象：**不能用 `{ ...observation }`**，展开会立刻求值 getter，
      // 把「读取时抛错」提前成「构造时抛错」。
      return mode.projectionMode === 'all' ? observation : {
        header: observation['header'],
        [Symbol.dispose]: () => { observationDisposed = true },
      }
    },
  }
  const agents = {
    /*
     * **替身必须要求正确的 `this`**：宿主 `get(id) { return this.store.get(id)?.agent }` 解引用
     * `this.store`，丢 `this` 会抛 TypeError 并被空 catch 吞掉 → `live` 恒为 false → 工作区视图
     * 退化成全局清单。箭头函数替身根本不看 `this`，丢 `this` 的实现照样全绿，所以这里写成普通函数
     * 并断言接收者。
     */
    store: { agent: options.agent },
    get(this: { store?: { agent?: unknown } }, _id: string) {
      if (this !== agents) throw new Error(`agents.get called with wrong this: ${String(this)}`)
      // `this.store` 在真实实现里必定存在（构造期赋值），可选链只为让 TS 收窄。
      return this.store?.agent
    },
  }
  const ctx = makeFakeCtx({ sessionQuery, agents })
  return { ctx: ctx as unknown as PluginContextLike, disposed: () => observationDisposed }
}

describe('resolveSession', () => {
  it('prefers the workingDirectory projection over header.cwd when no live Agent is present', async () => {
    const { ctx } = makeCtx({
      agent: undefined,
      observation: {
        header: { cwd: '/home/user/proj/demo' },
        projections: { values: { agentPreset: 'standard', workingDirectory: '/home/user/proj/moved' } },
      },
    })
    const view = await resolveSession(ctx, 's1')
    expect(view?.cwd).toBe('/home/user/proj/moved')
  })

  it('recovers a cold session header with none when all projection work rejects', async () => {
    const modes: string[] = []
    let releases = 0
    const query = {
      async observeSession(_id: string, options: { projectionMode: string }) {
        expect(this).toBe(query)
        modes.push(options.projectionMode)
        if (options.projectionMode === 'all') {
          throw Object.assign(new Error('projection failed'), { code: 'SESSION_QUERY_CORRUPT_SESSION' })
        }
        return { header: { cwd: '/cold/project' }, [Symbol.dispose]() { releases++ } }
      },
    }
    const warnings: string[] = []
    const ctx: PluginContextLike = {
      get: name => name === 'sessionQuery' ? query : undefined,
      logger: { warn: message => { warnings.push(message) } },
    }
    expect(await resolveSession(ctx, 'cold')).toEqual({
      sessionId: 'cold', cwd: '/cold/project', agentPreset: null, agent: null, live: false,
    })
    expect(modes).toEqual(['all', 'none'])
    expect(releases).toBe(1)
    expect(warnings).toHaveLength(1)
  })

  it('does not retry a missing session as a projection failure', async () => {
    const modes: string[] = []
    const ctx: PluginContextLike = {
      get: name => name === 'sessionQuery' ? {
        async observeSession(_id: string, options: { projectionMode: string }) {
          modes.push(options.projectionMode)
          throw Object.assign(new Error('missing session'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        },
      } : undefined,
      logger: { warn() {} },
    }
    expect(await resolveSession(ctx, 'missing')).toBeNull()
    expect(modes).toEqual(['all'])
  })

  it('resolves cwd and preset through sessionQuery, then prefers the live agent', async () => {
    const { ctx } = makeCtx({ agent: liveAgent })
    expect(await resolveSession(ctx, 's1')).toMatchObject({
      cwd: '/home/user/proj/demo',
      agentPreset: 'standard',
      live: true,
    })
  })

  it('disposes the observation it opened', async () => {
    const { ctx, disposed } = makeCtx({ agent: liveAgent })
    await resolveSession(ctx, 's1')
    expect(disposed()).toBe(true)
  })

  it('returns null when neither the session nor an agent resolves', async () => {
    // 会话不存在：宿主 `observeSession` 抛错；同时 `agents.get` 也取不到。
    const { ctx } = makeCtx({ observeThrows: true })
    expect(await resolveSession(ctx, 'nope')).toBeNull()
  })

  it('returns live:false and agent:null when the session resolves but no live agent exists', async () => {
    const { ctx, disposed } = makeCtx({ agent: undefined })
    expect(await resolveSession(ctx, 's1')).toMatchObject({ live: false, agent: null })
    expect(disposed()).toBe(true)
  })

  it('still disposes the observation when the projection read throws', async () => {
    const { ctx, disposed } = makeCtx({ agent: liveAgent, observeThrows: true })
    // 投影读失败但 agent 仍在：会话可解析，只是拿不到 preset。
    expect(await resolveSession(ctx, 's1')).toMatchObject({ agentPreset: null, live: true })
    // 抛错路径上**没有** observation 可释放，但异常不得外泄、也不得再持有引用。
    expect(disposed()).toBe(false)
  })

  it('keeps the header directory when projections throw without a live agent', async () => {
    const { ctx, disposed } = makeCtx({
      observation: { get projections(): unknown { throw new Error('unavailable') } },
    })
    expect(await resolveSession(ctx, 's1')).toMatchObject({ cwd: '/home/user/proj/demo', live: false })
    expect(disposed()).toBe(true)
  })

  it('disposes the observation even when reading the projection value throws', async () => {
    // observation 已造出，读 `projections` 时抛错（宿主返回的 getter 可能抛）：`finally` 必须仍然释放它。
    const { ctx, disposed } = makeCtx({
      agent: liveAgent,
      observation: {
        get projections(): unknown {
          throw new Error('ETIMEDOUT: projections unavailable')
        },
      },
    })
    const view = await resolveSession(ctx, 's1')
    expect(view).toMatchObject({ cwd: '/home/user/proj/demo', agentPreset: null, live: true })
    expect(disposed()).toBe(true)
  })

  it('falls back to the agent cwd when the header carries none', async () => {
    const { ctx } = makeCtx({ agent: liveAgent, header: {} })
    expect(await resolveSession(ctx, 's1')).toMatchObject({ cwd: '/home/user/proj/demo', live: true })
  })

  it('awaits observeSession instead of treating its Promise as an observation', async () => {
    // 回归守卫：`observeSession` 返回 Promise。不 await 时 `asRecord` 会把 Promise 当普通对象收下
    // （能过类型判定），于是 `observed=true` 但 `cwd` 恒为 null，「已持久化但不 live」的会话被误判成
    // `unknown-session`。
    const { ctx } = makeCtx({ agent: undefined, header: { cwd: '/home/user/proj/demo' } })
    const view = await resolveSession(ctx, 's1')
    expect(view).not.toBeNull()
    expect(view?.cwd).toBe('/home/user/proj/demo')
    expect(view?.live).toBe(false)
  })

  it('maps a rejected observeSession to a null resolve, not an unhandled rejection', async () => {
    // 同一根因的另一面：未知会话时宿主是 **reject 而不是同步 throw**，不 await 的 `try/catch` 接不住。
    const { ctx } = makeCtx({ observeThrows: true, agent: undefined })
    await expect(resolveSession(ctx, 'nope')).resolves.toBeNull()
  })

  it('calls agents.get with the agents service as this, so a live agent is found', async () => {
    // 宿主的 `agents.get` 必须带接收者调用：写成 `.call(null, ...)` 会抛 TypeError 且被空 catch 吞掉，
    // 于是**任何会话**都被判成没有 live Agent，工作区清单退化成全局清单。替身会拒收错误的接收者，
    // 所以丢 `this` 的实现上这条必然失败。
    const { ctx } = makeCtx({ agent: liveAgent })
    const view = await resolveSession(ctx, 's1')
    expect(view?.agent).not.toBeNull()
    expect(view?.live).toBe(true)
  })

  it('binds this when exposing the agent ctx getter', async () => {
    // 同族的第二处丢 `this`：`ctx.get` 走 cordis 的 `this.registry`，用来解析该 agent **自己那一层**
    // 的 skills/tools 服务；丢 `this` 就取不到作用域层，收窄会写到错误的层上。
    const agentCtx = {
      registry: { skills: 'scoped-skills' },
      get(this: { registry?: Record<string, unknown> }, name: string) {
        if (this !== agentCtx) throw new Error(`ctx.get called with wrong this: ${String(this)}`)
        return this.registry?.[name]
      },
    }
    const { ctx } = makeCtx({ agent: { ...liveAgent, ctx: agentCtx } })
    const view = await resolveSession(ctx, 's1')
    expect(view?.agent?.ctx.get('skills')).toBe('scoped-skills')
  })

  it('returns the very object agents.get produced, so the scope chain resolves', async () => {
    // 回归守卫：调用方把 `view.agent` 原样当作 `snapshot({ scope: agent })` 的 scope key，而
    // `@deepseek-ai/dsh-scope` 的 `scopeChainOf(key)` 拿这个值去查以对象身份为键的 `scopeParents`
    // WeakMap。重造一个同形对象（或包一层 Proxy）都会得到不同身份 → 查不到父链 → 只剩全局层 →
    // 清单退化成未收窄的全局清单。所以这条钉的不是字段值，而是**引用相等**。
    const { ctx } = makeCtx({ agent: liveAgent })
    const view = await resolveSession(ctx, 's1')
    expect(view?.agent).toBe(liveAgent)
  })

  it('still rejects an agent whose ctx.get is unusable', async () => {
    // 保留身份不等于放弃校验：`ctx.get` 取不出来时返回 `null`，让调用方退化到只读全局清单，不抛错。
    const { ctx } = makeCtx({ agent: { ...liveAgent, ctx: { notGet: 1 } } })
    expect((await resolveSession(ctx, 's1'))?.agent).toBeNull()
  })
})
