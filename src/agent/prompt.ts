/**
 * 撤掉 system prompt 里属于被隐藏 MCP server 的段落（设计 5.4）。
 *
 * ## 为什么必须有这一层
 *
 * MCP server 的说明文字**不随工具可见性消失**：`dsh-mcp-client` 把它注册成
 * `mcp:<server>` 段落，`text` 是**无参闭包**（`server-context.ts:47`：
 * `text: () => connection.instructions()`）。它拿不到 `scope`，因此宿主层无法按
 * Agent 过滤；只要连接成功，这段文字每轮都进 prompt。只做 `tools.restrict` 的结果是
 * 「工具没了、说明还在」——模型仍被告知「可以调用 `mcp__stitch__*`」。
 *
 * ## 怎么撤：覆盖成空段落，一个字符都不留
 *
 * `systemPrompt.section()` 的同名注册是**覆盖**语义：可见层按
 * `[global, ...scopeLayers]` 依次叠加，后写的赢（`dsh-system-prompt/src/index.ts:705-714`
 * 的 `sectionByName.set(name, registration.definition)`）。因此在本 Agent 作用域
 * 注册同名段落即可顶掉全局那份，`agent/disposed` 或释放句柄后自动回落到原文。
 *
 * 正文写成**空串**：空文本在 `renderPrompt` 里被过滤（`index.ts:349-355`），该段落对模型
 * 而言整段不存在。这里**不写**任何「原指令作废」的声明句 —— 那会把 server 名留在 prompt 里
 * 每轮复述一遍，而用户想要的是「这个 MCP 的一切信息都消失」。
 *
 * 但只给空串还不够，还得传 `replacement: ''`。`assembleSystemAdmission` 对「committed
 * 文本变了」的段落会补一句通知（`index.ts:108`）：
 *
 * - 不传 `replacement` → 自动生成 `The earlier instructions from mcp:stitch no longer apply.`
 *   （还带着内部段落名）；
 * - 传 `replacement: ''` → 通知位为空，这次变更**静默**完成。
 *
 * 场景差异（探针实测，见 `docs/dsh-runtime-facts.md` §4）：
 *
 * | 场景 | 结果 |
 * | --- | --- |
 * | 新会话（原文从未 committed） | 空文本段落**不产生任何 system 更新**，该 server 在 prompt 里零痕迹 |
 * | 已提交过原文的会话 | 产生一条 system 更新，把旧节点就地替换成空内容，旧的说明文字随之消失 |
 *
 * 目录段（`mcp:<server>:tools`）同理：空串 + `replacement: ''`。
 *
 * ## 还有第二条通知路径：段落退役
 *
 * `replacement` 只管「同名注册还在、文本变了」。当**一个同名可见注册都不剩**时（例如隐藏期间
 * 那个 server 自己也被卸载了），宿主改用 `retirement`（`dsh-system-prompt/lib/index.js:636`）：
 * 取「最后一次被销毁的定义」上的 `retirement`，没有就用默认文案
 * `The earlier instructions from mcp:<server> no longer apply.`——同样把内部段落名带进 prompt。
 *
 * 这里**不能**用空串静默：注册时宿主会直接抛
 * `TypeError: retirement for prompt section "…" requires nonempty literal text`（`:483`）。
 * 所以给一句不含 server 名的通用文案（`RETIREMENT_NOTICE`），两头都满足。
 */

/** systemPrompt 的段落定义最小面（只声明本插件用到的字段）。 */
export interface PromptSectionDefinition {
  name: string
  order: number
  /** 关掉 `${...}` 插值：本插件的文本是固定文案，且含 JSON 引号。 */
  interpolate: false
  /** 每轮装配时取正文；返回空串表示本段不渲染。 */
  text: () => string
  /**
   * 覆盖宿主自动生成的那句「上一版不再适用」通知。
   *
   * 传空串 = 静默撤下（不传则宿主会补 `The earlier instructions from <name> no longer apply.`，
   * 连内部段落名一起写进 prompt）。本插件一律传空串：被隐藏的 server 不该留下任何字样。
   */
  replacement?: string
  /**
   * **段落彻底消失**（宿主不再看到任何同名可见注册）时发给「曾 admission 过它」的会话的通知。
   *
   * 与 `replacement` 不是同一路：`replacement` 管「同名注册仍在、文本变了」，`retirement`
   * 管「一个都不剩了」。不传时宿主用默认文案 `The earlier instructions from mcp:<server>
   * no longer apply.`——把 server 名写进 prompt。
   *
   * **不能传空串**：宿主在注册时直接抛
   * `TypeError: retirement for prompt section "…" requires nonempty literal text`
   * （`dsh-system-prompt/lib/index.js:483`）。所以这里给一句不含 server 名、不含内部段落名的
   * 通用文案，达到「不留字样」的目的又不会触发校验。
   */
  retirement?: string
}

