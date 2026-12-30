import { useCallback, useState, type ReactNode } from 'react'
import { ApiError, post, ROUTES } from './api.ts'
import { CapabilityPanelBody, OfficialSkillsToggle, ViewBar } from './CapabilityPanel.tsx'
import { createDefaultTranslate } from './locales.ts'
import { isEnabled, toMcpRows, toSkillRows, type Domain } from './panel-model.ts'
import { usePolicyPanel } from './panel-state.ts'
import type { GlobalValue, Translate } from './types.ts'
import styles from './styles.module.css'

/**
 * 全局设置面板（外壳）：行派生、开关接线、视图条、列表主体都在 `CapabilityPanel.tsx`，
 * 这里只剩全局面板独有的部分——容器与标题、官方 skill 展示开关、以及保存响应「整体替换」。
 * 只渲染 `snapshot({})` 的返回行（本插件 `readGlobalSkills` 的结果）：请求体没有 `cwd`、
 * 没有 `scope`，工程级 provider 不会混进来。只切换清单里已有的名字，没有自由文本添加口。
 */

/** 组件对外属性。`sessionId` 可选：全局面板与具体会话无关（仅随保存请求透传）。 */
export interface GlobalPanelProps {
  sessionId?: string
  /** 取值器；缺省时查内置中文词条。 */
  t?: Translate
}

/** 读路由返回体并做最小形状校验；形状不对时当作传输失败，宁可报错也不渲染半张界面。 */
async function loadGlobal(sessionId: string | undefined): Promise<GlobalValue> {
  // 不传 cwd / scope：全局清单只来自 snapshot({})。
  const value = await post<GlobalValue>(ROUTES.global, sessionId === undefined ? {} : { sessionId })
  if (value === null || typeof value !== 'object' || value.inventory === null || typeof value.inventory !== 'object') {
    throw new ApiError('network', '全局视图形状非法')
  }
  return value
}

export function GlobalPanel(props: GlobalPanelProps): ReactNode {
  // 每次渲染都新建 `createDefaultTranslate()` 会让 `useCallback` 依赖每帧变化，故用惰性初值钉住。
  const [fallbackTranslate] = useState(createDefaultTranslate)
  const t = props.t ?? fallbackTranslate
  const sessionId = props.sessionId

  /** 保存：全局响应就是完整的 `GlobalValue`，因此整体替换。`revision` 的 `null`（期望文件还不
   * 存在）原样透传：折成 `undefined` 会改变服务端守卫语义。 */
  const save = useCallback(
    async (current: GlobalValue, next: GlobalValue): Promise<GlobalValue> =>
      post<GlobalValue>(ROUTES.globalSave, {
        mode: next.policy.mode,
        skills: next.policy.skills,
        mcps: next.policy.mcps,
        showOfficialSkills: next.policy.showOfficialSkills,
        revision: current.revision,
        ...(sessionId === undefined ? {} : { sessionId }),
      }),
    [sessionId],
  )

  /** 翻转一项：改数组（名字在名单里 = 关）。全局层没有上层，没有三态，写回的就是黑名单本身。 */
  const toggle = useCallback(
    (current: GlobalValue, which: Domain, name: string, open: boolean): GlobalValue | null => {
      if (isEnabled(current.policy[which], name) === open) return null
      const updated = open
        ? current.policy[which].filter((item) => item !== name)
        : [...current.policy[which], name]
      return { ...current, policy: { ...current.policy, [which]: updated } }
    },
    [],
  )

  const load = useCallback(async (): Promise<GlobalValue> => loadGlobal(sessionId), [sessionId])

  const panel = usePolicyPanel<GlobalValue>({ load, save, toggle })

  /**
   * 展示开关：只改「官方 skill 列不列」，不改任何名字的开/关。走 `panel.commit`（与名单开关
   * 同一条乐观改 → 提交 → 失败回滚通道）：两者在服务端存在同一个策略文件里、共用 revision
   * 守卫（所以保存请求带上它）。打开后清单要等服务端回读才变。
   */
  const setShowOfficialSkills = useCallback(
    (open: boolean) => {
      void panel.commit((current) =>
        current.policy.showOfficialSkills === open
          ? null
          : { ...current, policy: { ...current.policy, showOfficialSkills: open } },
      )
    },
    // 依赖 `panel.commit`（自身由 `useCallback` 固定）；不能用 `panel`，它每次渲染都是新对象。
    [panel.commit],
  )

  const refresh = (): void => {
    void panel.refresh()
  }

  const value = panel.value

  if (value === null) {
    return (
      <div className={styles.panel} data-testid="global-panel">
        <h2 className={styles.title}>{t('global.title')}</h2>
        {panel.error === null ? (
          <p className={styles.empty}>{t('state.loading')}</p>
        ) : (
          <p className={styles.empty} role="alert">
            {panel.error}
          </p>
        )}
      </div>
    )
  }

  const skillRows = toSkillRows(value.inventory.skills, (name) => isEnabled(value.policy.skills, name), t)
  const mcpRows = toMcpRows(value.inventory.mcps, (name) => isEnabled(value.policy.mcps, name), t)

  return (
    <div className={styles.panel} data-testid="global-panel">
      <div className={styles.header}>
        <h2 className={styles.title}>{t('global.title')}</h2>
      </div>

      {/*
        视图过滤器只筛列表、不写策略；官方 skill 展示开关挂在同一行右端（`trailing`）。
      */}
      <ViewBar
        view={panel.view}
        onChange={panel.setView}
        t={t}
        trailing={
          <OfficialSkillsToggle
            checked={value.policy.showOfficialSkills}
            onChange={setShowOfficialSkills}
            t={t}
          />
        }
      />

      <CapabilityPanelBody
        t={t}
        panel={panel}
        skills={skillRows}
        mcps={mcpRows}
        onRetry={refresh}
        mcpTestIdPrefix="mcp-"
        skillTestIdPrefix="skill-"
        searchInputId="skill-scope-global-search"
      />
    </div>
  )
}
