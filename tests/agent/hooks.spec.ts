import { Context, getTraceable } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SkillRegistry } from '@deepseek-ai/dsh-skill'
import { describe, expect, it, vi } from 'vitest'
import { installAgentHooks, type HookDeps } from '../../src/agent/hooks.ts'
import type { ShadowSkillsFace } from '../../src/agent/skills.ts'
import { AgentStates, type AgentLike } from '../../src/agent/state.ts'
import { EMPTY_POLICY, type LayerPolicy } from '../../src/policy/schema.ts'
import { EMPTY_WORKSPACE_POLICY, type WorkspacePolicy } from '../../src/policy/workspace-schema.ts'
import type { LoadResult, SaveOutcome, WorkspaceLoadResult } from '../../src/policy/store.ts'
import { readAgentSkills, type SkillLookup, type SkillsServiceLike } from '../../src/inventory/skills.ts'
import type { McpToolFace } from '../../src/inventory/mcp.ts'
import { emit as emitEvent, makeFakeCtx, type FakeContext } from '../support/fake-ctx.ts'

/** 事件接线与 Host 入口：用例直接调用假 ctx 上的监听器，不发真请求、不碰真文件系统。 */

/**
 * 宿主原始负载（真实 `ReactLoopAgent`），刻意不实现 `AgentLike`：`snapshot` 只认它，重包后的 `raw` 指回它。
 */
function makeHostAgent(id: string, cwd: string, services: Record<string, unknown>) {
  return {
    id,
    ctx: { get: (serviceName: string) => services[serviceName] },
    session: { id, header: { cwd } },
  }
}

/** 监听器负载用的宿主实体；`asAgentLike` 会把它重包成 `AgentLike`。 */
function makeAgent(id: string, cwd: string, services: Record<string, unknown>): AgentLike {
  return makeHostAgent(id, cwd, services) as unknown as AgentLike
}

/**
 * skill 服务替身：`snapshot` 按调用参数返回不同清单。两点必须与真实宿主一致：作用域按对象
 * 身份（传 `!==` 本体的替身查不到 agent 层，会退化成只读全局层）；遮蔽不删名字，只把
 * `invocation.modelInvocable` 置 false（`collect()` 只按名字去重）。
 */
function makeSkills(options: {
  global: string[]
  agent: string[]
  complete?: boolean
  /**
   * 干脆不带 `complete` 字段（不实现该协议的 provider）。宿主契约是「`complete !== true` ⇒ 未知」，
   * 只测显式 `false` 会放过 `=== false` 这种把 `undefined` 当完整的写法。
   */
  omitComplete?: boolean
  /** 前 N 次 `snapshot` 报 `complete: false`，之后报完整：钉「两条放弃路径共用一份单次预算」。 */
  incompleteCalls?: number
  /** 宿主 agent 对象本体；只有 `scope === hostScope` 才读得到 agent 层。 */
  hostScope?: unknown
  /** 已被成功遮蔽的名字：仍在清单里，但 `modelInvocable` 为 false。 */
  shadowed?: Set<string>
  /** 记录每次 `snapshot` 的实参，供用例断言生产调用点传了什么。 */
  verifyCalls?: Array<Partial<SkillLookup>>
  /** 这些名字带官方路径（`.../@deepseek-ai/.../SKILL.md`）：钉「掩蔽集用全量清单，不看展示口径」。 */
  officialPaths?: readonly string[]
}): SkillsServiceLike {
  return {
    snapshot: async (call: Partial<SkillLookup>) => {
      options.verifyCalls?.push({
        cwd: call.cwd,
        scope: call.scope,
        ...(call.host === undefined ? {} : { host: call.host }),
        ...(call.hostIsOnlyMachine === undefined ? {} : { hostIsOnlyMachine: call.hostIsOnlyMachine }),
        ...(call.signal === undefined ? {} : { signal: call.signal }),
      })
      const seen = options.verifyCalls?.length ?? 0
      const incomplete = options.incompleteCalls !== undefined && seen <= options.incompleteCalls
      // 读 agent 层需同时满足：带了 scope，且（若约定了本体）scope 就是那个本体。
      const readingAgentLayer =
        call.scope !== undefined && (options.hostScope === undefined || call.scope === options.hostScope)
      const names = readingAgentLayer ? options.agent : options.global
      return {
        skills: names.map((name) => ({
          name,
          description: '',
          source: 'bundled',
          // 遮蔽不删名字，只把 `modelInvocable` 置 false（`collect()` 只按名字去重）。
          invocation: { modelInvocable: !(readingAgentLayer && options.shadowed?.has(name) === true) },
          // 官方行路径形态必须与真实宿主一致，否则「展示口径过滤」与「求值全量」的差异不可观测。
          ...(options.officialPaths?.includes(name) === true
            ? { path: `/home/user/.dsh/profiles/web/node_modules/@deepseek-ai/dsh-agent-preset/skills/${name}/SKILL.md` }
            : {}),
        })),
        ...(options.omitComplete === true ? {} : { complete: incomplete ? false : options.complete ?? true }),
      }
    },
  } as unknown as SkillsServiceLike
}

/** 一个策略 store 替身：内存态，可注入失败。 */
function makeStore(state: { global: LayerPolicy; workspace: WorkspacePolicy | null; fail?: boolean }) {
  return {
    loadGlobal: async (): Promise<LoadResult> => {
      if (state.fail === true) throw new Error('store exploded')
      return { policy: state.global, revision: 'r-g', exists: true }
    },
    loadWorkspace: async (): Promise<WorkspaceLoadResult> => {
      if (state.fail === true) throw new Error('store exploded')
      return {
        policy: state.workspace ?? EMPTY_WORKSPACE_POLICY,
        revision: state.workspace === null ? null : 'r-w',
        exists: state.workspace !== null,
        path: '/proj/.dsh-scope.json',
      }
    },
    saveGlobal: async (): Promise<SaveOutcome> => ({ ok: true, revision: 'r-g' }),
    saveWorkspace: async (): Promise<SaveOutcome> => ({ ok: true, revision: 'r-w' }),
  }
}

/** 一个「完整」的 skill 定义：shadow 必须原样复制它，只改 invocation。 */
function fullDefinition(name: string): Record<string, unknown> {
  return {
    name,
    description: 'd',
    content: 'body',
    path: `/skills/${name}`,
    invocation: { modelInvocable: true, userInvocable: true },
  }
}

/** 组装一套 HookDeps 与它的可观测替身。 */
function makeHarness(options: {
  global?: LayerPolicy
  workspace?: WorkspacePolicy | null
  globalSkills?: string[]
  agentSkills?: string[]
  complete?: boolean
  toolNames?: string[]
  /** `configuredServers()` 交出的配置名册（默认空：模拟 loader/manager 都读不到）。 */
  configuredServers?: string[]
  /**
   * `restrict` 的 disposer 被调用时抛错（真实里 `release()` 同步 emit `tools/change`，第三方监听器会炸）：
   * 钉 `applyRound` 把 `onReleaseError` 接上了。
   */
  rejectRestrictRelease?: boolean
  /** 这些名字在清单里带官方路径（`@deepseek-ai` 作用域），见 `makeSkills`。 */
  officialPaths?: readonly string[]
  /** 让快照不带 `complete` 字段，见 `makeSkills` 的同名选项。 */
  omitComplete?: boolean
  /** 这些名字的 `skills.get` 抛错（注册表坏了，而不是「找不到定义」）：必须只跳过这个名字、不动已贴好的封条。 */
  getThrows?: readonly string[]
  /** 让 `restrict` 抛错（层竞态、正在 dispose）：这一轮落地失败、状态不动，错误照常记进日志。 */
  restrictError?: string
  /** 宿主 tools 面读不到 `names().restrictable`（替身返回空对象）⇒ 读不到可收窄集。 */
  toolFaceMissing?: boolean
  /** 前 N 次快照报 `complete: false`，见 `makeSkills` 的同名选项。 */
  incompleteCalls?: number
  /** 该 Agent 的 `session.header.cwd`；传 `''` 表示「没有工作区」（见 `cwdOf`）。 */
  cwd?: string
  /** 注入 `agent.ctx.get` 与根 `getService` 的服务表（如 `workingDirectory`、`execHostPolicy`）。 */
  services?: Record<string, unknown>
  /** skill shadow 的 disposer 释放时抛错：钉住 `releaseOne` 自己那句告警文案。 */
  shadowReleaseError?: boolean
  /** 这些名字的 `scoped.register` 抛错（读到了但贴不上）：只跳过这一个名字，其余封条照常写回 `state`。 */
  registerThrows?: readonly string[]
} = {}) {
  const services: Record<string, unknown> = { ...(options.services ?? {}) }
  const agent = makeAgent('a1', options.cwd ?? '/proj', services)
  const state = {
    global: options.global ?? EMPTY_POLICY,
    workspace: options.workspace ?? null,
    fail: false,
  }
  const store = makeStore(state)

  const shadowCalls: string[] = []
  /* 每次 `scoped.register` 尝试（含失败）；`shadowCalls` 去重、看不到重试。 */
  const registerAttempts: string[] = []
  const registerScopes: unknown[] = []
  /** 已被成功遮蔽的名字：仍在快照清单里，只是 `modelInvocable` 变 false。 */
  const shadowed = new Set<string>()
  /** 被「别的插件」抢先注册、导致我们的注册被同层先到先得静默丢弃的名字。 */
  const rejectedShadowNames = new Set<string>()
  const restrictCalls: Array<{ deny: string[] }> = []
  const released: string[] = []
  const restrictReleased: string[] = []
  const warn = vi.fn()

  // skills 服务：`get` 返回完整定义（含 content），供 shadow 原样复制。
  const definitions: Record<string, Record<string, unknown>> = {}
  const verifyCalls: Array<Partial<SkillLookup>> = []
  const baseSkills = makeSkills({
    global: options.globalSkills ?? ['demo'],
    agent: options.agentSkills ?? ['demo'],
    ...(options.complete === undefined ? {} : { complete: options.complete }),
    ...(options.omitComplete === undefined ? {} : { omitComplete: options.omitComplete }),
    ...(options.incompleteCalls === undefined ? {} : { incompleteCalls: options.incompleteCalls }),
    // 传宿主实体本身：替身的 snapshot 只认它才读 agent 层（`fire` 会经 `asAgentLike` 重包它）。
    hostScope: agent,
    shadowed,
    verifyCalls,
    ...(options.officialPaths === undefined ? {} : { officialPaths: options.officialPaths }),
  })
  // 记录 `get` 的实参：空 cwd 时必须整个省略 `cwd`，否则宿主把 `''` 解析成进程当前目录。
  const getCalls: Array<{ skillName: string; cwd?: string | undefined }> = []
  const skills = {
    snapshot: baseSkills.snapshot,
    get: async (skillName: string, call?: { cwd?: string; scope?: unknown }) => {
      getCalls.push({ skillName, cwd: call?.cwd })
      if (options.getThrows?.includes(skillName) === true) {
        throw new Error(`registry exploded: ${skillName}`)
      }
      return definitions[skillName] ?? fullDefinition(skillName)
    },
  } as unknown as SkillsServiceLike

  // 预置完整定义（含 name 与 content）：shadow 会原样复制，缺 name 会让替身记成 'undefined'。
  for (const name of options.agentSkills ?? ['demo']) definitions[name] = fullDefinition(name)
  for (const name of options.globalSkills ?? ['demo']) definitions[name] = definitions[name] ?? fullDefinition(name)

  // 可变：用例在事件之间往工具面里加名字，模拟「同一 server 新长出一个工具」。
  const toolNames: string[] = options.toolNames ?? ['mcp__gbrain__search']
  const toolList = (): Array<{ name: string }> => toolNames.map((toolName) => ({ name: toolName }))
  // `toolFaceMissing` 模拟 `names()` 读不到（`restrictableNamesOf === null` ⇒ 整轮放弃），
  // 它与清单不完整共用同一份单次重读预算。
  const tools: McpToolFace = options.toolFaceMissing === true
    ? ({} as McpToolFace)
    : { getAll: toolList, names: () => ({ restrictable: new Set(toolList().map((tool) => tool.name)) }) }

  /** prompt 段落替身：记账每次注册与每次释放。真实实现同名注册是覆盖、释放按 registration 实例 `splice`，按名字记账即可。 */
  const promptSections: Array<{
    name: string
    order: number
    text: () => string
    replacement?: string
    interpolate?: boolean
  }> = []
  const promptReleased: string[] = []

  const states = new AgentStates()
  const scoped = {
    // 第二个实参承重：真实实现用它解析作用域（惰性读 `agent.ctx.get('skills')`），
    // 替身记录它，用例才能断言「谁被传进来了」。
    register: (definition: Record<string, unknown>, scopeAgent?: unknown) => {
      const skillName = String(definition['name'])
      registerAttempts.push(skillName)
      registerScopes.push(scopeAgent)
      // 按名去重累加，不依赖上一次调用的数组形状（逐个注册或批量一次时 `includes` 式记账会失真）。
      if (!shadowCalls.includes(skillName)) shadowCalls.push(skillName)
      // 宿主拒绝这一层注册（层竞态 / 名字非法等）：只有这一个名字失败。
      if (options.registerThrows?.includes(skillName) === true) {
        throw new Error(`register boom: ${skillName}`)
      }
      // 同层先到先得：被顶掉的注册返回 no-op disposer，且不生效。
      if (rejectedShadowNames.has(skillName)) return () => {}
      shadowed.add(skillName)
      return () => {
        // 释放失败时什么都没撤（宿主 undo 抛错即中断），所以 `shadowed` 要留着：只记 warn、不改状态。
        if (options.shadowReleaseError === true) throw new Error('shadow undo boom')
        shadowed.delete(skillName)
        released.push(skillName)
      }
    },
  }

  const rounds: number[] = []
  /** 让 `configuredServers()` 抛错：名册两路都失手时的情形。 */
  let rosterFails = false
  const deps: HookDeps = {
    store: store as unknown as HookDeps['store'],
    states,
    skills,
    tools,
    getService: { get: (serviceName: string) => services[serviceName] },
    configuredServers: async () => {
      // 每轮 `planRound` 都要问一次名册：用它当「这一轮 drain 已经跑过」的信号。
      rounds.push(1)
      if (rosterFails) throw new Error('roster exploded')
      return (options.configuredServers ?? []).map((name) => ({ name, toolLoading: null }))
    },
    scoped,
    scopedTools: {
      restrict: (filter) => {
        if (options.restrictError !== undefined) {
          // 落地前抛：与真实 `restrict` 一致，失败时连记账都不发生。
          throw new Error(options.restrictError)
        }
        restrictCalls.push(filter)
        return () => {
          if (options.rejectRestrictRelease === true) {
            // 先记账再抛：真实场景里底层层已被撤掉，抛的只是监听器异常。
            for (const toolName of filter.deny) restrictReleased.push(toolName)
            throw new Error('listener boom')
          }
          for (const toolName of filter.deny) restrictReleased.push(toolName)
        }
      },
    },
    prompt: {
      section: (definition) => {
        promptSections.push(definition)
        return () => {
          promptReleased.push(definition.name)
        }
      },
      // 真实宿主返回 `SECTION_ORDERS.MCP_SERVERS`（3100）：让「排序值来自宿主」在断言里可见。
      sectionOrder: () => 3100,
    },
    logger: { warn },
  }

  return {
    deps,
    agent,
    states,
    state,
    shadowCalls,
    registerAttempts,
    registerScopes,
    verifyCalls,
    getCalls,
    shadowed,
    rejectedShadowNames,
    rejectShadow: (name: string) => rejectedShadowNames.add(name),
    restrictCalls,
    released,
    restrictReleased,
    promptSections,
    promptReleased,
    toolNames,
    rounds,
    failRoster: () => {
      rosterFails = true
    },
    warn,
  }
}


/** 触发事件并等每个监听器返回的 promise（`await` 一个数组不会等里面的 promise）。 */
async function fire(ctx: FakeContext, event: string, ...args: unknown[]): Promise<void> {
  await Promise.all(emitEvent(ctx, event, ...args))
}

/** 真实 cordis 事件面：`emit` 的键是精确字符串，用窄接口读出来避开宿主 Events 类型声明。 */
interface RealEmitter {
  emit(event: string, ...args: unknown[]): unknown
}

