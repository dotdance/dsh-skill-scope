import { join } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    /**
     * `@deepseek-ai/dsh-client-ui-primitives/client` 由宿主 client baseline 在运行期提供，
     * 本仓库不安装；构建侧 neverBundle 保留 require，测试环境则需指向只含已用成员的替身。
     * 不要 alias 到全局 store 里的真实实现：解析结果不受本仓库约束，宿主升级会让替身与本仓库分叉。
     */
    alias: {
      '@deepseek-ai/dsh-client-ui-primitives/client': join(
        import.meta.dirname, 'tests/support/stubs/dsh-client-ui-primitives.tsx'),
    },
  },
  test: {
    include: ['tests/**/*.spec.ts', 'tests/**/*.spec.tsx'],
    /**
     * 单条用例 15 秒上限。异步停顿会触发超时并给出具名失败；忙循环/微任务饥饿排不上定时器，
     * `testTimeout` 不生效，只能靠评审守住（见 `docs/design.md` §5.3 的「不可断言」一类）。
     * 正常用例都在 100 ms 级。
     */
    testTimeout: 15_000,
    // 默认 node 环境；需要 DOM 的用例在文件首行加 `// @vitest-environment jsdom`。
    environment: 'node',
    /**
     * 只给 DOM 用例补 jest-dom 匹配器（`toHaveAttribute` 等）。
     *
     * 面板用例用了 `toHaveAttribute`，而 vitest 内置的是 chai 的 `toHaveProperty`
     * 语义 —— 名字相近但**不兼容**（chai 会报 `Invalid Chai property: toHaveAttribute`）。
     * 这个 setup 文件把标准匹配器装上。
     *
     * 放在 setupFiles 而不是某个 spec 顶部：DOM 用例分布在多个文件，逐个 import 容易漏；
     * setup 文件在 node 环境里同样安全（只是多注册几个匹配器）。
     */
    setupFiles: ['tests/support/setup-dom.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
    },
  },
})
