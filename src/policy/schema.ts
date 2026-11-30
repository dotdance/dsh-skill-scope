import { z } from 'zod'

// 全局层策略的形状与解析：读侧宽松归一（`normalizePolicy`），写侧严格校验（`validatePolicyInput`）。
/**
 * 名单模式：`blacklist` 表示名单内的名字被关闭。`'default'` 只为读入磁盘上的历史文件
 * 与 `dsh --dump-config` 的回传值而保留，读取侧一律归一到 `blacklist`（见 `normalizePolicy`）。
 * 白名单已删除：它让同一份名单在不同模式下含义相反。详见 `docs/design.md`。
 */
export type PolicyMode = 'default' | 'blacklist'

/** **全局层**的策略；工作区层存逐项绝对状态，见 `./workspace-schema.ts`。 */
export interface LayerPolicy {
  mode: PolicyMode
  skills: string[]
  mcps: string[]
  /**
   * 面板是否展示官方（`@deepseek-ai`）基础设施 skill，缺省 `false`：不进清单，但仍可被
   * 自动调用（不展示 ≠ 关闭）。开时按普通行处理，逐项关掉后由 Agent 作用域的 shadow 生效。
   * 单机级口径，全局面板与工作区面板读同一份值。
   */
  showOfficialSkills: boolean
}

/**
 * 缺省策略：空名单 + 不展示官方 skill，等价于「本层不收窄」。mode 写 `blacklist` 而非
 * `default`：空名单下二者等价，但只有 `blacklist` 会被求值器采纳。
 */
export const EMPTY_POLICY: LayerPolicy = deepFreeze({
  mode: 'blacklist',
  skills: [],
  mcps: [],
  showOfficialSkills: false,
})

/**
 * 冻结缺省策略（含内层数组）：`EMPTY_POLICY` 被所有调用方共享，一次原地 `push`
 * 就会让缺省策略永久带上别人的名字并跨会话串味。
 */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  for (const inner of Object.values(value)) deepFreeze(inner)
  return Object.freeze(value)
}

/** Skill 名形状，与 `dsh-skill` 的命名一致。 */
export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
/**
 * MCP server 名长度上限，唯一来源：`inventory/mcp.ts` 从这里 import，正则与切割都由它生成。
 * 上限来自 `dsh-tools` 的 `publicToolName` 约束：超长名会被加哈希后缀截断。
 */
export const MCP_SERVER_NAME_MAX = 32
/** MCP server 名形状，由 `MCP_SERVER_NAME_MAX` 生成。 */
export const MCP_NAME_RE = new RegExp(`^[A-Za-z0-9_-]{1,${MCP_SERVER_NAME_MAX}}$`)
/** 单份名单的元素上限，防止策略文件被写成无界清单。 */
export const MAX_NAMES = 512

const SORTED_UNIQUE = (names: readonly string[]): string[] => [...new Set(names)].sort()

/**
 * 逐元素挑出合法名字，并把被丢弃的元素原样带出（渲染与去重交给调用方）。
 * 不能写成 `z.array(z.string().regex(…)).catch([])`：`.catch` 是整数组级别的，一个坏名字
 * 会让整份名单失效。`pattern` 不带 `g`，否则模块级共享正则的 `lastIndex` 会漏判隔项。
 */
function pickNames(raw: readonly unknown[], pattern: RegExp): { names: string[]; dropped: unknown[] } {
  const names: string[] = []
  const dropped: unknown[] = []
  for (const item of raw) {
    if (typeof item === 'string' && pattern.test(item)) names.push(item)
    else dropped.push(item)
  }
  return { names, dropped }
}

/** 按**原值**去重后再渲染：先渲染会把 `1` 与 `"1"` 合并成一条，条数与实际不符。 */
function previewDropped(items: readonly unknown[]): string[] {
  return [...new Set(items)].map(previewValue)
}

/** 被丢弃条目的展示长度上限（用户输入长度不可控）。 */
const PREVIEW_MAX = 40

/**
 * 把被丢弃的元素写成一短段可读文本，**永不抛错**：`JSON.stringify` 对 `BigInt` 与循环
 * 引用会抛 `TypeError`；字符串走 stringify 是为了让空串与前导空格在日志里可见。
 */
function previewValue(item: unknown): string {
  // 非有限数字 stringify 后都是 `"null"`，日志里分不清用户写了什么，按字面量写。
  if (typeof item === 'number' && !Number.isFinite(item)) return String(item)
  let text: string
  if (typeof item === 'string') {
    // 先截断原串再 stringify：反序会把代理对切成孤立代理，日志里是乱码。
    text = JSON.stringify(clamp(item))
  } else {
    try {
      text = JSON.stringify(item) ?? `[${typeof item}]`
    } catch {
      text = `[${typeof item}]`
    }
  }
  return clamp(text)
}

