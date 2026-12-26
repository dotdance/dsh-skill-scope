/**
 * Skill 清单读取：分别读全局层与工作区层，把宿主 `dsh-skill` 的可选字段收敛成稳定形状。
 * 不判定可见性（那在 `policy/evaluate.ts`）；唯一例外是官方 skill 的过滤，见 `./official.ts`。
 */

import { isOfficialSkill } from './official.ts'

/** Agent 层 provider 必须使用独立名称；展示与官方判定仍按上游来源。 */
export const SHADOW_PROVIDER_PREFIX = 'dsh-skill-scope:'

// 宿主要求候选项 provider 与注册名一致，但 toSummary 会保留 invocation 对象。
// 按摘要身份还原来源，避免并发的不同主机互相覆盖。
const upstreamProvider = Symbol.for('dsh-skill-scope.upstream-provider')

export function rememberProvider(invocation: object, provider: string): void {
  // 只标记本插件新建的权限对象。非枚举字段不会进入宿主序列化，热更新后仍能读到。
  Object.defineProperty(invocation, upstreamProvider, { value: provider })
}

export function sameSkillPlace(a: Partial<SkillLookup>, b: Partial<SkillLookup>): boolean {
  return a.host === b.host && a.cwd === b.cwd && a.hostIsOnlyMachine === b.hostIsOnlyMachine
}

/** 面板/求值共用的一行 skill。字段全部必有，缺省由本模块补，调用方不必再兜。 */
export interface SkillRow {
  name: string
  description: string
  source: string
  /**
   * 拥有这个 skill 正体的 provider 名（`SkillSummary.provider`）。这是「是否来自插件」的
   * 唯一权威信号：`source` 只标内置根目录、由 provider 自报，不含插件身份。
   * 缺省 `'unknown'`——provider 缺失是「没能判定」，不能当作 `filesystem`。
   */
  provider: string
  modelInvocable: boolean
  /**
   * 宿主透传的 skill 路径（技能目录或其中的指令文件 `SKILL.md`），`toSummary` 只在存在时
   * 透出；runtime 注入的 skill 为 `undefined`。
   */
  path?: string
}

/**
 * 一份 skill 清单。`complete: false` = 枚举不完整（如某个 provider 报错），绝不能与
 * 「没有 skill」混同：调用方必须据此拒绝收窄写入，否则会拿残缺清单覆盖策略。
 */
export interface SkillInventory {
  rows: SkillRow[]
  complete: boolean
}

/** 宿主快照里可复用的 skill 摘要，不包含完整正文。 */
export interface SkillSnapshotSummary extends Record<string, unknown> {
  name: string
  description?: string
  source?: string
  provider?: string
  path?: string
  resourceBase?: { path?: string }
  invocation?: { modelInvocable?: boolean }
}

/**
 * 交给 `SkillRegistry` 的查找参数（与宿主 `SkillLookupOptions` 同口径）。
 *
 * `scope` 是活的 Agent 本体，或策略求值时的包装（带 `raw` 时由调用方升级成本体）；
 * `host`/`hostIsOnlyMachine`/`signal` 只在执行宿主场景出现。字段缺失时整体省略，
 * 不写空串——空 `cwd` 会被解析成进程当前目录。
 */
export interface SkillLookup {
  scope: unknown
  cwd?: string
  host?: string
  hostIsOnlyMachine?: boolean
  signal?: AbortSignal
}

/** `dsh-skill` 服务的最小面：只声明本模块用到的成员，便于注入替身。 */
export interface SkillsServiceLike {
  snapshot(options: Partial<SkillLookup>): Promise<{
    skills: SkillSnapshotSummary[]
    complete: boolean
  }>
}

/**
 * 读清单时的展示口径。`showOfficialSkills` 刻意没有缺省值：每个调用点都必须显式回答
 * 「这一份要不要官方 skill」——掩蔽集（`src/agent/hooks.ts` 的 `planRound`）永远要全量，
 * 面板跟全局展示开关走，缺省会让其中一个调用点靠惯性拿到错误口径且不报错。
 */
export interface InventoryOptions {
  /** `true` = 保留官方（`@deepseek-ai`）基础设施 skill；`false` = 从清单里滤掉。 */
  showOfficialSkills: boolean
  /** 远端注册可复用完整摘要，包括 resourceBase 和调用权限。 */
  onSnapshot?: (snapshot: Awaited<ReturnType<SkillsServiceLike['snapshot']>>) => void
}

