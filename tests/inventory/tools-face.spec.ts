import { describe, expect, it } from 'vitest'
import { AgentStates } from '../../src/agent/state.ts'
import { PolicyStore, type PolicyFsLike } from '../../src/policy/store.ts'
import { handleGlobal, type RouteDeps } from '../../src/routes/handlers.ts'
import type { PluginContextLike } from '../../src/routes/session.ts'

/**
 * 宿主 `tools` 服务读取面的回归：`visible(scope)` 与 `names(scope).restrictable` 运行时存在、
 * 类型上是 `private`，`getAll` 只当兜底。用替身驱动 `handleGlobal`，确认读不到时降级成只读行，
 * 而不是让只读路由整条变成 `internal`。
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

/** 完整面：`visible`/`getAll`/`names`，`names` 同时给 `restrictable` 与 `known`。 */
function toolsService() {
  const all = [{ name: 'bash' }, { name: 'mcp__codegraph__codegraph_explore' }]
  return {
    visible: () => new Map(all.map((tool) => [tool.name, tool])),
    getAll: () => all,
    names: () => ({
      restrictable: new Set(['bash', 'mcp__codegraph__codegraph_explore']),
      known: new Set(['bash', 'mcp__codegraph__codegraph_explore']),
    }),
  }
}

/** 没有 `visible` 的最小面：钉住退到 `getAll` 的路径。 */
function toolsWithoutVisible() {
  const all = [{ name: 'bash' }, { name: 'mcp__codegraph__codegraph_explore' }]
  return {
    getAll: () => all,
    names: () => ({ restrictable: new Set(all.map((tool) => tool.name)) }),
  }
}

describe('tools 服务读取面', () => {
  it('visible/names 面能读出 MCP 行', async () => {
    const result = await handleGlobal(null, makeDeps(toolsService()))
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
        toolLoading: null,
      },
    ])
  })

  it('PTC root 下 getAll 只回程序入口时，仍按 visible 列出 MCP 行', async () => {
    // 宿主事实：`getAll` 走 `selectRoot`，PTC root 只回程序入口；拿它当可见面会让 PTC profile
    // 一行 MCP 都没有，而 `visible` 不经 root，必须优先。
    const tools = {
      ...toolsService(),
      getAll: () => [{ name: 'run_code' }],
    }
    const result = await handleGlobal(null, makeDeps(tools))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory.mcps.map((row) => row.serverName)).toEqual(['codegraph'])
  })

  it('缺 visible 时退到 getAll', async () => {
    const result = await handleGlobal(null, makeDeps(toolsWithoutVisible()))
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
