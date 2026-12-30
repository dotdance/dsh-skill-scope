import type { Context } from '@deepseek-ai/cordis'
import { assemble, type AssemblyContext } from './assembly.ts'

/** 插件名（Cordis 服务名）；包与 client bundle 的 id 是 `@dotdance/dsh-skill-scope`。 */
export const name = 'dsh-skill-scope'

/**
 * 需要的宿主服务；`skills` / `tools` / `agents` 是硬依赖，清单读取与收窄动作取不到替代。
 * 刻意不注入：`systemPrompt`（收窄在创建与后续变化时落地；被隐藏 MCP server 的说明段落
 * 由宿主以无参 `text` 注册、工具关掉后文字仍在，需覆盖同名段落；按 Agent 经 `agentService`
 * （preset `serviceFor` → `agent.ctx.get` → 根 `ctx.get`，写路径经 `makeScopedService`）惰性解析；
 * 写进 `inject` 会让无此服务的 profile 停在 waiting）、
 * `fs`（策略读写走宿主侧 `node:fs` + `writeFileAtomic` + `withFileLock`）、
 * `connection` / `sessionQuery`（headless profile 也必须能装配，路由改用 `ctx.inject` 与 `ctx.get` 可选读）。
 */
export const inject = ['skills', 'tools', 'agents'] as const

/**
 * 组装 Host 半边：建策略存储与 Agent 状态 → 装钩子 → 注册路由。每步都要 fail-open：
 * 可选能力缺失只降级对应功能并记 warning，不让插件加载失败（硬依赖已由 `inject` 保证到场）。
 */
export async function apply(ctx: Context): Promise<void> {
  const assembly = assemble(ctx as unknown as AssemblyContext)
  ctx.effect(() => assembly.disposeHooks)
  ctx.effect(() => assembly.disposeRoutes)
  await assembly.reapplyLiveAgents()
  ctx.logger.info(`${name}: applied`)
}
