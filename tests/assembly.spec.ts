import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { assemble, readConfiguredServers, watchManagerServers, type AssemblyContext } from '../src/assembly.ts'
import { apply, inject, name } from '../src/index.ts'
import { EMPTY_POLICY } from '../src/policy/schema.ts'
import type { PolicyStore } from '../src/policy/store.ts'
import { emit, makeFakeCtx } from './support/fake-ctx.ts'

/** 装配层单测：断言 `apply()` 真的接线了路由、事件与 mcpManager 订阅——没接线时面板看到的是宿主 404。 */

/** 宿主 inject 保证到场的三个服务，用最小替身顶上。 */
function hostServices(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    skills: { snapshot: async () => ({ skills: [], complete: true }) },
    tools: {
      names: () => ({ restrictable: new Set<string>() }),
      restrict: () => () => {},
    },
    agents: { get: () => undefined },
    ...extra,
  }
}

/** 一个记录 `path` 的 connection.fetch 替身；`dispose` 由调用方决定。 */
function recordingConnection(registered: string[], dispose: () => Promise<void> = async () => {}): Record<string, unknown> {
  return {
    fetch: {
      register: (spec: { path: string }) => {
        registered.push(spec.path)
        return dispose
      },
    },
  }
}

/** 每条路由一个独立句柄，故意不幂等：去重是 `released` 守卫的责任，替身代做会抹掉幂等用例的信号。 */
function perRouteConnection(registered: string[], handled: string[]): Record<string, unknown> {
  return {
    fetch: {
      register: (spec: { path: string }) => {
        registered.push(spec.path)
        return async () => {
          handled.push(spec.path)
        }
      },
    },
  }
}

it('uses the resolved tools service and preserves the last restriction when writes become unavailable', async () => {
  const names = new Set(['mcp__demo__a'])
  let released = 0
  const tools: { names(): unknown; restrict?: () => () => void } = {
    names: () => ({ restrictable: names }),
    restrict: () => () => { released++ },
  }
  const ctx = makeFakeCtx(hostServices({
    agentPresets: { serviceFor: (_: unknown, name: string) => name === 'tools' ? {} : undefined },
    systemPrompt: { section: () => () => {} },
  }))
  const store = { loadGlobal: async () => ({ policy: { ...EMPTY_POLICY, mcps: ['demo'] } }) }
  const assembly = assemble(ctx as unknown as AssemblyContext, { store: store as unknown as PolicyStore })
  const agent = { id: 'a', session: { id: 'a' }, ctx: { get: (name: string) => name === 'tools' ? tools : undefined } }
  await Promise.all(emit(ctx, 'agent/created', { agent }))
  expect(assembly.states.inspect('a')?.deniedTools).toEqual([...names])
  const restrict = tools.restrict!
  delete tools.restrict
  names.add('mcp__demo__b')
  await Promise.all(emit(ctx, 'tools/change'))
  expect(released).toBe(0)
  expect(assembly.states.inspect('a')?.deniedTools).toEqual(['mcp__demo__a'])
  tools.restrict = restrict
  await Promise.all(emit(ctx, 'tools/change'))
  expect(released).toBe(1)
  expect(assembly.states.inspect('a')?.deniedTools).toEqual([...names])
  assembly.disposeHooks()
})

it('moves prompt suppression to replacement preset layers before releasing the old section', async () => {
  const events: string[] = []
  const prompt = (id: string) => ({
    layers: {},
    section() {
      events.push(id)
      return () => events.push('-' + id)
    },
  })
  let current = prompt('a')
  const ctx = makeFakeCtx(hostServices({
    tools: { names: () => ({ restrictable: new Set(['mcp__demo__a']) }), restrict: () => () => {} },
    agentPresets: { serviceFor: (_: unknown, name: string) => name === 'systemPrompt' ? current : undefined },
  }))
  const store = { loadGlobal: async () => ({ policy: { ...EMPTY_POLICY, mcps: ['demo'] } }) }
  const assembly = assemble(ctx as unknown as AssemblyContext, { store: store as unknown as PolicyStore })
  const agent = { id: 'a', session: { id: 'a' }, ctx: { get: () => undefined } }
  await Promise.all(emit(ctx, 'agent/created', { agent }))
  current = prompt('b')
  await assembly.reapplyAfterSave()
  await assembly.reapplyAfterSave()
  expect(events).toEqual(['a', 'b', '-a'])
  assembly.disposeHooks()
  expect(events.at(-1)).toBe('-b')
})

