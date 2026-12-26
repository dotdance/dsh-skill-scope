import { describe, expect, it, afterEach, beforeEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EMPTY_POLICY } from '../../src/policy/schema.ts'
import { EMPTY_WORKSPACE_POLICY } from '../../src/policy/workspace-schema.ts'
import { PolicyStore, type PolicyFsLike } from '../../src/policy/store.ts'
import { globalPolicyPath, workspacePolicyPath } from '../../src/policy/paths.ts'
import { AgentStates, reground, type AgentLike } from '../../src/agent/state.ts'
import type { EffectivePolicy } from '../../src/policy/evaluate.ts'
import {
  handleGlobal,
  handleGlobalSave,
  handleWorkspace,
  handleWorkspaceSave,
  type RouteDeps,
} from '../../src/routes/handlers.ts'
import { readCompleteInventory } from '../../src/routes/inventory.ts'
import { makeFakeCtx } from '../support/fake-ctx.ts'
import type { PluginContextLike } from '../../src/routes/session.ts'
import { registerRoutes, type FetchRegisterFace, type FetchRouteSpec } from '../../src/routes/register.ts'

describe('readCompleteInventory', () => {
  it('rejects truthy non-boolean complete and uses its single retry', async () => {
    let reads = 0
    const warnings: string[] = []
    const inventory = await readCompleteInventory(
      { logger: { warn: (message) => warnings.push(message) } },
      async () => {
        reads += 1
        return { rows: [], complete: 1 as unknown as boolean }
      },
    )

    expect(inventory).toBeNull()
    expect(reads).toBe(2)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('清单快照不完整')
  })
})

/**
 * 真实可写的工作区目录：`store.saveWorkspace` 的 `ensureParentDir` 走真实 `mkdir`，
 * 不受本文件注入的 `fs` 替身控制，所以「保存成功」类用例的 cwd 必须是磁盘上真实目录。
 */
async function makeRealCwd(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'dsh-sm-routes-'))
}

/** 内存文件系统替身：用真实 PolicyStore 跑路由逻辑。 */
function makeFs(initial: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initial))
  const fs: PolicyFsLike = {
    readFile: async (path) => {
      const text = files.get(path)
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
      return text
    },
    fileExists: async (path) => files.has(path),
    writeFile: async (path, text) => {
      files.set(path, text)
    },
  }
  return { fs, files }
}

/** 一个 live agent（`agents.get` 的返回值）。 */
function makeAgent(id: string, cwd: string): AgentLike {
  return { id, ctx: { get: () => undefined }, session: { id, header: { cwd } } }
}

function makeDeps(options: {
  agent?: AgentLike
  skills?: Array<{ name: string; modelInvocable?: boolean; provider?: string; path?: string }>
  tools?: string[]
  // 被本工作区关闭（= 已被 shadow 遮蔽）的 skill 名。真实宿主遮蔽**不删名字**，只把
  // `invocation.modelInvocable` 置 false：全局作用域快照仍列全部，agent 作用域的活清单里没有它。
  // 替身必须复现这两层差异，否则「补回被遮蔽项」无从触发。
  hiddenIn?: string[]
  // 只存在于 **agent 作用域**快照里的行（Agent 启动时自注册的 `browser-skill` 这类 runtime skill）。
  // 全局层没有这一行，所以行组装不能拿全局行判上游真相，只能反推（`upstreamModelInvocableOf`）。
  agentOnly?: Array<{ name: string; modelInvocable?: boolean }>
  // 快照完整性：宿主侧 `skills.snapshot` 在某个 provider 报错时返回 `complete: false`， 保存路径必须按「未知」处理而不是按「空清单」。
  complete?: boolean
  // 让 `skills.snapshot` 的前 N 次调用抛错（模拟 provider 抖动一次）。用次数而不是布尔： 清单**持续**失联时读路由本身也会失败，那就测不到「保存不被拖累」这一点。
  snapshotFails?: number
} = {}) {
  const { fs, files } = makeFs()
  const warnings: string[] = []
  /** 每次 `reapplyAfterSave` 调用的记账：保存路由**必须**调用它一次，它是同会话内即时生效的唯一来源。 */
  const reapplyCalls: number[] = []
  const store = new PolicyStore({
    fs,
    // 测试用锁替身：直接执行（真实 withFileLock 会真的去建 .lock 文件）。
    lock: async (_file, operation) => await operation(),
    logger: { warn: (message) => warnings.push(message) },
  })
  const states = new AgentStates()
  // 无 agent 时的占位 cwd，**刻意用不存在的路径**：一旦有人在无 agent 的 deps 上触发保存，
  // 应当立刻炸，而不是静默依赖某个恰好存在的目录。
  const knownCwd = options.agent?.session.header?.cwd ?? '/nonexistent/dsh-test/no-agent'
  // ctx 只提供 sessionQuery / agents：handleWorkspace 走真实解析路径。`observeSession` 必须对
  // **未知 sessionId 抛错**（宿主行为）：它无条件成功，unknown-session 用例就永远测不出来。
  const ctx = makeFakeCtx({
    sessionQuery: {
      observeSession: (id: string) => {
        if (options.agent === undefined || options.agent.id !== id) {
          throw new Error(`ENOENT: unknown session ${id}`)
        }
        return {
          header: { cwd: knownCwd },
          projections: { values: { agentPreset: 'standard' } },
          dispose: () => {},
        }
      },
    },
    // 只有当前会话有 live agent：`agents.get('nope')` 必须返回 undefined。
    agents: { get: (id: string) => (options.agent?.id === id ? options.agent : undefined) },
  })
  // `modelInvocable` 缺省 true（与宿主 `dsh-skill` 一致），需要造不可调用条目时显式传 false。
  // 刻意保留「不传该字段」：过滤器用 `modelInvocable !== false`，字段缺失必须视为可调用。
  const skills = (options.skills ?? []).map((row) => ({
    name: row.name,
    description: '',
    source: 'custom',
    // provider 缺省 `filesystem`（磁盘 skill 的常态）；造插件 skill 时显式传包名。
    provider: row.provider ?? 'filesystem',
    ...(row.path === undefined ? {} : { path: row.path }),
    ...(row.modelInvocable === undefined ? {} : { invocation: { modelInvocable: row.modelInvocable } }),
  }))
  const scopedOnly = (options.agentOnly ?? []).map((row) => ({
    name: row.name,
    description: '',
    source: 'runtime',
    provider: 'runtime',
    ...(row.modelInvocable === undefined ? {} : { invocation: { modelInvocable: row.modelInvocable } }),
  }))
  const tools = (options.tools ?? []).map((name) => ({ name }))
  // `hiddenIn` 里的名字在 **agent 作用域** 快照里表现为「已遮蔽」，全局快照仍列全部 ——
  // 复现宿主「关闭即遮蔽」造成的两层清单差异（`readGlobalSkills` 与 `readAgentSkills` 的分野）。
  // 简化成「从清单消失」会掩盖按 `modelInvocable` 判读的逻辑错误。
  const hidden = new Set(options.hiddenIn ?? [])
  let snapshotFails = (options.snapshotFails ?? 0)
  const deps: RouteDeps = {
    store,
    states,
    skills: {
      snapshot: async (snapshotOptions: { scope?: unknown } = {}) => {
        snapshotFails -= 1
        if (snapshotFails >= 0) throw new Error('snapshot exploded')
        return {
          skills:
            snapshotOptions.scope === undefined
              ? skills
              : [...skills, ...scopedOnly].map((row) =>
                  hidden.has(row.name)
                    ? { ...row, invocation: { ...(row.invocation ?? {}), modelInvocable: false } }
                    : row,
                ),
          complete: options.complete ?? true,
        }
      },
    },
    tools: {
      names: () => ({
        restrictable: new Set(tools.map((tool) => tool.name)),
        known: new Set(tools.map((tool) => tool.name)),
      }),
    },
    configuredServers: async () => [],
    logger: { warn: (message) => warnings.push(message) },
    ctx: ctx as unknown as PluginContextLike,
    reapplyAfterSave: async () => {
      reapplyCalls.push(1)
    },
  }
  return { deps, files, warnings, states, store, reapplyCalls }
}

/** 造一个「会话可解析但**没有** live Agent」的 ctx：`observeSession` 成功，`agents.get` 一律 undefined。 */
function ctxWithoutAgent(_base: PluginContextLike, id: string, cwd: string): PluginContextLike {
  return makeFakeCtx({
    sessionQuery: {
      observeSession: () => ({
        header: { cwd },
        projections: { values: { agentPreset: 'standard' } },
        dispose: () => {},
      }),
    },
    agents: { get: (requested: string) => (requested === id ? undefined : undefined) },
  }) as unknown as PluginContextLike
}

/** 与 `makeDeps` 同一个 ctx 一起返回（`registerRoutes` 需要 ctx + deps 两者）。 */
function makeDepsWithCtx(options: { agent?: AgentLike; tools?: string[]; hiddenIn?: string[] } = {}) {
  // 同样用不存在的占位路径：调用方只测注册面/只读路由，不落在保存路径上。
  const agent = options.agent ?? makeAgent('s1', '/nonexistent/dsh-test/no-agent')
  const built = makeDeps({ agent, tools: options.tools, hiddenIn: options.hiddenIn })
  return { ...built, ctx: built.deps.ctx }
}

