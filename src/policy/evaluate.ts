import type { LayerPolicy } from './schema.ts'
import type { Domain, WorkspacePolicy } from './workspace-schema.ts'

// 两层生效集求值：工作区逐项覆盖全局，供面板展示（`hiddenNames`）与执行遮蔽（`deniedNames`）。
/**
 * 一个会话实际生效的两层策略。工作区是逐项绝对状态，可**打开**全局关着的项
 * （见 `docs/design.md`）。
 */
export interface EffectivePolicy {
  global: LayerPolicy
  workspace: WorkspacePolicy | null
}

/** 两层生效集求值用到的清单（名字本身，不含元数据）。 */
export interface Inventories {
  skills: readonly string[]
  mcps: readonly string[]
}

/**
 * 两层生效集求值的结果，只服务**面板展示**（`src/routes/inventory.ts` 的 `maskedSkillNames` 按清单求交）。
 */
export interface HiddenResult {
  skills: string[]
  mcps: string[]
}

const deniedOf = (global: LayerPolicy, domain: Domain): readonly string[] =>
  domain === 'skills' ? global.skills : global.mcps

/**
 * 建一个「某域名字 → 是否启用」的判定函数：**工作区有决定就用决定，没有就跟随全局**。
 * 只有自有键才是决定，不能把 `constructor` 等继承属性当成状态；`false` 是有效值，
 * 所以回退用 `??` 而非 `||`（会吞掉「明令关」）。
 * 返回函数而不是单次判定：调用方按域遍历，每次重建 Set 会让清单退化成 O(n²)。
 */
export function openResolver(effective: EffectivePolicy, domain: Domain): (name: string) => boolean {
  const denied = new Set(deniedOf(effective.global, domain))
  const local = effective.workspace?.[domain]
  return (name) => (local !== undefined && Object.hasOwn(local, name) ? local[name] : undefined) ?? !denied.has(name)
}

/**
 * 策略**单独**决定的关闭名单（不求交清单），执行层用它当「该遮蔽谁」的唯一依据。
 * 清单是易变量（目录重扫时会短暂变短），求交会让抖动直接改写关闭集，所以求交只留在
 * `hiddenNames`。候选集是全局黑名单 ∪ 工作区显式关掉的名字，再剔除被工作区打开的。
 */
export function deniedNames(effective: EffectivePolicy, domain: Domain): string[] {
  const open = openResolver(effective, domain)
  const candidates = new Set<string>(deniedOf(effective.global, domain))
  const local = effective.workspace?.[domain]
  if (local !== undefined) {
    for (const [name, enabled] of Object.entries(local)) {
      if (enabled === false) candidates.add(name)
    }
  }
  return [...candidates].filter((name) => !open(name)).sort()
}

/**
 * 计算一个会话**被关掉**的名字，供面板展示：对**清单**求交（「存在的才算」），逐名字解析。
 */
export function hiddenNames(inventories: Inventories, effective: EffectivePolicy): HiddenResult {
  const openSkill = openResolver(effective, 'skills')
  const openMcp = openResolver(effective, 'mcps')
  const skills = inventories.skills.filter((name) => !openSkill(name)).sort()
  const mcps = inventories.mcps.filter((name) => !openMcp(name)).sort()
  return { skills, mcps }
}