/**
 * 读全局层：`snapshot({})` 必须是空对象——带上 `cwd` 会让 `dsh-skill` 追加工作区 provider，
 * 全局清单就被污染了。
 */
export async function readGlobalSkills(
  skills: SkillsServiceLike,
  options: InventoryOptions,
): Promise<SkillInventory> {
  const result = await skills.snapshot({})
  return { rows: toRows(result.skills, options.showOfficialSkills), complete: result.complete === true }
}

/**
 * 读工作区层：`snapshot({ cwd, scope: agent })`。
 *
 * `scope` 必须传活的 agent 对象本体（不是 `agent.ctx`）：宿主用 agent 作 scope key 建作用域，
 * `dsh-skill` 的 `chainLayers` 按 scope key 查父链；省略或传错不报错，而是静默退化成只读
 * 全局层，清单会缺 agent 自己的 skill。
 * `scope` 只做覆盖不做削减：全局层永远先并入，agent 没有自有层时清单与全局逐条相同。
 */
export async function readAgentSkills(
  skills: SkillsServiceLike,
  lookup: SkillLookup,
  options: InventoryOptions,
): Promise<SkillInventory> {
  // 查找参数原样交给宿主：`cwd`/`host`/`hostIsOnlyMachine`/`signal`/`scope` 由
  // `src/agent/lookup.ts` 的 `lookupOf` 决定，读路径不在这里另立口径。
  // `dsh-skill-filesystem` 判的是 `cwd !== void 0`，空串会被 `resolve('')` 解析成进程当前
  // 目录，读到别人的 `.dsh/skills`；因此 `lookupOf` 在「没有工作区」时省略 `cwd` 字段。
  const result = await skills.snapshot(lookup)
  options.onSnapshot?.(result)
  return { rows: toRows(result.skills, options.showOfficialSkills), complete: result.complete === true }
}

/**
 * 收敛成 `SkillRow`，并按 `showOfficialSkills` 决定是否滤掉官方 skill（判定见 `./official.ts`）；
 * 两个读函数都走这里，两层口径必然一致。显示开关与掩蔽集是两件事：`src/agent/hooks.ts` 的掩蔽集
 * 永远用全量清单，否则「打开开关 → 关掉一条 → 关掉开关」后那条 skill 会重新对模型可见且无提示。
 */
function toRows(raw: ReadonlyArray<Parameters<typeof toRow>[0]>, showOfficialSkills: boolean): SkillRow[] {
  return raw.map((entry) => {
    if (!entry.provider?.startsWith(SHADOW_PROVIDER_PREFIX)) return entry
    const origin = entry.invocation && Reflect.get(entry.invocation, upstreamProvider)
    const provider = typeof origin === 'string' ? origin : entry.provider.slice(SHADOW_PROVIDER_PREFIX.length)
    return { ...entry, provider }
  }).filter((entry) => showOfficialSkills || !isOfficialSkill(entry)).map(toRow)
}

/** 可选字段收敛：`description` → `''`，`source`/`provider` → `'unknown'`，`modelInvocable` 缺省 `true`。 */
function toRow(raw: {
  name: string
  description?: string
  source?: string
  provider?: string
  path?: string
  resourceBase?: { path?: string }
  invocation?: { modelInvocable?: boolean }
}): SkillRow {
  return {
    name: raw.name,
    description: raw.description ?? '',
    source: raw.source ?? 'unknown',
    provider: raw.provider ?? 'unknown',
    // 缺省 true：可被模型调用是常态，字段缺失代表「未特别声明」。
    modelInvocable: raw.invocation?.modelInvocable ?? true,
    // 补 `''` 会让「无路径」与「路径为空串」两种事实混成一个，分组时无法区分。
    ...(raw.path === undefined ? {} : { path: raw.path }),
  }
}

/**
 * 一个 skill 的真实来源标签，三态按序判定：
 * 1. 插件：`provider` 不是 `filesystem`/`runtime`/`unknown` 时写 provider 名——唯一权威的插件
 *    身份信号（`superpowers-dsh` 这类包故意把 `source` 填成 `'custom'`）。
 * 2. 磁盘路径：`filesystem`（或判不出的 `unknown`）且有 `path` 时写注册根目录，同一注册根
 *    共用一个来源；逐条写各自目录只会变成路径列表。
 * 3. 内置/运行时：`runtime` 返回 `null`，本地化文案由调用方提供（本模块不持有 locale）。
 */
