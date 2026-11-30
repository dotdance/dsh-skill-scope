/**
 * 路由层的清单读取：把「读一次清单」的**重试与降级口径**从 HTTP 处理函数里搬出来。
 *
 * 这些函数原先住在 `src/routes/handlers.ts`，于是每个 handler 都得先知道「清单可能残缺、
 * 可能要重试、`showOfficialSkills` 要同一入参喂两份清单」这些细节。现在处理函数只负责
 * 解析入参、调用、组装信封；这里负责「读到的是什么」和「读不清怎么办」。
 *
 * 上游真相本身不在这里，在 `src/policy/upstream.ts`——那一层是纯函数，不需要 `RouteDeps`。
 */

import type { EffectivePolicy } from '../policy/evaluate.ts'
import { hiddenNames } from '../policy/evaluate.ts'
import { upstreamDisabledInScope, upstreamDisabledOf } from '../policy/upstream.ts'
import { classifyMcp, restrictableNamesOf, toolNamesOf, type McpRow } from '../inventory/mcp.ts'
import {
  readAgentSkills,
  readGlobalSkills,
  type SkillInventory,
  type SkillRow,
} from '../inventory/skills.ts'
import type { RouteDeps } from './handlers.ts'
import type { SessionView } from './session.ts'

/**
 * 当前生效策略下被本插件遮蔽的 skill 名字。执行层用 `deniedNames`（只判策略、不求交），
 * 面板这里用 `hiddenNames`（再与清单求交），只为少画不存在的行。
 */
export function maskedSkillNames(
  rows: readonly SkillRow[],
  effective: EffectivePolicy,
): ReadonlySet<string> {
  return new Set(hiddenNames({ skills: rows.map((row) => row.name), mcps: [] }, effective).skills)
}

/**
 * 「本插件遮蔽集」。只有活 Agent 才有 shadow：没有 Agent 时返回空集（此时任何
 * `modelInvocable: false` 都是上游事实），有 Agent 时用生效策略纯内存算一遍。
 */
export function maskedSetOf(
  rows: readonly SkillRow[],
  view: SessionView,
  effective: EffectivePolicy,
): ReadonlySet<string> {
  return view.agent === null ? new Set<string>() : maskedSkillNames(rows, effective)
}

/**
 * 读 MCP 清单。`configuredServers()` 可能 reject，宿主 `tools` 面也可能缺方法（跨代漂移）：
 * 这类失败只记 warning 并按空清单/只读继续，否则「读一次面板」会整片变成 `internal`。
 */
export async function readMcpRows(
  deps: Pick<RouteDeps, 'configuredServers' | 'tools' | 'logger'>,
): Promise<McpRow[]> {
  let configuredServers: string[] = []
  try {
    configuredServers = await deps.configuredServers()
  } catch (error) {
    deps.logger.warn(
      `dsh-skill-scope: 读取已配置 MCP server 列表失败（loader 行 + mcpManager，按空列表处理）：${String(error)}`,
    )
  }
  const scopeToolNames = toolNamesOf(deps.tools)
  if (scopeToolNames === null) {
    deps.logger.warn(
      'dsh-skill-scope: 宿主 tools 服务既无 getAll/schemas，读不到可见工具清单（MCP 面板按空清单展示）',
    )
  }
  const restrictableNames = restrictableNamesOf(deps.tools)
  if (scopeToolNames !== null && restrictableNames === null) {
    deps.logger.warn(
      'dsh-skill-scope: 宿主 tools 服务既无 names/view，读不到可收窄工具集（MCP 开关退化为只读）',
    )
  }
  return classifyMcp({
    scopeToolNames: scopeToolNames ?? [],
    restrictableNames: restrictableNames ?? new Set<string>(),
    configuredServers,
  })
}