it('checks the active HMR transaction even when the service is provided after assembly', async () => {
  let released = 0
  const ctx = makeFakeCtx(hostServices({
    tools: { names: () => ({ restrictable: new Set(['mcp__demo__a']) }), restrict: () => () => { released++ } },
    systemPrompt: { section: () => () => {} },
  }))
  const store = { loadGlobal: async () => ({ policy: { ...EMPTY_POLICY, mcps: ['demo'] } }) }
  const assembly = assemble(ctx as unknown as AssemblyContext, { store: store as unknown as PolicyStore })
  const agent = { id: 'late', session: { id: 'late' }, ctx: { get: () => undefined } }
  await Promise.all(emit(ctx, 'agent/created', { agent }))
  ctx.provide('hmr', { executing: { getStore: () => true } })
  assembly.disposeHooks()
  expect(released).toBe(0)
  const next = makeFakeCtx(hostServices())
  const replacement = assemble(next as unknown as AssemblyContext, { store: store as unknown as PolicyStore })
  await Promise.all(emit(next, 'agent/disposed', { agent }))
  expect(released).toBe(1)
  replacement.disposeHooks()
})

describe('assemble：路由接线', () => {
  it('registers exactly the four API routes, all with the /api prefix', () => {
    const registered: string[] = []
    const ctx = makeFakeCtx(hostServices({ connection: recordingConnection(registered) }))

    assemble(ctx as unknown as AssemblyContext)

    // 宿主按完整 pathname 匹配：少写 `/api` 前缀是「静默 404」，不会自动补全。
    expect([...registered].sort()).toEqual([
      '/api/skill-scope/global',
      '/api/skill-scope/global/save',
      '/api/skill-scope/workspace',
      '/api/skill-scope/workspace/save',
    ])
  })

  it('releases every route through disposeRoutes', async () => {
    const registered: string[] = []
    const handled: string[] = []
    const ctx = makeFakeCtx(hostServices({ connection: perRouteConnection(registered, handled) }))

    const assembly = assemble(ctx as unknown as AssemblyContext)
    await expect(assembly.disposeRoutes()).resolves.toBeUndefined()

    // 逐条释放，且每条恰好一次（用共用句柄只能数次数，见 `perRouteConnection` 的注释）。
    expect([...handled].sort()).toEqual([...registered].sort())
    expect(handled).toHaveLength(4)

    // 幂等：再调两次不得再碰宿主句柄（替身不去重）；不变量由 `released` 与注册处 cleanup 两层各自实现，单删一层仍绿。
    await assembly.disposeRoutes()
    await assembly.disposeRoutes()
    expect(handled).toHaveLength(4)

    // 注入回调与注册链路都没抛：cordis 会把错误吞进 `_error`，只有替身这条通道看得见。
    expect(ctx.errors).toEqual([])
  })

  /* 真实时序：`inject` 回调在微任务才跑，`assemble()` 同步返回时路由尚未注册——必须交转发函数，否则卸载不释放。
   * 同步执行回调的替身照不出这个差异（`deferInject: true` 才是真机行为）。 */
  it('releases routes that only register on a later microtask', async () => {
    const registered: string[] = []
    const handled: string[] = []
    const ctx = makeFakeCtx(hostServices({ connection: perRouteConnection(registered, handled) }), {
      deferInject: true,
    })

    const assembly = assemble(ctx as unknown as AssemblyContext)
    // 同步返回点：inject 回调还没跑，一条路由都没注册。
    expect(registered).toEqual([])

    await Promise.resolve()
    expect(registered).toHaveLength(4)

    await assembly.disposeRoutes()
    expect(handled).toHaveLength(4)
  })

  /* churn 时 cordis 先调上次回调返回的 disposer；不 return 就没收手机会，同 path 二次注册会让宿主 webserver
   * 直接抛 duplicate exact route。 */
  it('hands cordis a disposer so service churn cannot double-register', async () => {
    const registered: string[] = []
    const handled: string[] = []
    const ctx = makeFakeCtx(hostServices({ connection: perRouteConnection(registered, handled) }), {
      deferInject: true,
    })

    const assembly = assemble(ctx as unknown as AssemblyContext)
    await Promise.resolve()
    expect(registered).toHaveLength(4)
    expect(ctx.injectDisposers).toHaveLength(1)

    // 模拟 cordis：churn 时先调回调返回的 disposer；与 `disposeRoutes` 撞在同一次卸载上也要幂等。
    await ctx.injectDisposers[0]?.()
    expect(handled).toHaveLength(4)
    // 幂等：cordis 的自动调用与 `disposeRoutes` 可能撞在同一次卸载上。
    await ctx.injectDisposers[0]?.()
    await assembly.disposeRoutes()
    expect(handled).toHaveLength(4)
  })

  /* churn 后 `disposeRoutes` 必须指向新闭包：`released` 留在回调体内，外提后新路由永远释放不掉。 */
  it('survives a connection churn and still releases the routes the new callback registered', async () => {
    const registered: string[] = []
    const handled: string[] = []
    const ctx = makeFakeCtx(hostServices({ connection: perRouteConnection(registered, handled) }))

    const assembly = assemble(ctx as unknown as AssemblyContext)
    expect(registered).toHaveLength(4)
    expect(handled).toEqual([])

    // churn：宿主先调旧 disposer，再重跑回调（`_unload` → `_reload`）。
    ctx.churn(['connection'])
    expect(handled).toHaveLength(4)
    expect(registered).toHaveLength(8)

    // 释放的必须是**新一轮**注册的那 4 条。
    await assembly.disposeRoutes()
    expect(handled).toHaveLength(8)
    expect(handled.slice(4).sort()).toEqual([...registered.slice(4)].sort())
  })

  /* `inject` 依赖不齐就不执行：服务名写错一个字母，路由静默缺失且日志一行没有。 */
  it('keeps the routes pending until the declared service shows up', async () => {
    const registered: string[] = []
    const ctx = makeFakeCtx(hostServices())

    const assembly = assemble(ctx as unknown as AssemblyContext)
    expect(registered).toEqual([])
    /* 两条可选嵌套注入：`connection`（4 条路由）与 `mcpManager`（配置变化订阅）；后者不能退回同步 `ctx.get`，
     * 真机上 manager 晚于本插件挂载，同步取只会拿到 undefined。 */
    expect(ctx.pendingInjects).toHaveLength(2)

    // 宿主在装配之后才提供 connection：依赖齐了，回调才跑。
    ctx.provide('connection', perRouteConnection(registered, []))
    expect(registered).toHaveLength(4)
    // `mcpManager` 仍未到位 → 订阅还没建，只剩这一条待办。
    expect(ctx.pendingInjects).toHaveLength(1)

    await assembly.disposeRoutes()
  })
})