export function sourceLabelOf(row: SkillRow): string | null {
  if (row.provider === 'runtime') return null
  if (row.provider !== 'filesystem' && row.provider !== 'unknown') return row.provider
  // filesystem / unknown 都退回磁盘路径：unknown 时至少还能给出 path，比显示 unknown 有用。
  if (row.path !== undefined) return groupKeyOf(row)
  return null
}

/**
 * 「无路径」分组的 key。用含 NUL、不可能出现在真实路径里的字符串而不是 `''`，避免将来
 * 「路径恰好为空」时静默并组。
 */
export const UNGROUPED_KEY = '\u0000ungrouped'

/**
 * 没有 `path` 的插件行的分组 key 前缀（`provider:<名字>`）。有些官方包只给
 * `locator`/`resourceBase` 不给 `path`（如 `@deepseek-ai/dsh-skill-office` 的 `office-*`），
 * 只认 `path` 会把它们错归到「运行时注入」组。前缀不含 `/`，而真实分组 key 全来自绝对路径。
 */
const PROVIDER_GROUP_PREFIX = 'provider:'

/**
 * 把路径统一成 `/` 分隔。只需在入口做一次：宿主在 Windows 上原样透传反斜杠路径，不统一则
 * `split('/')` 只有一段、所有磁盘 skill 并进同一空 key 组。只换分隔符，不动大小写与盘符
 * （与宿主 `dsh-util-workspace-path` 同口径）。
 */
function toPosixPath(path: string): string {
  return path.replace(/\\/g, '/')
}

/**
 * 从一个 skill 路径算出它的注册根目录（分组 key）：先把指令文件名剥掉落到技能目录，再向上
 * 找最近的名为 `skills` 的目录，找不到时取技能目录的父目录（打包 provider 的注册根常不叫
 * `skills`）。不能按文件本身分组，也不能在剥文件名之前截断，否则一个注册根会散成一组一个。
 *
 * 没有 `path` 时按 provider 分组（见 `PROVIDER_GROUP_PREFIX`）；只有内置 provider
 * （`filesystem`/`runtime`/`unknown`）落到「运行时注入」哨兵。
 */
export function groupKeyOf(row: SkillRow): string {
  if (row.path === undefined) {
    if (row.provider !== 'filesystem' && row.provider !== 'runtime' && row.provider !== 'unknown') {
      return `${PROVIDER_GROUP_PREFIX}${row.provider}`
    }
    return UNGROUPED_KEY
  }
  const parts = toPosixPath(row.path).split('/')
  // 末段是技能指令文件（`SKILL.md` 或注册根下的 `x.md`）就先退到技能目录；
  // 此后 `skills/<名字>` 与 `skills/<名字>.md` 都走同一套上卷。
  const dir = /\.md$/i.test(parts[parts.length - 1] ?? '') ? parts.slice(0, -1) : parts
  for (let i = dir.length - 1; i >= 0; i--) {
    if (dir[i] === 'skills') return dir.slice(0, i + 1).join('/')
  }
  return dir.slice(0, -1).join('/')
}

/**
 * 分组 key 的显示名，按序判定：插件 provider → provider 名；`node_modules/<包名>/skills`
 * → 包名；否则取注册根 basename，basename 为 `skills` 时再退一级取父目录名
 * （`.agents/skills` → `.agents`）——不退这一级会得到多个同名组，用户无法区分。
 */
export function groupLabelOf(key: string): string {
  if (key === UNGROUPED_KEY) return ''
  if (key.startsWith(PROVIDER_GROUP_PREFIX)) return key.slice(PROVIDER_GROUP_PREFIX.length)
  const parts = toPosixPath(key).split('/')
  // `node_modules/<包名>/skills` → 取第 3 段。
  const nodeModulesAt = parts.lastIndexOf('node_modules')
  if (nodeModulesAt >= 0 && nodeModulesAt + 1 < parts.length) {
    const pkg = parts[nodeModulesAt + 1]
    // scoped 包不会作为 `skills` 的直接父级出现，故只取一段；排除 `skills` 本身，
    // 否则 `node_modules/skills/` 会自命名。
    if (pkg !== undefined && pkg !== '' && pkg !== 'skills') return pkg
  }
  const last = parts[parts.length - 1]
  if (last === 'skills') return parts[parts.length - 2] ?? key
  return last ?? key
}
