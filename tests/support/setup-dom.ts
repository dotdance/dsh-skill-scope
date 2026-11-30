/**
 * Vitest 全局 setup：import `@testing-library/jest-dom` 注册 `toHaveAttribute` 等 DOM 匹配器。
 * 放 `setupFiles` 里让所有 DOM 用例共享，漏一个就得到 `Invalid Chai property: toHaveAttribute`；
 * node 环境下 import 无害（只注册匹配器）。7.x 不导出默认对象，只能 import 副作用，不能 `expect.extend`。
 */
import '@testing-library/jest-dom/vitest'
