/**
 * 官方（`@deepseek-ai`）基础设施 skill 的默认不展示规则：只回答「哪一行算官方」，
 * 「列不列」由调用方的 `showOfficialSkills` 决定（见 `src/policy/schema.ts`）。
 *
 * 不能按 `provider`/`source` 判定：官方 preset 的 `skills/` 被塞进 `skill-filesystem` 的
 * `customSkillDirs`，因此官方 skill 与用户自建 skill 同 provider（`filesystem`）、同
 * `source`（`custom`），按它们过滤会连用户 skill 一起藏掉；`source === 'bundled'` 同样不可靠，
 * `DSH_BUNDLED_SKILL_DIR` 会把用户自己的目录标成 `bundled`。
 * 唯一可区分的是 `path` 里含 `@deepseek-ai`；子串而非绝对前缀，因为包物理路径随 pnpm
 * 版本目录变化，写死前缀会静默失效，而作用域名由官方包自身决定、跨机器稳定。
 */

/**
 * 官方作用域目录名，路径里出现它即视为官方 skill。它不是 provider 名——官方 skill 由
 * `filesystem` provider 持有，与用户自建 skill 同一个 provider。
 */
const OFFICIAL_SCOPE = '@deepseek-ai'

/**
 * `path` 任意位置出现子串 `@deepseek-ai` 即视为官方 skill，覆盖整个作用域（含 pnpm store 里
 * `@deepseek-ai+dsh-xxx` 这类目录）与将来任何新包。
 *
 * 已知代价（有意接受）：子串匹配不区分目录层级，用户自己放在 `@deepseek-ai` 路径下的 skill
 * 也会被藏掉且无提示。`path` 缺失（runtime 注入）时返回 `false`，改由 provider 白名单兜底。
 */
export function isOfficialSkillPath(path: string | undefined): boolean {
  if (path === undefined) return false
  return path.includes(OFFICIAL_SCOPE)
}

/**
 * 已确认的官方 provider：官方包自己注册，但既没有 `path`、资源根也不在作用域内，两条磁盘
 * 信号都盖不住，只能按名字认（`dsh-office`、`dsh-official-plugins`、`dsh-personalized-pages`）。
 * 名单外一律按第三方处理。`runtime` 不在名单：`browser-skill`、`memory-recall` 这类内置能力
 * 必须留在面板上，用户要能单独关掉。
 */
const OFFICIAL_PROVIDERS: ReadonlySet<string> = new Set([
  'dsh-office',
  'dsh-official-plugins',
  'dsh-personalized-pages',
])

/**
 * 这一行的资源根是否落在官方作用域内。有些官方 provider（如 `dsh-badge`）只给
 * `resourceBase`、不给 `path`；宿主 `toSummary` 会把它透出。
 */
export function isOfficialResourceBase(resourceBase: { path?: string } | undefined): boolean {
  const path = resourceBase?.path
  if (path === undefined) return false
  return path.includes(OFFICIAL_SCOPE)
}

/**
 * 这一行是否属于官方 skill（⇒ 面板不展示），清单过滤只调这一个。任一命中即官方：
 * `path` 含 `@deepseek-ai`、`resourceBase.path` 含它、`provider` 在白名单里。
 * 三条都判不出返回 `false`——判不出就藏起来会让用户失去自己 skill 的开关入口。
 */
export function isOfficialSkill(entry: {
  path?: string
  provider?: string
  resourceBase?: { path?: string }
}): boolean {
  if (isOfficialSkillPath(entry.path)) return true
  if (isOfficialResourceBase(entry.resourceBase)) return true
  return entry.provider !== undefined && OFFICIAL_PROVIDERS.has(entry.provider)
}
