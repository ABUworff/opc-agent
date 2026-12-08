/** 自测用例的公共类型：各分区测试模块共用，避免与 selftest.ts 循环依赖。 */
export type TestResult = { name: string; pass: boolean; detail: string }