describe('assemble：事件接线', () => {
  it('subscribes the five events the execution layer depends on', () => {
    const ctx = makeFakeCtx(hostServices())
    assemble(ctx as unknown as AssemblyContext)

    // `agent/created` 是串行派发，收窄必须挂在最早的订阅点；skills/tools 事件名带斜杠，
    // 必须与宿主 emit 逐字一致，写成点号会静默收不到；`session/event` 用来接住工作目录变化。
    expect([...ctx.listeners.keys()].sort()).toEqual([
      'agent/created',
      'agent/disposed',
      'session/event',
      'skills/change',
      'tools/change',
    ])
  })

  it('releases every listener through disposeHooks', () => {
    const ctx = makeFakeCtx(hostServices())
    const assembly = assemble(ctx as unknown as AssemblyContext)
    expect([...ctx.listeners.values()].every((entries) => entries.length === 1)).toBe(true)

    expect(() => assembly.disposeHooks()).not.toThrow()

    // 断言每条事件都退光而非 `listeners.size === 0`：替身退订后仍留着空数组键。
    expect([...ctx.listeners.values()].every((entries) => entries.length === 0)).toBe(true)
  })

  it('keeps the hooks when there is no connection service (design 不变量 12)', () => {
    const ctx = makeFakeCtx(hostServices())
    expect(ctx.get('connection')).toBeUndefined()

    expect(() => assemble(ctx as unknown as AssemblyContext)).not.toThrow()

    // 路由是可选能力，执行层不是。headless profile 下必须照样装监听器。
    expect(ctx.listeners.has('agent/created')).toBe(true)
  })

  it('warns but does not throw when connection exists without fetch.register', () => {
    const ctx = makeFakeCtx(hostServices({ connection: {} }))

    expect(() => assemble(ctx as unknown as AssemblyContext)).not.toThrow()
    expect(ctx.warnings.some((message) => message.includes('fetch'))).toBe(true)
  })
})

