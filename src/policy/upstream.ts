/**
 * 上游真相与本插件痕迹的区分规则，以及「新键剔除」（设计 §9 不变量 28）。
 *
 * 为什么单独一个模块：这两件事都是**策略的形状问题**，不是 HTTP 问题。它们原先住在
 * `src/routes/handlers.ts` 里，于是「一份 skill 到底是不是上游禁用的」这个判定分散在
 * 八个函数、两个保存路由和一次清单读取之间——任何一处想复用都要先造一个 `RouteDeps`。
 * 这里全部是纯函数：入参是已经读好的行，出参是名字集合或新策略。
 *
 * 三份口径不要合并：
 *
 * 1. `upstreamModelInvocableOf` —— 一行在**面板**上该不该显示成「上游禁用」（要扣掉
 *    本插件的 shadow）。
 * 2. `upstreamDisabledOf` —— 全局清单口径的禁用集（全局清单的行从不经过 shadow）。
 * 3. `upstreamDisabledInScope` —— 工作区清单口径，先减掉遮蔽集再判。
 */

import type { LayerPolicy } from './schema.ts'
import type { WorkspacePolicy } from './workspace-schema.ts'

/** 判定上游真相所需的最小行面（`SkillRow` 满足它）。 */
export interface UpstreamRow {
  name: string
  modelInvocable: boolean
}

/**
 * 一行的上游真相（见 `GroupedSkillRow.upstreamModelInvocable`）。两条分支不能合并：
 * 全局清单的行（`fromGlobal`）从不经过本插件的 shadow，`modelInvocable` 即上游事实；
 * 仅存在于 Agent 作用域的行可能正被遮蔽，此时 `false` 是本插件的痕迹，因此
 * 「这一行在遮蔽集里」⇒ 按上游未禁用处理，让开关保持可用。
 */
export function upstreamModelInvocableOf(
  row: UpstreamRow,
  fromGlobal: ReadonlySet<string>,
  masked: ReadonlySet<string>,
): boolean {
  if (fromGlobal.has(row.name)) return row.modelInvocable
  return row.modelInvocable || masked.has(row.name)
}

/** 全局清单口径：上游自己禁用了模型调用的名字（不经本插件的 shadow）。 */
export function upstreamDisabledOf(rows: readonly UpstreamRow[]): ReadonlySet<string> {
  return new Set(rows.filter((row) => !row.modelInvocable).map((row) => row.name))
}

/** 工作区清单口径：扣掉本插件的遮蔽集之后，上游自己禁用的名字。 */
export function upstreamDisabledInScope(
  rows: readonly UpstreamRow[],
  fromGlobal: ReadonlySet<string>,
  masked: ReadonlySet<string>,
): ReadonlySet<string> {
  return new Set(
    rows
      .filter((row) => !upstreamModelInvocableOf(row, fromGlobal, masked))
      .map((row) => row.name),
  )
}

/**
 * 一种「按名字存开关」的策略形状。两份策略文件只差这一层：
 *
 * - 工作区：逐项表 `{ 名字: 布尔 }`，键不存在 = 跟随全局；
 * - 全局：黑名单数组，出现在数组里 = 关闭。
 *
 * 有了这层，`withoutNewUpstreamDisabled` 的规则（不新增、不删旧）只写一遍。
 */
export interface NamedPolicyShape<T> {
  /** 这份策略里出现过的全部名字。 */
  names(policy: T): readonly string[]
  /** 上一版策略里是否**已有**这个名字（历史键：保留原值，不替用户做决定）。 */
  owns(policy: T, name: string): boolean
  /** 去掉这些名字，返回新策略；调用方保证 `drop` 非空。 */
  without(policy: T, drop: ReadonlySet<string>): T
}

/** 工作区策略：逐项表。 */
export const workspaceToggles: NamedPolicyShape<WorkspacePolicy> = {
  names: (policy) => Object.keys(policy.skills),
  owns: (policy, name) => Object.hasOwn(policy.skills, name),
  without: (policy, drop) => ({
    ...policy,
    skills: Object.fromEntries(
      Object.entries(policy.skills).filter(([name]) => !drop.has(name)),
    ),
  }),
}

/** 全局策略：黑名单数组。 */
export const globalBlacklist: NamedPolicyShape<LayerPolicy> = {
  names: (policy) => policy.skills,
  owns: (policy, name) => policy.skills.includes(name),
  without: (policy, drop) => ({ ...policy, skills: policy.skills.filter((name) => !drop.has(name)) }),
}

/**
 * 剔除**本次新写入**的上游禁用名字（两条保存路由共用这一条规则）。
 *
 * 判据是「上游禁用 且 上一版没有」：这类名字写不写开关都改变不了模型能否调用
 * （`modelInvocable: false` 是上游硬上限），所以不新增键；上一版已有的键原样保留——
 * 删掉等于替用户做决定。没剔掉任何名字时返回原对象，避免白改 revision。
 */
export function withoutNewUpstreamDisabled<T>(
  policy: T,
  disabled: ReadonlySet<string>,
  previous: T,
  shape: NamedPolicyShape<T>,
): T {
  if (disabled.size === 0) return policy
  const drop = new Set<string>()
  for (const name of shape.names(policy)) {
    if (disabled.has(name) && !shape.owns(previous, name)) drop.add(name)
  }
  return drop.size === 0 ? policy : shape.without(policy, drop)
}
