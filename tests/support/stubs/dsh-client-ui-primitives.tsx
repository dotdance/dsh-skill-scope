import type { ReactNode } from 'react'

/**
 * `@deepseek-ai/dsh-client-ui-primitives` 的测试替身（仅 vitest，不参与构建）。
 * 该包由宿主 client runtime 运行期提供、插件不打包（构建侧 neverBundle 正确），但测试环境里没有：
 * 本仓库 node_modules 无此包，Vite 会报 `Failed to resolve import`；alias 到全局 store 那份真实副本也不行，
 * 它随宿主升级而变、用例会漂移。只提供真实 import 过的成员（目前只有 `Tag`）；少一个就报错正是期望行为。
 */
export function Tag({
  tone = 'outline',
  className,
  children,
}: {
  tone?: 'outline' | 'solid' | 'neutral' | 'quiet' | 'success' | 'info' | 'warning' | 'danger'
  className?: string
  children?: ReactNode
}): ReactNode {
  /*
   * 与真实基元同签名（`lib/types/Tag.d.ts`）：tone 落成 `data-tone` 由 CSS 上色，替身也必须暴露到 DOM，
   * 否则「启用=green / 禁用=neutral」只能测到文案、测不到语气。
   */
  return (
    <span data-testid="tag" data-tone={tone} {...(className === undefined ? {} : { className })}>
      {children}
    </span>
  )
}
