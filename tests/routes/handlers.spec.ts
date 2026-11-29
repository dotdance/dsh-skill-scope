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
import { makeFakeCtx } from '../support/fake-ctx.ts'
import type { PluginContextLike } from '../../src/routes/session.ts'
import { registerRoutes, type FetchRegisterFace, type FetchRouteSpec } from '../../src/routes/register.ts'

/**
 * 一个**真实存在**的工作区目录。
 *
 * `handleWorkspaceSave` → `store.saveWorkspace` → `ensureParentDir`（`src/policy/store.ts:66`）
 * 会走**真实 `mkdir`**，它不受本文件注入的 `fs` 替身控制。因此凡是「保存成功」的用例，
 * cwd 必须是磁盘上真实可写的目录：写死 `/home/user/proj/demo` 只在作者本机恰好存在时通过，
 * 换到 CI 的干净 runner 就 `EACCES`（实测 Linux 上 `/Users` 需 root 才能创建）。
 *
 * 用 `mkdtemp` 造一次性目录：平台无关、可写、用例之间彼此隔离。
 */
async function makeRealCwd(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'dsh-sm-routes-'))
}

/** 内存文件系统替身：与 tests/policy/store.spec.ts 同形，用真实 PolicyStore 跑路由逻辑。 */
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
  /**
   * 被本工作区关闭（= 已被 shadow 遮蔽）的 skill 名。真实宿主里这些名字在
   * **agent 作用域**的快照中消失（`src/agent/skills.ts` 的 `applySkillShadow` 把它们
   * 注册成 `modelInvocable:false` 的副本，而 agent 层的活清单不含隐藏项），
   * 但**全局作用域**的快照里仍在。替身必须复现这个差异，否则「补回被遮蔽项」
   * 这条修复在测试里根本无从触发 —— 这正是原缺陷躲过测试的原因。
   */
  hiddenIn?: string[]
  /**
   * 只存在于 **agent 作用域**快照里的行（全局快照没有它们）。
   *
   * 现实对应：Agent 启动时自注册的 `browser-skill` 这类 runtime skill。
   * 它们与 `skills` 的区别是「全局层没有这一行」，于是行组装不能拿全局行去判上游真相，
   * 必须排除本插件的遮蔽集（`upstreamModelInvocableOf` 的第二条分支）。
   */
  agentOnly?: Array<{ name: string; modelInvocable?: boolean }>
  /**
   * 快照完整性。宿主侧 `skills.snapshot` 在某个 provider 报错时返回 `complete: false`
   * （`src/inventory/skills.ts:48-54`），保存路径必须按「未知」处理而不是按「空清单」。
   */
  complete?: boolean
  /**
   * 让 `skills.snapshot` 的前 N 次调用抛错（模拟 provider 抖动一次）。
   *
   * 用「次数」而不是布尔：清单若**持续**失联，读路由本身也会失败（既有行为，与本次改动无关），
   * 那样就算保存成功，响应也只能是 `internal`，测不到「保存不被拖累」这一点。
   */
  snapshotFails?: number
} = {}) {
  const { fs, files } = makeFs()
  const warnings: string[] = []
  /**
   * 每次 `reapplyAfterSave` 调用的记账。保存路由**必须**调用它一次——
   * 这是「同一会话内改策略立即生效」的唯一来源（策略写入不发 `skills/change`）。
   */
  const reapplyCalls: number[] = []
  const store = new PolicyStore({
    fs,
    // 测试用锁替身：直接执行（真实 withFileLock 会真的去建 .lock 文件）。
    lock: async (_file, operation) => await operation(),
    logger: { warn: (message) => warnings.push(message) },
  })
  const states = new AgentStates()
  // 无 agent 时的占位 cwd。**刻意用一个不存在的路径**：这些用例不落在保存路径上，
  // 一旦将来有谁在无 agent 的 deps 上触发保存，就应该立刻炸，而不是静默依赖
  // 作者本机恰好存在某个目录（那正是本轮 CI 失败的成因）。
  const knownCwd = options.agent?.session.header?.cwd ?? '/nonexistent/dsh-test/no-agent'
  // ctx 只提供 sessionQuery / agents：handleWorkspace 走的是真实解析路径。
  // `observeSession` 必须对**未知 sessionId 抛错**——这是宿主行为，也是 unknown-session 的来源；
  // 若它无条件成功，用例 3/6 就永远测不出 unknown-session。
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
  // `modelInvocable` 默认 true（与宿主 `dsh-skill` 的缺省一致），需要造不可调用条目时显式传 false。
  // 刻意保留「不传该字段」的能力：过滤器用 `modelInvocable !== false`，
  // 字段缺失必须被视为可调用，这条断言由下面的专项用例守住。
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
  // `hiddenIn` 里的名字在 **agent 作用域**的快照里表现为「已遮蔽」。全局快照仍列全部 ——
  // 复现宿主里「关闭即遮蔽」导致的两层清单差异（`readGlobalSkills` 与 `readAgentSkills` 的分野）。
  //
  // **真实语义（必须如实复现，别简化）**：遮蔽**不删名字**，只把 `invocation.modelInvocable`
  // 置 false —— `dsh-skill` 的 `snapshot()` 走 `collect()`，而 `collect()` 只按**名字**去重，
  // 同名副本会**覆盖**元数据却不会让名字消失（`dsh-skill` 的 `collect()`）。
  // 早期替身让它「从清单消失」，那会掩盖按 `modelInvocable` 判读的逻辑错误。
  const hidden = new Set(options.hiddenIn ?? [])
  // 剩余的「抛错次数」：初值为选项给的次数，逐次递减到负数后恢复正常。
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
      schemas: () => tools,
      view: () => ({ restrictableNames: new Set(tools.map((tool) => tool.name)) }),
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

/**
 * 造一个「会话可解析但**没有** live Agent」的 ctx：`observeSession` 正常成功，
 * `agents.get` 一律返回 undefined。这是设计 6.3 的「非实时」分支，必须能独立测到。
 */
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
    /*
     * 断言真实消息片段，不假设实现用的 Identifier 名。
     * 文案在 2026-11-29 改过：清单来源已不止 loader 行（还有 `mcpManager.list()`），
     * 旧文案「读取 loader server 列表失败」说错了来源。
     */
    expect(warnings.some((message) => message.includes('已配置 MCP server 列表失败'))).toBe(true)
  })

  /*
   * 全局读取 warning 的日志**已下沉到 `PolicyStore.loadGlobal`**
   * （见 tests/policy/store.spec.ts 的 `reports the global parse warning once per revision`）。
   * 放在路由层只能覆盖「用户打开了面板」，而执行路径 `agent/hooks` 的 `evaluate` 才是
   * 真正需要它的地方；这里只保留一条断言：路由层**不再**重复记同一件事（否则每次打开
   * 面板都会多一条）。
   */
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

    // 拿**刚返回的** revision 再存一次是合法更新：它恰好等于当前文件内容。
    // 必须复用同一个 deps —— 换一个 store 就看不到上一次的写入。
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

  /**
   * 全局层同样是「保存即重新落地」——全局策略是**硬上限**，它一改，所有存活会话的
   * 可见面都要跟着收窄/放开。与工作区层同理：写入不发注册表事件，必须显式触发。
   */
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
  // 但仍避免写死作者本机的路径——换个名字即可，语义一样。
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

  it('sends the real source label for each skill, not the opaque `source` bucket', async () => {
    /*
     * 用户诉求：`source` 显示的 `custom` 对用户没有信息量，来源应写明**插件名**
     * 或**磁盘路径**。服务端在 `withGroups` 里算好 `sourceLabel`：
     * - 插件 skill（provider 非内置）→ 插件名；
     * - 磁盘 skill（provider `filesystem`）→ 注册根绝对路径；
     * - runtime 注入 → `null`（无磁盘出处，前端换文案）。
     *
     * **这条用例钉住「服务端确实填了这个字段」**：只测 `sourceLabelOf` 不够——
     * 忘了在 `withGroups` 里接线时，纯函数用例照样绿，面板却仍显示 `custom`。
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
    // 顺带钉住：`source` 字段本身仍在（策略求值/其他消费方在用它），
    // 只是 UI 不再拿它当「来源」显示。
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

  it('writes the workspace file', async () => {
    const agent = makeAgent('s1', cwd)
    const { deps, files } = makeDeps({ agent })
    const out = await handleWorkspaceSave(
      { sessionId: 's1', workspace: { skills: { a: false }, mcps: {} }, revision: null },
      deps,
    )
    expect(out).toMatchObject({ ok: true, value: { cwd, exists: true, live: true } })
    if (out.ok) expect(out.value.revision).toMatch(/^[0-9a-f]{64}$/)
    // 落盘是新形状：`workspace` 行 + 逐项布尔，没有 `mode`。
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

  /**
   * 承重回归（用户实测缺陷）：保存成功后**必须**触发一次重新落地。
   *
   * 背景：策略写入走 `fs.writeFile`，既不发 `skills/change` 也不发 `tools/change`
   * （那两个事件只由 Skill/Tool 注册表的变化触发）。缺了这条显式调用，用户在**同一会话**里
   * 启用一个 skill 后，该会话要等到新建会话才看得到——这正是用户报的病症。
   * 若有人删掉 `deps.reapplyAfterSave()`，这条用例立刻失败。
   */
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
      // 值不是布尔：`validateWorkspaceInput` 直接拒绝，不应走到重新落地。
      // 注意**不要**用「名字形状不合法」来造拒绝——工作区层刻意不校验名字形状，
      // 因为名字可能属于还没装的技能，删掉它就是删掉用户的决定。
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

  /**
   * `modelInvocable === false` 的 skill 在工作区面板上**照样列出**。
   *
   * 历史（2026-10-13 前）：这里曾断言工作区层滤掉它们，依据是一张「61 条」的参考截图。
   * 该断言现已删除，因为它的机制被证伪：那个 61 是**全局策略当时的产物**，而
   * 「滤掉 `modelInvocable === false`」在实践中造成了真实缺陷 —— 本插件遮蔽一个 skill
   * 的手段就是给它注册 `modelInvocable:false` 的副本，于是**用户每关闭一项，
   * 这一项就被自己创建的过滤器吃掉**，从面板上消失且再也打不开
   * （实测 `/home/user/proj/chat`：黑名单 56 项，面板只剩 2 项）。
   *
   * 现在两条路由都列**全量**（三态）：`modelInvocable` 只决定行上是否只读、是否带标注
   * （不变量 28），不参与入选。这段历史留下的只是「别按 `modelInvocable` 过滤」这条回归意图。
   */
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

    /**
     * **别按 `modelInvocable` 过滤**（用户明确要求）。历史上的「两层规则不同一」已在三态
     * 落地后统一为「两层都列全量」，这条用例保留的是「全局层不能隐藏非可调用项」的回归意图。
     *
     * 理由：全局层是**决定开关的地方**。若在全局层隐藏 `modelInvocable === false` 的条目，
     * 用户就再也找不到入口把它们重新打开（实测有 80 项因此失去入口）。
     */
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

    /**
     * 判定必须是 `!== false` 而不是 `=== true`：宿主里该字段**缺失**代表「未特别声明」，
     * 而 `dsh-skill` 的缺省是「可调用」。用 `=== true` 会把全部未声明该字段的 skill 误杀。
     */
    it('treats a missing modelInvocable field as invocable, not as hidden', async () => {
      const { deps } = makeDeps({ skills: [{ name: 'undeclared' }] })
      const out = await handleGlobal({}, deps)
      if (!out.ok) throw new Error('expected ok')
      expect(out.value.inventory.skills.map((row) => row.name)).toEqual(['undeclared'])
    })

    /**
     * `handleWorkspaceSave` 保存后**回读**清单并把它当下一轮的 UI 数据返回。
     * 这条回读路径必须与 `handleWorkspace` 走**同一个** `composeWorkspaceSkills`：
     * 口径一旦分叉，用户保存一次就会看到清单跳成另一种形状。
     *
     * 守卫的是**工作区侧两条路由口径一致**这个不变量（对同一份宿主清单必须给出同一个名单）。
     * `handleGlobal` **不在**这条不变量里：它按用户要求列全部 Skill。
     *
     * 清单内容由「全局层是硬上限」与「补回本工作区已关闭项」两组的用例覆盖；
     * 本用例只盯**两条路由一致**这一件事。
     */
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

      // 工作区两条路由必须逐字相同（`user-only` 不再被 `modelInvocable` 过滤掉）。
      const readNames = read.value.inventory.skills.map((row) => row.name)
      expect(saved.value.inventory.skills.map((row) => row.name)).toEqual(readNames)
      expect(readNames).toEqual(['invocable-one', 'user-only'])
      // 既然两条路由现在共用 `buildWorkspaceView`，整个返回体都应当相等——
      // 不只是 skill 名字。`revision` 例外：读取路由读到的 revision 是保存后落盘的值，
      // 保存路由回读的也是同一个值，所以这里连它一起比，能同时钉住「读取路由不是在
      // 保存前采集的快照」。
      expect(saved.value).toEqual(read.value)
      // 全局层列出全部 Skill。
      expect(global.value.inventory.skills.map((row) => row.name)).toEqual(['invocable-one', 'user-only'])
    })
  })

  /**
   * 回归防护（用户实测缺陷，2026-10-13）：**本工作区已关闭的项必须在面板上可见**。
   *
   * 缺陷形态：`/home/user/proj/chat` 的工作区黑名单有 56 项，面板只列出 2 项
   * （brainstorming、lark-doc）。用户的原话是「我的开关怎么都消失了」——
   * 他关掉的项从面板上消失，于是既看不到、也**无法再打开**。
   *
   * 机制（两条误伤叠加）：
   * 1. 起点错：工作区路由用 `readAgentSkills`（agent 作用域的**活**清单）当候选集。
   *    而「关闭一个 skill」的实现手段**就是**把它遮蔽（`src/agent/skills.ts` 注册
   *    `modelInvocable:false` 的副本）——被关闭的项在活清单里**本来就不存在**。
   * 2. 二次误伤：在被遮蔽项已经缺席的情况下，又套一层 `invocableOnly` 过滤。
   *
   * 当时的修复口径是「全局未关闭 ∩（Agent 可见 ∪ 本工作区已关闭）」；三态落地后改成
   * **全局清单 ∪ 会话作用域清单**的全量并集（被遮蔽项本来就在全局清单里，所以「找不回来」
   * 这个缺陷从根上消失）。这条用例保留的是那个回归意图，不变量 2、28 是当前口径。
   */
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

    /**
     * 全局关掉的项**照样列出**（三态语义，2026-10-20 起）。
     *
     * 旧语义下这里是「全局是硬上限，两侧都关的项不补回，工作区只能收窄」。
     * 新语义下全局只是**默认值**：这一行必须出现在面板上，否则用户在本工程里
     * 找不到入口把它打开——而「能打开」正是本次改动要的东西。
     *
     * 因此本用例现在断言的是它的反面：名字在清单里，且**仍然生效为关闭**
     * （没有任何一层说它开着）。两者缺一不可：只断言「在清单里」会让
     * 「列出来但被当成开着」这种错误通过。
     */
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
      // 但生效状态仍是「关」：全局关了它，本工程没有任何一层说「开」。
      // 返回体必须把两层的原始决定都交给客户端，否则面板算不出红标。
      expect(out.value.global.skills).toContain('closed-both')
      // 本层的 `false` 与全局同向，保存时已被剔除 ⇒ 键不存在 = 跟随全局（也是关）。
      expect(out.value.workspace.skills['closed-both']).toBeUndefined()
    })

    /**
     * **不可被模型调用**的项也必须列出来。
     *
     * 这是本插件历史缺陷的正面钉子：面板一度按 `modelInvocable` 过滤，于是
     * 「本工作区关闭、全局放行」的项（遮蔽后 `mi=false`）**完全消失**，用户既看不见
     * 也没入口打开。口径：`disable-model-invocation: true` 也要列出，
     * 状态用行内文案「不可被模型调用」区分。
     *
     * 注意替身此刻必须让该行**带 `modelInvocable: false`**，否则「再套一层
     * `invocableOnly` 过滤」这类回归不会失败 —— 旧替身行里没有 `invocation` 字段，
     * 过滤是 no-op，实测确实抓不到。
     */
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

    /**
     * 真实形态的钉子：`disable-model-invocation: true` 的 skill（全局行本身就 `mi=false`）
     * 出现在工作区清单里时**不得**被过滤掉。
     *
     * 与上一条的区别：上一条的 `mi=false` 是**遮蔽**造成的（全局行 `mi=true`），
     * 这一条的 `mi=false` 是**作者标记**造成的（全局行本身就是 false）—— 两者都
     * 必须列出。若有人把 `invocableOnly` 加回 `composeWorkspaceSkills`，
     * 这一条会立刻失败。
     */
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
      // `SkillRow` 已把 `invocation.modelInvocable` 摊平成布尔字段（`src/inventory/skills.ts:122`）。
      expect(row?.modelInvocable).toBe(false)
    })

    /**
     * 名字已被删除（全局清单里也没有）时**不**补空壳行：
     * 没有行数据就渲染不出描述与来源，硬塞只会给用户一个点不动的开关。
     */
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

  /**
   * **全局层只是默认值**（2026-10-20 语义变更，取代原「全局层是硬上限」）。
   *
   * 旧语义（本组用例原来的写法）：全局关闭的项在工作区面板上**完全不显示**，
   * 工作区只能把全局的开着的项关掉，反方向不可能。
   *
   * 新语义：全局层是**默认值**。全局关掉的项照样列在面板上，用户可以在本工程里
   * 把它打开；反过来也可以把全局开着的项关掉。返回体因此带**两份策略**
   * （`global` + `workspace`），客户端据 `workspace[名字] ?? !global.includes(名字)`
   * 算最终状态与红标。
   *
   * 为什么必须「照样列出来」：只放开显示而不给能力，就是一排按不动的死按钮；
   * 只给能力而不显示，用户连按钮都看不见。两件事是一对，必须同时成立。
   */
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
      // 旧字段已删除。留着它们会让客户端继续按「被摘掉」的假设渲染。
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

    /**
     * 反方向同样成立：全局**开着**的项可以被本工作区关掉。
     *
     * 这条与上面「打开」那条是一对。只测一个方向时，把求值写成
     * `local || 全局` 或 `全局 && local` 这类错误都能蒙混过关。
     */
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

    /**
     * 清单来源必须是**并集**：全局清单 ∪ 活清单。
     *
     * `browser-skill` 这类自注册项在全局快照里存在、在 agent 活清单里也存在，但
     * **只在活清单里**出现的项（会话运行时注入的）同样必须列出来——用户要能关掉它。
     * 若把并集退化成「只用全局清单」，这些项就没有开关了。
     */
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