describe('handleGlobal', () => {
  it('returns the global policy, revision and inventory', async () => {
    const { deps } = makeDeps()
    expect(await handleGlobal({}, deps)).toEqual({
      ok: true,
      value: {
        policy: EMPTY_POLICY,
        revision: null,
        inventory: { skills: expect.any(Array), mcps: expect.any(Array) },
      },
    })
  })

  it('answers a session-scoped read the same way as an unscoped one', async () => {
    const agent = makeAgent('s1', '/nonexistent/dsh-test/global-read')
    const { deps, states } = makeDeps({ agent })
    const state = states.ensure(agent)
    const empty: EffectivePolicy = { global: EMPTY_POLICY, workspace: null }
    reground(state, empty)

    // `sessionId` 只影响工作区层求值，全局层返回体与是否有 state 条目无关。
    expect(await handleGlobal({ sessionId: 's1' }, deps)).toMatchObject({ ok: true })
    expect(await handleGlobal({ sessionId: 'ghost' }, deps)).toMatchObject({ ok: true })
  })

  it('classifies the MCP inventory from the live tool view', async () => {
    const { deps } = makeDeps({ tools: ['mcp__gbrain__search'] })
    const out = await handleGlobal({}, deps)
    expect(out).toMatchObject({
      ok: true,
      value: { inventory: { mcps: [{ serverName: 'gbrain', toolCount: 1, restrictable: true, loaded: true }] } },
    })
  })

  it('treats a rejecting configuredServers as an empty list and warns', async () => {
    const { deps, warnings } = makeDeps()
    const failing: RouteDeps = {
      ...deps,
      configuredServers: async () => {
        throw new Error('ENOENT: loader registry unreadable')
      },
    }
    const out = await handleGlobal({}, failing)
    expect(out.ok).toBe(true)
    // 断言真实消息片段，不假设实现用的 Identifier 名：清单来源不止 loader 行（还有 `mcpManager.list()`）。
    expect(warnings.some((message) => message.includes('已配置 MCP server 列表失败'))).toBe(true)
  })

  // 全局读取的 warning 日志下沉在 `PolicyStore.loadGlobal`：执行路径 `agent/hooks` 的 `evaluate`
  // 才是真正需要它的地方。路由层**不再**重复记同一件事，否则每次打开面板都会多一条。
  it('does not double-log the global read warning', async () => {
    const { deps, warnings } = makeDeps()
    const drifting: RouteDeps = {
      ...deps,
      store: {
        ...deps.store,
        loadGlobal: async () => ({
          policy: EMPTY_POLICY,
          revision: 'rev',
          exists: true,
          warning: '策略中有内容不合法，已丢弃不合法的名字（不合法 skill："Bad Name"）',
        }),
      } as unknown as PolicyStore,
    }
    expect(await handleGlobal({}, drifting)).toMatchObject({ ok: true })
    expect(warnings.some((message) => message.includes('Bad Name'))).toBe(false)
  })

  it('never lets an exception escape: a failing store becomes internal', async () => {
    const { deps } = makeDeps()
    const broken: RouteDeps = {
      ...deps,
      store: {
        ...deps.store,
        loadGlobal: async () => {
          throw new Error('EIO: disk on fire')
        },
      } as unknown as PolicyStore,
    }
    expect(await handleGlobal({}, broken)).toEqual({
      ok: false,
      error: { code: 'internal', message: expect.any(String) },
    })
  })
})

describe('handleGlobalSave', () => {
  it('rejects a bad body with bad-request and names the offending field', async () => {
    const { deps } = makeDeps()
    const out = await handleGlobalSave({ mode: 'blacklist', skills: ['Bad Name'], mcps: [] }, deps)
    expect(out.ok).toBe(false)
    if (!out.ok) {
      expect(out.error).toMatchObject({ code: 'bad-request' })
      expect(out.error.message).toContain('Bad Name')
    }
  })

  it('maps a stale revision to stale-revision', async () => {
    const { deps } = makeDeps()
    expect(
      await handleGlobalSave({ mode: 'blacklist', skills: [], mcps: [], revision: 'stale-version-token' }, deps),
    ).toEqual({ ok: false, error: { code: 'stale-revision', message: expect.any(String) } })
  })

  it('round-trips a create, then accepts the returned revision and rejects a superseded one', async () => {
    const { deps, files } = makeDeps()
    const created = await handleGlobalSave({ mode: 'blacklist', skills: ['a'], mcps: [], revision: null }, deps)
    expect(created.ok).toBe(true)
    if (!created.ok) return
    // revision 是宿主侧 sha256(content) 的十六进制串，固定 64 字符。
    expect(created.value.revision).toMatch(/^[0-9a-f]{64}$/)
    expect(files.get(globalPolicyPath())).toContain('"a"')
    const firstRevision = created.value.revision

    // 拿**刚返回的** revision 再存一次是合法更新：它等于当前文件内容；必须复用同一个 deps，
    // 换一个 store 就看不到上一次的写入。
    const second = await handleGlobalSave({ mode: 'default', skills: [], mcps: [], revision: firstRevision }, deps)
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.value.revision).not.toBe(firstRevision)

    // 而**第一次那个** revision 现在已经过期（文件被第二次写入改过）⇒ 竞态守卫必须拒绝。
    expect(await handleGlobalSave({ mode: 'blacklist', skills: [], mcps: [], revision: firstRevision }, deps)).toEqual({
      ok: false,
      error: { code: 'stale-revision', message: expect.any(String) },
    })
  })

  it('rejects a create when the file already exists', async () => {
    // `revision: null` 的语义是「我期望还没有文件」；文件已存在时必须拒绝创建。
    const { deps } = makeDeps()
    await handleGlobalSave({ mode: 'blacklist', skills: ['a'], mcps: [], revision: null }, deps)
    expect(await handleGlobalSave({ mode: 'default', skills: [], mcps: [], revision: null }, deps)).toEqual({
      ok: false,
      error: { code: 'stale-revision', message: expect.any(String) },
    })
  })

  it('treats a missing revision as "expect no file yet"', async () => {
    const { deps } = makeDeps()
    const created = await handleGlobalSave({ mode: 'default', skills: [], mcps: [] }, deps)
    expect(created.ok).toBe(true)
  })

  it('reads the current policy on every call instead of caching a snapshot', async () => {
    const { deps } = makeDeps()
    await handleGlobalSave({ mode: 'blacklist', skills: ['a'], mcps: [], revision: null }, deps)
    // 另一次读必须看到刚写入的内容：handler 不做任何跨请求缓存。
    expect(await handleGlobal({}, deps)).toMatchObject({
      ok: true,
      value: { policy: { mode: 'blacklist', skills: ['a'] } },
    })
  })

  /** 全局策略是**硬上限**，一改就要让所有存活会话的可见面跟着变；写入不发注册表事件，必须显式触发。 */
  it('reapplies the policy after a successful global save', async () => {
    const { deps, reapplyCalls } = makeDeps()
    const out = await handleGlobalSave({ mode: 'blacklist', skills: ['a'], mcps: [], revision: null }, deps)
    expect(out.ok).toBe(true)
    expect(reapplyCalls).toHaveLength(1)
  })

  it('does not reapply when the global save is rejected', async () => {
    const { deps, reapplyCalls } = makeDeps()
    const out = await handleGlobalSave(
      { mode: 'blacklist', skills: ['Not A Valid Name'], mcps: [], revision: null },
      deps,
    )
    expect(out.ok).toBe(false)
    expect(reapplyCalls).toHaveLength(0)
  })
})

