import { describe, expect, it } from 'vitest'
import { AgentStates } from '../../src/agent/state.ts'
import { PolicyStore, type PolicyFsLike } from '../../src/policy/store.ts'
import { handleGlobal, type RouteDeps } from '../../src/routes/handlers.ts'
import type { PluginContextLike } from '../../src/routes/session.ts'

/**
 * 宿主 `tools` 服务的代际差异回归：0.2.2 系有 `schemas(scope?)`/`view(scope)`，0.2.3-alpha.3 换成
 * `getAll(scope)`/`names(scope)`（返回 `{restrictable, known}`）。只能运行时探测，不能在类型上写死；
 * 两代替身各驱动一遍 `handleGlobal`，确保任何一代都不会让只读路由整条变成 `internal`。
 */
function makeFs(): PolicyFsLike {
  return {
    readFile: async (path) => {
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
    },
    fileExists: async () => false,
    writeFile: async () => {},
  }
}

function makeDeps(tools: unknown): RouteDeps {
  const logger = { warn: () => {} }
  const store = new PolicyStore({ fs: makeFs(), lock: async (_file, op) => await op(), logger })
  return {
    store,
    states: new AgentStates(),
    skills: { snapshot: async () => ({ skills: [], complete: true }) },
    tools: tools as RouteDeps['tools'],
    configuredServers: async () => [],
    logger,
    ctx: { get: () => undefined, logger } as unknown as PluginContextLike,
    reapplyAfterSave: async () => {},
  }
}

/**
 * alpha.3 形态：`get`/`getAll`/`restrict`/`names`，外加运行时仍存在、类型上是 private 的 `visible`
 * ——它才是旧 `schemas` 的等价物（不经 root）。
 */
function toolsAlpha3() {
  const all = [{ name: 'bash' }, { name: 'mcp__codegraph__codegraph_explore' }]
  return {
    visible: () => new Map(all.map((tool) => [tool.name, tool])),
    getAll: () => all,
    get: (name: string) => all.find((tool) => tool.name === name),
    restrict: () => () => {},
    names: () => ({
      restrictable: new Set(['bash', 'mcp__codegraph__codegraph_explore']),
      known: new Set(['bash', 'mcp__codegraph__codegraph_explore']),
    }),
  }
}

/** 没有 `visible` 的 alpha.3 变体：钉住退到 `getAll` 的路径。 */
function toolsAlpha3WithoutVisible() {
  const all = [{ name: 'bash' }, { name: 'mcp__codegraph__codegraph_explore' }]
  return {
    getAll: () => all,
    names: () => ({ restrictable: new Set(all.map((tool) => tool.name)) }),
  }
}

/** 0.2.2 形态：`schemas` + 不含 `visible` 的 `view`，钉住 `schemas` 这一档。 */
function toolsLegacy() {
  const all = [{ name: 'bash' }, { name: 'mcp__codegraph__codegraph_explore' }]
  return {
    schemas: () => all,
    view: () => ({ restrictableNames: new Set(all.map((tool) => tool.name)) }),
  }
}

/** 0.2.2 的另一形态：只有 `view()`，`visible` 与 `restrictableNames` 都在里面。 */
function toolsLegacyViewOnly() {
  const all = [{ name: 'bash' }, { name: 'mcp__codegraph__codegraph_explore' }]
  return {
    view: () => ({
      visible: new Map(all.map((tool) => [tool.name, tool])),
      restrictableNames: new Set(all.map((tool) => tool.name)),
    }),
  }
}

