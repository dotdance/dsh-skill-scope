import { describe, expect, it } from 'vitest'
import { AgentStates } from '../../src/agent/state.ts'
import { PolicyStore, type PolicyFsLike } from '../../src/policy/store.ts'
import { handleGlobal, type RouteDeps } from '../../src/routes/handlers.ts'
import type { PluginContextLike } from '../../src/routes/session.ts'

/**
 * 宿主 `tools` 服务的**代际差异**回归。
 *
 * 用户实测报错：`路由处理失败：TypeError: deps.tools.schemas is not a function`。
 * 事实来源（读 `/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-tools`）：
 *
 * - 0.2.2-rc.5 / 0.2.3-alpha.1：`schemas(scope?)` 公开、`view(scope)` 返回
 *   `{ visible, registrations, knownNames, restrictableNames }`；
 * - 0.2.3-alpha.3：`schemas()` 与 `view()` 都不存在，改为 `getAll(scope)`（公开）
 *   与 `names(scope)`（返回 `{ restrictable, known }`）。
 *
 * 所以「用哪一代」只能运行时按能力探测，不能在类型上写死。本文件用两代替身分别
 * 驱动 `handleGlobal`，确保任何一代都不会让整条只读路由变成 `internal`。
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
 * 0.2.3-alpha.3 形态：`get` / `getAll` / `restrict` / `names`，外加运行时仍存在的
 * `visible`（TS 上是 private）。`visible` 才是旧 `schemas` 的等价物：不经 root。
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

/** 只有 `getAll` / `names` 的 alpha.3 变体：钉住「没有 `visible` 时退到 `getAll`」。 */
function toolsAlpha3WithoutVisible() {
  const all = [{ name: 'bash' }, { name: 'mcp__codegraph__codegraph_explore' }]
  return {
    getAll: () => all,
    names: () => ({ restrictable: new Set(all.map((tool) => tool.name)) }),
  }
}

/** 0.2.2 形态：`schemas` + `view`。`view().visible` 不在替身里，钉住 `schemas` 这一档。 */
function toolsLegacy() {
  const all = [{ name: 'bash' }, { name: 'mcp__codegraph__codegraph_explore' }]
  return {
    schemas: () => all,
    view: () => ({ restrictableNames: new Set(all.map((tool) => tool.name)) }),
  }
}

/** 0.2.2 形态的另一种：只有 `view()`（`visible` + `restrictableNames` 都在里面）。 */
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
    // 宿主事实（`dsh-tools/lib/index.js:663`、`:670-672`）：`getAll` 走 `selectRoot`，
    // 「a PTC root only its program entry」。若拿 `getAll` 当可见面，PTC profile 上
    // 面板会一行 MCP 都没有；`visible`（`:591-605`）不经 root，必须优先。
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
    // 实测（真实 ToolsService 实例，未挂 root registry）：
    // `getAll()` 抛 `TOOL_REGISTRY_UNAVAILABLE`，而 `names()` 只读层、照常可用。
    // 这条路径必须在没有 root 的 profile 上仍能画出 MCP 行。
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
    // `getAll` 过 `selectRoot`，PTC profile 只回程序入口（`run_code`）。它返回**非 null**
    // 的数组，所以只要排在 `names().known` 之前，`known` 就永远轮不到——面板会说
    // 「这台 server 没有工具」，而实际上工具都在。宁可偏多（known 含被挡掉的名字），
    // 不能偏少：用户要靠这一行把 server 打开。
    const tools = {
      getAll: () => [{ name: 'run_code' }],
      names: () => ({ known: new Set(['mcp__codegraph__codegraph_explore']) }),
    }
    const result = await handleGlobal(null, makeDeps(tools))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.inventory.mcps.map((row) => row.serverName)).toEqual(['codegraph'])
    // 没有 `restrictable` 就只读：这里 names() 没给 restrictable，面板不该谎称可关。
    expect(result.value.inventory.mcps[0]?.restrictable).toBe(false)
  })

  it('names() 自己抛错时不逃逸成 internal', async () => {
    // 审查发现：`names` 这一档原先没包 try，抛错会从 `toolNamesOf` 逃到
    // `readMcpRows`，让整条只读路由变成 `路由处理失败：…`——正是本次要消灭的形态。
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