describe('readConfiguredServers', () => {
  it('keeps only @deepseek-ai/dsh-mcp-client rows and reads their serverName', async () => {
    const ctx = makeFakeCtx(
      hostServices({
        loader: {
          entries: () => [
            { options: { name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'gbrain' } } },
            { options: { name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'context7' } } },
            { options: { name: '@deepseek-ai/dsh-tool-mcp', config: { serverName: 'not-this-one' } } },
          ],
        },
      }),
    )

    const rows = await readConfiguredServers(ctx as unknown as AssemblyContext)()
    // loader 行没写 `toolLoading` ⇒ 宿主按缺省 `eager` 处理。
    expect([...rows].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'context7', toolLoading: 'eager' },
      { name: 'gbrain', toolLoading: 'eager' },
    ])
  })

  it('returns an empty list when the loader is absent', async () => {
    const ctx = makeFakeCtx(hostServices())
    await expect(readConfiguredServers(ctx as unknown as AssemblyContext)()).resolves.toEqual([])
  })

  it('merges mcpManager entries and skips retained records of removed servers', async () => {
    // Settings 里的 server 不产生 loader 行，只读 loader 会把它当成不存在；
    // `list()` 还会带出「条目已删、实例未确认关闭」的残留记录（`configured: false`），
    // 那些名字不该出现在面板里。
    const ctx = makeFakeCtx(
      hostServices({
        loader: {
          entries: () => [{ options: { name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'gbrain' } } }],
        },
        mcpManager: {
          list: () => [
            { name: 'gbrain', configured: true, status: { state: 'connected' } },
            { name: 'from-settings', configured: true, status: { state: 'connected' } },
            { name: 'gone', configured: false, status: { state: 'failed', reason: 'cleanup' } },
          ],
          config: {
            servers: {
              get: () => ({
                gbrain: { toolLoading: 'on-demand' },
                'from-settings': { toolLoading: 'on-demand' },
              }),
            },
          },
        },
      }),
    )

    const rows = await readConfiguredServers(ctx as unknown as AssemblyContext)()
    // 去重：`gbrain` 同时来自 loader 行与 manager，只出现一次，toolLoading 由 loader 行补；
    // `from-settings` 只在 manager 里，从 manager 配置条目读 toolLoading。
    expect(rows).toEqual([
      { name: 'gbrain', toolLoading: 'eager' },
      { name: 'from-settings', toolLoading: 'on-demand' },
    ])
  })

  it('reads toolLoading from the manager config entries for Settings-managed servers', async () => {
    const ctx = makeFakeCtx(
      hostServices({
        mcpManager: {
          list: () => [{ name: 'settings-only', configured: true, status: { state: 'connected' } }],
          config: {
            servers: {
              get: () => ({ 'settings-only': { toolLoading: 'on-demand' } }),
            },
          },
        },
      }),
    )

    await expect(readConfiguredServers(ctx as unknown as AssemblyContext)()).resolves.toEqual([
      { name: 'settings-only', toolLoading: 'on-demand' },
    ])
  })

  it('ignores a mcpManager config that is unreadable or carries an unknown toolLoading', async () => {
    const ctx = makeFakeCtx(
      hostServices({
        mcpManager: {
          list: () => [{ name: 'settings-only', configured: true, status: { state: 'connected' } }],
          config: {
            servers: {
              get: () => ({ 'settings-only': { toolLoading: 'sometimes' } }),
            },
          },
        },
      }),
    )

    await expect(readConfiguredServers(ctx as unknown as AssemblyContext)()).resolves.toEqual([
      { name: 'settings-only', toolLoading: null },
    ])
  })

  it('ignores a mcpManager whose list() throws', async () => {
    const ctx = makeFakeCtx(
      hostServices({
        loader: {
          entries: () => [{ options: { name: '@deepseek-ai/dsh-mcp-client', config: { serverName: 'gbrain' } } }],
        },
        mcpManager: {
          list: () => {
            throw new Error('manager exploded')
          },
        },
      }),
    )

    await expect(readConfiguredServers(ctx as unknown as AssemblyContext)()).resolves.toEqual([
      { name: 'gbrain', toolLoading: 'eager' },
    ])
  })

  it('returns an empty list when the loader throws, instead of failing the route', async () => {
    const ctx = makeFakeCtx(
      hostServices({
        loader: {
          entries: () => {
            throw new Error('loader exploded')
          },
        },
      }),
    )

    // loader 读不出来只该少几行只读项，不能让整条 `/workspace` 路由 500。
    await expect(readConfiguredServers(ctx as unknown as AssemblyContext)()).resolves.toEqual([])
  })
})