/**
 * 工作区面板的 Skill 清单：全局清单 ∪ 会话可见清单。必须取并集：`browser-skill` 这类
 * 能力由 Agent 启动时自注册，不在全局注册表里，只读全局清单会让用户找不到入口。
 * 按 `name` 去重，同名以全局行为准（来源信息更完整）；`complete` 取两者之与，只有
 * 保存路径用它判断能否下「上游禁用」结论（`upstreamDisabledSkillNames`）。
 * `fromGlobal` 是并集副产物，供 `upstreamModelInvocableOf` 区分上游真相。
 * `showOfficialSkills` 同一入参喂两份清单，避免同一条事实两种呈现。
 */
export async function readWorkspaceSkills(
  deps: Pick<RouteDeps, 'skills'>,
  view: SessionView,
  cwd: string | null,
  showOfficialSkills: boolean,
): Promise<SkillInventory & { fromGlobal: ReadonlySet<string> }> {
  const global = await readGlobalSkills(deps.skills, { showOfficialSkills })
  const fromGlobal = new Set(global.rows.map((row) => row.name))
  if (view.agent === null) return { ...global, fromGlobal }
  const scoped = await readAgentSkills(deps.skills, view.agent, cwd, { showOfficialSkills })
  const extra = scoped.rows.filter((row) => !fromGlobal.has(row.name))
  return { rows: [...global.rows, ...extra], complete: global.complete && scoped.complete, fromGlobal }
}

/** 清单读取的尝试次数。理由见 `readCompleteInventory`。 */
export const INVENTORY_ATTEMPTS = 2

/**
 * 读一份完整清单：失败或残缺时再试一次，两次都不行返回 `null`（调用方据此不剔键/降级渲染）。
 * 直接降级会把新键原样落盘，下次保存又把它当历史键永久保留：一次 provider 抖动就换来
 * 一条永不消失的死偏好。
 */
export async function readCompleteInventory<T extends SkillInventory>(
  deps: Pick<RouteDeps, 'logger'>,
  read: () => Promise<T>,
  consequence = '本次保存不剔除上游禁用项（按未知处理）',
): Promise<T | null> {
  // 记最后一次失败的原因：两次可能不同（先抛错、再不完整），写第一次的会误导排查。
  let last = '清单读取不可用'
  for (let attempt = 1; attempt <= INVENTORY_ATTEMPTS; attempt += 1) {
    try {
      const inventory = await read()
      if (inventory.complete) return inventory
      last = '清单快照不完整'
    } catch (error) {
      last = `读取清单失败：${String(error)}`
    }
  }
  deps.logger.warn(
    `dsh-skill-scope: ${last}（连续 ${String(INVENTORY_ATTEMPTS)} 次），${consequence}`,
  )
  return null
}

/**
 * 上游自己禁用了模型调用的 skill 名字集合（两条保存路由共用）。这类 skill 写不写开关
 * 都改变不了模型能否调用（`modelInvocable: false` 是上游硬上限），因此保存时不新增键；
 * 上一版策略里已有的键原样保留（删掉等于替用户做决定）。判据是「上游禁用 且 上一版没有」。
 * 清单取全量（`showOfficialSkills: true`），与执行层遮蔽集同源；读不清返回 `null`，
 * 调用方不剔任何键——不完整观察按「未知」，不按「空清单」。
 */
export async function upstreamDisabledNames(
  deps: RouteDeps,
): Promise<ReadonlySet<string> | null> {
  const upstream = await readCompleteInventory(deps, () =>
    readGlobalSkills(deps.skills, { showOfficialSkills: true }),
  )
  if (upstream === null) return null
  return upstreamDisabledOf(upstream.rows)
}

export async function upstreamDisabledSkillNames(
  deps: RouteDeps,
  view: SessionView,
  cwd: string | null,
  previous: EffectivePolicy,
): Promise<ReadonlySet<string> | null> {
  // 清单读取是保存时顺带做的卫生工作：`skills.snapshot` 抖一下不能让用户存不下任何开关。
  const skills = await readCompleteInventory(deps, () => readWorkspaceSkills(deps, view, cwd, true))
  if (skills === null) return null
  const masked = maskedSetOf(skills.rows, view, previous)
  return upstreamDisabledInScope(skills.rows, skills.fromGlobal, masked)
}