/**
 * 官方 skill 的**展示开关**（`showOfficialSkills`）。
 *
 * 两条路由用同一个值：开关存在全局策略里，所以「全局面板显示什么」与「工作区面板
 * 显示什么」永远同口径。这里钉住四件事：
 * - 缺省（关）时官方行不出来，且不是「被关掉」，只是不列；
 * - 打开后官方行按普通行出现；
 * - 打开只改展示，不改任何名字的开/关（策略名单不变）；
 * - 工作区路由跟随全局开关（不是各自读一次）。
 */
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
    /*
     * 工作区面板也展示这个**全局**开关（用户要求）。它随 `workspace/save` 提交：
     * 服务端只改全局文件里的 `showOfficialSkills`，全局名单按磁盘现值保留——
     * 因为工作区面板没有全局 revision，回写旧名单会覆盖别人刚改的名单。
     */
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
    /*
     * `dsh-office` 的 7 条 `office-*` 没有 `path`（只有 provider 自用的 `locator`/`resourceBase`）。
     * 旧分组把它们塞进「运行时注入」，与行详情里的「来源：dsh-office」矛盾。
     * 这里走真实路由，钉住「组名 = provider 名」这个用户可见结果。
     */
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

/**
 * 上游禁用模型调用（`SKILL.md` 的 `disable-model-invocation: true`）。
 *
 * 面板要区分两件看起来一样的事：**上游自己禁用**（开关该锁死、要标注）与
 * **本插件遮蔽**（`modelInvocable` 同样是 false，但那是我们写的 shadow，用户必须还能打开）。
 * 判错任一边都有具体代价：判错前者的方向是用户点不动一个本该能点的开关；
 * 判错后者是把用户自己关掉的行标成「skill 内已禁用」，他再也打不开。
 */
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
    // `hiddenIn` 复现宿主语义：遮蔽不删名字，只把 invocation.modelInvocable 置 false。
    const agent = makeAgent('s1', cwd)
    const { deps } = makeDeps({ agent, skills: [ON], hiddenIn: ['plain'] })
    /*
     * 直接落盘（不走保存路由）：要造的正是「策略已关、shadow 已生效」这个**稳态**。
     * 走路由会先过一遍剔除逻辑，而第一笔关闭时上游真相还读不出来（见下一个用例）。
     */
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
     * `upstreamModelInvocableOf` 第二条分支的**唯一**守门用例：行只在 agent 层出现
     * （全局清单里没有它），于是 `fromGlobal` 短路不适用，只能靠「不在我方遮蔽集里」反推。
     *
     * 构造：上游允许（fixture 里 `invocation.modelInvocable: true`），但本工作区关掉了它
     * ⇒ 宿主把同名 shadow 的 `modelInvocable` 置 false（`hiddenIn` 复现该语义）。
     * 观测值 false 有两种解释（上游禁用 / 我方遮蔽），此时按「允许」处理，
     * 否则用户亲手关掉的行会被永久锁死、再也点不开。删掉 `|| masked.has(row.name)` 这条会红。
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
     * 遮蔽的第二个来源：**全局黑名单**也在遮蔽它（不是工作区自己落的键）。
     * 这时 `previous.skills` 里没有这个名字，`Object.hasOwn` 那道守卫帮不上忙 ——
     * 只有「减掉本插件遮蔽集」这一步能让它不被误判成「上游禁用」而剔掉。
     * 谁删掉 `maskedSetOf` 那道减法，这条用例就红。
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
     * 时序：上游**曾经**允许 → 用户在工程里关掉它（落了一个键）→ 上游后来自己禁用了。
     * 读侧忽略这个键（行只读、值无意义），但**不许**在下次保存时删掉它：
     * 删掉等于替用户做决定，也让「上游哪天放开，旧偏好复活一次」这条约定失效。
     * 剔除只针对**新写入**的键（见上一个用例）。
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
    // 与全局同口径（`docs/design.md:261`）：两侧都不能拿残缺快照当「上游全部允许」。
    // 本 describe 没有共享的临时目录钩子，这里自带 try/finally 清理。
    const cwd = await makeRealCwd()
    try {
      const agent = makeAgent('s1', cwd)
      const { deps, files, warnings } = makeDeps({ agent, skills: [OFF], complete: false })
      /*
       * 全局先把这个名字关掉，工作区那条 `true` 才是**有意义**的（否则
       * `serializeWorkspacePolicy` 会按 `filterAgainstGlobal` 把它当冗余删掉，
       * 与本节无关）。真实场景里也常这样：用户早先关过它，之后上游才改成自禁用。
       */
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
     * `docs/design.md:261`：不完整观察按「未知」处理，不按「空清单」。
     * 这里若把残缺快照当空集，`upstream-off` 会被当成「上游没禁用」而写进黑名单 ——
     * 保存照样成功，但落盘的是错误结论。宁可少剔一条，也不要写错一条。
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
     * 重试这条路径为什么要存在：降级会把新键落盘，而下一次成功保存会因为「键已存在」
     * 把它当**历史键**永久保留 —— 一次抖动 = 一条永不消失的死偏好，上游放开后还会复活。
     * 所以单次失败不该降级：重试拿到完整清单，照常剔除，也不该留下 warning。
     * 去掉重试后这条用例会红（键留盘 + 有 warning）。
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
     * 这条钉的**不是**遮蔽分支（全局视图没有 agent，`masked` 恒空），而是：
     * 用户把一条上游已禁用的名字写进全局黑名单后，行仍在清单里、且两个字段都如实为 false。
     * 「遮蔽分支」由 `assumes the row is allowed when it cannot tell …` 守。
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
     * 剔除时必须读**全量**清单（`showOfficialSkills: true`）：官方 skill 被上游禁用时
     * 同样会变成一条死偏好，哪怕面板当前根本不列它。改成 `false` 后这条用例会红
     * （行被过滤 → 禁用集为空 → 键留盘）。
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
