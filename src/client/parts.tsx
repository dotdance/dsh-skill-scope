import { useState, type ReactNode } from 'react'
import { Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { listCopy, type ListCopy, type ListDomain } from './locales.ts'
import type { Translate } from './types.ts'
import styles from './styles.module.css'

/** 面板共享的展示逻辑与小组件：两个面板共用同一份可切换能力列表，由两者 import 本模块
 * 而不是互相 import（那会成环）。 */

/** 一行可切换能力的展示模型（Skill 与 MCP 共用的形状）。 */
export interface CapabilityRow {
  name: string
  description: string
  /** 来源标签：「全局」/「本作用域」等（已翻译）。 */
  source: string
  /**
   * 出处：插件名或磁盘注册根绝对路径，与 `source` 不可合并。`undefined`（MCP 行）时
   * 详情行整行不渲染，不留「来源：（空）」。
   */
  origin?: string
  /** 成员工具名（MCP 行的 `mcp__<server>__<tool>`）。`undefined` 与空数组都让工具段不渲染。 */
  tools?: string[]
  enabled: boolean
  /**
   * 本层显式改过且方向与全局不同，只有工作区弹层会挂它。挂上时渲染 `overriddenLabel`，
   * 用户才能区分「我改的」与「本来如此」。
   */
  overridden?: boolean
  /** `true` 时不渲染开关：loader-only / `restrictable: false` 的 MCP 行，以及上游禁用模型
   * 调用的 skill 行（后者额外挂 `locked`）。只读本身不展示原因文案。 */
  readonly?: boolean
  /**
   * `true` 时行尾挂可见标注（`lockedLabel`），完整解释进 `title`（`lockedHint`）。与
   * `readonly` 的分工：`locked` 表示原因必须说出来，且一定伴随 `readonly`。
   */
  locked?: boolean
  lockedLabel?: string
  /** `locked` 的完整说明（已翻译，进 `title` 与展开区）。 */
  lockedHint?: string
  /** 需要用户知道、但不改变开关可点性的补充说明（已翻译，展开区渲染）。如 on-demand MCP 的撤销边界。 */
  notice?: string
  /** 来源分组的稳定 key（注册根路径或 runtime skill 的哨兵值）；`undefined` 表示不参与分组。
   * 只有全部可见行都有 `group` 时才启用分组，因此 MCP 段在两个面板里都自动保持扁平。 */
  group?: string
  /** 分组显示名（插件名或文件夹 basename）。`''` 表示「无来源」，由前端换成本地化文案。 */
  groupLabel?: string
}

export interface CapabilityListProps {
  /** `'skills'` / `'mcps'`：只决定分区标题的词条与分区 id 前缀。 */
  domain: ListDomain
  rows: readonly CapabilityRow[]
  /** 词条取值器：列表自己取用得到的十三条文案（见 `locales.ts` 的 `listCopy`）。 */
  t: Translate
  /** 切一项。只读行不会触发。 */
  onToggle(name: string, next: boolean): void
  /**
   * 提供时给每行挂 `data-testid="${testIdPrefix}${name}"`，并作为分区标题 id 的前缀。
   * **两个面板必须给不同的值**：同一批 skill 名会同时出现在全局面板与工作区弹层。
   */
  testIdPrefix?: string
  /** 外部搜索词：一个词同时过滤技能与 MCP；未传时不过滤。 */
  externalQuery?: string
}

/**
 * 分区标题元素的 id：由 `testIdPrefix` 派生，不再由调用方手写。
 *
 * 原先两处调用方各自写死 `skill-scope-skills-title` / `skill-scope-mcps-title`，两个面同时
 * 挂载时是重复 id：`aria-labelledby` 指到第一份，工作区弹层的分区名跟着变成全局面板的。
 * 派生后 skill 段自动唯一（两个面的 skill 前缀不同），**MCP 段仍是两处共用**（`mcp-` 前缀
 * 是两个面刻意共用的，见 `CapabilityPanelBodyProps.mcpTestIdPrefix`），要分开得给面板一个
 * 自己的标识，不属于本组件的事。
 */
function sectionTitleId(domain: ListDomain, testIdPrefix: string | undefined): string {
  return `skill-scope-${testIdPrefix ?? `${domain}-`}title`
}

/** 转义正则元字符：搜索词进 `RegExp`，不转义时输入 `(` 或 `[` 会抛 `SyntaxError`。 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 一个内联 SVG 箭头（chevron）。不引第三方图标库：宿主模块表里没有它，引了会多打一份包。 */
export function Chevron(props: { open: boolean; className?: string; size?: number }): ReactNode {
  const size = props.size ?? 14
  return (
    <svg
      className={props.className}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M4 6.5L8 10.5L12 6.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** 放大镜图标（搜索框内）。 */
export function SearchIcon(): ReactNode {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

/** 关闭图标（✕）。 */
export function CloseIcon(): ReactNode {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

/**
 * 挂锁图标（`locked` 行尾标注用）。锁形与文字并存：收起态下「我不能开」与「我关的」
 * 只靠文字难以区分，图形无需阅读即可分辨；文案保留给读屏与色弱用户。
 */
function LockIcon(): ReactNode {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.3" stroke="currentColor" strokeWidth="1.5" />
      <path d="M5.6 7V5.1a2.4 2.4 0 0 1 4.8 0V7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

/**
 * 四叶草（空心线描）—— 本插件的标识图标，侧栏 `sidebar.panellist` 图标位与工作区 chip 共用。
 * 叶形要点（试错得到，勿轻易改）：叶接近圆形、外缘只有浅凹口、内侧在圆心附近相接。
 * 单色 `currentColor`：图标出现在两处继承色不同的位置，靠它自动贴合文字色。
 */
export function CloverIcon(props: { size?: number }): ReactNode {
  const size = props.size ?? 16
  /*
   * 一片朝上的叶，绕中心 (12,12) 旋转 0/90/180/270 度拼成四叶；只写一遍路径数据。
   * 路径数据（内半径 1.2 / 浅凹口 1.2 / 半宽 6.2）经渲染验证，改前必须重新渲染确认：手工
   * 重排控制点易漏掉 `Z` 前的收口段。线宽 1.7 按 16px 显示尺寸定（viewBox 24，约 1.13px）。
   */
  const leaf =
    'M12 10.8C15.844 9.296 18.2 6.288 16.34 2.528' +
    'C14.604 0.836 13.24 2 12 2.6C10.76 2 9.396 0.836 7.66 2.528' +
    'C5.8 6.288 8.156 9.296 12 10.8Z'
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
    >
      {[0, 90, 180, 270].map((angle) => (
        <path key={angle} d={leaf} transform={`rotate(${angle} 12 12)`} />
      ))}
    </svg>
  )
}

/**
 * 一张能力卡：开关 + 名称 + 状态 tag + 展开箭头，展开后显示描述与「状态」明细。
 * 状态 tag 复用宿主 `Tag` 基元：主题由基元统一处理，且它在宿主模块表里 `require` 命中单例；
 * 该包属于宿主 client baseline 种子模块，因此不需要在 `dsh.client.external` 里声明。
 */
function CapabilityCard(props: {
  row: CapabilityRow
  copy: ListCopy
  onToggle(name: string, next: boolean): void
  testId?: string
}): ReactNode {
  const { row, copy, testId } = props
  const [open, setOpen] = useState(false)
  // `locked` 也算只读：写成「或」，让新增构造点漏传 `readonly` 时退化为不可点而非可点。
  const readonly = row.readonly === true || row.locked === true
  const stateText = row.enabled ? copy.enabled : copy.disabled

  return (
    <li
      className={readonly ? `${styles.card} ${styles.cardDisabled}` : styles.card}
      {...(testId === undefined ? {} : { 'data-testid': testId })}
    >
      <div className={styles.cardHead}>
        <div className={styles.cardMain}>
          {/*
            只读行不渲染开关，但仍占一个等宽空位，否则名字左边缘会比可切换卡跳一格。
          */}
          {readonly ? (
            <span className={styles.switch} aria-hidden="true" style={{ visibility: 'hidden' }} />
          ) : (
            <Switch
              checked={row.enabled}
              label={row.name}
              onChange={(next) => {
                props.onToggle(row.name, next)
              }}
            />
          )}
          <span className={styles.cardName} title={row.name}>
            {row.name}
          </span>
        </div>
        <div className={styles.cardTail}>
          {/*
            跨层差异标记：只在工作区弹层出现。颜色只表示「跨层不一致」，不表示错误；
            状态本身仍由开关位置与 `stateText` 表达，色弱用户读文字即可。
          */}
          {row.locked === true ? (
            <span className={styles.locked} data-testid="row-locked" title={row.lockedHint}>
              <LockIcon />
              <span className={styles.lockedText}>{row.lockedLabel}</span>
            </span>
          ) : null}
          {row.overridden === true ? (
            <span className={styles.overridden} data-testid="ws-overridden" title={copy.overridden}>
              <Tag tone="danger">{copy.overridden}</Tag>
            </span>
          ) : null}
          {/*
            锁行不渲染状态 tag：灰卡 + 锁形已说明「关、且不是我关的」，再叠一个与亲手关掉
            的行同形的「已禁用」会稀释「谁关的」。展开区仍给状态明细。
          */}
          {row.locked === true ? null : <Tag tone={row.enabled ? 'success' : 'neutral'}>{stateText}</Tag>}
          <button
            type="button"
            className={styles.expandButton}
            aria-expanded={open}
            aria-label={`${open ? copy.collapse : copy.expand}: ${row.name}`}
            onClick={() => {
              setOpen((previous) => !previous)
            }}
          >
            <Chevron open={open} className={open ? `${styles.expandChevron} ${styles.expandChevronOpen}` : styles.expandChevron} />
          </button>
        </div>
      </div>
      {open ? (
        <div className={styles.cardBody}>
          {row.description === '' ? null : <p className={styles.cardDescription}>{row.description}</p>}
          <div className={styles.detailRow}>
            <span className={styles.detailKey}>{copy.detailState}</span>
            <span className={styles.detailValue}>{stateText}</span>
          </div>
          {/*
            展开区再给一次只读原因：完整解释挂在 `title` 上，触屏设备没有悬停，
            展开区是它们唯一能读到理由的地方。
          */}
          {row.locked === true && row.lockedHint !== undefined ? (
            <div className={styles.detailRow}>
              <span className={styles.detailKey}>{row.lockedLabel}</span>
              <span className={styles.detailValue}>{row.lockedHint}</span>
            </div>
          ) : null}
          {row.notice === undefined ? null : (
            <div className={styles.detailRow}>
              <span className={styles.detailKey}>{copy.detailNotice}</span>
              <span className={styles.detailValue}>{row.notice}</span>
            </div>
          )}
          {/*
            工具名单只在有内容时渲染。用 `<ul>`/`<li>` 而非一串 `<span>`：屏幕阅读器应报出
            「N 项」，用户也能按列表逐条跳转。
          */}
          {row.tools === undefined || row.tools.length === 0 ? null : (
            <div className={styles.detailRow}>
              <span className={styles.detailKey}>{copy.detailTools}</span>
              <ul className={styles.toolList}>
                {row.tools.map((toolName) => (
                  <li key={toolName} className={styles.toolName} title={toolName}>
                    {toolName}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {/*
            出处只在有出处概念的行上渲染：`origin` 有值直接渲染；只有 `group` 有值的是 runtime
            注入的 skill，渲染本地化文案；两者都无值的是 MCP 行，整行不渲染。
          */}
          {row.origin === undefined && row.group === undefined ? null : (
            <div className={styles.detailRow}>
              <span className={styles.detailKey}>{copy.detailSource}</span>
              {/*
                用 `.detailOrigin` 而非 `.detailValue`：长绝对路径需要任意位置断行。
                `title` 保留完整值，换行后仍可悬停查看与选中复制。
              */}
              {row.origin === undefined ? (
                <span className={styles.detailOrigin}>{copy.ungroupedOrigin}</span>
              ) : (
                <span className={styles.detailOrigin} title={row.origin}>
                  {row.origin}
                </span>
              )}
            </div>
          )}
        </div>
      ) : null}
    </li>
  )
}

/**
 * 把行按 `group` 归拢，组内保持原有顺序。组间按首次出现而不排序：服务端清单已按 skill
 * 名稳定排序（`compareSkillSummary`），再排序会让折叠过的组跳位置。
 */
function groupRows(rows: readonly CapabilityRow[]): Array<{ key: string; label: string; rows: CapabilityRow[] }> {
  const order: string[] = []
  const buckets = new Map<string, CapabilityRow[]>()
  for (const row of rows) {
    const key = row.group ?? ''
    let bucket = buckets.get(key)
    if (bucket === undefined) {
      bucket = []
      buckets.set(key, bucket)
      order.push(key)
    }
    bucket.push(row)
  }
  return order.map((key) => ({
    key,
    label: buckets.get(key)?.[0]?.groupLabel ?? '',
    rows: buckets.get(key) ?? [],
  }))
}

/** 一行都不缺 `group` 时才启用分组；空列表不分组。 */
function groupsEnabled(rows: readonly CapabilityRow[]): boolean {
  return rows.length > 0 && rows.every((row) => row.group !== undefined)
}

/**
 * 计数文案 `启用量/总量`，分区标题与分组头共用。两个数都取自搜索过滤后的可见行。只读行
 * 计入分母：MCP 只读行的 `enabled` 是真实状态；上游锁定的 skill 行被强制 `enabled: false`
 * （`panel-model.ts` 的 `locked` 分支），只进分母。
 */
function countText(rows: readonly CapabilityRow[]): string {
  return `${rows.filter((row) => row.enabled).length}/${rows.length}`
}

/**
 * 一段可切换能力列表。折叠状态由本组件自己持有（默认展开），调用方不干预。
 * 只能切换清单里已有的名字：没有自由添加的输入框与写入字段，搜索框只过滤。
 * 每一行都带 `group` 时按组渲染可独立折叠的小节（`SkillGroups`），否则保持扁平。
 */
export function CapabilityList(props: CapabilityListProps): ReactNode {
  const { rows, t, testIdPrefix } = props
  const [open, setOpen] = useState(true)
  const copy = listCopy(t, props.domain)
  const titleId = sectionTitleId(props.domain, testIdPrefix)

  const query = (props.externalQuery ?? '').trim()
  const matcher = query === '' ? null : new RegExp(escapeRegExp(query), 'i')
  const visible = matcher === null ? rows : rows.filter((row) => matcher.test(row.name))

  return (
    <section
      className={styles.section}
      /*
       * `<section>` 只有具备可达名才映射为 `region` 地标：接上 `aria-labelledby` 后屏幕
       * 阅读器可按分段跳转，`getByRole('region', { name })` 也能精确命中。
       */
      aria-labelledby={titleId}
    >
      <div className={styles.sectionHead}>
        <button
          type="button"
          className={styles.sectionToggle}
          aria-expanded={open}
          onClick={() => {
            setOpen((previous) => !previous)
          }}
        >
          {/*
            标题用 `<span>` 而非 `<h3>`：`<button>` 的内容模型是短语内容，放标题元素会被
            浏览器拆出按钮，`getByRole('button', { name })` 取不到完整名字。
            可达名由 `<section aria-labelledby>` 指到按钮本身提供。
          */}
          <span className={styles.sectionTitle} id={titleId}>
            {copy.title}
          </span>
          <span className={styles.sectionCount} data-testid={`${testIdPrefix ?? ''}count`}>
            {`${countText(visible)} ${copy.countUnit}`}
          </span>
          <span className={open ? `${styles.sectionChevron} ${styles.sectionChevronOpen}` : styles.sectionChevron}>
            <Chevron open={open} />
          </span>
        </button>
      </div>
      {open ? (
        visible.length === 0 ? (
          <p className={styles.empty}>{copy.empty}</p>
        ) : groupsEnabled(visible) ? (
          <SkillGroups
            groups={groupRows(visible)}
            copy={copy}
            onToggle={props.onToggle}
            {...(testIdPrefix === undefined ? {} : { testIdPrefix })}
          />
        ) : (
          <ul className={styles.cards}>
            {visible.map((row) => (
              <CapabilityCard
                key={row.name}
                row={row}
                copy={copy}
                onToggle={props.onToggle}
                {...(testIdPrefix === undefined ? {} : { testId: `${testIdPrefix}${row.name}` })}
              />
            ))}
          </ul>
        )
      ) : null}
    </section>
  )
}

/** 按来源分组的卡片区：每组一个小节头（组名 + 项数 + 折叠箭头）+ 两列卡片网格。
 * 折叠状态按组持有（`Set`），折一组不影响其它组；默认全部展开。 */
function SkillGroups(params: {
  groups: Array<{ key: string; label: string; rows: CapabilityRow[] }>
  copy: ListCopy
  onToggle(name: string, next: boolean): void
  testIdPrefix?: string
}): ReactNode {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set<string>())
  const toggle = (key: string): void => {
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  return (
    <div
      className={styles.groups}
      {...(params.testIdPrefix === undefined ? {} : { 'data-testid': `${params.testIdPrefix}groups` })}
    >
      {params.groups.map((group) => {
        const open = !collapsed.has(group.key)
        /*
         * 组名兜底：服务端对无路径的 runtime skill 给 `groupLabel: ''`，换成本地化文案；
         * 不回落到 key，那是哨兵值（`\u0000ungrouped`），渲染出来是控制字符。
         */
        const label = group.label === '' ? params.copy.ungrouped : group.label
        return (
          <section key={group.key} className={styles.group} data-testid={`group:${group.key}`}>
            <button
              type="button"
              className={styles.groupToggle}
              aria-expanded={open}
              onClick={() => {
                toggle(group.key)
              }}
            >
              <span className={styles.groupChevron} data-open={open ? 'true' : 'false'}>
                <Chevron open={open} />
              </span>
              {/* `title` 放分组 key（绝对路径）：显示名只留 basename，不同目录可能同名。 */}
              <span className={styles.groupTitle} title={group.key}>
                {label}
              </span>
              {/* `启用/总量`：只显示总数看不出这一组关掉了几项；文案由 `countText` 统一产出。 */}
              <span className={styles.groupCount}>{countText(group.rows)}</span>
            </button>
            {open ? (
              <ul className={styles.cards}>
                {group.rows.map((row) => (
                  <CapabilityCard
                    key={row.name}
                    row={row}
                    copy={params.copy}
                    onToggle={params.onToggle}
                    {...(params.testIdPrefix === undefined ? {} : { testId: `${params.testIdPrefix}${row.name}` })}
                  />
                ))}
              </ul>
            ) : null}
          </section>
        )
      })}
    </div>
  )
}

/**
 * 开关。用 `<button role="switch" aria-checked>` 而非 `<input type="checkbox">`：测试按
 * `getByRole('switch', { name })` 取它并断言 `aria-checked` 实体属性；checkbox 的该属性是
 * 隐式映射，jsdom 下读不到，会让断言假绿。结构两层：外层 `button` 管命中与无障碍，内层
 * track/thumb 是 `aria-hidden` 装饰，可达名由 `aria-label` 提供。
 */
export function Switch(props: { checked: boolean; label: string; onChange: (next: boolean) => void }): ReactNode {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      className={props.checked ? `${styles.switch} ${styles.switchOn}` : styles.switch}
      onClick={() => {
        props.onChange(!props.checked)
      }}
    >
      <span className={styles.switchTrack} aria-hidden="true">
        <span className={styles.switchThumb} />
      </span>
    </button>
  )
}

/** 可重试的错误条：失败必须可见且可重试，绝不白屏。 */
export function ErrorAlert(props: { message: string; retryLabel: string; onRetry: () => void }): ReactNode {
  return (
    <div className={styles.alert} role="alert">
      <span>{props.message}</span>
      <button type="button" className={styles.button} onClick={props.onRetry}>
        {props.retryLabel}
      </button>
    </div>
  )
}