describe('plugin entry：apply 接线', () => {
  it('declares its identity and hard dependencies', () => {
    expect(name).toBe('dsh-skill-scope')
    // 不含 `sessionQuery`：headless profile 没有它，写进 inject 会让插件停在 waiting。
    expect(inject).toEqual(['skills', 'tools', 'agents'])
  })

  it('registers routes and hooks from apply(), not just a log line', async () => {
    // 回归守卫：把 apply() 退回「只打日志的骨架」会让这条立刻失败。
    const registered: string[] = []
    const ctx = makeFakeCtx(hostServices({ connection: recordingConnection(registered) }))

    await apply(ctx as unknown as Context)

    expect(registered.length).toBe(4)
    expect(ctx.listeners.has('agent/created')).toBe(true)
    // 四条 effect：apply 自己的 disposeHooks / disposeRoutes、installAgentHooks 内部的
    // stopAll effect，以及 mcpManager.watch 订阅（配置变化即时生效）。
    expect(ctx.effects.length).toBe(4)
  })

  it('applies without any optional service present', async () => {
    const ctx = makeFakeCtx()

    await expect(apply(ctx as unknown as Context)).resolves.toBeUndefined()
    // 硬依赖缺失是宿主 inject 的责任；这里只验证可选缺失不炸。
    expect(ctx.listeners.has('agent/created')).toBe(true)
  })
})

/** 可控 `AsyncIterable`：测试自己控制推送时机与结束；只测「名字集合变了才回调」，不碰连接状态机。 */
function pushable<T>(): { push(value: T): void; end(): void; iterable: AsyncIterable<T> } {
  const buffer: T[] = []
  let wake: (() => void) | null = null
  let done = false
  const iterable: AsyncIterable<T> = {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      return {
        async next(): Promise<IteratorResult<T>> {
          for (;;) {
            const value = buffer.shift()
            if (value !== undefined) return { value, done: false }
            if (done) return { value: undefined, done: true }
            await new Promise<void>((resolve) => {
              wake = resolve
            })
          }
        },
        async return(): Promise<IteratorResult<T>> {
          done = true
          wake?.()
          return { value: undefined, done: true }
        },
      }
    },
  }
  return {
    push: (value) => {
      buffer.push(value)
      wake?.()
    },
    end: () => {
      done = true
      wake?.()
    },
    iterable,
  }
}

/** 让出若干次微任务：`for await` 的推进与 `await onChange()` 都在微任务里。 */
async function flush(times = 4): Promise<void> {
  for (let index = 0; index < times; index += 1) await Promise.resolve()
}

/** 装配 ctx 最小替身：`inject` 同步执行并收 disposer，`replaceManager` 模拟换人（先跑旧 disposer）；
 * 真机上 manager 晚于本插件挂载，同步 `ctx.get` 只会拿到 undefined。 */
type WatchCtx = AssemblyContext & {
  disposeInjections: () => void
  replaceManager: (next: unknown) => void
}

function watchCtx(
  manager: unknown,
  logger: { info: () => void; warn: (message: string) => void } = { info: () => {}, warn: () => {} },
): WatchCtx {
  let current = manager
  const callbacks: Array<() => () => unknown> = []
  let disposers: Array<() => unknown> = []
  const ctx = {
    get: (service: string): unknown => (service === 'mcpManager' ? current : undefined),
    inject: (_names: readonly string[], callback: () => () => unknown): void => {
      callbacks.push(callback)
      disposers.push(callback())
    },
    logger,
    /** 模拟 cordis 卸载注入回调。 */
    disposeInjections: (): void => {
      for (const dispose of disposers) dispose()
      disposers = []
    },
    /** 模拟 cordis 在服务换人时的两段动作：先跑旧 disposer，再用新服务注入一次。 */
    replaceManager: (next: unknown): void => {
      for (const dispose of disposers) dispose()
      disposers = []
      current = next
      for (const callback of callbacks) disposers.push(callback())
    },
  }
  return ctx as unknown as WatchCtx
}