/** 按**码点**（不是 UTF-16 码元）截断，超长加省略号。 */
function clamp(text: string): string {
  if (text.length <= PREVIEW_MAX) return text
  return `${Array.from(text).slice(0, PREVIEW_MAX).join('')}…`
}

/**
 * 该字段是否被 zod 整份丢掉（只剩「非数组」一种）；数量超限必须在元素过滤后按有效
 * 名字数判，否则「512 条合法 + 1 条 junk」会先因 513 条被整份 `.catch()`。
 */
function listVoided(raw: unknown): boolean {
  return raw !== undefined && !Array.isArray(raw)
}

/**
 * 宽松的读取 schema：任何一项不合法都退回该层的缺省，由调用方补一条 warning。
 * `mode` 可选（缺失时取层缺省）并归一到 `blacklist`；枚举收 `default`，因为它属迁移
 * 而非用户写错；`whitelist` 刻意不收，让它走 `.catch()` 并记一条迁移 warning。
 */
const lenientPolicySchema = (fallbackMode: PolicyMode) =>
  z.object({
    // `.catch()` 兜「存在但不合法」；`.default()` 兜「整个键缺失」。
    mode: z
      .enum(['blacklist', 'default'])
      .transform((): PolicyMode => 'blacklist')
      .catch((): PolicyMode => fallbackMode)
      .default((): PolicyMode => fallbackMode),
    // 名单不在这里按元素校验，也不设 `.max`：两者都作用于整个数组，一个坏名字或一条
    // junk 就会让整份名单变空，而面板与日志都看不到。改为收 `unknown[]`，
    // 由 `normalizePolicy` 逐元素过滤、按过滤后的有效名字数判上限（见 `pickNames`）。
    skills: z.array(z.unknown()).catch([]).default([]),
    mcps: z.array(z.unknown()).catch([]).default([]),
    // 坏值 / 缺键都退回 `false`，由 `normalizePolicy` 记 warning 点名。
    showOfficialSkills: z.boolean().catch(false).default(false),
  })

/** 宽松解析任意输入为 `LayerPolicy`：永不抛错（整体坏掉时用 `EMPTY_POLICY`），回退即带 warning。 */
export function normalizePolicy(
  raw: unknown,
  fallbackMode: PolicyMode,
): { policy: LayerPolicy; warning?: string } {
  const parsed = lenientPolicySchema(fallbackMode).safeParse(raw ?? {})
  if (!parsed.success) {
    return { policy: EMPTY_POLICY, warning: `策略内容不合法，已回退为空策略：${parsed.error.message}` }
  }
  const source = raw as Record<string, unknown> | null | undefined
  const skillsScan = pickNames(parsed.data.skills, SKILL_NAME_RE)
  const mcpsScan = pickNames(parsed.data.mcps, MCP_NAME_RE)
  const droppedSkills = previewDropped(skillsScan.dropped)
  const droppedMcps = previewDropped(mcpsScan.dropped)
  // 上限按去重后的有效名字数判，超出则整份忽略：静默截断会让人以为第 513 条之后的也关着。
  const skills = SORTED_UNIQUE(skillsScan.names)
  const mcps = SORTED_UNIQUE(mcpsScan.names)
  const skillsOverflow = skills.length > MAX_NAMES
  const mcpsOverflow = mcps.length > MAX_NAMES
  const policy: LayerPolicy = {
    mode: parsed.data.mode,
    skills: skillsOverflow ? [] : skills,
    mcps: mcpsOverflow ? [] : mcps,
    showOfficialSkills: parsed.data.showOfficialSkills,
  }
  // 只指出整份被回退的字段，元素级丢弃另用措辞：名单不按 `sameSet` 判漂移，它在
  // 「有元素被丢弃」与「只有重复项」时都返回 `false`，会误报成整份名单失效。
  // `mode` 不并入 `drifted`：迁移不是用户写坏，写成「已忽略字段：mode」会误导。
  const drifted: string[] = []
  if (listVoided(source?.skills)) drifted.push('skills')
  if (listVoided(source?.mcps)) drifted.push('mcps')
  // 开关只有「不是布尔」一种坏法，会被 `.catch()` 静默退回 `false`，必须点名。
  if (source?.showOfficialSkills !== undefined && source.showOfficialSkills !== policy.showOfficialSkills) {
    drifted.push('showOfficialSkills')
  }
  const migratedMode = source?.mode !== undefined && source.mode !== policy.mode
  // 被逐个丢弃的名字必须点名，否则「少关了一条 skill」在面板上看不出来；按域分开措辞。
  const dropSegment = (label: string, names: readonly string[]): string =>
    names.length === 0
      ? ''
      : `${label}：${names.slice(0, 5).join(', ')}${names.length > 5 ? ` 等 ${names.length} 项` : ''}`
  const droppedTotal = droppedSkills.length + droppedMcps.length
  const dropParts = [dropSegment('不合法 skill', droppedSkills), dropSegment('不合法 mcp', droppedMcps)].filter(
    (part) => part !== '',
  )
  const droppedText = dropParts.length === 0 ? '' : `（${dropParts.join('；')}）`
  // 整份失效与元素级丢弃并列成两句，不能嵌套在同一对括号里：
  // `已忽略字段：mcps（不合法 skill："Bad Name"）` 读起来像「mcps 里有这个 skill」。
  const clauses: string[] = []
  if (drifted.length > 0) clauses.push(`已忽略字段：${drifted.join(', ')}`)
  if (droppedTotal > 0) clauses.push('已丢弃不合法的名字')
  if (skillsOverflow) clauses.push(`skills 有效名字 ${skills.length} 条超过上限 ${MAX_NAMES}，已整份忽略`)
  if (mcpsOverflow) clauses.push(`mcps 有效名字 ${mcps.length} 条超过上限 ${MAX_NAMES}，已整份忽略`)
  if (clauses.length > 0) {
    const migrated = migratedMode
      ? `；mode 由「${String(source?.mode)}」归一到「${policy.mode}」（白名单已废弃，名单语义统一为黑名单）`
      : ''
    return { policy, warning: `策略中有内容不合法，${clauses.join('；')}${droppedText}${migrated}` }
  }
  if (migratedMode) {
    return {
      policy,
      warning: `mode 由「${String(source?.mode)}」归一到「${policy.mode}」（白名单已废弃，名单语义统一为黑名单）`,
    }
  }
  return { policy }
}

