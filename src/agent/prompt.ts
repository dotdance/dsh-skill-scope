/**
 * 撤掉 system prompt 里属于被隐藏 MCP server 的段落。
 *
 * 为什么：说明文字不随工具可见性消失。`dsh-mcp-client` 把它注册成 `mcp:<server>` 段落，`text` 是
 * 无参闭包、拿不到 `scope`，宿主无法按 Agent 过滤；只做 `tools.restrict` 的结果是「工具没了、说明还在」。
 *
 * 怎么撤：`systemPrompt.section()` 同名注册是**覆盖**语义，可见层按 `[global, ...scopeLayers]` 叠加、
 * 后写赢，在本 Agent 作用域注册同名空段落即可顶掉全局那份，释放后自动回落。正文写空串
 * （`renderPrompt` 过滤空文本）并显式传 `replacement: ''`：不传时宿主补一句
 * `The earlier instructions from mcp:<server> no longer apply.`，把内部段落名留在 prompt 里。
 *
 * 同名可见注册一个不剩时宿主改用 `retirement`，它**必须是非空字面量**，空串直接抛
 * `TypeError: retirement for prompt section "…" requires nonempty literal text`。目录段同样处理。
 */

import { releaseOnce } from './dispose.ts'
import { swap, type Seal } from './seal.ts'

/** systemPrompt 的段落定义最小面（只声明本插件用到的字段）。 */
export interface PromptSectionDefinition {
  name: string
  order: number
  /** 关掉 `${...}` 插值：本插件的文本是固定文案，且含 JSON 引号。 */
  interpolate: false
  /** 每轮装配时取正文；返回空串表示本段不渲染。 */
  text: () => string
  /** 传空串 = 静默撤下；不传则宿主会补一句带内部段落名的「上一版不再适用」。 */
  replacement?: string
  /**
   * 段落彻底消失（不再有任何同名可见注册）时的通知文案。**不能传空串**：宿主注册时直接抛
   * `TypeError: … requires nonempty literal text`，所以给一句不含 server 名、不含内部段落名的通用文案。
   */
  retirement?: string
}

/** 段落退役通知的通用文案：不提 server 名、不提 `mcp:` 内部段落名。 */
const RETIREMENT_NOTICE = 'This MCP server is no longer available.'

/**
 * 逐 Agent 惰性解析的 systemPrompt 注册面。作用域由**被调用的服务实例**决定：第二个 `agent` 由
 * `src/assembly.ts` 的代理消费，`agent.ctx.get('systemPrompt')` 取到的实例才落在该 Agent 层。
 */
export interface ScopedPromptFace {
  /** 在该 Agent 作用域注册一个段落，返回精确的释放函数。 */
  section(definition: PromptSectionDefinition, agent?: unknown): () => void
  /**
   * 读该作用域可见的段落排序值；取不到时返回 `null`（调用方退化为 `0`）。
   *
   * **不能**硬编码宿主常量（`MCP_SERVERS: 3100`），宿主调整 `SECTION_ORDERS` 后会静默错位。
   */
  sectionOrder(name: string, agent?: unknown): number | null
}

/**
 * 一轮段落撤销的句柄：`key` 是当时隐藏集的规范化字符串。交接规则与 MCP 通道共用
 * （见 `seal.ts` 的 `swap`）。
 */
export type SuppressionState = Seal

/** 一个 server 在 prompt 里占两个段落名（正文与 on-demand 目录）。 */
export function sectionNamesOf(server: string): { instructions: string; catalog: string } {
  return { instructions: `mcp:${server}`, catalog: `mcp:${server}:tools` }
}

/**
 * 应用一轮段落撤销。
 *
 * 交接协议（同 key 复用 / 空集即释放 / 先装新后放旧 / 装失败不动旧的）全在 `swap` 里；
 * 本函数只负责这个通道的私有事实：隐藏集为空时不装任何东西，以及「每个 server 两个段落、
 * 装到一半自己撤干净」。
 */
export async function applyPromptSuppression(input: {
  prompt: ScopedPromptFace
  servers: readonly string[]
  key: string
  previous: SuppressionState | null
  /** 决定生效作用域的 Agent；生产调用点必传，测试替身可省略。 */
  agent?: unknown
  /** 旧句柄释放失败的上报口；省略时静默吞掉。 */
  onReleaseError?: (error: unknown) => void
}): Promise<SuppressionState> {
  return swap({
    previous: input.previous,
    key: input.key,
    install: () => (input.servers.length === 0 ? null : installSections(input)),
    onReleaseError: input.onReleaseError,
  })
}

/**
 * 为每个被隐藏的 server 注册正文与目录两段空正文段落，返回一个复合释放函数。
 *
 * 装到一半抛错时必须自己撤干净：异常抛出去后调用方拿不到句柄（`swap` 的第 4 步只保证
 * 旧句柄不动）。此处释放失败不能再抛，会盖掉首个错误。
 */
function installSections(input: {
  prompt: ScopedPromptFace
  servers: readonly string[]
  agent?: unknown
  onReleaseError?: (error: unknown) => void
}): () => void {
  const order = input.prompt.sectionOrder('MCP_SERVERS', input.agent) ?? 0
  const releases: Array<() => void> = []
  try {
    for (const server of input.servers) {
      const names = sectionNamesOf(server)
      releases.push(
        input.prompt.section(
          {
            name: names.instructions,
            order,
            interpolate: false,
            text: () => '',
            // 空串通知位：宿主不再补「上一版不再适用」那句。
            replacement: '',
            // 段落彻底消失时给通用文案，避免宿主默认那句把 server 名写进 prompt。
            retirement: RETIREMENT_NOTICE,
          },
          input.agent,
        ),
      )
      releases.push(
        input.prompt.section(
          {
            name: names.catalog,
            order,
            interpolate: false,
            text: () => '',
            replacement: '',
            retirement: RETIREMENT_NOTICE,
          },
          input.agent,
        ),
      )
    }
  } catch (error) {
    for (const release of releases) {
      try {
        releaseOnce(release)
      } catch {
        // 忽略：半注册层的释放失败没有独立语义。
      }
    }
    throw error
  }

  return () => {
    for (const release of releases) {
      // 逐个释放：一层抛错不能让别人永久留在可见链上。
      try {
        releaseOnce(release)
      } catch (error) {
        input.onReleaseError?.(error)
      }
    }
  }
}