describe('installAgentHooks', () => {
  it('registers the hooks on agent/created, agent/disposed, session/event, skills/change and tools/change', () => {
    const ctx = makeFakeCtx()
    const { deps } = makeHarness()
    installAgentHooks(ctx, deps)
    // skills/tools 事件名带斜杠，与会话目录变化事件必须与宿主 emit 逐字一致（点号会静默收不到）。
    expect([...ctx.listeners.keys()].sort()).toEqual([
      'agent/created',
      'agent/disposed',
      'session/event',
      'skills/change',
      'tools/change',
    ])
  })

  it('re-applies when workspace-root/change moves the working directory', async () => {
    const ctx = makeFakeCtx()
    let cwd = '/default'
    const workingDirectory = { get: () => cwd, host: () => undefined, ensure: async () => cwd }
    const harness = makeHarness({ services: { workingDirectory } })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    const baseRounds = harness.rounds.length
    expect(baseRounds).toBeGreaterThanOrEqual(1)
    expect(harness.verifyCalls[0]?.cwd).toBe('/default')

    cwd = '/moved'
    await fire(ctx, 'session/event', { id: 'a1' }, { type: 'workspace-root/change', data: { cwd: '/moved' } })

    await vi.waitFor(() => expect(harness.rounds.length).toBeGreaterThan(baseRounds))
    await vi.waitFor(() => expect(harness.verifyCalls.some((call) => call.cwd === '/moved')).toBe(true))
  })

  it('does not re-apply for the workspace-root/change that ensure emits for the directory it just planned', async () => {
    const ctx = makeFakeCtx()
    const workingDirectory = {
      get: () => '/default',
      host: () => undefined,
      ensure: async () => {
        // 宿主 ensure 在 projection 缺失时会自己提交一条 workspace-root/change。
        await fire(ctx, 'session/event', { id: 'a1' }, { type: 'workspace-root/change', data: { cwd: '/default' } })
        return '/default'
      },
    }
    const harness = makeHarness({ services: { workingDirectory } })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    const rounds = harness.rounds.length
    const calls = harness.verifyCalls.length

    await Promise.resolve()
    expect(harness.rounds).toHaveLength(rounds)
    expect(harness.verifyCalls).toHaveLength(calls)
  })

  it('forwards host, hostIsOnlyMachine and the creation signal into every skill lookup', async () => {
    const ctx = makeFakeCtx()
    const controller = new AbortController()
    const ensure = vi.fn()
    const workingDirectory = {
      host: () => ({ id: 'remote', cwd: '/remote' }),
      get: () => '/remote',
      ensure,
    }
    const execHostPolicy = { canSwitchHosts: () => false }
    const harness = makeHarness({
      workspace: { skills: { demo: false }, mcps: {} },
      services: { workingDirectory, execHostPolicy },
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session', signal: controller.signal })

    expect(harness.verifyCalls.length).toBeGreaterThan(0)
    for (const call of harness.verifyCalls) {
      expect(call.cwd).toBe('/remote')
      expect(call.host).toBe('remote')
      expect(call.hostIsOnlyMachine).toBe(true)
      expect(call.signal).toBe(controller.signal)
    }
    expect(ensure).not.toHaveBeenCalled()
  })

  it('deduplicates a remote workspace-root/change by host id and host cwd, not by the session cwd', async () => {
    const ctx = makeFakeCtx()
    let place = { id: 'remote', cwd: '/remote-a' }
    const workingDirectory = {
      host: () => place,
      get: () => '/session-a',
      ensure: vi.fn(),
    }
    const harness = makeHarness({
      workspace: { skills: { demo: false }, mcps: {} },
      services: { workingDirectory },
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    const rounds = harness.rounds.length
    const calls = harness.verifyCalls.length

    // 会话记录目录与远端工作目录不同：事件按 host 的 id + cwd 比较，位置没变就不重跑。
    await fire(ctx, 'session/event', { id: 'a1' }, {
      type: 'workspace-root/change',
      data: { cwd: '/session-a', host: { id: 'remote', cwd: '/remote-a' } },
    })
    await Promise.resolve()
    expect(harness.rounds).toHaveLength(rounds)
    expect(harness.verifyCalls).toHaveLength(calls)

    // 只换 host 的工作目录（会话 cwd 不变）：这是真实变化，必须重跑并采用新 host cwd。
    place = { id: 'remote', cwd: '/remote-b' }
    await fire(ctx, 'session/event', { id: 'a1' }, {
      type: 'workspace-root/change',
      data: { cwd: '/session-a', host: { id: 'remote', cwd: '/remote-b' } },
    })
    await vi.waitFor(() => expect(harness.rounds.length).toBeGreaterThan(rounds))
    await vi.waitFor(() =>
      expect(harness.verifyCalls.some((call) => call.host === 'remote' && call.cwd === '/remote-b')).toBe(true),
    )
  })

  it('uses the newest creation signal for the next round when another request arrives in flight', async () => {
    const ctx = makeFakeCtx()
    let releaseFirst: (() => void) | undefined
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const ensure = vi.fn(async (_agent: unknown, _signal?: AbortSignal) => {
      if (ensure.mock.calls.length === 1) await firstGate
      return '/proj'
    })
    const harness = makeHarness({
      workspace: { skills: { demo: false }, mcps: {} },
      services: { workingDirectory: { host: () => undefined, ensure } },
    })
    installAgentHooks(ctx, harness.deps)
    const first = new AbortController()
    const second = new AbortController()

    const created = fire(ctx, 'agent/created', { agent: harness.agent, source: 'session', signal: first.signal })
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledTimes(1))
    const again = fire(ctx, 'agent/created', { agent: harness.agent, source: 'session', signal: second.signal })
    await Promise.resolve()
    releaseFirst?.()
    await Promise.all([created, again])

    expect(ensure.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(ensure.mock.calls[0]?.[1]).toBe(first.signal)
    expect(ensure.mock.calls[1]?.[1]).toBe(second.signal)
  })

  it('keeps skills.snapshot within the creation and steady-round budgets', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({ workspace: { skills: { demo: false }, mcps: {} } })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.rounds.length).toBeGreaterThanOrEqual(2)
    const created = harness.verifyCalls.length
    expect(created).toBeLessThanOrEqual(4)

    await fire(ctx, 'tools/change')
    const perRound = harness.verifyCalls.length - created
    expect(perRound).toBeLessThanOrEqual(2)
  })

  it('transfers an ambiguous tool to a shorter server without exposing it', async () => {
    const ctx = makeFakeCtx()
    const name = 'mcp__foo__bar__x'
    const configured = ['foo', 'foo__bar']
    const h = makeHarness({
      workspace: { skills: {}, mcps: { foo: false, foo__bar: false } },
      configuredServers: configured, toolNames: [name],
    })
    const counts: number[] = []
    const layers = new Set<Set<string>>()
    const count = () => counts.push([...layers].filter(layer => layer.has(name)).length)
    h.deps.scopedTools.restrict = ({ deny }) => {
      const layer = new Set(deny)
      layers.add(layer)
      count()
      return () => { layers.delete(layer); count() }
    }
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    configured.pop()
    h.state.workspace = { skills: {}, mcps: { foo: false } }
    await hooks.reapply()
    expect(counts).toEqual([1, 2, 1])
    hooks.stopAll()
  })

  it('bounds steady retries with a new shadow even after timers run', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: {}, mcps: {} } })
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    h.state.workspace = { skills: { demo: false }, mcps: {} }
    const before = h.verifyCalls.length
    const snapshot = h.deps.skills.snapshot
    vi.spyOn(h.deps.skills, 'snapshot').mockImplementationOnce(async lookup => ({
      ...await snapshot(lookup), complete: false,
    }))
    await hooks.reapply()
    expect(h.shadowed.has('demo')).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.verifyCalls.length - before).toBe(2)
    h.shadowed.delete('demo')
    await hooks.reapply()
    expect(h.warn).toHaveBeenCalledWith(expect.stringContaining('遮蔽未生效'))
    expect(h.verifyCalls.length - before).toBe(3)
    hooks.stopAll()
  })

  it('reuses the verification read after a steady restriction change', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: { gbrain: false } } })
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    const before = h.verifyCalls.length
    h.toolNames.push('mcp__gbrain__more')
    await fire(ctx, 'tools/change')
    expect(h.states.inspect('a1')?.deniedTools).toContain('mcp__gbrain__more')
    expect(h.verifyCalls.length - before).toBe(2)
    hooks.stopAll()
  })

  it('reloads policy if the directory changes during a steady policy read', async () => {
    const ctx = makeFakeCtx()
    let cwd = '/one'
    const h = makeHarness({ services: { workingDirectory: { get: () => cwd, ensure: async () => cwd } } })
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    const load = h.deps.store.loadWorkspace.bind(h.deps.store)
    h.deps.store.loadWorkspace = async (path) => {
      if (cwd === '/one') {
        cwd = '/two'
        await fire(ctx, 'session/event', { id: 'a1' }, { type: 'workspace-root/change', data: { cwd } })
      }
      return { ...await load(path), policy: { skills: { demo: path !== '/two' }, mcps: {} } }
    }
    await hooks.reapply()
    expect(h.shadowed.has('demo')).toBe(true)
  })

  it('uses the directory restored by ensure without an extra creation snapshot', async () => {
    const ctx = makeFakeCtx()
    let cwd = '/default'
    const workingDirectory = {
      get: () => cwd,
      ensure: async () => {
        cwd = '/restored'
        return cwd
      },
    }
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: {} }, services: { workingDirectory } })
    const load = vi.spyOn(h.deps.store, 'loadWorkspace')
    installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    expect(h.verifyCalls.length).toBeLessThanOrEqual(4)
    expect(load).toHaveBeenNthCalledWith(1, '/restored')
    expect(h.shadowed.has('demo')).toBe(true)
  })

  it('bounds incomplete retries when ensure fails and get has no projection', async () => {
    const ctx = makeFakeCtx()
    let calls = 0
    const workingDirectory = {
      // 给回归时的微任务循环设上限，否则超时定时器也不会运行。
      get: () => calls > 6 ? '/proj' : null,
      ensure: async () => { calls++; throw new Error('offline') },
    }
    const h = makeHarness({ complete: false, services: { workingDirectory } })
    installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    expect(h.verifyCalls).toHaveLength(2)
    expect(calls).toBe(2)
  })

  it('finishes creation even when the projection getter throws', async () => {
    const ctx = makeFakeCtx()
    const workingDirectory = {
      get: () => { throw new Error('offline') },
      ensure: async () => {
        await fire(ctx, 'session/event', { id: 'a1' }, { type: 'workspace-root/change', data: { cwd: '/proj' } })
        return '/proj'
      },
    }
    const h = makeHarness({ services: { workingDirectory } })
    installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    expect(h.rounds).toHaveLength(2)
  })

  it('lets the new instance run the deferred verification after adoption', async () => {
    const ctx = makeFakeCtx()
    const nextCtx = makeFakeCtx()
    let cwd = '/first'
    const h = makeHarness({
      workspace: { skills: { demo: false }, mcps: {} },
      services: { workingDirectory: { get: () => cwd, ensure: async () => cwd } },
    })
    const root = {}
    const hooks = installAgentHooks(ctx, { ...h.deps, states: new AgentStates(root), isHmrReloading: () => true })
    const next = installAgentHooks(nextCtx, {
      ...h.deps, states: new AgentStates(root),
      getService: { get: name => name === 'agents' ? { list: () => [h.agent] } : h.deps.getService.get(name) },
    })
    const snapshot = h.deps.skills.snapshot
    h.deps.skills.snapshot = async options => {
      const n = h.verifyCalls.length
      if (n === 0) {
        hooks.stopAll()
        void next.reapplyLiveAgents()
      } else if (n < 3) {
        cwd = '/moved-' + n
        await fire(nextCtx, 'session/event', { id: 'a1' }, { type: 'workspace-root/change', data: { cwd } })
      }
      return snapshot(options)
    }
    await fire(ctx, 'agent/created', { agent: h.agent })
    expect(h.shadowed.has('demo')).toBe(true)
    expect(h.verifyCalls).toHaveLength(4)
    await new Promise(resolve => setTimeout(resolve, 0))
    next.stopAll()
    expect(h.verifyCalls).toHaveLength(5)
  })

  it('warns about incomplete verification without dropping the shadow', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: {} } })
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    const snapshot = h.deps.skills.snapshot
    vi.spyOn(h.deps.skills, 'snapshot').mockImplementationOnce(snapshot)
      .mockResolvedValueOnce({ skills: [], complete: false })
    await hooks.reapply()
    expect(h.warn).toHaveBeenCalledWith(expect.stringContaining('复验失败：清单不完整'))
    expect(h.shadowed.has('demo')).toBe(true)
    hooks.stopAll()
  })

  it('keeps missing shadows across a registry round trip and retries a failed release', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: {} } })
    const first = Object.assign(h.deps.skills, { layers: {} })
    const empty = { ...first, layers: {}, snapshot: async () => ({ complete: true, skills: [] }) }
    const register = h.deps.scoped.register
    const release = vi.fn().mockImplementationOnce(() => { throw new Error('retry') })
    h.deps.scoped.register = (...args) => {
      const dispose = register(...args)
      return () => { release(); dispose() }
    }
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    h.deps.skills = empty
    await hooks.reapply()
    expect(release).not.toHaveBeenCalled()
    h.deps.skills = first
    await hooks.reapply()
    expect(h.registerAttempts).toEqual(['demo'])
    h.deps.skills = empty
    await hooks.reapply()
    expect(release).not.toHaveBeenCalled()
    h.state.workspace = { skills: {}, mcps: {} }
    await hooks.reapply()
    expect(release).toHaveBeenCalledTimes(1)
    expect(h.shadowed.has('demo')).toBe(true)
    await hooks.reapply()
    expect(release).toHaveBeenCalledTimes(2)
    expect(h.shadowed.has('demo')).toBe(false)
    hooks.stopAll()
  })

  it('keeps the original shadow if the preset switches back during verification', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: {} } })
    const first = Object.assign(h.deps.skills, { layers: {} })
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    let reads = 0
    h.deps.skills = { ...first, layers: {}, snapshot: async options => {
      if (++reads === 2) h.deps.skills = first
      return first.snapshot(options)
    } } as typeof first
    const original = h.deps.scoped.register
    const removed: string[] = []
    h.deps.scoped.register = () => () => { removed.push('second') }
    await hooks.reapply()
    expect(reads).toBe(2)
    expect(h.released).toEqual([])
    expect(removed).toEqual(['second'])
    h.deps.scoped.register = original
    hooks.stopAll()
  })

  it('preserves hidden loader information when a different tool registry is discarded', async () => {
    const ctx = makeFakeCtx()
    const loader = 'mcp__foo__load_tools'
    const h = makeHarness({ workspace: { skills: {}, mcps: { foo: false } }, toolNames: [loader] })
    const first = Object.assign(h.deps.tools, { layers: {} })
    first.getRegistration = () => ({ description: 'Add tools from MCP server foo to your tool list.' })
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    first.getRegistration = () => undefined
    h.deps.tools = Object.assign({ names: () => ({ restrictable: new Set<string>() }) }, { layers: {} })
    vi.spyOn(h.deps, 'configuredServers').mockImplementationOnce(async () => {
      h.deps.tools = first
      return []
    })
    await hooks.reapply()
    expect(h.states.inspect('a1')?.onDemandServers).toEqual(['foo'])
    hooks.stopAll()
  })

  it('discards a read if preset layers change before registration', async () => {
    const ctx = makeFakeCtx()
    const root = new Context()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: {} } })
    const agent = createScope(root, h.agent)
    h.agent.ctx = agent.ctx
    const first = new SkillRegistry(new Context())
    const second = new SkillRegistry(new Context())
    let current = first
    const releases = [first, second].map(registry => registry.register({
      name: 'demo', description: 'demo', source: 'runtime', content: 'base',
    }))
    const presets = { serviceFor: (_scope: unknown, key: string) => key === 'skills' ? current : undefined }
    const configuredServers = vi.spyOn(h.deps, 'configuredServers')
    const hooks = installAgentHooks(ctx, {
      ...h.deps, configuredServers, getService: { get: name => name === 'agentPresets' ? presets : undefined },
    })
    await fire(ctx, 'agent/created', { agent: h.agent })
    const lookup = { scope: h.agent, cwd: '/proj' }
    expect((await first.snapshot(lookup)).skills[0]?.invocation.modelInvocable).toBe(false)
    configuredServers.mockImplementationOnce(async () => {
      current = second
      return []
    })
    await hooks.reapply()
    expect(current).toBe(second)
    expect((await second.snapshot(lookup)).skills[0]?.invocation.modelInvocable).toBe(false)
    expect((await first.snapshot(lookup)).skills[0]?.invocation.modelInvocable).toBe(true)
    hooks.stopAll()
    releases.forEach(release => release())
    await agent.dispose()
  })

  it('reinstalls seals for a replacement skill and tool registry during HMR', async () => {
    const ctx = makeFakeCtx()
    const root = new Context()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: { gbrain: false } } })
    const agent = createScope(root, h.agent)
    h.agent.ctx = agent.ctx
    const registries = [new SkillRegistry(new Context()), new SkillRegistry(new Context())]
    const releases = registries.map(registry => registry.register({
      name: 'demo', description: 'demo', source: 'runtime', content: 'base',
    }))
    const hookDeps = (registry: SkillRegistry) => ({
      ...h.deps, states: new AgentStates(root),
      skills: getTraceable(agent.ctx, registry) as unknown as SkillsServiceLike,
      tools: { ...h.deps.tools, layers: {} },
      getService: { get: (name: string) => name === 'agentPresets' ? { serviceFor: (_scope: unknown, key: string) => key === 'skills' ? registry : undefined } : name === 'agents' ? { list: () => [h.agent] } : undefined },
    })
    const hooks = installAgentHooks(ctx, { ...hookDeps(registries[0]!), isHmrReloading: () => true })
    await fire(ctx, 'agent/created', { agent: h.agent })
    hooks.stopAll()
    const next = installAgentHooks(makeFakeCtx(), hookDeps(registries[1]!))
    await next.reapplyLiveAgents()
    const lookup = { scope: h.agent, cwd: '/proj' }
    expect((await registries[1]!.snapshot(lookup)).skills[0]?.invocation.modelInvocable).toBe(false)
    expect(h.restrictCalls).toHaveLength(2)
    expect(h.restrictReleased).toHaveLength(1)
    next.stopAll()
    releases.forEach(release => release())
    await agent.dispose()
  })

  it('finishes the first installation before announcing creation during HMR', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: { gbrain: false } } })
    h.deps.isHmrReloading = () => true
    const hooks = installAgentHooks(ctx, h.deps)
    const snapshot = h.deps.skills.snapshot
    vi.spyOn(h.deps.skills, 'snapshot').mockImplementationOnce((options) => {
      hooks.stopAll()
      return snapshot(options)
    })
    await fire(ctx, 'agent/created', { agent: h.agent })
    const beforeAdoption = [h.restrictCalls.length, h.shadowed.size, h.promptSections.length]
    const next = installAgentHooks(makeFakeCtx(), {
      ...h.deps, states: new AgentStates(), isHmrReloading: () => false,
      getService: { get: (name) => name === 'agents' ? { list: () => [h.agent] } : undefined },
    })
    await next.reapplyLiveAgents()
    next.stopAll()
    expect(beforeAdoption).toEqual([1, 1, 1])
    expect(h.restrictCalls).toHaveLength(1)
  })

  it.each(['dispose', 'retry'])('retains an unreadable live handoff until %s', async action => {
    const root = {}
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: { gbrain: false } } })
    const hooks = installAgentHooks(ctx, { ...h.deps, states: new AgentStates(root), isHmrReloading: () => true })
    await fire(ctx, 'agent/created', { agent: h.agent })
    hooks.stopAll()
    let broken = true
    Object.defineProperty(h.agent.session, 'header', { get() {
      if (broken) throw new Error('unreadable')
      return { cwd: '/proj' }
    } })
    const nextCtx = makeFakeCtx()
    const next = installAgentHooks(nextCtx, {
      ...h.deps, states: new AgentStates(root),
      getService: { get: name => name === 'agents' ? { list: () => [h.agent] } : undefined },
    })
    await next.reapplyLiveAgents()
    expect(h.released).toEqual([])
    expect(h.restrictReleased).toEqual([])
    if (action === 'dispose') {
      await fire(nextCtx, 'agent/disposed', { agent: h.agent })
      expect(h.released).toEqual(['demo'])
      expect(h.restrictReleased).toHaveLength(1)
      expect(h.promptReleased).toEqual(['mcp:gbrain'])
      next.stopAll()
      return
    }
    broken = false
    h.toolNames.push('mcp__gbrain__late')
    await next.reapply()
    expect(h.restrictCalls.at(-1)?.deny).toContain('mcp__gbrain__late')
    next.stopAll()
  })

  it.each(['dispose', 'unload'])('cleans unclaimed seals after failed enumeration on %s', async (exit) => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: { gbrain: false } } })
    const root = {}
    const hooks = installAgentHooks(ctx, { ...h.deps, states: new AgentStates(root), isHmrReloading: () => true })
    await fire(ctx, 'agent/created', { agent: h.agent })
    hooks.stopAll()
    const nextCtx = makeFakeCtx()
    const next = installAgentHooks(nextCtx, {
      ...h.deps, states: new AgentStates(root),
      getService: { get: () => ({ list: () => { throw new Error('offline') } }) },
    })
    await next.reapplyLiveAgents()
    expect(h.released).toEqual([])
    if (exit === 'dispose') await fire(nextCtx, 'agent/disposed', { agent: h.agent })
    else next.stopAll()
    expect(h.released).toEqual(['demo'])
    expect(h.promptReleased).toEqual(['mcp:gbrain'])
    next.stopAll()
    expect(h.restrictReleased).toHaveLength(1)
  })

  it.each(['save', 'tools/change', 'skills/change'])('retries failed HMR enumeration on %s', async (event) => {
    const root = {}
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: {}, mcps: { gbrain: false } } })
    const hooks = installAgentHooks(ctx, { ...h.deps, states: new AgentStates(root), isHmrReloading: () => true })
    await fire(ctx, 'agent/created', { agent: h.agent })
    hooks.stopAll()
    const nextCtx = makeFakeCtx()
    const list = vi.fn(() => [h.agent]).mockImplementationOnce(() => { throw new Error('offline') })
    const next = installAgentHooks(nextCtx, {
      ...h.deps, states: new AgentStates(root),
      getService: { get: name => name === 'agents' ? { list } : undefined },
    })
    await next.reapplyLiveAgents()
    h.toolNames.push('mcp__gbrain__late')
    if (event === 'save') await next.reapply()
    else await fire(nextCtx, event)
    expect(list).toHaveBeenCalledTimes(2)
    expect(h.restrictCalls.at(-1)?.deny).toContain('mcp__gbrain__late')
    next.stopAll()
  })

  it.each([true, false])('discards a stale snapshot when the remote host changes (event: %s)', async (notify) => {
    const ctx = makeFakeCtx()
    let host = { id: 'a', cwd: '/old' }
    const workingDirectory = { host: () => host, get: () => '/session' }
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: {} }, services: { workingDirectory } })
    const snapshot = h.deps.skills.snapshot
    vi.spyOn(h.deps.skills, 'snapshot').mockImplementationOnce(async (options) => {
      host = { id: 'b', cwd: '/new' }
      if (notify) await fire(ctx, 'session/event', { id: 'a1' }, { type: 'workspace-root/change', data: { cwd: '/session', host } })
      return snapshot(options)
    })
    installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    expect(h.getCalls.map((call) => call.cwd)).toEqual(['/new'])
    expect(h.verifyCalls.length).toBeLessThanOrEqual(4)
  })

  it('does not register a definition fetched from a host that just changed', async () => {
    const ctx = makeFakeCtx()
    let host = { id: 'a', cwd: '/old' }
    const workingDirectory = { host: () => host, get: () => '/session' }
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: {} }, services: { workingDirectory } })
    const skills = h.deps.skills as ShadowSkillsFace
    vi.spyOn(skills, 'get').mockImplementationOnce(async () => {
      host = { id: 'b', cwd: '/new' }
      await fire(ctx, 'session/event', { id: 'a1' }, { type: 'workspace-root/change', data: { cwd: '/session', host } })
      return { ...fullDefinition('demo'), content: 'obsolete' }
    })
    const register = vi.spyOn(h.deps.scoped, 'register')
    installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0]?.[0]['content']).toBe('body')
    expect(h.verifyCalls.length).toBeLessThanOrEqual(4)
  })

  it.each([false, true])('preserves an unfinished creation across HMR (reload again: %s)', async (again) => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: { gbrain: false } } })
    const root = {}
    const hooks = installAgentHooks(ctx, { ...h.deps, states: new AgentStates(root), isHmrReloading: () => true })
    const next = installAgentHooks(makeFakeCtx(), {
      ...h.deps, states: new AgentStates(root), isHmrReloading: () => again,
      getService: { get: (name) => name === 'agents' ? { list: () => [h.agent] } : undefined },
    })
    const snapshot = h.deps.skills.snapshot
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    vi.spyOn(h.deps.skills, 'snapshot')
      .mockImplementationOnce((options) => {
        hooks.stopAll()
        void next.reapplyLiveAgents()
        return snapshot(options)
      })
      .mockImplementationOnce(async (options) => {
        if (again) next.stopAll()
        started.resolve()
        await gate.promise
        return snapshot(options)
      })
    let announced = false
    const signal = new AbortController().signal
    const creation = fire(ctx, 'agent/created', { agent: h.agent, signal }).then(() => { announced = true })
    await started.promise
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(announced).toBe(false)
    gate.resolve()
    await creation
    expect(h.shadowed.has('demo')).toBe(true)
    expect(h.restrictCalls).toHaveLength(1)
    expect(h.verifyCalls.length).toBeLessThanOrEqual(4)
    expect(h.verifyCalls.every((call) => call.signal === signal)).toBe(true)
    next.stopAll()
  })

  it('checks previous shadows before changing others even when the next verification is incomplete', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ agentSkills: ['demo', 'other'] })
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    h.state.workspace = { skills: { demo: false }, mcps: {} }
    const snapshot = h.deps.skills.snapshot
    const scans = vi.spyOn(h.deps.skills, 'snapshot')
      .mockImplementationOnce(async opts => ({ ...await snapshot(opts), complete: false }))
    await hooks.reapply()
    expect(scans).toHaveBeenCalledTimes(2)
    expect(h.shadowed.delete('demo')).toBe(true)
    h.state.workspace = { skills: { demo: false, other: false }, mcps: {} }
    scans.mockImplementationOnce(snapshot)
      .mockImplementationOnce(async opts => ({ ...await snapshot(opts), complete: false }))
    await hooks.reapply()
    expect(h.warn).toHaveBeenCalledWith(expect.stringMatching(/遮蔽未生效.*demo/))
    expect(h.shadowed.has('other')).toBe(true)
  })

  it('extends existing deny when a tool arrives during incomplete verification', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: { gbrain: false } } })
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    const snapshot = h.deps.skills.snapshot
    const scans = vi.spyOn(h.deps.skills, 'snapshot').mockImplementationOnce(snapshot)
      .mockImplementationOnce(async options => {
        h.toolNames.push('mcp__gbrain__late')
        h.state.workspace = { skills: {}, mcps: {} }
        emitEvent(ctx, 'tools/change')
        return { ...await snapshot(options), complete: false }
      })
    await hooks.reapply()
    expect(scans).toHaveBeenCalledTimes(2)
    expect(h.states.inspect('a1')?.deniedTools).toEqual([...h.toolNames].sort())
    expect(h.shadowed.has('demo')).toBe(true)
    hooks.stopAll()
  })

  it('checks an invalidated catalog before a release-only targeted round', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: { gbrain: false } } })
    const root = new Context()
    const registry = new SkillRegistry(root)
    const agent = createScope(root, h.agent)
    h.agent.ctx = agent.ctx
    const release = registry.register({ name: 'demo', description: 'demo', source: 'runtime', content: 'demo' })
    let complete = true
    const unregister = registry.registerProvider(() => ({
      name: 'local', list: async () => ({ complete, candidates: [] }), get: async () => undefined,
    }))
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    const snapshot = registry.snapshot
    let calls = 0
    vi.spyOn(registry, 'snapshot').mockImplementation(async function (this: SkillRegistry, options) {
      const result = await snapshot.call(this, options)
      if (++calls === 2) {
        complete = false
        h.state.workspace = { skills: {}, mcps: {} }
        queueMicrotask(() => emitEvent(ctx, 'skills/change'))
      }
      return result
    })
    await hooks.reapply()
    expect(calls).toBe(2)
    expect(h.restrictReleased).toEqual([])
    expect(h.states.inspect('a1')?.sealedSkills).toEqual(['demo'])
    hooks.stopAll()
    unregister()
    release()
    await agent.dispose()
  })

  it('waits for a concurrent policy save when verification exhausted a failed batch', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: {} } })
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    const snapshot = h.deps.skills.snapshot
    let saved: Promise<void> | undefined
    const scans = vi.spyOn(h.deps.skills, 'snapshot')
      .mockImplementationOnce(snapshot)
      .mockImplementationOnce(async options => {
        h.state.workspace = { skills: { demo: false }, mcps: { gbrain: false } }
        saved = hooks.reapply()
        return { ...await snapshot(options), complete: false }
      })
    await hooks.reapply()
    expect(saved).toBeDefined()
    await saved
    expect(h.restrictCalls.at(-1)?.deny).toContain('mcp__gbrain__search')
    expect(scans).toHaveBeenCalledTimes(4)
  })

  it('keeps existing seals if a second scan rejects during a pending change', async () => {
    const ctx = makeFakeCtx()
    let cwd = '/a'
    const h = makeHarness({
      workspace: { skills: { demo: false }, mcps: { gbrain: false } },
      services: { workingDirectory: { get: () => cwd, ensure: async () => cwd } },
    })
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    h.state.workspace = { skills: {}, mcps: {} }
    const snapshot = h.deps.skills.snapshot
    const scans = vi.spyOn(h.deps.skills, 'snapshot')
      .mockImplementationOnce(async options => {
        cwd = '/b'
        return snapshot(options)
      })
      .mockImplementationOnce(async () => {
        emitEvent(ctx, 'tools/change')
        throw new Error('snapshot failed')
      })
    await hooks.reapply()
    expect(scans).toHaveBeenCalledTimes(2)
    expect(h.released).toEqual([])
    expect(h.restrictReleased).toEqual([])
    await hooks.reapply()
    expect(h.released).toEqual(['demo'])
    expect(h.restrictReleased).toHaveLength(1)
  })

  it('bounds creation scans when a retry coincides with a directory switch', async () => {
    const ctx = makeFakeCtx()
    let cwd = '/a'
    const h = makeHarness({
      workspace: { skills: { demo: false }, mcps: {} }, incompleteCalls: 1,
      services: { workingDirectory: { get: () => cwd, ensure: async () => cwd } },
    })
    const register = h.deps.scoped.register
    h.deps.scoped.register = (...args) => {
      const dispose = register(...args)
      emitEvent(ctx, 'skills/change')
      return dispose
    }
    const snapshot = h.deps.skills.snapshot
    h.deps.skills.snapshot = async (options) => {
      if (h.verifyCalls.length === 1) {
        cwd = '/b'
        await fire(ctx, 'session/event', { id: 'a1' }, { type: 'workspace-root/change', data: { cwd } })
      }
      return snapshot(options)
    }
    installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    expect(h.shadowed.has('demo')).toBe(true)
    expect(h.getCalls[0]?.cwd).toBe('/b')
    expect(h.verifyCalls.length).toBeLessThanOrEqual(4)
  })

  it('keeps the original deny until its owner is enabled despite a new longer prefix', async () => {
    const ctx = makeFakeCtx()
    const tool = 'mcp__foo__bar__search'
    const loader = 'mcp__foo__bar__load_tools'
    const h = makeHarness({
      workspace: { skills: {}, mcps: { foo: false } }, configuredServers: ['foo'], toolNames: [tool],
    })
    h.deps.tools.getRegistration = (name) => name === loader
      ? { description: 'Add tools from MCP server foo__bar to your tool list.' } : undefined
    installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    h.toolNames.push(loader)
    await fire(ctx, 'tools/change')
    expect(h.states.inspect('a1')?.deniedTools).toEqual([tool])
    expect(h.restrictReleased).toEqual([])
    h.state.workspace = { skills: {}, mcps: { foo: true } }
    await fire(ctx, 'tools/change')
    expect(h.restrictReleased).toEqual([tool])
  })

  it('reserves verification after an incomplete scan and a transient definition failure', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({
      workspace: { skills: { demo: false, ghost: false }, mcps: {} },
      agentSkills: ['demo', 'ghost'], incompleteCalls: 1,
    })
    const skills = h.deps.skills as ShadowSkillsFace
    const get = skills.get
    let failed = false
    skills.get = async (name, options) => {
      if (name === 'ghost' && !failed) {
        failed = true
        throw new Error('temporary')
      }
      return get(name, options)
    }
    installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    expect(h.shadowed).toEqual(new Set(['demo', 'ghost']))
    expect(h.verifyCalls.length).toBeLessThanOrEqual(4)
  })

  it.each(['dispose', 'verify', 'reopen'])('applies the latest directory within budget before %s', async action => {
    const ctx = makeFakeCtx()
    let cwd = '/first'
    const h = makeHarness({
      workspace: { skills: { demo: false }, mcps: {} }, incompleteCalls: 1,
      services: { workingDirectory: { get: () => cwd, ensure: async () => cwd } },
    })
    const snapshot = h.deps.skills.snapshot
    h.deps.skills.snapshot = async (options) => {
      const n = h.verifyCalls.length
      if (n === 1 || n === 2) {
        cwd = '/moved-' + n
        await fire(ctx, 'session/event', { id: 'a1' }, { type: 'workspace-root/change', data: { cwd } })
      }
      return snapshot(options)
    }
    const register = h.deps.scoped.register
    h.deps.scoped.register = (...args) => {
      const dispose = register(...args)
      void fire(ctx, 'skills/change')
      return dispose
    }
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    expect(h.getCalls[0]?.cwd).toBe('/moved-2')
    expect(h.shadowed.has('demo')).toBe(true)
    expect(h.verifyCalls).toHaveLength(4)
    if (action === 'dispose') hooks.stopAll()
    if (action === 'reopen') {
      h.state.workspace = { skills: {}, mcps: {} }
      await hooks.reapply()
      expect(h.shadowed.has('demo')).toBe(false)
    }
    const before = h.verifyCalls.length
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(h.verifyCalls).toHaveLength(action === 'verify' ? before + 1 : before)
    expect(h.warn).not.toHaveBeenCalledWith(expect.stringContaining('遮蔽未生效'))
    hooks.stopAll()
  })

  it.each([2, 3])('covers new tools during registration after %i moves without another creation scan', async moves => {
    const ctx = makeFakeCtx()
    let cwd = '/first'
    const h = makeHarness({
      workspace: { skills: { demo: false }, mcps: { gbrain: false } }, incompleteCalls: 1,
      services: { workingDirectory: { get: () => cwd, ensure: async () => cwd } },
    })
    const snapshot = h.deps.skills.snapshot
    h.deps.skills.snapshot = async options => {
      const n = h.verifyCalls.length
      if (n > 0 && n <= moves) {
        cwd = '/moved-' + n
        await fire(ctx, 'session/event', { id: 'a1' }, { type: 'workspace-root/change', data: { cwd } })
      }
      return snapshot(options)
    }
    const register = h.deps.scoped.register
    h.deps.scoped.register = (...args) => {
      const dispose = register(...args)
      h.toolNames.push('mcp__gbrain__late')
      void fire(ctx, 'tools/change')
      void fire(ctx, 'skills/change')
      return dispose
    }
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    expect(h.states.inspect('a1')?.deniedTools).toContain('mcp__gbrain__late')
    expect(h.getCalls[0]?.cwd).toBe('/moved-' + moves)
    expect(h.shadowed.has('demo')).toBe(true)
    expect(h.verifyCalls.length).toBeLessThanOrEqual(4)
    hooks.stopAll()
  })

  it('keeps the winning Agent layer and manual permission after changing local directories', async () => {
    const ctx = makeFakeCtx()
    let cwd = '/a'
    const h = makeHarness({
      workspace: { skills: { demo: false, own: false }, mcps: {} },
      services: { workingDirectory: { get: () => cwd, ensure: async () => cwd } },
    })
    const root = new Context()
    const agent = createScope(root, h.agent)
    h.agent.ctx = agent.ctx
    const registry = new SkillRegistry(root)
    const scoped = getTraceable(agent.ctx, registry)
    const base = { name: 'demo', description: 'demo', source: 'runtime', content: 'parent' }
    const parent = registry.register(base)
    const own = scoped.register({ ...base, content: 'agent', invocation: { userInvocable: false, modelInvocable: true } })
    const candidate = { name: 'own', provider: 'agent-plugin', description: 'own', source: 'custom',
      invocation: { userInvocable: true, modelInvocable: true } }
    let incomplete = false
    let invalidate = () => {}
    const unregister = scoped.registerProvider(control => {
      invalidate = control.invalidate
      return {
        name: candidate.provider,
        list: async () => {
          const complete = !incomplete
          incomplete = false
          return { complete, candidates: [{ ...candidate, rank: 100, locator: 'own' }] }
        },
        get: async (_, options) => ({ ...candidate, content: String(options.cwd) }),
      }
    })
    h.deps.skills = registry as unknown as SkillsServiceLike
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    const lookup = () => ({ cwd, scope: h.agent })
    expect((await registry.get('own', lookup()))?.invocation.modelInvocable).toBe(false)
    cwd = '/b'
    await hooks.reapply()
    const scans = vi.spyOn(registry, 'snapshot')
    invalidate()
    incomplete = true
    await hooks.reapply()
    expect(scans).toHaveBeenCalledTimes(2)
    expect(await registry.get('demo', lookup())).toMatchObject({
      content: 'agent', invocation: { userInvocable: false, modelInvocable: false },
    })
    expect(await registry.get('own', lookup())).toMatchObject({ content: '/b', invocation: { modelInvocable: false } })
    hooks.stopAll()
    unregister()
    own()
    parent()
    await agent.dispose()
  })

  it('isolates a fallback registry when a preset provides an incompatible service', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: {} } })
    const root = new Context()
    const registry = new SkillRegistry(root)
    const agent = createScope(root, h.agent)
    h.agent.ctx = agent.ctx
    const unregister = registry.register({ name: 'demo', description: 'demo', source: 'runtime', content: 'base' })
    h.deps.skills = getTraceable(root, registry) as unknown as SkillsServiceLike
    h.deps.getService = { get: key => key === 'agentPresets'
      ? { serviceFor: (_: unknown, name: string) => name === 'skills' ? {} : undefined } : undefined }
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    const visible = async (scope: object) => (await registry.snapshot({ cwd: '/proj', scope })).skills[0]?.invocation.modelInvocable
    expect(await visible(h.agent)).toBe(false)
    expect(await visible({})).toBe(true)
    hooks.stopAll()
    unregister()
    await agent.dispose()
  })

  it('keeps same-id agents separate until the old object is disposed', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: { gbrain: false } } })
    const replacement = { ...h.agent }
    const root = new Context()
    const registry = new SkillRegistry(root)
    const first = createScope(root, h.agent)
    const second = createScope(root, replacement)
    h.agent.ctx = first.ctx
    replacement.ctx = second.ctx
    const unregister = registry.register({ name: 'demo', description: 'demo', source: 'runtime', content: 'base' })
    h.deps.getService = { get: key => key === 'skills' ? registry : undefined }
    const hooks = installAgentHooks(ctx, h.deps)
    const visible = async (scope: object) => (await registry.snapshot({ cwd: '/proj', scope })).skills[0]?.invocation.modelInvocable
    await fire(ctx, 'agent/created', { agent: h.agent })
    await fire(ctx, 'agent/created', { agent: replacement })
    expect(await visible(replacement)).toBe(false)
    expect(await visible(h.agent)).toBe(false)
    expect(h.restrictCalls).toHaveLength(2)
    await fire(ctx, 'agent/disposed', { agent: h.agent })
    expect(await visible(h.agent)).toBe(true)
    expect(await visible(replacement)).toBe(false)
    expect(h.restrictReleased).toHaveLength(1)
    hooks.stopAll()
    unregister()
    await first.dispose()
    await second.dispose()
  })

  it('retains existing seals when targeted local discovery is incomplete after moving', async () => {
    const ctx = makeFakeCtx()
    let cwd = '/a'
    const h = makeHarness({
      workspace: { skills: { demo: false }, mcps: { gbrain: false } },
      services: { workingDirectory: { get: () => cwd, ensure: async () => cwd } },
    })
    const root = new Context()
    const registry = new SkillRegistry(root)
    const agent = createScope(root, h.agent)
    h.agent.ctx = agent.ctx
    const release = registry.register({ name: 'demo', description: 'demo', source: 'runtime', content: 'demo' })
    let reads = 0
    let armed = false
    const unregister = registry.registerProvider(() => ({
      name: 'local',
      list: async () => {
        if (!armed) return []
        reads++
        if (reads === 2) {
          cwd = '/b'
          h.state.workspace = { skills: { other: false }, mcps: {} }
        }
        return { complete: reads === 2, candidates: [] }
      },
      get: async () => undefined,
    }))
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    armed = true
    await hooks.reapply()
    expect(reads).toBe(3)
    expect(h.states.inspect('a1')?.sealedSkills).toEqual(['demo'])
    expect(h.restrictReleased).toEqual([])
    hooks.stopAll()
    unregister()
    release()
    await agent.dispose()
  })

  it('shares one remote discovery across missing names after exhausting the steady budget', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({
      workspace: { skills: Object.fromEntries(Array.from({ length: 8 }, (_, i) => ['absent-' + i, false])), mcps: {} },
      services: { workingDirectory: { host: () => ({ id: 'one', cwd: '/a' }), get: () => '/session' } },
    })
    const root = new Context()
    const registry = new SkillRegistry(root)
    const agent = createScope(root, h.agent)
    h.agent.ctx = agent.ctx
    let reads = 0
    let armed = false
    const unregister = registry.registerProvider(() => ({
      name: 'remote',
      list: async () => {
        if (!armed) return []
        reads++
        if (reads === 2) emitEvent(ctx, 'skills/change')
        return { complete: reads !== 1, candidates: [] }
      },
      get: async () => undefined,
    }))
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    armed = true
    await hooks.reapply()
    expect(reads).toBe(3)
    hooks.stopAll()
    unregister()
    await agent.dispose()
  })

  it('retains the old deny when installing the new restriction switches the preset back', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: {}, mcps: { gbrain: false } } })
    const first = Object.assign(h.deps.tools, { layers: {} })
    const second = { ...first, layers: {} }
    const events: string[] = []
    h.deps.scopedTools.restrict = () => {
      const name = h.deps.tools === first ? 'a' : 'b'
      events.push(name)
      if (name === 'b') h.deps.tools = first
      return () => { events.push('-' + name) }
    }
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    h.deps.tools = second
    await hooks.reapply()
    expect(events).toEqual(['a', 'b', '-b'])
    hooks.stopAll()
  })

  it('bounds remote discovery, retries incomplete reads and restores the current upstream provider', async () => {
    const ctx = makeFakeCtx()
    let host = { id: 'one', cwd: '/a' }
    const names = Array.from({ length: 8 }, (_, i) => 'demo-' + i)
    const h = makeHarness({
      workspace: { skills: Object.fromEntries(names.map(name => [name, false])), mcps: {} },
      services: { workingDirectory: { host: () => host, get: () => '/session' } },
    })
    const root = new Context()
    const agent = createScope(root, h.agent)
    const registry = new SkillRegistry(root)
    let lists = 0
    let incomplete = false
    const unregister = ['dsh-office', 'my-plugin'].map((provider, i) => registry.registerProvider(() => ({
      name: provider,
      list: async options => {
        if (options.host !== ['one', 'two'][i]) return []
        lists++
        const complete = !incomplete
        incomplete = false
        return { complete, candidates: names.map(name => ({
          name, description: name, source: 'custom', provider, rank: 100, locator: name,
          invocation: { modelInvocable: true, userInvocable: true },
        })) }
      },
      get: async ({ name }) => ({ name, description: name, provider, source: 'custom', content: provider,
        invocation: { modelInvocable: true, userInvocable: true } }),
    })))
    const services = h.deps.getService
    h.agent.ctx = agent.ctx
    h.deps.getService = { get: key => key === 'skills' ? registry : services.get(key) }
    const offChange = root.on('skills/change', () => { void fire(ctx, 'skills/change') })
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    expect(h.states.inspect('a1')?.sealedSkills).toEqual(names)
    expect(lists).toBe(2)
    expect((await registry.get(names[0]!, { scope: h.agent, host: 'one', cwd: '/a', hostIsOnlyMachine: false }))?.content).toBe('dsh-office')
    host = { id: 'two', cwd: '/b' }
    await hooks.reapply()
    const scans = vi.spyOn(registry, 'snapshot')
    incomplete = true
    await hooks.reapply()
    expect(scans).toHaveBeenCalledTimes(2)
    const rows = await readAgentSkills(registry as unknown as SkillsServiceLike,
      { scope: h.agent, host: 'two', cwd: '/b' }, { showOfficialSkills: false })
    expect(rows.rows.map(row => row.provider)).toEqual(names.map(() => 'my-plugin'))
    h.state.workspace = { skills: {}, mcps: {} }
    await hooks.reapply()
    h.state.workspace = { skills: Object.fromEntries([...names, ...names.map(n => 'missing-' + n)].map(n => [n, false])), mcps: {} }
    incomplete = true
    lists = 0
    await hooks.reapply()
    expect(lists).toBe(2)
    expect(h.states.inspect('a1')?.sealedSkills).toEqual(names)
    hooks.stopAll()
    offChange()
    for (const dispose of unregister) dispose()
    await agent.dispose()
  })

  it('preserves the body of a remote Agent-owned runtime skill', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({
      workspace: { skills: { demo: false }, mcps: {} },
      services: { workingDirectory: { host: () => ({ id: 'remote', cwd: '/a' }), get: () => '/session' } },
    })
    const root = new Context()
    const agent = createScope(root, h.agent)
    const registry = new SkillRegistry(root)
    const definition = { name: 'demo', description: 'demo', source: 'runtime', content: 'parent' }
    const parent = registry.register(definition)
    const own = getTraceable(agent.ctx, registry).register({ ...definition, content: 'agent' })
    h.agent.ctx = agent.ctx
    h.deps.skills = registry as unknown as SkillsServiceLike
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    const lookup = { scope: h.agent, host: 'remote', cwd: '/a', hostIsOnlyMachine: false }
    expect(await registry.get('demo', lookup)).toMatchObject({
      content: 'agent', invocation: { modelInvocable: false, userInvocable: true },
    })
    hooks.stopAll()
    own()
    parent()
    await agent.dispose()
  })

  it('keeps a later same-layer runtime registration hidden', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: {} } })
    const root = new Context()
    const agent = createScope(root, h.agent)
    const registry = new SkillRegistry(root)
    const scoped = getTraceable(agent.ctx, registry)
    const definition = { name: 'demo', description: 'demo', source: 'runtime', content: 'base' }
    const unregister = registry.register(definition)
    h.agent.ctx = agent.ctx
    h.deps.skills = scoped as unknown as SkillsServiceLike
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    const late = scoped.register({ ...definition, content: 'late', invocation: { userInvocable: false, modelInvocable: true } })
    const lookup = { scope: h.agent, cwd: '/proj' }
    expect((await registry.snapshot(lookup)).skills[0]?.invocation).toMatchObject({ modelInvocable: false, userInvocable: false })
    await hooks.reapply()
    expect(await registry.get('demo', lookup)).toMatchObject({
      content: 'late', invocation: { userInvocable: false, modelInvocable: false },
    })
    hooks.stopAll()
    expect((await registry.get('demo', lookup))?.content).toBe('late')
    late()
    unregister()
    await agent.dispose()
  })

  it('forgets a removed loader before matching a shorter server with a nested tool name', async () => {
    const ctx = makeFakeCtx()
    const loader = 'mcp__foo__bar__load_tools'
    const h = makeHarness({
      workspace: { skills: {}, mcps: { foo: false } }, configuredServers: ['foo'],
      toolNames: [loader, 'mcp__foo__ping'],
    })
    h.deps.tools.getRegistration = (name) => name === loader
      ? { description: 'Add tools from MCP server foo__bar to your tool list.' } : undefined
    installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    expect(h.states.inspect('a1')?.onDemandServers.includes('foo__bar')).toBe(true)
    h.toolNames.splice(0, 1)
    await fire(ctx, 'tools/change')
    h.toolNames.push('mcp__foo__bar__search')
    await fire(ctx, 'tools/change')
    expect(h.states.inspect('a1')?.deniedTools).toContain('mcp__foo__bar__search')
    expect(h.states.inspect('a1')?.onDemandServers.length).toBe(0)
  })

  it('keeps a skill hidden while manual reads follow the current host and preset', async () => {
    const ctx = makeFakeCtx()
    let host = { id: 'one', cwd: '/a' }
    const h = makeHarness({
      workspace: { skills: { demo: false }, mcps: {} },
      services: { workingDirectory: { host: () => host, get: () => '/session' } },
    })
    const root = new Context()
    const parent = {}
    const preset = createScope(root, parent)
    const agent = createScope(root, h.agent, { parent })
    const registry = new SkillRegistry(root)
    const scoped = getTraceable(agent.ctx, registry)
    const invocation = { modelInvocable: true, userInvocable: true }
    const candidate = { name: 'demo', provider: 'filesystem', source: 'custom', description: 'demo', invocation }
    const unregister = getTraceable(preset.ctx, registry).registerProvider(() => ({
      name: candidate.provider,
      list: async ({ host }) => host === 'absent' ? [] : [{
        ...candidate, rank: 100, locator: 'demo', invocation: { ...invocation, userInvocable: host !== 'two' },
      }],
      get: async (_, options) => ({
        ...candidate, content: `${options.host}:${options.cwd}`,
        invocation: options.host === 'three' ? undefined! : { ...invocation, userInvocable: options.host !== 'two' },
      }),
    }))
    h.agent.ctx = agent.ctx
    h.deps.skills = scoped as unknown as SkillsServiceLike
    h.deps.scoped.register = (item) => scoped.register(item as unknown as Parameters<typeof scoped.register>[0])
    const hooks = installAgentHooks(ctx, h.deps)
    const lookup = () => ({ scope: h.agent, cwd: host.cwd, host: host.id })
    await fire(ctx, 'agent/created', { agent: h.agent })
    expect((await registry.get('demo', lookup()))?.content).toBe('one:/a')
    const scans = vi.spyOn(registry, 'snapshot')
    for (const id of ['two', 'absent', 'three']) {
      scans.mockClear()
      host = { id, cwd: '/b' }
      await fire(ctx, 'session/event', { id: 'a1' }, { type: 'workspace-root/change', data: { cwd: '/session', host } })
      await h.states.record(h.agent).schedule.inFlight
      expect(scans.mock.calls.length).toBeLessThanOrEqual(2)
      expect((await registry.snapshot(lookup())).skills[0]?.invocation).toEqual({
        modelInvocable: false, userInvocable: id === 'three',
      })
      const definition = await registry.get('demo', lookup())
      if (id === 'absent') expect(definition).toBeUndefined()
      else expect(definition).toMatchObject({
        content: `${id}:/b`, provider: 'filesystem', invocation: { modelInvocable: false, userInvocable: id !== 'two' },
      })
    }
    hooks.stopAll()
    expect((await registry.snapshot(lookup())).skills[0]?.invocation.modelInvocable).toBe(true)
    unregister()
    await agent.dispose()
    await preset.dispose()
  })

  it('reloads the session policy even when the remote place stays put', async () => {
    const ctx = makeFakeCtx()
    let cwd = '/a'
    const host = { id: 'remote', cwd: '/remote' }
    const h = makeHarness({ services: { workingDirectory: { host: () => host, get: () => cwd } } })
    const load = vi.spyOn(h.deps.store, 'loadWorkspace')
    installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    cwd = '/b'
    await fire(ctx, 'session/event', { id: 'a1' }, { type: 'workspace-root/change', data: { cwd, host } })
    await h.states.record(h.agent).schedule.inFlight
    expect(load).toHaveBeenCalledWith('/b')
  })

  it('stays within both snapshot budgets after an incomplete first read', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ incompleteCalls: 1, workspace: { skills: { demo: false }, mcps: {} } })
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    const created = h.verifyCalls.length
    expect(h.shadowed.has('demo')).toBe(true)
    const snapshot = h.deps.skills.snapshot
    vi.spyOn(h.deps.skills, 'snapshot').mockImplementationOnce(async (options) => ({
      ...await snapshot(options), complete: false,
    }))
    await hooks.reapply()
    expect(created).toBeLessThanOrEqual(4)
    expect(h.verifyCalls.length - created).toBe(2)
  })

  it('keeps existing shadows when HMR starts during verification', async () => {
    const ctx = makeFakeCtx()
    const h = makeHarness({ workspace: { skills: { demo: false }, mcps: {} } })
    h.deps.isHmrReloading = () => true
    const hooks = installAgentHooks(ctx, h.deps)
    await fire(ctx, 'agent/created', { agent: h.agent })
    const snapshot = h.deps.skills.snapshot
    let count = 0
    const next = installAgentHooks(makeFakeCtx(), {
      ...h.deps, states: new AgentStates(), isHmrReloading: () => false,
      getService: { get: (name) => name === 'agents' ? { list: () => [h.agent] } : undefined },
    })
    let recovered: Promise<void> | undefined
    h.deps.skills.snapshot = async (options) => {
      if (++count === 2) {
        hooks.stopAll()
        recovered = next.reapplyLiveAgents()
      }
      return snapshot(options)
    }
    await hooks.reapply()
    await recovered
    expect(h.released).toEqual([])
    expect(h.shadowed.has('demo')).toBe(true)
    next.stopAll()
    expect(h.released).toEqual(['demo'])
  })

  it('reinstalls seals on a replacement Agent with the same id', async () => {
    const ctx = makeFakeCtx()
    const workspace = { skills: { demo: false }, mcps: { gbrain: false } }
    const old = makeHarness({ workspace })
    old.deps.isHmrReloading = () => true
    const hooks = installAgentHooks(ctx, old.deps)
    await fire(ctx, 'agent/created', { agent: old.agent })
    hooks.stopAll()
    const next = makeHarness({ workspace })
    next.deps.getService = { get: (name) => name === 'agents' ? { list: () => [next.agent] } : undefined }
    const nextCtx = makeFakeCtx()
    const replacement = installAgentHooks(nextCtx, next.deps)
    await replacement.reapplyLiveAgents()
    expect(next.restrictCalls).toHaveLength(1)
    expect(next.shadowed.has('demo')).toBe(true)
    expect(old.released).toEqual(['demo'])
    expect(old.restrictReleased).toHaveLength(1)
    await fire(nextCtx, 'agent/disposed', { agent: old.agent })
    expect(next.restrictReleased).toEqual([])
    expect(next.shadowed.has('demo')).toBe(true)
    replacement.stopAll()
  })

  it('hands active seals across an HMR replacement before releasing them', async () => {
    const oldCtx = makeFakeCtx()
    const old = makeHarness({ workspace: { skills: { demo: false }, mcps: { gbrain: false } } })
    old.deps.isHmrReloading = () => true
    const oldHooks = installAgentHooks(oldCtx, old.deps)
    await fire(oldCtx, 'agent/created', { agent: old.agent, source: 'session' })
    expect(old.restrictCalls).toEqual([{ deny: ['mcp__gbrain__search'] }])

    oldHooks.stopAll()
    expect(old.restrictReleased).toEqual([])
    expect(old.released).toEqual([])

    const newCtx = makeFakeCtx()
    const next = makeHarness({ workspace: { skills: { demo: false }, mcps: { gbrain: false } } })
    const rootGet = next.deps.getService.get
    next.deps.getService = {
      get: (name: string) => name === 'agents'
        ? { list: () => [old.agent] }
        : rootGet(name),
    }
    const newHooks = installAgentHooks(newCtx, next.deps)
    await newHooks.reapplyLiveAgents()

    // The replacement adopts the old seal. It must not expose gbrain while waiting
    // for the new instance to finish, nor install a second equal restriction.
    expect(next.restrictCalls).toEqual([])
    expect(old.restrictReleased).toEqual([])
    expect(old.shadowed.has('demo')).toBe(true)

    newHooks.stopAll()
    expect(old.restrictReleased).toEqual(['mcp__gbrain__search'])
  })

  it('applies the shadow and the restriction at creation, before the first assembly', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      workspace: { skills: { demo: false }, mcps: {} },
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })

    // `agent/created` 返回即代表落地完成，不需要再等后台收敛。
    expect(harness.shadowCalls).toContain('demo')
    // 遮蔽确实生效了（而不是只发起了注册）：快照里 demo 的 mi 已变 false。
    expect(harness.shadowed.has('demo')).toBe(true)
    // 遮蔽全部落地 ⇒ 不得有「遮蔽未生效」警告（传错对象会整批误报）。
    expect(harness.warn).not.toHaveBeenCalledWith(expect.stringContaining('遮蔽未生效'))
    // 依赖作用域的查询与注册都必须拿到宿主本体。
    expect(harness.registerScopes).toContain(harness.agent)
    expect(harness.registerScopes).not.toContain(harness.states.inspect('a1')?.agent)
    expect(harness.verifyCalls.every((call) => call.scope === harness.agent)).toBe(true)
    // 没有 workspace 层的 mcp 关闭项 ⇒ 空 deny 不调 restrict（否则宿主抛 no-op）。
    expect(harness.restrictCalls).toEqual([])
    // 有改动 ⇒ `changed: true` ⇒ 必须再跑一轮。恒定 true 会自激，恒定 false 会让「落地后
    // 没有重读」静默通过。
    await vi.waitFor(() => expect(harness.rounds.length).toBeGreaterThanOrEqual(2))
  })

  it('abandons the round when the restrictable set cannot be read, keeping the old restriction', async () => {
    // `restrictableNamesOf` 返回 `null` 时若把工具名当空清单，`deny` 就是空集，上一轮的
    // restriction 会被释放 ⇒ 关掉的 server 重新可见、面板无变化。这一轮必须整轮不落地。
    const ctx = makeFakeCtx()
    const harness = makeHarness({ workspace: { skills: { demo: false }, mcps: { gbrain: false } } })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.restrictCalls).toEqual([{ deny: ['mcp__gbrain__search'] }])

    // 宿主服务这一轮读不到：每次探测都抛错。
    harness.deps.tools = {
      names: () => {
        throw new Error('tools service not ready')
      },
    }
    await fire(ctx, 'tools/change')

    expect(harness.warn).toHaveBeenCalledWith(expect.stringContaining('读不到可收窄工具集'))
    // 没有新 restriction，也没有释放旧的。
    expect(harness.restrictCalls).toHaveLength(1)
    expect(harness.restrictReleased).toEqual([])
  })

  it('evaluates an authoritative empty restrictable set without dropping the deny names of a still-hidden server', async () => {
    // `null`（读不到面 ⇒ 整轮放弃、旧状态不动）与 `[]`（读到了、确实没有可收窄工具 ⇒ 不许走降级分支、
    // 不许报警）语义相反。server 仍在隐藏集里时上轮 deny 名字继续留着：挂此刻不存在的名字是惰性的，同名工具重新出现才生效。
    const ctx = makeFakeCtx()
    const harness = makeHarness({ workspace: { skills: { demo: false }, mcps: { gbrain: false } } })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.restrictCalls).toEqual([{ deny: ['mcp__gbrain__search'] }])

    // 宿主这一代读到了面，但面是空的：没有可收窄的工具了。
    harness.deps.tools = { names: () => ({ restrictable: new Set<string>() }) }
    await fire(ctx, 'tools/change')

    // 不是「读不到」→ 不能走「本轮不落地」的降级分支。
    expect(harness.warn).not.toHaveBeenCalledWith(expect.stringContaining('读不到可收窄工具集'))
    // `gbrain` 仍在隐藏集 ⇒ deny 不变 ⇒ key 不变 ⇒ 不重建、也不释放。
    expect(harness.restrictCalls).toHaveLength(1)
    expect(harness.restrictReleased).toEqual([])
    expect(harness.states.inspect('a1')?.deniedTools).toEqual(['mcp__gbrain__search'])
  })

  it('derives the hidden set from the full inventory even with official skills hidden from the panel', async () => {
    // 展示开关只决定面板列不列，不参与掩蔽求值：「关掉官方 skill 再关开关」后清单里没有那条
    // 名字，掩蔽集若跟着丢，官方 skill 会重新对模型可见而面板无异常。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: ['office-probe'], mcps: [], showOfficialSkills: false },
      globalSkills: ['demo', 'office-probe'],
      agentSkills: ['demo', 'office-probe'],
      officialPaths: ['office-probe'],
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.shadowCalls).toContain('office-probe'))

    expect(harness.shadowCalls).toContain('office-probe')
    expect(harness.shadowed.has('office-probe')).toBe(true)
    // demo 不在名单里，不应被误伤。
    expect(harness.shadowCalls).not.toContain('demo')
  })

  it('keeps every seal when the inventory is read short', async () => {
    // 清单读短时释放的唯一理由仍是「策略解除」。封条本身是 agent 层的一条 runtime skill，
    // 宿主快照去重后留下的正是它，所以「快照里还有没有这个名字」不能当存在性证据。
    const ctx = makeFakeCtx()
    const agentSkills = ['demo', 'other', 'third']
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: ['demo', 'other', 'third'], mcps: [], showOfficialSkills: false },
      globalSkills: agentSkills,
      agentSkills,
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.shadowed.size).toBe(3))

    // 重扫读短：三个名字只剩一个。清掉记账号，只看这一轮做了什么。
    agentSkills.length = 1
    harness.released.length = 0
    const roundsBefore = harness.rounds.length
    await fire(ctx, 'skills/change', {})
    await vi.waitFor(() => expect(harness.rounds.length).toBeGreaterThan(roundsBefore))

    // 一个封条都没释放，三张全在，也没有任何名字被重新注册。
    expect(harness.released).toEqual([])
    expect(harness.shadowed.size).toBe(3)
    expect(harness.states.inspect('a1')?.sealedSkills.length).toBe(3)
    expect(harness.shadowCalls).toEqual(['demo', 'other', 'third'])
  })

  it('rebuilds when the same hidden server gains a tool, even though the hidden set is unchanged', async () => {
    /*
     * `mcpSeal.key` 的两个分量都承重：`hiddenMcps` 与展开后的 `deny`。隐藏集没变、但某个已在
     * 隐藏集里的 server 新加载出一个工具时，只有 `|deny=` 分量能让 key 变化——否则这一轮
     * 早退，新工具永远不会被 deny（要等到隐藏集下次变化才补上）。
     */
    const ctx = makeFakeCtx()
    const toolNames = ['mcp__gbrain__search']
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['gbrain'], showOfficialSkills: false },
      toolNames,
      configuredServers: ['gbrain'],
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.restrictCalls).toEqual([{ deny: ['mcp__gbrain__search'] }])

    // 同一个 server 又连上一个工具：隐藏集（`mcpHidden`）没变。
    toolNames.push('mcp__gbrain__fetch')
    const roundsBefore = harness.rounds.length
    await fire(ctx, 'tools/change', {})
    await vi.waitFor(() => expect(harness.rounds.length).toBeGreaterThan(roundsBefore))

    expect(harness.states.inspect('a1')?.hiddenMcps).toEqual(['gbrain'])
    expect(harness.restrictCalls.at(-1)?.deny).toEqual(['mcp__gbrain__fetch', 'mcp__gbrain__search'])
  })

  it('carries the deny names of a still-hidden server across rounds', async () => {
    // `kept` 的跨轮累积：某轮工具面只读到部分工具时，上轮已下发的名字必须继续留在 `state.mcpDeny`，
    // 否则下一轮 `derived` 只从更短的工具面展开、被漏掉的工具永久解禁；隐藏集变化那轮才靠 `kept` 补回。
    const ctx = makeFakeCtx()
    const toolNames = ['mcp__gbrain__fetch', 'mcp__gbrain__search']
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['gbrain'], showOfficialSkills: false },
      toolNames,
      // 名册必须包含 `alpha`，否则 `hiddenMcps` 会按名册把它滤掉，隐藏集根本不变化。
      configuredServers: ['alpha', 'gbrain'],
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.states.inspect('a1')?.deniedTools).toEqual(['mcp__gbrain__fetch', 'mcp__gbrain__search'])

    // 工具面读短：只剩一个工具可见。key 未变时不该重建，两个名字都留着。
    toolNames.length = 1
    let roundsBefore = harness.rounds.length
    await fire(ctx, 'tools/change', {})
    await vi.waitFor(() => expect(harness.rounds.length).toBeGreaterThan(roundsBefore))
    expect(harness.states.inspect('a1')?.deniedTools).toEqual(['mcp__gbrain__fetch', 'mcp__gbrain__search'])

    // 再新禁一个 server ⇒ 必须重建：`derived` 只能从读短的工具面展开，`kept` 要把上轮两个
    // 名字补回来，否则 `mcp__gbrain__search` 永久解禁。
    roundsBefore = harness.rounds.length
    harness.state.global = {
      mode: 'blacklist',
      skills: [],
      mcps: ['alpha', 'gbrain'],
      showOfficialSkills: false,
    }
    await fire(ctx, 'tools/change', {})
    await vi.waitFor(() => expect(harness.rounds.length).toBeGreaterThan(roundsBefore))
    // 重建会先挂新层、后撤旧层，所以只看新层：它必须同时含本轮展开的 `fetch` 与靠 `kept` 补回的 `search`。
    expect(harness.restrictCalls.at(-1)?.deny).toEqual(['mcp__gbrain__fetch', 'mcp__gbrain__search'])
    expect(harness.states.inspect('a1')?.deniedTools).toEqual(['mcp__gbrain__fetch', 'mcp__gbrain__search'])
  })

  it('keeps the existing restriction when the tool surface is read short', async () => {
    // `applyMcpRestriction` 先挂新层、后撤旧层，覆盖式重算得到的更小 `deny` 会让被漏掉的
    // 工具在窗口里重新可见。隐藏集没变时保留旧层。
    const ctx = makeFakeCtx()
    const toolNames = ['mcp__gbrain__search', 'mcp__gbrain__fetch']
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['gbrain'], showOfficialSkills: false },
      toolNames,
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.restrictCalls.length).toBeGreaterThan(0))
    expect(harness.restrictCalls[0]?.deny).toEqual(['mcp__gbrain__fetch', 'mcp__gbrain__search'])

    // 工具面读短：只剩一条。策略没变 ⇒ `deny` 不许变小 ⇒ 不重建层。
    toolNames.length = 1
    const callsBefore = harness.restrictCalls.length
    const roundsBefore = harness.rounds.length
    await fire(ctx, 'tools/change', {})
    await vi.waitFor(() => expect(harness.rounds.length).toBeGreaterThan(roundsBefore))

    expect(harness.restrictCalls.length).toBe(callsBefore)
    // 旧层一次都没被撤（撤销会 emit tools/change 并让工具重开）。
    expect(harness.restrictReleased).toEqual([])
  })

  it('keeps denying tools of a server whose name the short read can no longer spell', async () => {
    // 工具名靠最长前缀折回 server 名，而解析依赖配置名册：名册读短时含 `__` 的 server 被启发式切成
    // 更短的名字（`foo__bar` → `foo`，`SERVER_SHAPE` 非贪婪取最短段）⇒ deny 变空。解析改用本轮三路名册。
    const ctx = makeFakeCtx()
    const configured = ['foo__bar']
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['foo__bar'], showOfficialSkills: false },
      toolNames: ['mcp__foo__bar__lookup'],
      configuredServers: configured,
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.restrictCalls.length).toBeGreaterThan(0))
    expect(harness.restrictCalls[0]?.deny).toEqual(['mcp__foo__bar__lookup'])

    // 配置名册读空：`mcpManager.list()` 与 loader 行这一轮都没读到东西。
    configured.length = 0
    const callsBefore = harness.restrictCalls.length
    const roundsBefore = harness.rounds.length
    await fire(ctx, 'tools/change', {})
    await vi.waitFor(() => expect(harness.rounds.length).toBeGreaterThan(roundsBefore))

    // 名字仍在隐藏集里，deny 一个字都没少 ⇒ 不重建、不释放。
    expect(harness.states.inspect('a1')?.hiddenMcps).toEqual(['foo__bar'])
    expect(harness.states.inspect('a1')?.deniedTools.includes('mcp__foo__bar__lookup')).toBe(true)
    expect(harness.restrictCalls.length).toBe(callsBefore)
    expect(harness.restrictReleased).toEqual([])
  })

  it('hides a tool-surface-only server whose name contains the separator', async () => {
    // 启发式解析对含 `__` 的 server 只能猜：`mcp__foo__bar__lookup` 被切成 server `foo`，只出现在工具面的
    // `foo__bar` 就进不了名册 ⇒ 开关点了没反应。补法是用策略名本身当工具前缀验存在性（`mcp__<name>__`）。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['foo__bar'], showOfficialSkills: false },
      toolNames: ['mcp__foo__bar__lookup'],
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.restrictCalls.length).toBeGreaterThan(0))
    expect(harness.states.inspect('a1')?.hiddenMcps).toEqual(['foo__bar'])
    expect(harness.restrictCalls[0]?.deny).toEqual(['mcp__foo__bar__lookup'])
  })

  it('re-verifies through the host scope even on a round that changes nothing', async () => {
    // 有生效封条就必须复验一次，不变轮次也算：每轮 drain 的 `snapshot` 恒为 2 次（读清单 +
    // 复验）。改成「只在有变更时复验」会掉到 1。复验必须用宿主本体当 scope，不变轮次不许重注册。
    const ctx = makeFakeCtx()
    const harness = makeHarness({ agentSkills: ['demo'] })
    harness.state.workspace = { skills: { demo: false }, mcps: {} }
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.states.inspect('a1')?.sealedSkills.length).toBe(1))

    // 一次什么都没变的通知。
    const before = harness.verifyCalls.length
    const roundsBefore = harness.rounds.length
    await fire(ctx, 'skills/change', {})
    await vi.waitFor(() => expect(harness.rounds.length).toBeGreaterThan(roundsBefore))

    expect(harness.verifyCalls.length - before).toBe(2)
    // 复验必须用宿主本体当 scope（替身只认它才读 agent 层）。
    expect(harness.verifyCalls.at(-1)?.scope).toBe(harness.agent)
    // 不变轮次不许重新注册。
    expect(harness.shadowCalls).toEqual(['demo'])
  })

  it('keeps the last deny names resolvable after the tool surface goes empty', async () => {
    // 「上轮保留」要用名册把工具名折回 server 名：工具面读空、配置名也读不到时名册只剩 `state.mcpHidden`，
    // 口径退化成「只用配置名」时 `mcp__foo__bar__lookup` 被切成 `foo` ⇒ `kept` 变空 ⇒ 旧层被撤、工具复现。
    const ctx = makeFakeCtx()
    const toolNames = ['mcp__foo__bar__lookup']
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['foo__bar'], showOfficialSkills: false },
      toolNames,
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.restrictCalls.length).toBeGreaterThan(0))
    expect(harness.states.inspect('a1')?.deniedTools.includes('mcp__foo__bar__lookup')).toBe(true)

    // 工具面整轮读空，策略没变。
    toolNames.length = 0
    const callsBefore = harness.restrictCalls.length
    const roundsBefore = harness.rounds.length
    await fire(ctx, 'tools/change', {})
    await vi.waitFor(() => expect(harness.rounds.length).toBeGreaterThan(roundsBefore))

    // deny 一个字都没少 ⇒ 不重建、不释放。
    expect(harness.states.inspect('a1')?.deniedTools.includes('mcp__foo__bar__lookup')).toBe(true)
    expect(harness.restrictCalls.length).toBe(callsBefore)
    expect(harness.restrictReleased).toEqual([])
  })

  it('hides a server that exists only on the tool surface, next to a configured one', async () => {
    // 名册必须是三路并集（配置名 ∪ 上轮已隐藏 ∪ 策略名前缀匹配）：`acp-session` 只由 ACP 挂到
    // Agent 作用域上，`configuredServers()` 里没有它 ⇒ 只认配置名时开关点了没反应。
    // 而「只报工具面」又会漏掉连不上/零工具的 server，两种单一来源都不够。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['gbrain', 'acp-session'], showOfficialSkills: false },
      configuredServers: ['gbrain'],
      toolNames: ['mcp__acp-session__todo'],
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.restrictCalls.length).toBeGreaterThan(0))
    expect(harness.restrictCalls[0]?.deny).toEqual(['mcp__acp-session__todo'])
  })

  it('re-grounds to the saved policy on skills/change and re-derives the hidden set', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({ agentSkills: ['demo', 'other'] })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.states.inspect('a1')?.policy).not.toBeNull())
    expect(harness.states.inspect('a1')?.policy).not.toBeNull()

    // 保存后 store 返回新策略，且变化通过 skills/change 到达。
    harness.state.workspace = { skills: { other: false }, mcps: {} }
    await fire(ctx, 'skills/change', {})
    expect(harness.states.inspect('a1')?.policy?.workspace).toEqual({ skills: { other: false }, mcps: {} })
  })

  /**
   * 事件名钉子：假 ctx 的 `listeners` 是 Map，测试与实现用同一个拼错的字符串会一起通过。
   * 这里改用真实 cordis 事件面发出宿主实际发出的名字；改回点号 `skills.change` 会立刻失败。
   */
  it('reacts to the exact event names the host emits', async () => {
    // 用真实 cordis Context 作事件面；emit/on 的键是精确字符串。
    const ctx = new Context() as unknown as FakeContext & RealEmitter
    const harness = makeHarness({ agentSkills: ['demo', 'other'] })
    installAgentHooks(ctx as unknown as Parameters<typeof installAgentHooks>[0], harness.deps)

    // 先让一个 agent 建起来（onChange 只遍历已存在的 agent 状态），再改策略。
    ctx.emit('agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => {
      expect(harness.states.inspect('a1')?.policy).not.toBeNull()
    })

    harness.state.workspace = { skills: { other: false }, mcps: {} }
    // 宿主 `dsh-skill` 的 `notifyChange()` 实际发出的名字。
    ctx.emit('skills/change')
    // 回调是 async 且经 serial 链派发；等链尾跑完。
    await vi.waitFor(() => {
      expect(harness.states.inspect('a1')?.policy?.workspace).toEqual({ skills: { other: false }, mcps: {} })
    })
  })

  it('does not change the effective state when the inventory is incomplete', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({ complete: false })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.warn).toHaveBeenCalledWith(expect.stringContaining('incomplete')))
    expect(harness.shadowCalls).toEqual([])
  })

  it('keeps the hidden MCP inventory stable after applying a restriction', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({ workspace: { skills: {}, mcps: { gbrain: false } } })
    const visible = new Set(['mcp__gbrain__search'])
    const tools = harness.deps.tools as McpToolFace & {
      names: () => { restrictable: Set<string> }
    }
    tools.names = () => ({ restrictable: new Set(visible) })
    const restrict = harness.deps.scopedTools.restrict
    harness.deps.scopedTools.restrict = (filter) => {
      const release = restrict(filter)
      visible.clear()
      return () => {
        release()
        visible.add('mcp__gbrain__search')
      }
    }

    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.restrictCalls).toHaveLength(1))
    await new Promise<void>((resolve) => setTimeout(resolve, 10))

    expect(harness.restrictCalls).toHaveLength(1)
    expect(visible).toEqual(new Set())
  })

  it('denies the tools of a server whose connection lands after the agent was created', async () => {
    // 远程 MCP server 的连接晚于 `agent/created`：求值那刻工具还没注册，server 名折不出来，
    // 整台 server 不在隐藏集里。工具注册后宿主发 `tools/change`，那一轮必须把它补上。
    const ctx = makeFakeCtx()
    const toolNames = ['mcp__gbrain__search']
    const harness = makeHarness({
      workspace: { skills: {}, mcps: { gbrain: false, stitch: false } },
      toolNames,
    })

    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.restrictCalls).toEqual([{ deny: ['mcp__gbrain__search'] }])
    expect(harness.promptSections.map((section) => section.name)).toEqual(['mcp:gbrain'])

    // 连接成功：loader 工具注册，宿主随即广播 tools/change。
    toolNames.push('mcp__stitch__load_tools')
    await fire(ctx, 'tools/change', {})

    expect(harness.restrictCalls.at(-1)).toEqual({
      deny: ['mcp__gbrain__search', 'mcp__stitch__load_tools'],
    })
    // prompt 段落与工具掩码同源自一份隐藏集，晚到的 server 两处都要补上。
    expect(harness.promptSections.map((section) => section.name)).toEqual([
      'mcp:gbrain',
      'mcp:gbrain',
      'mcp:stitch',
    ])
    expect(harness.promptReleased).toEqual(['mcp:gbrain'])
  })

  it('coalesces external changes while an application is blocked and applies the latest inventory', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      workspace: { skills: { demo: false }, mcps: {} },
      agentSkills: ['demo', 'other'],
    })
    const originalRegister = harness.deps.scoped.register
    let releaseRegister!: () => void
    let registerBlocked = true
    let activeRegisters = 0
    let maxActiveRegisters = 0
    harness.deps.scoped.register = (definition: Record<string, unknown>, scopeAgent?: unknown) => {
      activeRegisters += 1
      maxActiveRegisters = Math.max(maxActiveRegisters, activeRegisters)
      if (registerBlocked) {
        void new Promise<void>((resolve) => {
          releaseRegister = resolve
        }).then(() => {
          activeRegisters -= 1
        })
        return () => {}
      }
      try {
        return originalRegister(definition, scopeAgent)
      } finally {
        activeRegisters -= 1
      }
    }
    const baseSnapshot = harness.deps.skills.snapshot
    let calls = 0
    harness.deps.skills.snapshot = async (call: { cwd?: string; scope?: unknown }) => {
      calls += 1
      return await baseSnapshot(call)
    }
    installAgentHooks(ctx, harness.deps)
    const created = fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(releaseRegister).toBeTypeOf('function'))
    registerBlocked = false
    harness.state.workspace = { skills: { other: false }, mcps: {} }
    const changed = fire(ctx, 'skills/change', {})
    releaseRegister()
    await Promise.all([created, changed])
    expect(harness.states.inspect('a1')?.policy?.workspace).toEqual({ skills: { other: false }, mcps: {} })
    expect(maxActiveRegisters).toBe(1)
  })

  // `agent/created` 必须等到过滤真正落地才返回：宿主 `announce()` 会 `await ctx.serial(...)`，
  // 那个 Promise 就是「落地早于首次装配」的屏障，首个 `agent/pre-step` 只会读到过滤后的目录。
  it('waits for the shadow to land before agent creation returns', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({ globalSkills: ['demo', 'other'], agentSkills: ['demo', 'other'] })
    let releaseSnapshot!: () => void
    let snapshotStarted!: () => void
    const started = new Promise<void>((resolve) => { snapshotStarted = resolve })
    const blocked = new Promise<void>((resolve) => { releaseSnapshot = resolve })
    let snapshotCalls = 0
    const baseSnapshot = harness.deps.skills.snapshot
    harness.deps.skills.snapshot = async (call: { cwd?: string; scope?: unknown }) => {
      snapshotCalls += 1
      if (snapshotCalls === 1) {
        snapshotStarted()
        await blocked
      }
      return await baseSnapshot(call)
    }
    const hooks = installAgentHooks(ctx, harness.deps)
    try {
      // 策略要在创建期就被读到：阻塞点在清单读取，求值已经发生过。
      harness.state.workspace = { skills: { other: false }, mcps: {} }
      let createdFinished = false
      const created = fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
        .then(() => { createdFinished = true })
      await started
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(createdFinished).toBe(false)
      expect(harness.shadowCalls).toEqual([])
      releaseSnapshot()
      await created
      expect(createdFinished).toBe(true)
      expect(harness.shadowCalls).toEqual(['other'])
      expect(harness.states.inspect('a1')?.policy?.workspace).toEqual({ skills: { other: false }, mcps: {} })
    } finally {
      releaseSnapshot()
      hooks.stopAll()
    }
  })

  // 重入：已有过滤在跑时必须共享那份 in-flight 结果，不能提前 resolve 让调用方以为自己等过了。
  it('shares the in-flight application with a concurrent request instead of resolving early', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({ globalSkills: ['demo', 'other'], agentSkills: ['demo', 'other'] })
    let releaseSnapshot!: () => void
    let snapshotStarted!: () => void
    const started = new Promise<void>((resolve) => { snapshotStarted = resolve })
    const blocked = new Promise<void>((resolve) => { releaseSnapshot = resolve })
    let blockedOnce = false
    const baseSnapshot = harness.deps.skills.snapshot
    harness.deps.skills.snapshot = async (call: { cwd?: string; scope?: unknown }) => {
      if (!blockedOnce) {
        blockedOnce = true
        snapshotStarted()
        await blocked
      }
      return await baseSnapshot(call)
    }
    harness.state.workspace = { skills: { other: false }, mcps: {} }
    const hooks = installAgentHooks(ctx, harness.deps)
    try {
      const created = fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
      await started
      let secondFinished = false
      const second = hooks.reapply().then(() => { secondFinished = true })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(secondFinished).toBe(false)
      releaseSnapshot()
      await Promise.all([created, second])
      expect(secondFinished).toBe(true)
      expect(harness.shadowCalls).toEqual(['other'])
    } finally {
      releaseSnapshot()
      hooks.stopAll()
    }
  })

  // 处置早于回合开始 ⇒ 本回合不得做任何事。`calls` 钉 `evaluate` 之后那条 `isActive()`，更早的两条守卫在
  // 本时序里赶不上（`loadGlobal` 先跑过），本用例不假装覆盖；同时守住 `agent/disposed` 的 payload 解析。
  it('does not evaluate at all when the agent was disposed first', { timeout: 3000 }, async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      workspace: { skills: { demo: false }, mcps: {} },
    })
    let calls = 0
    const baseSnapshot = harness.deps.skills.snapshot
    harness.deps.skills.snapshot = async (call: { cwd?: string; scope?: unknown }) => {
      calls += 1
      return await baseSnapshot(call)
    }
    installAgentHooks(ctx, harness.deps)
    const created = fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await fire(ctx, 'agent/disposed', { agent: harness.agent })
    await created
    expect(calls).toBe(0)
    expect(harness.shadowCalls).toEqual([])
  })

  // 晚到的落地必须撤销：`register` 之后才收到 `agent/disposed`，那层 shadow 就成了孤儿
  // （清单里永远不可见，状态里也没有句柄能释放它）。覆盖 `applyRound` 的 `!isActive()` 分支。
  it('releases a shadow that lands after the agent was disposed', { timeout: 3000 }, async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      workspace: { skills: { demo: false }, mcps: {} },
    })
    let openGate!: () => void
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })
    let calls = 0
    const baseSnapshot = harness.deps.skills.snapshot
    harness.deps.skills.snapshot = async (call: { cwd?: string; scope?: unknown }) => {
      calls += 1
      // 第 1 次是求值；第 2 次是注册之后的复验，卡在这里就打开了「已落地但未提交」的窗口。
      if (calls >= 2) await gate
      return await baseSnapshot(call)
    }
    installAgentHooks(ctx, harness.deps)
    const created = fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.shadowCalls).toEqual(['demo']))
    await fire(ctx, 'agent/disposed', { agent: harness.agent })
    openGate()
    await created
    // 晚到的那层被释放（released 只会因 disposed 增长一次）。
    expect(harness.released).toEqual(['demo'])
    // 不断言 `states` 里没有 a1：`onDisposed` 无条件 delete，那条断言恒真、删掉 `releaseOne` 也不红。
  })

  // MCP 段落地途中收到 `agent/disposed` ⇒ prompt 段一步都不走。删掉 `applyPromptPhase` 的
  // 入口守卫，段落会注册到已卸载 Agent 的作用域上，注册结果没人持有、永远撤不回来。
  it('does not start the prompt phase when disposal lands during the restriction', { timeout: 3000 }, async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({ workspace: { skills: {}, mcps: { gbrain: false } } })
    const baseRestrict = harness.deps.scopedTools.restrict
    harness.deps.scopedTools = {
      restrict: (filter) => {
        const release = baseRestrict(filter)
        emitEvent(ctx, 'agent/disposed', { agent: harness.agent })
        return release
      },
    }
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })

    // restriction 已挂上又在晚到分支里被放掉，prompt 段却一次都没碰宿主。
    expect(harness.restrictCalls).toHaveLength(1)
    expect(harness.restrictReleased).toEqual(['mcp__gbrain__search'])
    expect(harness.promptSections).toEqual([])
    expect(harness.promptReleased).toEqual([])
  })

  // 同一个宿主 disposer 只许放一次：`agent/disposed` 在本轮落地途中同步触发，`releaseState`
  // 放掉上一轮句柄后，晚到分支又遍历本轮结果再放一遍。宿主 disposer 不保证幂等（undo 按位置
  // `splice`），由 `dispose.ts` 的 `releaseOnce` 收敛；改回裸调时 `released` 变成
  // `['demo','demo','ghost']`。
  it('never calls the same disposer twice when disposal lands mid-round', { timeout: 3000 }, async () => {
    const ctx = makeFakeCtx()
    const agentSkills = ['demo']
    const harness = makeHarness({
      agentSkills,
      globalSkills: ['demo'],
      global: { mode: 'blacklist', skills: ['demo', 'ghost'], mcps: [], showOfficialSkills: false },
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    // 第一轮只封住清单里真有的 `demo`（`ghost` 还没出现）。
    expect(harness.released).toEqual([])
    expect(harness.shadowed).toEqual(new Set(['demo']))

    // 第二轮：`ghost` 进清单 ⇒ 新注册一个封条，就在注册完成时派发 disposed，
    // 让上一轮与这一轮的封条同时出现在晚到分支的释放集合里。
    agentSkills.push('ghost')
    const baseRegister = harness.deps.scoped.register
    harness.deps.scoped.register = (definition, scopeAgent) => {
      const dispose = baseRegister(definition, scopeAgent)
      if (String(definition['name']) === 'ghost') {
        // 同步派发（`emitEvent` 不是 promise）：此刻宿主层已挂上、state 尚未提交。
        emitEvent(ctx, 'agent/disposed', { agent: harness.agent })
      }
      return dispose
    }
    await fire(ctx, 'skills/change')

    // 每个名字恰好出现一次：`demo` 由 `releaseState` 放，`ghost` 由晚到分支放。
    expect(harness.released).toEqual(['demo', 'ghost'])
    expect(harness.released).toHaveLength(new Set(harness.released).size)
  })

  // MCP 侧晚到撤销：`restrict` 已把底层层挂上之后才收到 `agent/disposed`，若 `applyRound` 不看 `isActive()`
  // 就提交，句柄随已消失的 state 丢掉 ⇒ 这层 restriction 再无引用能释放，被禁工具永久不可见且无日志。
  it('releases an mcp restriction that lands after the agent was disposed', { timeout: 3000 }, async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({ workspace: { skills: {}, mcps: { gbrain: false } } })
    const baseRestrict = harness.deps.scopedTools.restrict
    let fired = false
    harness.deps.scopedTools = {
      restrict: (filter) => {
        const handle = baseRestrict(filter)
        // 同步派发（`emitEvent` 不是 promise）：底层层此刻已经收窄完，句柄也已返回，
        // 而本回合还没走到提交 state 的那一步 —— 正是「已落地、未提交」的窗口。
        if (!fired) {
          fired = true
          emitEvent(ctx, 'agent/disposed', { agent: harness.agent })
        }
        return handle
      },
    }
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.restrictCalls).toEqual([{ deny: ['mcp__gbrain__search'] }])
    expect(harness.restrictReleased).toEqual(['mcp__gbrain__search'])
    expect(harness.states.inspect('a1')).toBeNull()
  })

  // Prompt 侧同型：`section()` 已挂上覆盖段之后才收到 `agent/disposed`，若不看 `isActive()`
  // 就提交，两段覆盖会随 state 一起丢掉，宿主继续发「旧说明」而本插件以为已顶掉。
  it(
    'releases a prompt suppression that lands after the agent was disposed',
    { timeout: 3000 },
    async () => {
      const ctx = makeFakeCtx()
      const harness = makeHarness({ workspace: { skills: {}, mcps: { gbrain: false } } })
      const baseSection = harness.deps.prompt.section
      let fired = false
      harness.deps.prompt = {
        ...harness.deps.prompt,
        section: (definition) => {
          const dispose = baseSection(definition)
          if (!fired) {
            fired = true
            // 同步派发：第一段已挂上、整个句柄还没交回 `applyPromptPhase`。
            emitEvent(ctx, 'agent/disposed', { agent: harness.agent })
          }
          return dispose
        },
      }
      installAgentHooks(ctx, harness.deps)
      await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
      expect(harness.promptSections.map((section) => section.name)).toEqual(['mcp:gbrain'])
      expect(harness.promptReleased).toEqual(['mcp:gbrain'])
      expect(harness.states.inspect('a1')).toBeNull()
    },
  )

  // 按句柄计次（不是按名字）才能区分「放了一次」与「放了两次同样内容」：重建 restriction 时
  // `releasePrevious` 放上一轮句柄、重建途中落下的 `agent/disposed` 再放一次；改回裸调时计数变成 2。
  it('releases the previous restriction handle only once when disposal lands during a rebuild', { timeout: 3000 }, async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({ workspace: { skills: {}, mcps: { gbrain: false } } })
    const counts = new Map<string, number>()
    let serial = 0
    const baseRestrict = harness.deps.scopedTools.restrict
    harness.deps.scopedTools = {
      restrict: (filter) => {
        const tag = `r${++serial}`
        const dispose = baseRestrict(filter)
        return () => {
          counts.set(tag, (counts.get(tag) ?? 0) + 1)
          dispose()
        }
      },
    }
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(counts.get('r1')).toBeUndefined()

    // 同一 server 新长出工具 ⇒ `deny` 变化 ⇒ 重建；句柄交回之后、state 提交之前派发 disposed。
    harness.toolNames.push('mcp__gbrain__write')
    const baseAgain = harness.deps.scopedTools.restrict
    harness.deps.scopedTools = {
      restrict: (filter) => {
        const handle = baseAgain(filter)
        emitEvent(ctx, 'agent/disposed', { agent: harness.agent })
        return handle
      },
    }
    await fire(ctx, 'tools/change')

    expect([...counts.values()]).toEqual([1, 1])
    expect(harness.states.inspect('a1')).toBeNull()
  })

  // Prompt 侧同型：组闭包逐段释放本层、`releasePrevious` 释放上一组，两条路径在「重建途中
  // 收到 disposed」时都会碰上一组的句柄。两者互为冗余，都改回裸调才会出现计数 2。
  it('releases a prompt section handle only once when disposal lands during a rebuild', { timeout: 3000 }, async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      workspace: { skills: {}, mcps: { gbrain: false } },
      configuredServers: ['gbrain', 'ghost'],
    })
    const counts = new Map<string, number>()
    let serial = 0
    let fired = false
    const baseSection = harness.deps.prompt.section
    harness.deps.prompt = {
      ...harness.deps.prompt,
      section: (definition) => {
        const tag = `${definition.name}#${++serial}`
        const dispose = baseSection(definition)
        if (!fired && definition.name === 'mcp:ghost') {
          fired = true
          emitEvent(ctx, 'agent/disposed', { agent: harness.agent })
        }
        return () => {
          counts.set(tag, (counts.get(tag) ?? 0) + 1)
          dispose()
        }
      },
    }
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(counts.size).toBe(0)

    // 第二轮由 `ghost` 进入隐藏集触发：`promptSeal.key` 变 ⇒ 重新注册整组段落。
    harness.state.workspace = { skills: {}, mcps: { gbrain: false, ghost: false } }
    await fire(ctx, 'skills/change')

    expect(fired).toBe(true)
    // 先证「确实登记过句柄」：空 Map 上 `every` 恒真，少了这步这条用例会永远绿。
    expect(counts.size).toBeGreaterThanOrEqual(2)
    expect([...counts.values()].every((count) => count === 1)).toBe(true)
  })

  // `onReleaseError` 的接线：`mcp.spec` 直接传回调，证明不了 `applyRound` 把它接上了。
  // 缺接线时 release 抛错被静默吞掉，被禁工具这一轮全部重新可见。
  it('suppresses the hidden server prompt section at creation', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({ workspace: { skills: {}, mcps: { gbrain: false } } })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })

    // 正文段落被顶成空串；只做 restriction 它不会动 ——
    // `mcp:<server>` 的 text 是无参闭包，宿主无法按 Agent 过滤，工具关掉后文字照发。
    expect(harness.promptSections.map((section) => section.name)).toEqual(['mcp:gbrain'])
    // 排序值取自宿主（`getSectionOrder('MCP_SERVERS')`），不是仓库里硬编码的常数。
    expect(harness.promptSections[0]?.order).toBe(3100)
    // 正文必须空串：空文本在 `renderPrompt` 里被整段丢弃，server 名不留任何字样。
    expect(harness.promptSections[0]?.text()).toBe('')
    // `replacement` 必须是空串：否则宿主会补一句带内部段落名的作废通知。
    expect(harness.promptSections[0]?.replacement).toBe('')
  })

  it('does not re-register the prompt sections while the hidden set is unchanged', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({ workspace: { skills: {}, mcps: { gbrain: false } } })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await fire(ctx, 'tools/change', {})
    // 重注册会追加一层新的覆盖，旧层的 disposer 又不在手里 ⇒ 释放不完整。
    expect(harness.promptSections).toHaveLength(1)
    expect(harness.promptReleased).toEqual([])
  })

  it('restores the original prompt section when the server is re-enabled', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({ workspace: { skills: {}, mcps: { gbrain: false } } })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })

    harness.state.workspace = { skills: {}, mcps: { gbrain: true } }
    await fire(ctx, 'tools/change', {})
    // 释放覆盖层就回落到宿主注册的那份原文（同名注册按 scope 层叠，见 prompt.ts 头注释）。
    expect(harness.promptReleased).toEqual(['mcp:gbrain'])
    expect(harness.states.inspect('a1')?.promptKey).toBe('')
    // 策略解除的另一半：这一轮必须真的撤掉旧层，否则一旦关过就再也回不来
    // （`kept` 若不过滤隐藏集，这条断言会红）。
    expect(harness.restrictReleased).toEqual(['mcp__gbrain__search'])
    expect(harness.states.inspect('a1')?.deniedTools).toEqual([])
  })

  it('keeps a failed prompt registration from blocking the mcp restriction', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({ workspace: { skills: {}, mcps: { gbrain: false } } })
    harness.deps.prompt = {
      ...harness.deps.prompt,
      section: () => {
        throw new Error('section boom')
      },
    }
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    // 段落登不上去是功能降级，不能连带废掉已落地的 restriction，也不能让监听器抛错
    // （那会让会话创建失败）。异常由 `drainAgent` 的 catch 降级成 `ctx.logger` 一条 warn。
    expect(harness.restrictCalls).toEqual([{ deny: ['mcp__gbrain__search'] }])
    expect(ctx.warnings.join('\n')).toContain('落地失败')
    expect(harness.states.inspect('a1')?.promptKey).toBeNull()
  })

  it('logs when the old mcp restriction refuses to release', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      workspace: { skills: {}, mcps: { gbrain: false } },
      rejectRestrictRelease: true,
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.restrictCalls).toEqual([{ deny: ['mcp__gbrain__search'] }])

    // 打开 gbrain ⇒ 隐藏集变空 ⇒ 走「撤掉旧层」的那条释放路径（旧句柄会抛）。
    harness.state.workspace = { skills: {}, mcps: { gbrain: true } }
    await fire(ctx, 'tools/change', {})
    // 认「撤销」而不是「释放」：后者与 `releaseOne` 的文案逐字相同，会被另一条日志掩盖。
    expect(harness.warn).toHaveBeenCalledWith(expect.stringContaining('撤销 mcp restriction 失败'))
  })

  it('logs when the old prompt suppression refuses to release', async () => {
    // 三条释放日志的措辞必须彼此不同：同句会让「哪一侧没接线」不可判。mcp 侧已由上一条钉住，
    // 这条钉 prompt 侧 —— 删掉 `applyPromptPhase` 里的 `onReleaseError` 时它转红。
    const ctx = makeFakeCtx()
    const harness = makeHarness({ workspace: { skills: {}, mcps: { gbrain: false } } })
    const baseSection = harness.deps.prompt.section
    harness.deps.prompt = {
      ...harness.deps.prompt,
      section: (definition) => {
        baseSection(definition)
        // 每个句柄都在释放时抛：模拟宿主撤销段落失败（与 `restrict` 侧同型）。
        return () => {
          throw new Error('section undo boom')
        }
      },
    }
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })

    // 打开 gbrain ⇒ 隐藏集变空 ⇒ prompt 段走「撤掉旧覆盖」的释放路径（旧句柄会抛）。
    harness.state.workspace = { skills: {}, mcps: { gbrain: true } }
    await fire(ctx, 'tools/change', {})
    expect(harness.warn).toHaveBeenCalledWith(expect.stringContaining('撤销 prompt 段落失败'))
  })

  it('treats an empty deny as a real answer', async () => {
    // 受支持代的 `restrict` 不校验 `deny` 里的未知名字（保留名 `run_code` 除外），空集合法 ⇒ 照常落盘 `alpha|deny=`、不写 warn；
    // 误把「隐藏集非空、切出的 `deny` 为空」当读短会让 `mcpSeal` 停在 `null`、MCP 状态不落地。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['alpha'], showOfficialSkills: false },
      // 该 server 一个工具都没产出（连不上/被禁用/零工具），工具面整体为空。
      toolNames: [],
      configuredServers: ['alpha'],
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })

    expect(harness.states.inspect('a1')?.mcpKey).toBe('alpha|deny=')
    expect(harness.states.inspect('a1')?.deniedTools).toEqual([])
    expect(harness.states.inspect('a1')?.hiddenMcps).toEqual(['alpha'])
    expect(harness.warn).not.toHaveBeenCalledWith(expect.stringContaining('保留旧 restriction 不重建'))
  })

  it('re-reads the inventory after a round that only released a seal', async () => {
    // `changed` 的 `released.length > 0` 这一半：只释放、不注册的一轮也必须再读一次清单，
    // 否则这一轮的 skill 面变更要等下一次外部通知。只留 `registered` 时 `rounds` 只增加 1。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: ['demo'], mcps: [], showOfficialSkills: false },
      agentSkills: ['demo'],
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.states.inspect('a1')?.sealedSkills.length).toBe(1)

    harness.state.global = { mode: 'blacklist', skills: [], mcps: [], showOfficialSkills: false }
    const before = harness.rounds.length
    await fire(ctx, 'skills/change', {})

    // 释放那一轮 + 由 `changed` 触发的复查轮 ⇒ 至少两轮。
    await vi.waitFor(() => expect(harness.rounds.length - before).toBeGreaterThanOrEqual(2))
    expect(harness.released).toEqual(['demo'])
    expect(harness.states.inspect('a1')?.sealedSkills.length).toBe(0)
  })

  it('re-reads the inventory after a round that only registered a seal', async () => {
    // `changed` 的 `registered.length > 0` 这一半：隐藏的 MCP server 从第一轮就在，之后只新增一个被策略
    // 遮蔽的 skill，`mcpSeal` 与 `promptSeal` 都不变 ⇒ `changed` 只能来自 `registered`；去掉那半 `rounds` 只 +1。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['gbrain'], showOfficialSkills: false },
      agentSkills: ['demo'],
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.states.inspect('a1')?.sealedSkills.length).toBe(0)
    expect(harness.states.inspect('a1')?.deniedTools.length).toBe(1)

    harness.state.global = {
      mode: 'blacklist',
      skills: ['demo'],
      mcps: ['gbrain'],
      showOfficialSkills: false,
    }
    const before = harness.rounds.length
    await fire(ctx, 'skills/change', {})

    await vi.waitFor(() => expect(harness.rounds.length - before).toBeGreaterThanOrEqual(2))
    expect(harness.shadowed).toEqual(new Set(['demo']))
    expect(harness.states.inspect('a1')?.deniedTools.length).toBe(1)
  })

  it('re-reads the inventory after a round that only re-issued the restriction', async () => {
    // `changed = true` 的 MCP 段那一处：`|deny=` 分量变化 ⇒ 重建 restriction，prompt 段不变。
    // 删掉这处赋值时没有别的信号触发复查，`rounds` 只增加 1。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['gbrain'], showOfficialSkills: false },
      configuredServers: ['gbrain'],
      toolNames: ['mcp__gbrain__search'],
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.restrictCalls).toHaveLength(1)

    harness.toolNames.push('mcp__gbrain__fetch')
    const before = harness.rounds.length
    await fire(ctx, 'tools/change', {})

    await vi.waitFor(() => expect(harness.rounds.length - before).toBeGreaterThanOrEqual(2))
    expect(harness.restrictCalls).toHaveLength(2)
    expect([...harness.restrictCalls[1]!.deny].sort()).toEqual(['mcp__gbrain__fetch', 'mcp__gbrain__search'])
  })

  it('keeps the restriction untouched when restrict fails', async () => {
    // 失败（层竞态、正在 dispose）原样上抛，不改状态、不记 deny 落地。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['gbrain'], showOfficialSkills: false },
      configuredServers: ['gbrain'],
      restrictError: 'layer boom',
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })

    // 兜底走 `ctx.logger`（不是 `deps.logger`）：这条属于「这一轮落地失败」，来源不同。
    expect(ctx.warnings.some((line) => line.includes('落地失败'))).toBe(true)
    expect(harness.restrictCalls).toHaveLength(0)
    // `restrict` 落地失败 ⇒ 状态一律不动，`mcpSeal` 还是初始值。
    expect(harness.states.inspect('a1')?.mcpKey).toBeNull()
  })

  it('keeps the seals of the other names when the host refuses to register one', async () => {
    // `scoped.register` 抛错时只该跳过那一个名字，本轮已成功的封条必须写回 `state.skillShadows`。
    // 整张丢掉会让下一轮对同层重名再注册、拿到空 disposer（先到先得），遮蔽静默退化。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: ['demo', 'ghost', 'other'], mcps: [], showOfficialSkills: false },
      agentSkills: ['demo', 'ghost', 'other'],
      registerThrows: ['ghost'],
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })

    const state = harness.states.inspect('a1')
    expect(state?.sealedSkills).toEqual(['demo', 'other'])
    expect(harness.shadowed).toEqual(new Set(['demo', 'other']))
    expect(harness.warn.mock.calls.some(([line]) => String(line).includes('注册 skill「ghost」的遮蔽失败'))).toBe(true)

    // 第二轮：已贴好的不再注册，失败的那个仍会被再试一次。断言落在「尝试次数」上：
    // `shadowCalls` 按名去重，用它写 `>=` 是恒真式。
    await fire(ctx, 'skills/change', {})
    await vi.waitFor(() => expect(harness.states.inspect('a1')?.sealedSkills.length).toBe(2))
    expect(harness.registerAttempts.filter((name) => name === 'ghost').length).toBeGreaterThanOrEqual(2)
    expect(harness.registerAttempts.filter((name) => name === 'demo')).toHaveLength(1)
    expect(harness.states.inspect('a1')?.sealedSkills.includes('ghost')).toBe(false)
  })

  it('skips a name whose definition cannot be read, without touching the other seals', async () => {
    // `skills.get` 抛错（这一次读取失败）与注册表里没有这个名字（`undefined`）是两条路，都只
    // 跳过这个名字。抛错若被吃掉当空定义照贴，会注册出没有 `content` 的空壳 skill。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: ['demo', 'other'], mcps: [], showOfficialSkills: false },
      agentSkills: ['demo', 'other'],
      getThrows: ['other'],
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })

    expect(harness.shadowed).toEqual(new Set(['demo']))
    expect(harness.states.inspect('a1')?.sealedSkills.length).toBe(1)
    const warnings = harness.warn.mock.calls.map((call) => String(call[0]))
    expect(warnings.some((line) => line.includes('读取 skill「other」'))).toBe(true)
  })

  it('treats a snapshot without the complete flag as unknown, like an incomplete one', async () => {
    // 宿主契约是「`complete !== true` ⇒ 清单未知」。只测显式 `false` 会放过 `=== false` 的写法：
    // 不实现该协议的 provider 交出的 `undefined` 会被当成完整，整轮照常落地。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: ['demo'], mcps: [], showOfficialSkills: false },
      agentSkills: ['demo'],
      omitComplete: true,
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })

    expect(harness.shadowCalls).toEqual([])
    expect(harness.states.inspect('a1')?.sealedSkills.length).toBe(0)
  })

  it('retries one incomplete snapshot and recovers after a later notification', async () => {
    const ctx = makeFakeCtx()
    let complete = false
    const verifyCalls: Array<Partial<SkillLookup>> = []
    const harness = makeHarness({ agentSkills: ['demo'] })
    const baseSnapshot = harness.deps.skills.snapshot
    harness.deps.skills.snapshot = async (call: { cwd?: string; scope?: unknown }) => {
      verifyCalls.push(call)
      const result = await baseSnapshot(call)
      return { ...result, complete }
    }
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(verifyCalls).toHaveLength(2))
    expect(harness.shadowCalls).toEqual([])
    complete = true
    harness.state.workspace = { skills: { demo: false }, mcps: {} }
    await fire(ctx, 'skills/change', {})
    expect(verifyCalls.length).toBeGreaterThanOrEqual(3)
    expect(harness.shadowCalls).toEqual(['demo'])
  })
  it('never throws out of agent/created, so session creation cannot fail', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness()
    harness.state.fail = true
    installAgentHooks(ctx, harness.deps)
    // 必须 resolve：抛错会让会话创建失败。侦测 `ctx.logger.warn` —— 实现里「降级并留痕」的通道。
    await expect(
      Promise.all(emitEvent(ctx, 'agent/created', { agent: harness.agent, source: 'session' })),
    ).resolves.toBeDefined()
    expect(ctx.warnings.join('\n')).toContain('agent/created')
  })

  it('applies global policy when working-directory service lookup fails in agent/created', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: ['demo'], mcps: [], showOfficialSkills: false },
    })
    harness.deps.getService = {
      get: (serviceName: string) => {
        if (serviceName === 'workingDirectory') throw new Error('working directory lookup failed')
        return undefined
      },
    }
    installAgentHooks(ctx, harness.deps)

    await expect(fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })).resolves.toBeUndefined()
    expect(harness.states.inspect(harness.agent.id)?.policy?.global.skills).toEqual(['demo'])
    expect(harness.shadowCalls).toEqual(['demo'])
  })

  it('reapplies current live agents after plugin assembly', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({ workspace: { skills: { demo: false }, mcps: {} } })
    harness.deps.getService = {
      get: (serviceName: string) => serviceName === 'agents' ? { list: () => [harness.agent] } : undefined,
    }
    const hooks = installAgentHooks(ctx, harness.deps)

    await hooks.reapplyLiveAgents()

    expect(harness.states.inspect(harness.agent.id)).not.toBeNull()
    expect(harness.shadowCalls).toEqual(['demo'])
  })


  it('releases shadows and restrictions on agent/disposed', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      workspace: { skills: { demo: false }, mcps: { gbrain: false } },
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.shadowCalls.flat()).toEqual(['demo']))
    // 创建只注册、不释放：此时 released 必须还是空的。
    expect(harness.released).toEqual([])
    expect(harness.shadowCalls.flat()).toEqual(['demo'])
    expect(harness.restrictCalls).toEqual([{ deny: ['mcp__gbrain__search'] }])

    await fire(ctx, 'agent/disposed', { agent: harness.agent })
    // 释放恰好一次（创建时不释放，见上一个用例），且状态被摘除。
    expect(harness.released).toEqual(['demo'])
    expect(harness.restrictReleased).toEqual(['mcp__gbrain__search'])
    // 段落覆盖也必须撤掉，否则「说明文字被顶成空段落」这件事会跟着会话状态一起泄漏。
    expect(harness.promptReleased).toEqual(['mcp:gbrain'])
    expect(harness.states.inspect('a1')).toBeNull()
  })

  it('releases everything when the plugin unloads', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      workspace: { skills: { demo: false }, mcps: { gbrain: false } },
    })
    const stop = installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.shadowed.has('demo')).toBe(true))
    stop.stopAll()
    // 卸载释放那一个存活状态：skill shadow 一次、restriction 一次、prompt 段落两段。
    expect(harness.released).toEqual(['demo'])
    expect(harness.restrictReleased).toEqual(['mcp__gbrain__search'])
    expect(harness.promptReleased).toEqual(['mcp:gbrain'])
  })

  it('keeps working without a connection service', () => {
    const ctx = makeFakeCtx()
    const { deps } = makeHarness()
    expect(() => installAgentHooks(ctx, deps)).not.toThrow()
  })
})