/** `JSON.parse` 一次，失败时折叠成 `{ ok: false, warning }`：两条读取路径共用这一处失败语义。 */
function parseJson(text: string, label: string): { ok: true; raw: unknown } | { ok: false; warning: string } {
  try {
    return { ok: true, raw: JSON.parse(text) }
  } catch (error) {
    return { ok: false, warning: `${label}不是合法 JSON，已按空策略处理：${String(error)}` }
  }
}

/** 全局策略文件是裸策略对象，无外层包装。 */
export function parseGlobalPolicy(text: string | undefined): { policy: LayerPolicy; warning?: string } {
  if (text === undefined || text.trim() === '') return { policy: EMPTY_POLICY }
  const parsed = parseJson(text, '全局策略文件')
  if (!parsed.ok) return { policy: EMPTY_POLICY, warning: parsed.warning }
  return normalizePolicy(parsed.raw, 'blacklist')
}

/** 序列化全局策略：裸对象 + 稳定键序，保证 `sha256(content)` 对同一策略恒定（revision 依赖它）。 */
export function serializeGlobalPolicy(policy: LayerPolicy): string {
  return `${JSON.stringify(toRows(policy), null, 2)}\n`
}

// 工作区层的解析与序列化在 `./workspace-schema.ts`（文件形状不同）。

function toRows(policy: LayerPolicy): {
  mode: PolicyMode
  skills: string[]
  mcps: string[]
  showOfficialSkills: boolean
} {
  return {
    mode: policy.mode,
    skills: SORTED_UNIQUE(policy.skills),
    mcps: SORTED_UNIQUE(policy.mcps),
    showOfficialSkills: policy.showOfficialSkills,
  }
}

/**
 * 严格 schema，用于**入站请求**：任何一处不合法都拒绝，不静默回退。
 * `mode` 与宽松读取同口径收历史取值并归一到 `blacklist`——「严格」指拒绝坏数据，
 * 不是拒绝老写法。名单元素的形状交给 `validatePolicyInput` 逐个过正则，以便点名。
 * `showOfficialSkills` 缺键按 `false`：旧版面板只送两份名单时不会被 400 拒绝，代价是
 * 那次保存把展示开关重置为「不展示」，属可自愈状态。
 */
const strictPolicySchema = z.object({
  mode: z
    .enum(['blacklist', 'default'])
    .transform((): PolicyMode => 'blacklist'),
  skills: z.array(z.string()).max(MAX_NAMES),
  mcps: z.array(z.string()).max(MAX_NAMES),
  showOfficialSkills: z.boolean().optional().default(false),
})

/** 严格校验入站策略。失败时 `message` 带上第一个非法名字，便于定位哪条数据坏了。 */
export function validatePolicyInput(raw: unknown): { ok: true; policy: LayerPolicy } | { ok: false; message: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: '策略体必须是对象' }
  }
  const parsed = strictPolicySchema.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, message: `策略体不合法：${parsed.error.issues[0]?.message ?? parsed.error.message}` }
  }
  const { mode, skills, mcps, showOfficialSkills } = parsed.data
  for (const name of skills) {
    if (!SKILL_NAME_RE.test(name)) return { ok: false, message: `Skill 名不合法：${name}` }
  }
  for (const name of mcps) {
    if (!MCP_NAME_RE.test(name)) return { ok: false, message: `MCP 名不合法：${name}` }
  }
  return {
    ok: true,
    policy: { mode, skills: SORTED_UNIQUE(skills), mcps: SORTED_UNIQUE(mcps), showOfficialSkills },
  }
}
