/**
 * 规格 M4 合规套件入口。
 * 运行：npm run conformance（构建后用 electron 跑同一份检查，确保与生产代码一致）
 * 8 条：覆盖全部工具 / manifest 完整 / 七方法齐全 / schema 可序列化 /
 *      describe 有用人话 / limits 有界 / capabilities 非空 / 名称唯一可寻址。
 */
import { runToolConformance } from '../src/main/tools/conformance'

const res = runToolConformance()
console.log(JSON.stringify(res, null, 2))
if (res.passed !== res.total) process.exit(1)