/**
 * `planRound` 的两条放弃路径（清单不完整、可收窄集读不到）与 MCP 段的早退：放弃路径若改成
 * 永久重试会挂住 `agent/created`，早退若被删掉会每轮自激复查，所以各自有一条断言轮数的用例。
 */
describe('planRound 的放弃路径与早退', () => {
  it('retries a round whose tool face cannot name a single restrictable tool, exactly once', async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['gbrain'], showOfficialSkills: false },
      toolFaceMissing: true,
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    // 可收窄集在读名册之前就被判空 ⇒ `rounds` 不增长，用 `snapshot` 实参数当信号：
    // 单次预算 = 首试 + 一次重读 = 2。多一次是永久重试（挂死），少一次是根本不重读。
    expect(harness.verifyCalls).toHaveLength(2)
    expect(harness.restrictCalls).toEqual([])
    expect(harness.shadowCalls).toEqual([])
  })

  it('does not read a neighbouring server name as if it were the denied one', async () => {
    // 第三路按 `mcp__<server>__` 前缀匹配：少了结尾那条 `__`，`mcp__stitch2__b` 会把被禁的 `stitch` 算进名册
    // ⇒ 凭空多出一个隐藏 server，重建后展开出的 deny 为空 ⇒ 旧层被释放、工具重新可见。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['stitch'], showOfficialSkills: false },
      configuredServers: [],
      toolNames: ['mcp__stitch2__b'],
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })

    expect(harness.restrictCalls).toEqual([])
    expect(harness.states.inspect('a1')?.hiddenMcps).toEqual([])
    // 空隐藏集的规范化 key：没有要撤的 server，因此一次 `restrict` 都不该调。
    expect(harness.states.inspect('a1')?.mcpKey).toBe('|deny=')
  })

  it('still seals skills and keeps the restriction when the roster read throws', async () => {
    const ctx = makeFakeCtx()
    // `ghost` 一开始就在黑名单里但不在清单，第一轮不贴封条；名册读失败那一轮它进清单，
    // 本轮必须真的落一次地。只断言「一切不变」不够：改成「整轮放弃」时那些断言同样成立。
    const agentSkills = ['demo']
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: ['demo', 'ghost'], mcps: ['gbrain'], showOfficialSkills: false },
      agentSkills,
      configuredServers: ['gbrain'],
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.restrictCalls).toEqual([{ deny: ['mcp__gbrain__search'] }])
    expect(harness.shadowed).toEqual(new Set(['demo']))

    // 名册读失败不是放弃路径：生产的 `configuredServers()` 两路各自 try/catch、只读短不抛错，这里那层
    // try/catch 只作防御，命中时按「名册为空」继续（`state.mcpHidden` 与策略名前缀兜底），既不缩 deny、
    // 也不把本轮 skill 侧一起挂住。
    harness.failRoster()
    agentSkills.push('ghost')
    const rounds = harness.rounds.length
    await fire(ctx, 'skills/change', {})
    await vi.waitFor(() => expect(harness.rounds.length).toBeGreaterThan(rounds))
    // 承重点：`ghost` 在这一轮被贴上 → 本轮确实落地了，不是「整轮放弃」。
    expect(harness.shadowed).toContain('ghost')
    expect(harness.states.inspect('a1')?.sealedSkills.length).toBe(2)
    expect(harness.restrictCalls).toHaveLength(1)
    expect(harness.restrictReleased).toEqual([])
    expect(harness.states.inspect('a1')?.hiddenMcps).toEqual(['gbrain'])
    // 这层防御自己的日志走 `deps.logger`（不是 `drainAgent` 兜底的 `ctx.logger`）。
    expect(harness.warn.mock.calls.some(([line]) => String(line).includes('读不到 MCP server 名册'))).toBe(true)
    expect(ctx.warnings.some((line) => line.includes('落地失败'))).toBe(false)
  })

  it('shares one re-read budget between an incomplete inventory and an unreadable tool face', async () => {
    const ctx = makeFakeCtx()
    // 第 1 次快照不完整 ⇒ 放弃；重读后完整但读不到可收窄集 ⇒ 第二次放弃。共用一份预算，所以 `verifyCalls`
    // 恰好 2 条；两条原因各记一份预算会再排一轮。断言依赖「每轮只读一次清单」，将来多读一次时会假红。
    const harness = makeHarness({ incompleteCalls: 1, toolFaceMissing: true })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.verifyCalls).toHaveLength(2)
    expect(harness.restrictCalls).toEqual([])
    expect(harness.shadowCalls).toEqual([])
  })

  // 带超时：改成「永不早退」会自激复查把事件循环占满，没有超时只能看到 worker 卡死。
  it('runs exactly one round per notification when the restriction key is unchanged', { timeout: 5000 }, async () => {
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['gbrain'], showOfficialSkills: false },
      configuredServers: ['gbrain'],
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.restrictCalls).toEqual([{ deny: ['mcp__gbrain__search'] }])

    // 稳态：这一轮什么都没变，`applyMcpRestriction` 的 key 复用会挡住重复的 `restrict`，所以早退唯一可观测
    // 的后果是「不再排下一轮」。改成「永不早退」时失败形态是自激挂死（promise 永不结算），不是断言失败。
    const rounds = harness.rounds.length
    await fire(ctx, 'tools/change', {})
    expect(harness.rounds.length - rounds).toBe(1)
    expect(harness.restrictCalls).toHaveLength(1)
  })
  it('reports the layer that refused to release, using its own wording', async () => {
    // `releaseOne` 那句 `释放 ${label} 失败` 与两侧模块的 `撤销 … 失败` 必须彼此不同：同句会让
    // 「哪一侧没接线」不可判。label 由调用点给，改错会让日志指向错误的一层。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      agentSkills: ['demo'],
      global: { mode: 'blacklist', skills: ['demo'], mcps: [], showOfficialSkills: false },
      shadowReleaseError: true,
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })

    // 卸载时释放失败：只记一条 warn，绝不把 `agent/disposed` 变成异常源。
    await fire(ctx, 'agent/disposed', { agent: harness.agent })

    const warnings = harness.warn.mock.calls.map((call) => String(call[0]))
    // 措辞含 label：写死成任一固定层名都会让这条红。
    expect(warnings.some((line) => line.includes('释放 skill shadow 失败'))).toBe(true)
  })

  it('reports an mcp restriction on its own layer name when it refuses to release', async () => {
    // label 是按调用点给的三值契约（`skill shadow` / `mcp restriction` / `prompt suppression`）。
    // 上一条只走 skill 侧，写死成 `'skill shadow'` 也全绿；两条合起来才钉住「label 不是常量」。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['gbrain'], showOfficialSkills: false },
      rejectRestrictRelease: true,
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.restrictCalls).toHaveLength(1)

    // 卸载时释放失败：只记一条 warn，且必须点名是 mcp restriction 这一层。
    await fire(ctx, 'agent/disposed', { agent: harness.agent })

    const warnings = harness.warn.mock.calls.map((call) => String(call[0]))
    const release = warnings.find((line) => line.includes('释放 mcp restriction 失败'))
    expect(release).toBeDefined()
    // 原始错误文本必须留在日志里：只写「释放某某失败」会把唯一线索（哪条监听器炸了）丢掉。
    expect(release).toContain('listener boom')
  })

  it('registers every prompt section with interpolation off', async () => {
    // 正文里会出现 `{...}` 形态的普通文字：打开插值会当模板变量替换或缺参报错，每段都必须关掉。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: ['gbrain'], showOfficialSkills: false },
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })

    expect(harness.promptSections.length).toBeGreaterThan(0)
    expect(harness.promptSections.every((section) => section.interpolate === false)).toBe(true)
  })

  it('treats an empty cwd as no workspace, instead of reading some other root', async () => {
    // 空串 cwd 在宿主里出现过（headless / 未绑定目录）。当路径传下去会解析到进程当前目录，
    // 凭空读进别人的工作区策略。空 cwd 仍要落地（按全局策略求值），只是不读工作区。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      cwd: '',
      agentSkills: ['demo'],
      global: { mode: 'blacklist', skills: [], mcps: [], showOfficialSkills: false },
      workspace: { skills: { demo: false }, mcps: {} },
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })

    expect(harness.shadowCalls).toEqual([])
    expect(harness.shadowed.size).toBe(0)
    expect(harness.verifyCalls.length).toBeGreaterThan(0)
    expect(harness.verifyCalls.every((call) => call.cwd === undefined)).toBe(true)
    expect(harness.states.inspect('a1')?.policy?.workspace).toBeNull()
  })

  it('ignores an agent/created payload without an agent, instead of throwing out of the listener', async () => {
    // 形状早退：畸形载荷若走到 `cwdOf(null)`，`TypeError` 会穿出监听器，宿主的 `session.create` 就此失败。
    const ctx = makeFakeCtx() as unknown as Context & FakeContext
    const harness = makeHarness({
      global: { mode: 'blacklist', skills: [], mcps: [], showOfficialSkills: false },
    })
    installAgentHooks(ctx, harness.deps)
    await expect(fire(ctx, 'agent/created', {})).resolves.toBeUndefined()
    await expect(fire(ctx, 'agent/created', { agent: 'nope' })).resolves.toBeUndefined()
    // 这条 warn 走 `ctx.logger`（`onCreated` 里用的是宿主 ctx，不是 `deps.logger`）。
    expect(ctx.warnings.some((line) => line.includes('负载形状不符'))).toBe(true)
    expect(harness.shadowCalls).toEqual([])
  })

  it('treats a whitespace-only cwd as no workspace too, not only an empty string', async () => {
    // `'  '` 与 `''` 都是「没有工作区」。按 `!== ''` 判会让 `join('  ', '.dsh-scope.json')` 变成
    // 相对路径 ⇒ 读进进程当前目录的策略。空 cwd 仍落地：全局黑名单照常生效。
    const ctx = makeFakeCtx() as unknown as Context & FakeContext
    const harness = makeHarness({
      cwd: '  ',
      agentSkills: ['demo'],
      global: { mode: 'blacklist', skills: ['demo'], mcps: [], showOfficialSkills: false },
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.verifyCalls.length).toBeGreaterThan(0)
    expect(harness.verifyCalls.every((call) => call.cwd === undefined)).toBe(true)
    expect(harness.shadowCalls).toEqual(['demo'])
    expect(harness.shadowed).toEqual(new Set(['demo']))
  })

  it('passes a path with a trailing space through untouched, instead of trimming what it reads', async () => {
    // 判空用 `trim()`，但不能用 trim 后的值：`/p ` 被改指向 `/p` 就读了另一个工作区（macOS 上
    // 两者是不同路径）。这条钉「判空与取值分离」。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      cwd: '/proj ',
      agentSkills: ['demo'],
      global: { mode: 'blacklist', skills: ['demo'], mcps: [], showOfficialSkills: false },
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await vi.waitFor(() => expect(harness.shadowCalls.length).toBeGreaterThan(0))
    expect(harness.verifyCalls.length).toBeGreaterThan(0)
    expect(harness.verifyCalls.every((call) => call.cwd === '/proj ')).toBe(true)
    expect(harness.getCalls.every((call) => call.cwd === '/proj ')).toBe(true)
  })

  it('omits cwd when the agent has no working directory, so the host cannot guess one', async () => {
    // 空 cwd 进到 `planRound` 后必须省略 `cwd`：宿主的 `dsh-skill-filesystem` 判的是 `cwd !== void 0`，空串会被
    // `resolve('')` 解析成进程当前目录，读到别人的 `.dsh/skills`；与「此后只读全局策略」是一对。
    const ctx = makeFakeCtx() as unknown as Context & FakeContext
    const harness = makeHarness({
      cwd: '',
      agentSkills: ['demo'],
      global: { mode: 'blacklist', skills: ['demo'], mcps: [], showOfficialSkills: false },
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    await fire(ctx, 'skills/change', {})
    await vi.waitFor(() => expect(harness.shadowed.size).toBe(1))
    expect(harness.verifyCalls.length).toBeGreaterThan(0)
    expect(harness.verifyCalls.every((call) => call.cwd === undefined)).toBe(true)
    // 读定义这条路同样必须省略 `cwd`：宿主对 `get` 也会 `resolve(cwd)`。
    // `getCalls` 为空时 `every` 恒真，所以先断言确实读过定义。
    expect(harness.getCalls.length).toBeGreaterThan(0)
    expect(harness.getCalls.every((call) => call.cwd === undefined)).toBe(true)
  })

  it('falls back to the global policy when the agent has no cwd', async () => {
    // 空 cwd 的会话照常 await 落地，但只读全局策略：工作区把 `demo` 放开读进去就会解封。
    const ctx = makeFakeCtx()
    const harness = makeHarness({
      cwd: '',
      agentSkills: ['demo'],
      global: { mode: 'blacklist', skills: ['demo'], mcps: [], showOfficialSkills: false },
      workspace: { skills: { demo: true }, mcps: {} },
    })
    installAgentHooks(ctx, harness.deps)
    await fire(ctx, 'agent/created', { agent: harness.agent, source: 'session' })
    expect(harness.shadowCalls).toEqual(['demo'])
    expect(harness.shadowed).toEqual(new Set(['demo']))
    expect(harness.states.inspect('a1')).not.toBeNull()

    await fire(ctx, 'skills/change', {})
    await vi.waitFor(() => expect(harness.shadowed.size).toBe(1))
    // 全局黑名单落地；工作区的 `demo: true` 没有被读（空 cwd 当「没有工作区」）。
    expect(harness.shadowed).toEqual(new Set(['demo']))
    expect(harness.states.inspect('a1')?.policy?.workspace).toBeNull()
  })

})