describe('watchManagerServers：配置变化驱动', () => {
  it('只有在**名字集合**变化时回调，状态变化不算变化', async () => {
    const stream = pushable<unknown[]>()
    const calls: number[] = []
    const ctx = watchCtx({ list: () => [{ name: 'codegraph', configured: true }], watch: () => stream.iterable })

    const dispose = watchManagerServers(ctx, async () => {
      calls.push(1)
    })
    // 首个快照与 `list()` 相同 → 不回放：否则每次插件加载都白做一次全量重落地。
    stream.push([{ name: 'codegraph', configured: true }])
    await flush()
    expect(calls).toHaveLength(0)

    // 纯状态变化（连接中 → 已连接）名字集合没变 → 不回调。
    stream.push([{ name: 'codegraph', configured: true, status: 'ready' }])
    await flush()
    expect(calls).toHaveLength(0)

    // 新增一台 server → 一次回调。
    stream.push([
      { name: 'codegraph', configured: true, status: 'ready' },
      { name: 'context7', configured: true },
    ])
    await flush()
    expect(calls).toHaveLength(1)

    // 同一批 server 换了顺序（用户在 Settings 里调整条目顺序）→ 可见性没变，不再回调。
    stream.push([
      { name: 'context7', configured: true },
      { name: 'codegraph', configured: true },
    ])
    await flush()
    expect(calls).toHaveLength(1)

    dispose()
    stream.end()
  })

  it('删除 server 与新增 server 一样触发；`configured: false` 的残留记录不算变化', async () => {
    const stream = pushable<unknown[]>()
    const calls: number[] = []
    const ctx = watchCtx({
      list: () => [{ name: 'a', configured: true }, { name: 'b', configured: true }],
      watch: () => stream.iterable,
    })
    const dispose = watchManagerServers(ctx, async () => {
      calls.push(1)
    })

    // 与 `list()` 相同的首个快照 → 不回放。
    stream.push([{ name: 'a', configured: true }, { name: 'b', configured: true }])
    await flush()
    expect(calls).toHaveLength(0)

    // 删掉一台 → 变化，回调一次。
    stream.push([{ name: 'a', configured: true }])
    await flush()
    expect(calls).toHaveLength(1)

    // 残留记录（`configured: false`）不进名字集合：`list()` 会把它们带出来，
    // 不过滤的话已删的 server 会反复触发重落地并重新出现在面板上。
    stream.push([{ name: 'a', configured: true }, { name: 'b', configured: false }])
    await flush()
    expect(calls).toHaveLength(1)

    dispose()
    stream.end()
  })

  it('释放后不再回调', async () => {
    const stream = pushable<unknown[]>()
    const calls: number[] = []
    const ctx = watchCtx({
      list: () => [],
      // 真实 `watch(signal)` 在 signal 中止时结束流（“aborting ends only this stream”），替身照做。
      watch: (signal: AbortSignal) => {
        signal.addEventListener('abort', () => stream.end())
        return stream.iterable
      },
    })
    const dispose = watchManagerServers(ctx, async () => {
      calls.push(1)
    })
    stream.push([])
    await flush()
    dispose()
    // 真实 `watch` 的中止是异步收尾，先让流结束再推，否则测到的是替身的缓冲语义。
    await flush()
    stream.push([{ name: 'late', configured: true }])
    await flush()
    expect(calls).toHaveLength(0)
  })

  it('没有 mcpManager 或它没有 watch 时静默降级', () => {
    const bare = watchCtx(undefined)
    expect(() => watchManagerServers(bare, async () => {})()).not.toThrow()
    // manager 在册但没有 `watch`（老 profile）：同样静默，不抛错、不订阅。
    const managerOnlyList = watchCtx({ list: () => [] })
    expect(() => watchManagerServers(managerOnlyList, async () => {})()).not.toThrow()
  })

  it('订阅断开时降级为 warn，不让异常冒出装配', async () => {
    const warnings: string[] = []
    const ctx = watchCtx(
      {
        list: () => [],
        // 真实 manager 在 dispose 之后会结束流；这里模拟「流本身报错」。
        watch: (): AsyncIterable<unknown> => ({
          [Symbol.asyncIterator]: () => ({ next: async () => { throw new Error('manager disposed') } }),
        }),
      },
      { info: () => {}, warn: (message: string) => warnings.push(message) },
    )
    const dispose = watchManagerServers(ctx, async () => {})
    await flush(6)
    expect(warnings.join('\n')).toContain('订阅 mcpManager 配置变化失败')
    dispose()
  })

  it('重落地失败后**不推进基线**：同一名字集合的下一次推送仍会重试', async () => {
    // `last` 不能在 `await onChange()` 之前推进：否则一次失败就永久标成「已落地」，重试永不发生。
    const stream = pushable<unknown[]>()
    const calls: number[] = []
    const warnings: string[] = []
    let fail = true
    const ctx = watchCtx(
      { list: () => [], watch: () => stream.iterable },
      { info: () => {}, warn: (message: string) => warnings.push(message) },
    )
    const dispose = watchManagerServers(ctx, async () => {
      calls.push(1)
      if (fail) throw new Error('policy store locked')
    })

    stream.push([{ name: 'codegraph', configured: true }])
    await flush()
    expect(calls).toHaveLength(1)
    expect(warnings.join('\n')).toContain('下次推送时重试')

    // 同一批 server 再推一次（真实场景：连接状态变化也会推全量）→ 必须重试。
    fail = false
    stream.push([{ name: 'codegraph', configured: true, status: 'ready' }])
    await flush()
    expect(calls).toHaveLength(2)

    // 这次成功了，基线才前进：同一集合再推不重复落地。
    stream.push([{ name: 'codegraph', configured: true, status: 'failed' }])
    await flush()
    expect(calls).toHaveLength(2)

    dispose()
    stream.end()
  })

  it('manager 被替换时旧订阅中止、新订阅接管（每代一个 AbortController）', async () => {
    const first = pushable<unknown[]>()
    const second = pushable<unknown[]>()
    const calls: string[] = []
    const ctx = watchCtx({
      list: () => [],
      watch: (signal: AbortSignal) => {
        signal.addEventListener('abort', () => first.end())
        return first.iterable
      },
    })
    const dispose = watchManagerServers(ctx, async () => {
      calls.push('first')
    })
    first.push([{ name: 'a', configured: true }])
    await flush()
    expect(calls).toEqual(['first'])

    // 换人：cordis 先跑旧 disposer（旧 controller abort → 旧流结束），再注入新 manager。
    ctx.replaceManager({
      list: () => [],
      watch: () => second.iterable,
    })
    /* 旧流不再推进（`pushable` 的 `end()` 之后还能塞值，测到的是替身语义）；这里只验新订阅拿到新的 controller。 */
    second.push([{ name: 'b', configured: true }])
    await flush()
    expect(calls).toEqual(['first', 'first'])

    dispose()
    second.end()
  })
})