describe('tools 服务代际兼容', () => {
  it('0.2.3-alpha.3 形态（visible/getAll/names）能读出 MCP 行', async () => {
    const result = await handleGlobal(null, makeDeps(toolsAlpha3()))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory.mcps).toEqual([
      {
        serverName: 'codegraph',
        toolCount: 1,
        toolNames: ['mcp__codegraph__codegraph_explore'],
        source: 'scope',
        restrictable: true,
        loaded: true,
      },
    ])
  })

  it('PTC root 下 getAll 只回程序入口时，仍按 visible 列出 MCP 行', async () => {
    // 宿主事实：`getAll` 走 `selectRoot`，PTC root 只回程序入口；拿它当可见面会让 PTC profile
    // 一行 MCP 都没有，而 `visible` 不经 root，必须优先。
    const tools = {
      ...toolsAlpha3(),
      getAll: () => [{ name: 'run_code' }],
    }
    const result = await handleGlobal(null, makeDeps(tools))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory.mcps.map((row) => row.serverName)).toEqual(['codegraph'])
  })

  it('缺 visible 时退到 getAll（alpha.3 的最小面）', async () => {
    const result = await handleGlobal(null, makeDeps(toolsAlpha3WithoutVisible()))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory.mcps.map((row) => row.serverName)).toEqual(['codegraph'])
    expect(result.value.inventory.mcps[0]?.restrictable).toBe(true)
  })

  it('0.2.2 形态（schemas/view）仍然能读出 MCP 行', async () => {
    const result = await handleGlobal(null, makeDeps(toolsLegacy()))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory.mcps.map((row) => row.serverName)).toEqual(['codegraph'])
    expect(result.value.inventory.mcps[0]?.restrictable).toBe(true)
  })

  it('0.2.2 形态只有 view().visible 时也能读出 MCP 行', async () => {
    const result = await handleGlobal(null, makeDeps(toolsLegacyViewOnly()))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory.mcps.map((row) => row.serverName)).toEqual(['codegraph'])
    expect(result.value.inventory.mcps[0]?.restrictable).toBe(true)
  })

  it('getAll 抛 TOOL_REGISTRY_UNAVAILABLE 时退回 names().known，面板仍列出 server', async () => {
  // 真实 ToolsService 未挂 root registry 时 `getAll()` 抛 `TOOL_REGISTRY_UNAVAILABLE`，而 `names()` 只读层照常可用。
    const tools = {
      getAll: () => {
        throw Object.assign(new Error('no root'), { code: 'TOOL_REGISTRY_UNAVAILABLE' })
      },
      names: () => ({
        restrictable: new Set(['mcp__codegraph__codegraph_explore']),
        known: new Set(['mcp__codegraph__codegraph_explore', 'bash']),
      }),
    }
    const result = await handleGlobal(null, makeDeps(tools))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory.mcps.map((row) => row.serverName)).toEqual(['codegraph'])
    expect(result.value.inventory.mcps[0]?.restrictable).toBe(true)
  })

  it('names().known 排在 getAll 之前：PTC root 只剩 run_code 时仍能列出 server', async () => {
  // `getAll` 过 `selectRoot`，PTC profile 只回 `run_code`；排在 `known` 之前时 known 永远轮不到，面板会说「没有工具」。
    const tools = {
      getAll: () => [{ name: 'run_code' }],
      names: () => ({ known: new Set(['mcp__codegraph__codegraph_explore']) }),
    }
    const result = await handleGlobal(null, makeDeps(tools))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory.mcps.map((row) => row.serverName)).toEqual(['codegraph'])
    // names() 没给 restrictable 时只读：面板不该谎称可关。
    expect(result.value.inventory.mcps[0]?.restrictable).toBe(false)
  })

  it('names() 自己抛错时不逃逸成 internal', async () => {
    // `names` 这档若没包 try，抛错会逃到 `readMcpRows`，把只读路由整条变成「路由处理失败」。
    const tools = {
      names: () => {
        throw new Error('scoped context disposed')
      },
    }
    const result = await handleGlobal(null, makeDeps(tools))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory.mcps).toEqual([])
  })

  it('只有 getAll 能读时降级为只读行，而不是整条路由失败', async () => {
    const result = await handleGlobal(
      null,
      makeDeps({ getAll: () => [{ name: 'mcp__codegraph__codegraph_explore' }] }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory.mcps[0]?.restrictable).toBe(false)
  })
})