describe('handleWorkspace', () => {
  // 只读用例：cwd 只作为字符串在断言之间流转，不需要真实目录。
  const cwd = '/nonexistent/dsh-test/workspace-read'

  it('rejects an unknown session with unknown-session', async () => {
    const { deps } = makeDeps()
    expect(await handleWorkspace({ sessionId: 'nope' }, deps)).toEqual({
      ok: false,
      error: { code: 'unknown-session', message: expect.any(String) },
    })
  })

  it('marks a workspace read with no live agent as live:false and still returns a policy', async () => {
    // 「会话可解析但没有 live Agent」：`observeSession` 成功、`agents.get` 返回 undefined。
    const agent = makeAgent('s1', cwd)
    const { deps } = makeDeps({ agent })
    const orphan: RouteDeps = { ...deps, ctx: ctxWithoutAgent(deps.ctx, 's1', cwd) }
    const out = await handleWorkspace({ sessionId: 's1' }, orphan)
    expect(out).toMatchObject({ ok: true, value: { live: false, exists: false, cwd } })
    if (out.ok) {
      // 没有文件 ⇒ 工作区层是空表（= 完全跟随全局），不是一份「黑名单」。
      expect(out.value.workspace).toEqual(EMPTY_WORKSPACE_POLICY)
      expect(out.value.policyPath).toBe(workspacePolicyPath(cwd))
    }
  })

  it('prefers the live agent scoped inventory and reports live:true', async () => {
    const agent = makeAgent('s1', cwd)
    const { deps, states } = makeDeps({ agent, skills: [{ name: 'global-only' }] })
    states.ensure(agent)
    const scoped: RouteDeps = {
      ...deps,
      skills: {
        snapshot: async () => ({
          skills: [{ name: 'agent-only', description: '', source: 'filesystem', invocation: { modelInvocable: true } }],
          complete: true,
        }),
      },
    }
    const out = await handleWorkspace({ sessionId: 's1' }, scoped)
    expect(out).toMatchObject({ ok: true, value: { live: true } })
    if (out.ok) expect(out.value.inventory.skills.map((row) => row.name)).toEqual(['agent-only'])
  })

  it('reads the agent-scoped skills from the isolated service in agent.ctx, not the plugin root', async () => {
    const cwd = await makeRealCwd()
    const base = makeAgent('s1', cwd)
    const agent: AgentLike = {
      ...base,
      ctx: {
        get: (name: string) =>
          name === 'skills'
            ? {
                snapshot: async (lookup: { scope?: unknown } = {}) => ({
                  skills:
                    lookup.scope === agent
                      ? [{ name: 'isolated-only', description: '', source: 'runtime' }]
                      : [{ name: 'isolated-global', description: '', source: 'filesystem' }],
                  complete: true,
                }),
              }
            : undefined,
      },
    }
    const { deps, states } = makeDeps({ agent, skills: [{ name: 'root-global' }] })
    states.ensure(agent)
    try {
      const out = await handleWorkspace({ sessionId: 's1' }, deps)
      expect(out.ok).toBe(true)
      if (!out.ok) return
      const names = out.value.inventory.skills.map((row) => row.name)
      expect(names).toContain('isolated-only')
      expect(names).toContain('isolated-global')
      expect(names).not.toContain('root-global')
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('keeps only our still-restrictable hidden tools switchable in the workspace', async () => {
    const agent = makeAgent('s1', '/proj')
    const { deps, states } = makeDeps({ agent, tools: ['mcp__foo__bar__search', 'mcp__other__unrelated'] })
    deps.tools.visible = () => new Map()
    const state = states.ensure(agent)
    state.mcpHidden = ['foo__bar']
    state.mcpDeny = new Map([['mcp__foo__bar__search', 'foo__bar'], ['mcp__gone__stale', 'gone']])
    expect(await handleWorkspace({ sessionId: 's1' }, deps)).toMatchObject({
      ok: true, value: { inventory: { mcps: [{ serverName: 'foo__bar', loaded: true, restrictable: true }] } },
    })
  })

  it('sends the real source label for each skill, not the opaque `source` bucket', async () => {
    /*
     * 服务端在 `withGroups` 里算好 `sourceLabel`：插件 skill → 插件名，磁盘 skill → 注册根绝对路径，
     * runtime 注入 → `null`（前端据无出处换文案）。这条钉的是「确实接上了线」：只测 `sourceLabelOf`
     * 纯函数不够，忘了接线时纯函数用例照样绿，面板却仍显示 `custom`。
     */
    const { deps } = makeDeps({
      skills: [
        { name: 'brainstorming', provider: 'superpowers-dsh', path: '/r/node_modules/superpowers-dsh/skills/brainstorming/SKILL.md' },
        { name: 'academic-verify', provider: 'filesystem', path: '/r/gbrain/skills/academic-verify' },
      ],
    })
    const out = await handleGlobal({}, deps)
    expect(out.ok).toBe(true)
    if (!out.ok) return
    const byName = new Map(out.value.inventory.skills.map((row) => [row.name, row]))
    expect(byName.get('brainstorming')?.sourceLabel).toBe('superpowers-dsh')
    expect(byName.get('academic-verify')?.sourceLabel).toBe('/r/gbrain/skills')
    // 顺带钉住：`source` 字段本身仍在（策略求值等消费方在用），只是 UI 不再拿它当「来源」显示。
    expect(byName.get('academic-verify')?.source).toBe('custom')
  })

  it('sends a null source label for a runtime-injected skill', async () => {
    const { deps } = makeDeps({ skills: [{ name: 'browser-skill', provider: 'runtime' }] })
    const out = await handleGlobal({}, deps)
    expect(out.ok).toBe(true)
    if (!out.ok) return
    // `null`（而不是 `undefined`）：JSON 里字段一定出现，前端据此判断「无出处」。
    expect(out.value.inventory.skills[0]?.sourceLabel).toBeNull()
  })
})

describe('handleWorkspaceSave', () => {
  // 这个块的用例会真正走到 `ensureParentDir` 的真实 `mkdir`，cwd 必须是真目录。
  let cwd: string
  beforeEach(async () => {
    cwd = await makeRealCwd()
  })
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  it('rejects a stale panel before writing either policy even when both directories have null revisions', async () => {
    const { deps, files } = makeDeps({ agent: makeAgent('s1', cwd) })
    const before = new Map(files)
    const out = await handleWorkspaceSave({
      sessionId: 's1', expectedCwd: '/previous', workspace: {}, revision: null, showOfficialSkills: true,
    }, deps)
    expect(out).toMatchObject({ ok: false, error: { code: 'stale-revision' } })
    expect(files).toEqual(before)
  })

  it('pins inventory and rejects a directory change during discovery before writing either file', async () => {
    let current = cwd
    const seen: unknown[] = []
    const agent = makeAgent('s1', cwd)
    const { deps, files } = makeDeps({ agent: {
      ...agent,
      ctx: { get: name => name === 'workingDirectory' ? { get: () => current } : undefined },
    } })
    const before = new Map(files)
    const out = await handleWorkspaceSave({
      sessionId: 's1', expectedCwd: cwd, workspace: { skills: { demo: false } }, revision: null, showOfficialSkills: true,
    }, {
      ...deps,
      skills: { snapshot: async (lookup = {}) => {
        current = '/different'
        if ('cwd' in lookup) seen.push(lookup.cwd)
        return { skills: [], complete: true }
      } },
    })
    expect(seen).toEqual([cwd])
    expect(out).toMatchObject({ ok: false, error: { code: 'stale-revision' } })
    expect(files).toEqual(before)
  })

  it('writes the workspace file', async () => {
    const agent = makeAgent('s1', cwd)
    const { deps, files } = makeDeps({ agent })
    const out = await handleWorkspaceSave(
      { sessionId: 's1', workspace: { skills: { a: false }, mcps: {} }, revision: null },
      deps,
    )
    expect(out).toMatchObject({ ok: true, value: { cwd, exists: true, live: true } })
    if (out.ok) expect(out.value.revision).toMatch(/^[0-9a-f]{64}$/)
    // 落盘形状：`workspace` 行 + 逐项布尔，没有 `mode`。
    expect(JSON.parse(files.get(workspacePolicyPath(cwd))!)).toEqual({
      workspace: { skills: { a: false } },
    })
  })

  it('reports live:false on a save for a session with no live agent', async () => {
    const agent = makeAgent('s1', cwd)
    const { deps } = makeDeps({ agent })
    const orphan: RouteDeps = { ...deps, ctx: ctxWithoutAgent(deps.ctx, 's1', cwd) }
    expect(
      await handleWorkspaceSave(
        { sessionId: 's1', workspace: { skills: { a: false }, mcps: {} }, revision: null },
        orphan,
      ),
    ).toMatchObject({ ok: true, value: { live: false, exists: true } })
  })

  it('rejects a workspace save for an unknown session', async () => {
    const { deps } = makeDeps()
    expect(await handleWorkspaceSave({ sessionId: 'nope', workspace: { skills: {}, mcps: {} } }, deps)).toEqual({
      ok: false,
      error: { code: 'unknown-session', message: expect.any(String) },
    })
  })

  // 保存成功后**必须**触发一次重新落地：策略写入走 `fs.writeFile`，既不发 `skills/change` 也不发
  // `tools/change`。删掉 `deps.reapplyAfterSave()`，同一会话里刚启用的 skill 要等新建会话才生效。
  it('reapplies the policy after a successful workspace save', async () => {
    const agent = makeAgent('s1', cwd)
    const { deps, reapplyCalls } = makeDeps({ agent })
    const out = await handleWorkspaceSave(
      { sessionId: 's1', workspace: { skills: { a: false }, mcps: {} }, revision: null },
      deps,
    )
    expect(out.ok).toBe(true)
    expect(reapplyCalls).toHaveLength(1)
  })

  it('keeps the global display update when workspace persistence fails', async () => {
    const agent = makeAgent('s1', cwd)
    const { deps, files } = makeDeps({ agent })
    const calls: string[] = []
    const originalGlobal = deps.store.setGlobalShowOfficialSkills.bind(deps.store)
    deps.store.setGlobalShowOfficialSkills = async (value) => {
      calls.push('global')
      return await originalGlobal(value)
    }
    deps.store.saveWorkspace = async () => {
      calls.push('workspace')
      throw new Error('workspace write failed')
    }

    const out = await handleWorkspaceSave(
      { sessionId: 's1', workspace: { skills: {}, mcps: {} }, showOfficialSkills: true, revision: null },
      deps,
    )

    expect(out).toMatchObject({
      ok: false,
      error: { code: 'internal', message: expect.stringContaining('workspace write failed') },
    })
    expect(calls).toEqual(['global', 'workspace'])
    const globalFile = [...files.entries()].find(([path]) => path.endsWith('/global.json'))
    expect(globalFile?.[1]).toContain('showOfficialSkills')
    expect(await deps.store.loadWorkspace(cwd)).toMatchObject({ policy: EMPTY_WORKSPACE_POLICY, exists: false })
  })
  it('does not reapply when the workspace save is rejected', async () => {
    const agent = makeAgent('s1', cwd)
    const { deps, reapplyCalls } = makeDeps({ agent })
    const out = await handleWorkspaceSave(
      // 用「值不是布尔」造拒绝：`validateWorkspaceInput` 直接拒绝，不应走到重新落地。**不要**用
      // 「名字形状不合法」——工作区层刻意不校验名字形状，名字可能属于还没装的技能。
      { sessionId: 's1', workspace: { skills: { a: 'yes' } }, revision: null },
      deps,
    )
    expect(out.ok).toBe(false)
    expect(reapplyCalls).toHaveLength(0)
  })
})

describe('registerRoutes', () => {
  // 嵌套的 `workspace inventory` 块里有「保存成功」的用例，同样会走真实 `mkdir`。
  let cwd: string
  beforeEach(async () => {
    cwd = await makeRealCwd()
  })
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  /** 记录注册面的替身，同时能观察 disposer 是否被调用。 */
  function makeRegister() {
    const specs: FetchRouteSpec[] = []
    let disposed = 0
    const face = {
      register: (spec: FetchRouteSpec) => {
        specs.push(spec)
        return () => {
          disposed += 1
        }
      },
    }
    return { face, specs, disposedCount: () => disposed }
  }

  it('registers exactly four POST-only buffered routes under /api/skill-scope/', () => {
    const { deps, ctx } = makeDepsWithCtx()
    const register = makeRegister()
    registerRoutes(ctx, deps, register.face)
    expect(register.specs.map((spec) => spec.path)).toEqual([
      '/api/skill-scope/global',
      '/api/skill-scope/global/save',
      '/api/skill-scope/workspace',
      '/api/skill-scope/workspace/save',
    ])
    // 只声明 POST（非 POST 由宿主落到 404，不实现 405），且请求体走 buffered。
    for (const spec of register.specs) {
      expect(spec.methods).toEqual(['POST'])
      expect(spec.requestBody).toBe('buffered')
    }
  })

  it('answers with the envelope and a no-store cache header', async () => {
    const { deps, ctx } = makeDepsWithCtx()
    const register = makeRegister()
    registerRoutes(ctx, deps, register.face)
    const globalSpec = register.specs[0]
    expect(globalSpec).toBeDefined()
    if (globalSpec === undefined) return
    const response = await globalSpec.fetch(
      new Request('http://localhost/api/skill-scope/global', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
    )
    // HTTP 200 + 信封：非 2xx 会让客户端丢弃 error.code（见 register.ts 的 toResponse 注释）。
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toMatchObject({
      ok: true,
      value: { policy: EMPTY_POLICY, revision: null },
    })
  })

  it('folds a handler exception into an internal envelope instead of throwing', async () => {
    const { deps, ctx } = makeDepsWithCtx()
    const register = makeRegister()
    const broken: RouteDeps = {
      ...deps,
      store: { ...deps.store, loadGlobal: async () => { throw new Error('EIO') } } as unknown as PolicyStore,
    }
    registerRoutes(ctx, broken, register.face)
    const globalSpec = register.specs[0]
    if (globalSpec === undefined) return
    const response = await globalSpec.fetch(
      new Request('http://localhost/api/skill-scope/global', { method: 'POST', body: '{}' }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'internal' } })
  })

  it('tolerates a malformed body by treating it as empty', async () => {
    const { deps, ctx } = makeDepsWithCtx()
    const register = makeRegister()
    registerRoutes(ctx, deps, register.face)
    const globalSpec = register.specs[0]
    if (globalSpec === undefined) return
    const response = await globalSpec.fetch(
      new Request('http://localhost/api/skill-scope/global', { method: 'POST', body: 'not json' }),
    )
    expect(await response.json()).toMatchObject({ ok: true })
  })

  it('releases every registration on dispose', () => {
    const { deps, ctx } = makeDepsWithCtx()
    const register = makeRegister()
    const dispose = registerRoutes(ctx, deps, register.face)
    dispose()
    expect(register.disposedCount()).toBe(4)
  })

  it('does nothing and warns when no fetch face is available', () => {
    const { deps, ctx } = makeDepsWithCtx()
    const dispose = registerRoutes(ctx, deps, undefined as unknown as FetchRegisterFace)
    expect(() => dispose()).not.toThrow()
  })

  // 两条路由都列**全量**：`modelInvocable` 只决定行上是否只读、是否带标注，不参与入选。
  // 别按它过滤 —— 本插件遮蔽一个 skill 的手段就是注册 `modelInvocable: false` 的副本，
  // 过滤掉这些副本，用户每关闭一项就把它从面板上吃掉，再也打不开。
  describe('workspace inventory does not filter on modelInvocable', () => {
    it('lists a non-invocable skill in the workspace inventory too', async () => {
      const { deps } = makeDeps({
        agent: makeAgent('session-live', cwd),
        skills: [
          { name: 'invocable-one', modelInvocable: true },
          { name: 'user-only', modelInvocable: false },
          { name: 'invocable-two', modelInvocable: true },
        ],
      })
      const out = await handleWorkspace({ sessionId: 'session-live' }, deps)
      if (!out.ok) throw new Error('expected ok')
      // 顺序即宿主顺序；`modelInvocable` 只影响行上的标签，不影响入选。
      expect(out.value.inventory.skills.map((row) => row.name)).toEqual([
        'invocable-one',
        'user-only',
        'invocable-two',
      ])
    })

    // 全局层**不能隐藏 `modelInvocable === false` 的条目**：它是决定开关的地方， 藏掉之后用户就再也找不到入口把它们重新打开。
    it('lists non-invocable skills in the global inventory (global layer is the place to re-enable them)', async () => {
      const { deps } = makeDeps({
        skills: [
          { name: 'invocable-one', modelInvocable: true },
          { name: 'user-only', modelInvocable: false },
        ],
      })
      const out = await handleGlobal({}, deps)
      if (!out.ok) throw new Error('expected ok')
      expect(out.value.inventory.skills.map((row) => row.name)).toEqual(['invocable-one', 'user-only'])
    })

    // 判定必须是 `!== false` 而不是 `=== true`：宿主里字段**缺失**代表「未特别声明」， `dsh-skill` 的缺省是「可调用」，用 `=== true` 会误杀全部未声明该字段的 skill。
    it('treats a missing modelInvocable field as invocable, not as hidden', async () => {
      const { deps } = makeDeps({ skills: [{ name: 'undeclared' }] })
      const out = await handleGlobal({}, deps)
      if (!out.ok) throw new Error('expected ok')
      expect(out.value.inventory.skills.map((row) => row.name)).toEqual(['undeclared'])
    })

    // `handleWorkspaceSave` 保存后**回读**清单当下一轮 UI 数据返回，这条路径必须与
    // `handleWorkspace` 走**同一个** `composeWorkspaceSkills`：口径分叉时，用户保存一次
    // 就会看到清单跳成另一种形状。`handleGlobal` 不在这个不变量里（它列全部 Skill）。
    it('applies the same composition on the save read-back path as on the workspace read path', async () => {
      const agent = makeAgent('s1', cwd)
      const skills = [
        { name: 'invocable-one', modelInvocable: true },
        { name: 'user-only', modelInvocable: false },
      ]
      const { deps } = makeDeps({ agent, skills })

      const saved = await handleWorkspaceSave(
        { sessionId: 's1', workspace: { skills: { 'invocable-one': false }, mcps: {} }, revision: null },
        deps,
      )
      const read = await handleWorkspace({ sessionId: 's1' }, deps)
      const global = await handleGlobal({}, deps)
      if (!saved.ok || !read.ok || !global.ok) throw new Error('expected ok')

      // 工作区两条路由必须逐字相同（`user-only` 没有被 `modelInvocable` 过滤掉）。
      const readNames = read.value.inventory.skills.map((row) => row.name)
      expect(saved.value.inventory.skills.map((row) => row.name)).toEqual(readNames)
      expect(readNames).toEqual(['invocable-one', 'user-only'])
      // 两条路由共用 `buildWorkspaceView`，整个返回体都应当相等，不只是名字。`revision` 一起比：
      // 读取路由读到的必须是保存后落盘的值，而不是保存前采集的快照。
      expect(saved.value).toEqual(read.value)
      // 全局层列出全部 Skill。
      expect(global.value.inventory.skills.map((row) => row.name)).toEqual(['invocable-one', 'user-only'])
    })
  })

  // **本工作区已关闭的项必须在面板上可见**，否则用户既看不到、也无法再打开。
  // 「关闭」的实现手段就是遮蔽（`src/agent/skills.ts` 注册 `modelInvocable: false` 的副本），
  // 被关闭项在 agent 作用域活清单里本来就不存在；若再叠一层 `invocableOnly` 过滤， 它们就从面板上彻底消失。当前口径：全局清单 ∪ 会话作用域清单的全量并集。
  describe('a workspace-closed skill stays visible so the user can reopen it', () => {
    it('restores a workspace-blacklisted skill that has vanished from the agent scope', async () => {
      const agent = makeAgent('session-live', cwd)
      const { deps } = makeDeps({
        agent,
        skills: [{ name: 'kept' }, { name: 'closed-here' }],
        hiddenIn: ['closed-here'],
      })
      await handleWorkspaceSave(
        { sessionId: 'session-live', workspace: { skills: { 'closed-here': false }, mcps: {} }, revision: null },
        deps,
      )

      const out = await handleWorkspace({ sessionId: 'session-live' }, deps)
      if (!out.ok) throw new Error('expected ok')
      // 两项都要在：`kept` 本来就可见，`closed-here` 被遮蔽后必须被补回。
      expect(out.value.inventory.skills.map((row) => row.name)).toEqual(['kept', 'closed-here'])
    })

    // 全局只是**默认值**：全局关掉的项照样列出，否则用户在本工程里找不到入口打开它。
    // 同时断言名字在清单里、且**仍然生效为关闭** —— 两个断言缺一不可，只断言前者会让 「列出来但被当成开着」这种错误通过。
    it('keeps a globally closed skill listed instead of hiding it', async () => {
      const agent = makeAgent('session-live', cwd)
      const { deps } = makeDeps({
        agent,
        skills: [{ name: 'kept' }, { name: 'closed-both' }],
        hiddenIn: ['closed-both'],
      })
      await handleGlobalSave(
        { mode: 'blacklist', skills: ['closed-both'], mcps: [], revision: null },
        deps,
      )
      await handleWorkspaceSave(
        { sessionId: 'session-live', workspace: { skills: { 'closed-both': false }, mcps: {} }, revision: null },
        deps,
      )

      const out = await handleWorkspace({ sessionId: 'session-live' }, deps)
      if (!out.ok) throw new Error('expected ok')
      // 仍然列出：用户要能在这里点开它。
      expect(out.value.inventory.skills.map((row) => row.name)).toEqual(['kept', 'closed-both'])
      // 但生效状态仍是「关」；返回体必须把两层的原始决定都交给客户端，否则面板算不出红标。
      expect(out.value.global.skills).toContain('closed-both')
      // 本层的 `false` 与全局同向，保存时已被剔除 ⇒ 键不存在 = 跟随全局（也是关）。
      expect(out.value.workspace.skills['closed-both']).toBeUndefined()
    })

    // **不可被模型调用**的项也要列出：`disable-model-invocation: true` 只影响行内文案， 不参与入选。替身此刻必须让该行**带 `modelInvocable: false`**，否则「再套一层
    // `invocableOnly`」的回归是 no-op，抓不到。
    it('lists a skill the model cannot invoke instead of filtering it out', async () => {
      const agent = makeAgent('session-live', cwd)
      const { deps } = makeDeps({
        agent,
        skills: [{ name: 'kept' }, { name: 'closed-here', modelInvocable: true }],
        hiddenIn: ['closed-here'],
      })
      await handleWorkspaceSave(
        { sessionId: 'session-live', workspace: { skills: { 'closed-here': false }, mcps: {} }, revision: null },
        deps,
      )

      const out = await handleWorkspace({ sessionId: 'session-live' }, deps)
      if (!out.ok) throw new Error('expected ok')
      // 补回的那一行取自**全局清单**，其 `mi` 是原值（true）；两行都必须在。
      expect(out.value.inventory.skills.map((row) => row.name)).toEqual(['kept', 'closed-here'])
    })

    // 与上一条的区别：这里的 `mi=false` 是**作者标记**造成的（全局行本身就是 false），
    // 上一条是**遮蔽**造成的。把 `invocableOnly` 加回 `composeWorkspaceSkills` 时这条立刻失败。
    it('keeps a skill marked disable-model-invocation in the workspace inventory', async () => {
      const agent = makeAgent('session-live', cwd)
      const { deps } = makeDeps({
        agent,
        skills: [{ name: 'kept' }, { name: 'human-only', modelInvocable: false }],
      })

      const out = await handleWorkspace({ sessionId: 'session-live' }, deps)
      if (!out.ok) throw new Error('expected ok')
      const names = out.value.inventory.skills.map((row) => row.name)
      expect(names).toEqual(['kept', 'human-only'])
      // 状态靠行内标记区分，不靠「列不列出来」。
      const row = out.value.inventory.skills.find((item) => item.name === 'human-only')
      // `SkillRow` 已把 `invocation.modelInvocable` 摊平成布尔字段（缺省 true），见 `src/inventory/skills.ts`。
      expect(row?.modelInvocable).toBe(false)
    })

    /** 名字已被删除（全局清单也没有）时**不**补空壳行：没有行数据就渲染不出描述与来源。 */
    it('skips a workspace-blacklisted name that no longer exists anywhere', async () => {
      const agent = makeAgent('session-live', cwd)
      const { deps } = makeDeps({
        agent,
        skills: [{ name: 'kept' }],
        hiddenIn: ['ghost'],
      })
      await handleWorkspaceSave(
        { sessionId: 'session-live', workspace: { skills: { kept: false, ghost: false }, mcps: {} }, revision: null },
        deps,
      )

      const out = await handleWorkspace({ sessionId: 'session-live' }, deps)
      if (!out.ok) throw new Error('expected ok')
      // `kept` 被本工作区关闭且仍存在于全局清单 ⇒ 补回；`ghost` 无处可取 ⇒ 跳过。
      expect(out.value.inventory.skills.map((row) => row.name)).toEqual(['kept'])
    })
  })

  // **全局层只是默认值，不是硬上限**：全局关掉的项照样列出，用户可以在本工程里打开它， 反向也可以把全局开着的项关掉。返回体因此带两份策略（`global` + `workspace`），
  // 客户端据 `workspace[名字] ?? !global.includes(名字)` 算最终状态与红标 —— 只显示不给能力就是死按钮，只给能力不显示用户连按钮都看不见。
  describe('the global layer is a default, not a ceiling', () => {
    it('keeps globally closed skills listed and reports both layers', async () => {
      const agent = makeAgent('session-live', cwd)
      const { deps } = makeDeps({
        agent,
        skills: [{ name: 'kept' }, { name: 'closed-globally' }, { name: 'also-kept' }],
      })
      await handleGlobalSave(
        { mode: 'blacklist', skills: ['closed-globally'], mcps: [], revision: null },
        deps,
      )

      const out = await handleWorkspace({ sessionId: 'session-live' }, deps)
      if (!out.ok) throw new Error('expected ok')
      // 一项都不少：全局关掉的 `closed-globally` 仍在清单里。
      expect(out.value.inventory.skills.map((row) => row.name)).toEqual([
        'kept',
        'closed-globally',
        'also-kept',
      ])
      // 两份策略都要给全：客户端靠它们算「这一行是否与全局不同」。
      expect(out.value.global).toEqual({
        mode: 'blacklist',
        skills: ['closed-globally'],
        mcps: [],
        showOfficialSkills: false,
      })
      expect(out.value.workspace).toEqual(EMPTY_WORKSPACE_POLICY)
      // 不得再出现这两个旧字段：留着它们会让客户端继续按「被摘掉」的假设渲染。
      expect(out.value).not.toHaveProperty('disabledGlobally')
      expect(out.value).not.toHaveProperty('inherited')
    })

    it('lets the workspace open a skill the global layer closed', async () => {
      const agent = makeAgent('session-live', cwd)
      const { deps, files } = makeDeps({
        agent,
        skills: [{ name: 'closed-globally' }],
        // 全局关闭会遮蔽它：agent 作用域的活清单里它已经 `modelInvocable:false`。
        hiddenIn: ['closed-globally'],
      })
      await handleGlobalSave(
        { mode: 'blacklist', skills: ['closed-globally'], mcps: [], revision: null },
        deps,
      )
      const saved = await handleWorkspaceSave(
        { sessionId: 'session-live', workspace: { skills: { 'closed-globally': true } }, revision: null },
        deps,
      )
      expect(saved.ok).toBe(true)
      if (!saved.ok) return
      // 本层的 `true` 与全局异向 ⇒ 必须落盘（同向条目才剔除）。
      expect(JSON.parse(files.get(workspacePolicyPath(cwd))!)).toEqual({
        workspace: { skills: { 'closed-globally': true } },
      })
      // 回读时这一行仍在，且本层带着 `true`：面板据此把它显示为「已在本工程打开」+ 红标。
      expect(saved.value.workspace.skills).toEqual({ 'closed-globally': true })
      expect(saved.value.global.skills).toEqual(['closed-globally'])
      expect(saved.value.inventory.skills.map((row) => row.name)).toEqual(['closed-globally'])
    })

    it('keeps globally closed mcps listed so the workspace can reopen them', async () => {
      const agent = makeAgent('session-live', cwd)
      const { deps } = makeDeps({ agent, tools: ['mcp__gbrain__search', 'mcp__other__ping'] })
      await handleGlobalSave({ mode: 'blacklist', skills: [], mcps: ['gbrain'], revision: null }, deps)

      const out = await handleWorkspace({ sessionId: 'session-live' }, deps)
      if (!out.ok) throw new Error('expected ok')
      // 与 skill 侧同一条规则：不摘除任何行。
      expect(out.value.inventory.mcps.map((row) => row.serverName)).toContain('gbrain')
      expect(out.value.global.mcps).toEqual(['gbrain'])
      expect(out.value.workspace.mcps).toEqual({})
    })

    // 反方向同样成立：全局**开着**的项可以被本工作区关掉。只测一个方向时，把求值写成 `local || 全局` 或 `全局 && local` 这类错误都能蒙混过关。
    it('lets the workspace close a skill the global layer left open', async () => {
      const agent = makeAgent('session-live', cwd)
      const { deps, files } = makeDeps({ agent, skills: [{ name: 'open-globally' }] })

      const saved = await handleWorkspaceSave(
        { sessionId: 'session-live', workspace: { skills: { 'open-globally': false } }, revision: null },
        deps,
      )
      expect(saved.ok).toBe(true)
      if (!saved.ok) return
      expect(JSON.parse(files.get(workspacePolicyPath(cwd))!)).toEqual({
        workspace: { skills: { 'open-globally': false } },
      })
      expect(saved.value.workspace.skills).toEqual({ 'open-globally': false })
      expect(saved.value.global.skills).toEqual([])
    })

    // 清单来源必须是**并集**：全局清单 ∪ 活清单。若退化成「只用全局清单」， 只在活清单里出现的运行时注入项就没有开关了，用户没法关掉它们。
    it('unions the global inventory with the live scoped inventory', async () => {
      const agent = makeAgent('session-live', cwd)
      const { deps } = makeDeps({ agent, skills: [{ name: 'in-global' }] })
      const patched: RouteDeps = {
        ...deps,
        skills: {
          snapshot: async (snapshotOptions: { scope?: unknown } = {}) => ({
            skills:
              snapshotOptions.scope === undefined
                ? [{ name: 'in-global', description: '', source: 'custom', provider: 'filesystem' }]
                : [
                    { name: 'in-global', description: '', source: 'custom', provider: 'filesystem' },
                    { name: 'injected-only', description: '', source: 'custom', provider: 'filesystem' },
                  ],
            complete: true,
          }),
        },
      }

      const out = await handleWorkspace({ sessionId: 'session-live' }, patched)
      if (!out.ok) throw new Error('expected ok')
      expect(out.value.inventory.skills.map((row) => row.name)).toEqual(['in-global', 'injected-only'])
    })
  })
})

// 官方 skill 的**展示开关**（`showOfficialSkills`），存在全局策略里，两条路由因此永远同口径： 缺省时官方行不列（不是「被关掉」）、打开后按普通行出现、打开只改展示不改策略名单、
// 工作区路由跟随全局开关而不是各自读一次。
describe('official skills display switch', () => {
  /** 官方 preset skill 的真实路径形态（含 `@deepseek-ai` 作用域）。 */
  const OFFICIAL_PATH = '/home/user/.dsh/profiles/web/node_modules/@deepseek-ai/dsh-agent-preset/skills/agent-experience/SKILL.md'
  const OFFICIAL = { name: 'agent-experience', path: OFFICIAL_PATH }
  const OWN = { name: 'academic-verify', path: '/home/user/proj/sand/skills/academic-verify/SKILL.md' }

  it('hides official rows by default and keeps the policy list untouched', async () => {
    const { deps } = makeDeps({ skills: [OFFICIAL, OWN] })
    const out = await handleGlobal({}, deps)
    if (!out.ok) throw new Error('expected ok')
    expect(out.value.inventory.skills.map((row) => row.name)).toEqual(['academic-verify'])
    expect(out.value.policy.skills).toEqual([])
    expect(out.value.policy.showOfficialSkills).toBe(false)
  })

  it('lists official rows after the switch is saved, without closing anything', async () => {
    const { deps } = makeDeps({ skills: [OFFICIAL, OWN] })
    const saved = await handleGlobalSave(
      { mode: 'blacklist', skills: [], mcps: [], showOfficialSkills: true, revision: null },
      deps,
    )
    if (!saved.ok) throw new Error('expected ok')
    expect(saved.value.policy.showOfficialSkills).toBe(true)
    expect(saved.value.policy.skills).toEqual([])
    const out = await handleGlobal({}, deps)
    if (!out.ok) throw new Error('expected ok')
    expect(out.value.inventory.skills.map((row) => row.name)).toEqual(['agent-experience', 'academic-verify'])
  })

  it('lets the workspace save flip the global switch without touching the global lists', async () => {
    // 工作区面板也展示这个**全局**开关。服务端只改全局文件里的 `showOfficialSkills`，名单按磁盘现值保留：
    // 工作区面板没有全局 revision，回写旧名单会覆盖别人刚改的名单。
    const cwd = await makeRealCwd()
    const agent = makeAgent('session-live', cwd)
    const { deps, files } = makeDeps({ agent, skills: [OFFICIAL, OWN] })

    // 先造一份「全局关掉了一项」的策略，作为「名单必须保留」的对照物。
    const first = await handleGlobalSave(
      { mode: 'blacklist', skills: ['academic-verify'], mcps: [], showOfficialSkills: false, revision: null },
      deps,
    )
    if (!first.ok) throw new Error('expected ok')

    const saved = await handleWorkspaceSave(
      { sessionId: 'session-live', workspace: {}, showOfficialSkills: true, revision: null },
      deps,
    )
    if (!saved.ok) throw new Error('expected ok')
    // 全局名单逐字保留，只有展示开关变了。
    expect(JSON.parse(files.get(globalPolicyPath())!)).toEqual({
      mode: 'blacklist',
      skills: ['academic-verify'],
      mcps: [],
      showOfficialSkills: true,
    })
    // 回读的视图也换了口径：官方行出现在清单里。
    expect(saved.value.global.showOfficialSkills).toBe(true)
    expect(saved.value.inventory.skills.map((row) => row.name)).toEqual(['agent-experience', 'academic-verify'])
  })

  it('rejects a non-boolean display switch on the workspace save', async () => {
    const cwd = await makeRealCwd()
    const agent = makeAgent('session-live', cwd)
    const { deps } = makeDeps({ agent })
    const out = await handleWorkspaceSave(
      { sessionId: 'session-live', workspace: {}, showOfficialSkills: 'yes' },
      deps,
    )
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.error.code).toBe('bad-request')
  })

  it('groups path-less official provider rows by provider instead of runtime-injected', async () => {
    // `dsh-office` 的 `office-*` 没有 `path`（只有 provider 自用的 `locator`/`resourceBase`）：
    // 组名必须落到 provider 名，而不是「运行时注入」。
    const { deps } = makeDeps({ skills: [{ name: 'office-docx', provider: 'dsh-office' }] })
    // 官方行默认不展示：先打开展示开关。
    const saved = await handleGlobalSave(
      { mode: 'blacklist', skills: [], mcps: [], showOfficialSkills: true, revision: null },
      deps,
    )
    if (!saved.ok) throw new Error('expected ok')
    const row = saved.value.inventory.skills[0]
    expect(row?.name).toBe('office-docx')
    expect(row?.group).toBe('provider:dsh-office')
    expect(row?.groupLabel).toBe('dsh-office')
    expect(row?.sourceLabel).toBe('dsh-office')
    // 与「运行时注入」组区分开（前端对空 groupLabel 才会渲染那句文案）。
    expect(row?.groupLabel).not.toBe('')
  })

  it('makes the workspace inventory follow the global switch', async () => {
    const cwd = await makeRealCwd()
    const agent = makeAgent('session-live', cwd)
    const { deps } = makeDeps({ agent, skills: [OFFICIAL, OWN] })

    const before = await handleWorkspace({ sessionId: 'session-live' }, deps)
    if (!before.ok) throw new Error('expected ok')
    expect(before.value.inventory.skills.map((row) => row.name)).toEqual(['academic-verify'])

    const saved = await handleGlobalSave(
      { mode: 'blacklist', skills: [], mcps: [], showOfficialSkills: true, revision: null },
      deps,
    )
    if (!saved.ok) throw new Error('expected ok')

    const after = await handleWorkspace({ sessionId: 'session-live' }, deps)
    if (!after.ok) throw new Error('expected ok')
    expect(after.value.inventory.skills.map((row) => row.name)).toEqual(['agent-experience', 'academic-verify'])
  })
})

// 上游禁用模型调用（`SKILL.md` 的 `disable-model-invocation: true`）与本插件遮蔽都会让
// `modelInvocable` 变成 false，面板必须区分：前者该锁死并标注，后者用户必须还能打开。
// 判错前者 = 用户点不动本该能点的开关；判错后者 = 把用户自己关掉的行标成「已禁用」。
describe('upstreamModelInvocable（上游禁用模型调用）', () => {
  let cwd: string
  beforeEach(async () => {
    cwd = await makeRealCwd()
  })
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true })
  })

  const OFF = { name: 'upstream-off', modelInvocable: false } as const
  const ON = { name: 'plain' } as const

  it('marks a skill whose own frontmatter disables model invocation (global view)', async () => {
    const { deps } = makeDeps({ skills: [OFF, ON] })
    const out = await handleGlobal({}, deps)
    if (!out.ok) throw new Error('expected ok')
    const row = (name: string) => out.value.inventory.skills.find((entry) => entry.name === name)
    expect(row('upstream-off')).toMatchObject({ modelInvocable: false, upstreamModelInvocable: false })
    expect(row('plain')).toMatchObject({ modelInvocable: true, upstreamModelInvocable: true })
  })

  it('does not mistake our own shadow for an upstream disable', async () => {
    const agent = makeAgent('s1', cwd)
    const { deps } = makeDeps({ agent, skills: [ON], hiddenIn: ['plain'] })
    // 直接落盘（不走保存路由）：要造的正是「策略已关、shadow 已生效」这个稳态 ——
    // 走路由会先过一遍剔除逻辑，而第一笔关闭时上游真相还读不出来（见下一个用例）。
    await deps.store.saveWorkspace(cwd, { skills: { plain: false }, mcps: {} }, null)
    const out = await handleWorkspace({ sessionId: 's1' }, deps)
    if (!out.ok) throw new Error('expected ok')
    // 行数据取全局行（去重时以全局为准），所以 `modelInvocable` 是上游真值 true；
    // 关键是 `upstreamModelInvocable` 不能因为「我们遮蔽过」就被判成 false。
    expect(out.value.inventory.skills.find((row) => row.name === 'plain')).toMatchObject({
      modelInvocable: true,
      upstreamModelInvocable: true,
    })
  })

  it('reads an agent-scope-only skill honestly in both directions', async () => {
    const agent = makeAgent('s1', cwd)
    const { deps } = makeDeps({
      agent,
      skills: [ON],
      // 两个都只在 agent 层出现：一个自己禁用，一个由本插件遮蔽。
      agentOnly: [{ name: 'browser-skill', modelInvocable: false }, { name: 'demo-skill' }],
      hiddenIn: ['demo-skill'],
    })
    await deps.store.saveWorkspace(cwd, { skills: { 'demo-skill': false }, mcps: {} }, null)
    const out = await handleWorkspace({ sessionId: 's1' }, deps)
    if (!out.ok) throw new Error('expected ok')
    const row = (name: string) => out.value.inventory.skills.find((entry) => entry.name === name)
    expect(row('browser-skill')).toMatchObject({ modelInvocable: false, upstreamModelInvocable: false })
    expect(row('demo-skill')).toMatchObject({ modelInvocable: false, upstreamModelInvocable: true })
  })

  it('assumes the row is allowed when it cannot tell whether the upstream disabled it', async () => {
    /*
     * `upstreamModelInvocableOf` 第二条分支的**唯一**守门用例：行只在 agent 层出现，`fromGlobal`
     * 短路不适用，只能靠「不在我方遮蔽集里」反推。观测值 false 有两种解释（上游禁用 / 我方遮蔽），
     * 此时按「允许」处理，否则用户亲手关掉的行会被永久锁死。删掉 `|| masked.has(row.name)` 会红。
     */
    const agent = makeAgent('s1', cwd)
    const { deps } = makeDeps({
      agent,
      skills: [ON],
      agentOnly: [{ name: 'demo-skill', modelInvocable: true }],
      hiddenIn: ['demo-skill'],
    })
    await deps.store.saveWorkspace(cwd, { skills: { 'demo-skill': false }, mcps: {} }, null)
    const out = await handleWorkspace({ sessionId: 's1' }, deps)
    if (!out.ok) throw new Error('expected ok')
    expect(out.value.inventory.skills.find((row) => row.name === 'demo-skill')).toMatchObject({
      modelInvocable: false,
      upstreamModelInvocable: true,
    })
  })

  it('does not write a workspace key for a skill the upstream already disables', async () => {
    const agent = makeAgent('s1', cwd)
    const { deps, files } = makeDeps({ agent, skills: [OFF, ON] })
    const out = await handleWorkspaceSave(
      { sessionId: 's1', workspace: { skills: { 'upstream-off': true, plain: false }, mcps: {} }, revision: null },
      deps,
    )
    if (!out.ok) throw new Error('expected ok')
    // 键被剔除：写进去也只代表一条永远不生效的偏好。
    expect(JSON.parse(files.get(workspacePolicyPath(cwd))!)).toEqual({
      workspace: { skills: { plain: false } },
    })
    // 回读视图里也不该出现它 —— 原因在**写侧**：键根本没落盘，不是靠 read 侧忽略。
    expect(out.value.workspace.skills).not.toHaveProperty('upstream-off')
  })

  it('keeps the key while the name is still inside our own shadow set', async () => {
    /*
     * 遮蔽的第二个来源：**全局黑名单**也在遮蔽它（不是工作区自己落的键）。此时
     * `previous.skills` 里没有这个名字，`Object.hasOwn` 那道守卫帮不上忙，只有「减掉本插件
     * 遮蔽集」能让它不被误判成上游禁用。谁删掉 `maskedSetOf` 那道减法，这条用例就红。
     */
    const agent = makeAgent('s1', cwd)
    const { deps, files } = makeDeps({
      agent,
      skills: [ON],
      agentOnly: [{ name: 'demo-skill' }],
      hiddenIn: ['demo-skill'],
    })
    await deps.store.saveGlobal(
      { mode: 'blacklist', skills: ['demo-skill'], mcps: [], showOfficialSkills: false },
      null,
    )
    const out = await handleWorkspaceSave(
      { sessionId: 's1', workspace: { skills: { 'demo-skill': true }, mcps: {} }, revision: null },
      deps,
    )
    if (!out.ok) throw new Error('expected ok')
    // 保守保留：宁可留一个「上游真相说不清」的键，也不要替用户删掉他刚点的决定。
    expect(JSON.parse(files.get(workspacePolicyPath(cwd))!).workspace.skills).toHaveProperty(
      'demo-skill',
      true,
    )
  })

  it('keeps a historical workspace key that the upstream disabled later', async () => {
    /*
     * 上游先允许、用户在工程里落键关掉、上游随后自己禁用：读侧忽略这个键，但下次保存**不许**删掉它，
     * 否则等于替用户做决定，并让「上游放开后旧偏好复活」这条约定失效。剔除只针对**新写入**的键。
     */
    const agent = makeAgent('s1', cwd)
    const { deps, files } = makeDeps({ agent, skills: [OFF, ON] })
    await deps.store.saveWorkspace(cwd, { skills: { 'upstream-off': false }, mcps: {} }, null)
    const read = await handleWorkspace({ sessionId: 's1' }, deps)
    if (!read.ok) throw new Error('expected ok')
    const out = await handleWorkspaceSave(
      {
        sessionId: 's1',
        workspace: { skills: { 'upstream-off': false }, mcps: {} },
        revision: read.value.revision,
      },
      deps,
    )
    if (!out.ok) throw new Error('expected ok')
    expect(JSON.parse(files.get(workspacePolicyPath(cwd))!).workspace.skills).toHaveProperty(
      'upstream-off',
      false,
    )
  })

  it('drops an upstream-disabled name from the global blacklist', async () => {
    const { deps, files } = makeDeps({ skills: [OFF, ON] })
    const out = await handleGlobalSave(
      { mode: 'blacklist', skills: ['upstream-off', 'plain'], mcps: [], revision: null },
      deps,
    )
    if (!out.ok) throw new Error('expected ok')
    expect(out.value.policy.skills).toEqual(['plain'])
    expect(JSON.parse(files.get(globalPolicyPath())!).skills).toEqual(['plain'])
  })

  it('keeps a workspace key when its snapshot is incomplete', async () => {
    // 与全局同口径：两侧都不能拿残缺快照当「上游全部允许」。
    // 本 describe 没有共享的临时目录钩子，这里自带 try/finally 清理。
    const cwd = await makeRealCwd()
    try {
      const agent = makeAgent('s1', cwd)
      const { deps, files, warnings } = makeDeps({ agent, skills: [OFF], complete: false })
      // 全局先把这个名字关掉，工作区那条 `true` 才有意义（否则 `serializeWorkspacePolicy`
      // 会按 `filterAgainstGlobal` 把它当冗余删掉）。真实场景也常这样：先关，之后上游才改成自禁用。
      await deps.store.saveGlobal(
        { mode: 'blacklist', skills: [OFF.name], mcps: [], showOfficialSkills: false },
        null,
      )
      const out = await handleWorkspaceSave(
        { sessionId: 's1', workspace: { skills: { 'upstream-off': true }, mcps: {} }, revision: null },
        deps,
      )
      expect(out).toMatchObject({ ok: true })
      expect(JSON.parse(files.get(workspacePolicyPath(cwd))!).workspace.skills).toEqual({
        'upstream-off': true,
      })
      expect(warnings.some((line) => line.includes('清单快照不完整'))).toBe(true)
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('keeps the key when the inventory snapshot is incomplete', async () => {
    /*
     * 不完整观察按「未知」处理，不按「空清单」：把残缺快照当空集，`upstream-off` 就会被当成
     * 「上游没禁用」写进黑名单 —— 保存照样成功，落盘却是错误结论。宁可少剔一条，不要写错一条。
     */
    const { deps, files, warnings } = makeDeps({ skills: [OFF, ON], complete: false })
    const out = await handleGlobalSave(
      { mode: 'blacklist', skills: ['upstream-off', 'plain'], mcps: [], revision: null },
      deps,
    )
    if (!out.ok) throw new Error('expected ok')
    // 落盘时名字被规范化排序，这里只关心「两个键都在」。
    expect(JSON.parse(files.get(globalPolicyPath())!).skills).toEqual(['plain', 'upstream-off'])
    expect(warnings.some((line) => line.includes('清单快照不完整'))).toBe(true)
  })

  it('still saves when the inventory read throws twice', async () => {
    // 清单读取只是保存时顺带做的卫生工作：让用户因为 provider 抖动而存不下开关，是把附属品变成前置条件。
    // 连续两次失败（`snapshotFails: 2`，一次重试也救不回来）才降级为「不剔键」。
    const { deps, files, warnings } = makeDeps({ skills: [OFF, ON], snapshotFails: 2 })
    const out = await handleGlobalSave(
      { mode: 'blacklist', skills: ['plain'], mcps: [], revision: null },
      deps,
    )
    if (!out.ok) throw new Error('expected ok')
    expect(JSON.parse(files.get(globalPolicyPath())!).skills).toEqual(['plain'])
    expect(warnings.some((line) => line.includes('读取清单失败'))).toBe(true)
  })

  it('strips the new key when the inventory read only failed once', async () => {
    /*
     * 单次失败不该降级：降级会把新键落盘，下一次成功保存又把它当**历史键**永久保留 ——
     * 一次抖动 = 一条永不消失的死偏好，上游放开后还会复活。重试拿到完整清单，照常剔除，
     * 也不留下 warning。去掉重试后这条用例会红（键留盘 + 有 warning）。
     */
    const { deps, files, warnings } = makeDeps({ skills: [OFF, ON], snapshotFails: 1 })
    const out = await handleGlobalSave(
      { mode: 'blacklist', skills: ['upstream-off'], mcps: [], revision: null },
      deps,
    )
    if (!out.ok) throw new Error('expected ok')
    expect(JSON.parse(files.get(globalPolicyPath())!).skills).toEqual([])
    expect(warnings).toEqual([])
  })

  it('strips an official skill on the workspace side too, even while official skills are hidden', async () => {
    // 与全局侧同口径：剔除用的清单必须**全量**，否则官方 skill 的死偏好在工作区侧留下来。
    const cwd = await makeRealCwd()
    try {
      const agent = makeAgent('s1', cwd)
      const hiddenOfficial = {
        name: 'official-off',
        modelInvocable: false,
        path: '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh-official/SKILL.md',
      }
      const { deps, files } = makeDeps({ agent, skills: [hiddenOfficial, ON] })
      // 全局先关掉它，工作区那条 `true` 才不是序列化眼里的冗余键。
      await deps.store.saveGlobal(
        { mode: 'blacklist', skills: ['official-off'], mcps: [], showOfficialSkills: false },
        null,
      )
      const out = await handleWorkspaceSave(
        { sessionId: 's1', workspace: { skills: { 'official-off': true }, mcps: {} }, revision: null },
        deps,
      )
      if (!out.ok) throw new Error('expected ok')
      // 空表在序列化时整段省略，所以断言「没有这个键」而不是「等于空对象」。
      expect(JSON.parse(files.get(workspacePolicyPath(cwd))!).workspace.skills ?? {}).toEqual({})
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('reports the upstream truth on a blacklisted global row', async () => {
    /*
     * 这条钉的**不是**遮蔽分支（全局视图没有 agent，`masked` 恒空）：用户把上游已禁用的名字
     * 写进全局黑名单后，行仍在清单里、两个字段都如实为 false。遮蔽分支由 `assumes the row is allowed …` 守。
     */
    const { deps } = makeDeps({ skills: [OFF] })
    await deps.store.saveGlobal(
      { mode: 'blacklist', skills: [OFF.name], mcps: [], showOfficialSkills: false },
      null,
    )
    const out = await handleGlobal({}, deps)
    if (!out.ok) throw new Error('expected ok')
    const row = out.value.inventory.skills.find((entry) => entry.name === OFF.name)
    expect(row).toMatchObject({ modelInvocable: false, upstreamModelInvocable: false })
  })

  it('strips an official skill that the upstream disabled, even while official skills are hidden', async () => {
    /*
     * 剔除时必须读**全量**清单（`showOfficialSkills: true`）：官方 skill 被上游禁用时同样是
     * 一条死偏好，哪怕面板当前根本不列它。改成 `false` 后这条会红（行被过滤 → 禁用集为空）。
     */
    const hiddenOfficial = {
      name: 'official-off',
      modelInvocable: false,
      path: '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh-official/SKILL.md',
    }
    const { deps, files } = makeDeps({ skills: [hiddenOfficial, ON] })
    const out = await handleGlobalSave(
      { mode: 'blacklist', skills: ['official-off'], mcps: [], showOfficialSkills: false, revision: null },
      deps,
    )
    if (!out.ok) throw new Error('expected ok')
    expect(JSON.parse(files.get(globalPolicyPath())!).skills).toEqual([])
  })

  it('treats an empty cwd as no workspace, instead of reading the process directory', async () => {
    /*
     * 空 cwd 不能当路径：`workspacePolicyPath('')` 会 join 成 `.dsh-scope.json`，读到的是
     * **进程当前目录**的策略文件（别人的策略）。替身把那份文件放在相对路径上，实现仍按路径读
     * 就会返回带 `ghost` 的 workspace。
     */
    const { deps, files } = makeDeps({ agent: makeAgent('s1', '') })
    files.set('.dsh-scope.json', JSON.stringify({ workspace: { skills: { ghost: false } } }))

    const out = await handleWorkspace({ sessionId: 's1' }, deps)
    if (!out.ok) throw new Error('expected ok')
    expect(out.value.cwd).toBe('')
    expect(out.value.policyPath).toBe('')
    expect(out.value.exists).toBe(false)
    expect(out.value.workspace).toEqual(EMPTY_WORKSPACE_POLICY)
  })

  it('treats a whitespace-only cwd as no workspace on the routes side as well', async () => {
    // 与执行层的 `cwdOf` 同一条判据：`'  '` 不是路径。
    const { deps, files } = makeDeps({ agent: makeAgent('s1', '  ') })
    files.set('.dsh-scope.json', JSON.stringify({ workspace: { skills: { ghost: false } } }))
    const read = await handleWorkspace({ sessionId: 's1' }, deps)
    if (!read.ok) throw new Error('expected ok')
    expect(read.value.policyPath).toBe('')
    expect(read.value.workspace).toEqual(EMPTY_WORKSPACE_POLICY)
    const save = await handleWorkspaceSave(
      { sessionId: 's1', workspace: { skills: { ghost: false }, mcps: {} }, revision: null },
      deps,
    )
    expect(save).toMatchObject({ ok: false, error: { code: 'bad-request' } })
  })

  it('rejects a stale observed directory when the live agent has no workspace', async () => {
    const agent = makeAgent('s1', '')
    const { deps, files } = makeDeps({ agent })
    const ctx = makeFakeCtx({
      agents: { get: () => agent },
      sessionQuery: { observeSession: () => ({ header: { cwd: '/old' } }) },
    })
    const live = { ...deps, ctx }
    expect(await handleWorkspace({ sessionId: 's1' }, live)).toMatchObject({ ok: true, value: { cwd: '' } })
    expect(await handleWorkspaceSave({ sessionId: 's1', workspace: {} }, live))
      .toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect(files.size).toBe(0)
  })

  it('refuses to save a workspace policy for a session without a working directory', async () => {
    // 写侧同理：空串会被当成相对路径，在进程当前目录**创建/覆盖** `.dsh-scope.json`。
    const { deps, files } = makeDeps({ agent: makeAgent('s1', '') })
    const out = await handleWorkspaceSave(
      { sessionId: 's1', workspace: { skills: { ghost: false }, mcps: {} }, revision: null },
      deps,
    )
    expect(out).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect(files.has('.dsh-scope.json')).toBe(false)
  })

  it('keeps a historical global blacklist entry that the upstream disabled later', async () => {
    // 与工作区同口径：老条目留在文件里（读侧容忍），保存只拒绝新增。
    const { deps, files } = makeDeps({ skills: [OFF, ON] })
    await deps.store.saveGlobal({ mode: 'blacklist', skills: ['upstream-off'], mcps: [], showOfficialSkills: false }, null)
    const read = await handleGlobal({}, deps)
    if (!read.ok) throw new Error('expected ok')
    const out = await handleGlobalSave(
      { mode: 'blacklist', skills: ['upstream-off'], mcps: [], revision: read.value.revision },
      deps,
    )
    if (!out.ok) throw new Error('expected ok')
    expect(JSON.parse(files.get(globalPolicyPath())!).skills).toEqual(['upstream-off'])
  })
})