/**
 * 段落退役通知的通用文案：不提 server 名、不提 `mcp:` 内部段落名。
 *
 * 只在「同名注册一个都不剩」时用得上（例如隐藏期间该 server 又被卸载）。
 */
const RETIREMENT_NOTICE = 'This MCP server is no longer available.'

/**
 * 逐 Agent 惰性解析的 systemPrompt 注册面。
 *
 * 与 `ScopedToolsFace` 同形（见 `src/agent/mcp.ts`）：作用域由**被调用的服务实例**
 * 决定，所以第二个 `agent` 参数由 `src/assembly.ts` 的代理消费，
 * `agent.ctx.get('systemPrompt')` 取到的实例才落在该 Agent 层。
 */
export interface ScopedPromptFace {
  /** 在该 Agent 作用域注册一个段落，返回精确的释放函数。 */
  section(definition: PromptSectionDefinition, agent?: unknown): () => void
  /**
   * 读该作用域可见的段落排序值；取不到时返回 `null`（调用方退化为 `0`）。
   *
   * 排序值只影响位置：本层输出的都是空串（内容已无对象可讲），位置错不了事；
   * 但**不能**硬编码宿主常量（`MCP_SERVERS: 3100`），那会把仓库与宿主的
   * `SECTION_ORDERS` 焊死，宿主调整顺序后这里静默错位。
   */
  sectionOrder(name: string, agent?: unknown): number | null
}

/** 一轮段落撤销的句柄：`key` 是当时隐藏集的规范化字符串。 */
export interface SuppressionState {
  key: string
  release: () => void
}

/** 一个 server 在 prompt 里占两个段落名（正文与 on-demand 目录）。 */
export function sectionNamesOf(server: string): { instructions: string; catalog: string } {
  return { instructions: `mcp:${server}`, catalog: `mcp:${server}:tools` }
}

/**
 * 应用一轮段落撤销。
 *
 * `key` 相同表示隐藏集没变：直接复用上一轮句柄，**不重注册**。重注册会追加一层
 * 新的覆盖层，旧层的 disposer 又不在手里，释放就变得不完整（与 `applyMcpRestriction`
 * 同一条理由，见 `src/agent/mcp.ts`）。
 *
 * 隐藏集为空时不注册任何东西——「没有要撤销的 server」的正确表达是回到全局原文。
 *
 * **先注册新的、再释放旧的**。反过来的话，注册抛错（例如宿主不认这个段落名）时
 * 旧覆盖已经撤掉：被隐藏 server 的完整说明立刻回到 prompt，而调用方的状态里
 * 仍留着旧 `key`，下一轮算出同样的 `key` 会直接复用**已释放**的句柄，此后永不撤销。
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
}): Promise<SuppressionState | null> {
  if (input.previous !== null && input.previous.key === input.key) {
    return input.previous
  }
  if (input.servers.length === 0) {
    releasePrevious(input)
    return null
  }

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
            // 空串通知位：宿主不会再补「The earlier instructions from … no longer apply.」。
            replacement: '',
            // 段落彻底消失时的通知：给通用文案，避免宿主默认那句把 server 名写进 prompt。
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
    // 半注册状态必须自己撤干净：异常抛出去之后，调用方拿不到句柄，撤不掉剩下的层。
    // 释放失败不能再抛出——它会盖掉真正的首个错误，而那句才是可诊断的信息。
    for (const release of releases) {
      try {
        release()
      } catch {
        // 忽略：半注册层的释放失败没有独立语义，交由上层 warn 报告首个错误。
      }
    }
    throw error
  }

  releasePrevious(input)
  return {
    key: input.key,
    release: () => {
      for (const release of releases) {
        // 逐个释放：一层抛错不能让别人永久留在可见链上。
        try {
          release()
        } catch (error) {
          input.onReleaseError?.(error)
        }
      }
    },
  }
}

/** 释放旧句柄，**失败只上报、不抛**（理由同 `src/agent/mcp.ts` 的 `releasePrevious`）。 */
function releasePrevious(input: {
  previous: SuppressionState | null
  onReleaseError?: (error: unknown) => void
}): void {
  if (input.previous === null) return
  try {
    input.previous.release()
  } catch (error) {
    input.onReleaseError?.(error)
  }
}