describe('assemble：按 agent 解析隔离服务', () => {
  it('writes the skill shadow through the skills service on the agent ctx', async () => {
    const shadowed = new Set<string>()
    const registered: unknown[] = []
    const isolatedSkills = {
      snapshot: async (options: { scope?: unknown }) => ({
        skills:
          options.scope === hostAgent
            ? [{ name: 'demo', description: 'd', source: 'bundled', invocation: { modelInvocable: !shadowed.has('demo') } }]
            : [],
        complete: true,
      }),
      get: async () => ({
        name: 'demo',
        description: 'd',
        content: 'body',
        invocation: { modelInvocable: true, userInvocable: true },
      }),
      register: (definition: unknown) => {
        registered.push(definition)
        shadowed.add('demo')
        return () => {
          shadowed.delete('demo')
        }
      },
    }
    const hostAgent = {
      id: 'a1',
      ctx: { get: (name: string) => (name === 'skills' ? isolatedSkills : undefined) },
      session: { id: 'a1', header: { cwd: '/proj' } },
    }
    const rootSkills = { snapshot: async () => ({ skills: [], complete: true }) }
    const ctx = makeFakeCtx(hostServices({ skills: rootSkills }))
    const store = {
      loadGlobal: async () => ({ policy: EMPTY_POLICY, revision: 'g', exists: true }),
      loadWorkspace: async () => ({
        policy: { skills: { demo: false }, mcps: {} },
        revision: 'w',
        exists: true,
        path: '/proj/.dsh-scope.json',
      }),
      saveGlobal: async () => ({ ok: true, revision: 'g' }),
      saveWorkspace: async () => ({ ok: true, revision: 'w' }),
    }
    const assembly = assemble(ctx as unknown as AssemblyContext, {
      store: store as unknown as PolicyStore,
    })
    await Promise.all(emit(ctx, 'agent/created', { agent: hostAgent, source: 'session' }))

    expect(registered.length).toBeGreaterThan(0)
    expect(shadowed.has('demo')).toBe(true)
    assembly.disposeHooks()
  })
})
