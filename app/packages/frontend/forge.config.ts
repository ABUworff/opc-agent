/**
 * Electron Forge：只负责把已构建的 .vite 目录打成 Windows 应用与 Squirrel 安装包。
 * 构建入口统一由 app/scripts/build-frontend.mjs 负责，避免两套 Vite 配置协议互相覆盖。
 *
 * 安装包必须自带后端：主进程会在 app ready 后从 process.resourcesPath/opc-agent-backend.exe
 * 拉起后端并注入 OPC_DATA_DIR，所以 exe 与 bin/（cu-server.exe）通过 extraResource 放进
 * resources/ 根目录。extraResource 是 app 目录之外的文件，不受下面 ignore 影响。
 *
 * 关键：extraResource 里列一个不存在的路径会让 electron-packager 直接报错，
 * 干净机器上没有 release/bin（未内置 CU 执行器）时 make 会整包失败。
 * 因此后端 exe 必须存在（缺了打出来的包等于废包，直接给清晰错误），
 * 而 bin/（CU helper）只是可选增强：存在才打包，不存在给出明确告警。
 */
import type { ForgeConfig } from '@electron-forge/shared-types';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const backendExePath = resolve(__dirname, '../../release/opc-agent-backend.exe');
const cuBinPath = resolve(__dirname, '../../release/bin');

if (!existsSync(backendExePath)) {
  throw new Error(
    `[forge] 找不到后端可执行文件：${backendExePath}。\n`
    + '安装包必须内置后端，否则打出来的应用无法工作。请先运行 `npm run pack:backend-exe` 生成它，再执行 make。',
  );
}

const extraResource: string[] = [backendExePath];
if (existsSync(cuBinPath)) {
  extraResource.push(cuBinPath);
} else {
  // 不阻断打包：没有 CU 执行器时后端自身的 CU 工具会显式报 E_CU_UNAVAILABLE，绝不假装可用。
  console.warn(
    `[forge] 未找到 ${cuBinPath}：本次打包不含 CU 执行器（bin/cu-server.exe）。`
    + '需要内置 CU 时先运行 `npm run pack:backend-exe` 生成 release/bin 后重新 make。',
  );
}

const config: ForgeConfig = {
  packagerConfig: {
    name: 'opc-agent-frontend',
    executableName: 'opc-agent-frontend',
    asar: true,
    // 应用图标：朱红方印（文稿+印），多尺寸 .ico 由 app/assets/brand/tools/pack-ico.cjs 生成
    icon: resolve(__dirname, '../../assets/brand/exports/final/icon.ico'),
    // Windows 跨系统临时目录 rename 在本机被拦截；让 staging 与最终输出同盘。
    tmpdir: resolve(__dirname, '.pack-tmp'),
    // ignore 只过滤 app 目录内容：保留 .vite 与 package.json。
    ignore: (file: string) => Boolean(file) && !file.startsWith('/.vite') && file !== '/package.json',
    // 后端 exe + CU helper：路径相对 packages/frontend；需先运行 npm run pack:backend-exe。
    // 产物布局 = resources/opc-agent-backend.exe (+ resources/bin/cu-server.exe)，
    // 与后端查找 CU 的相对位置（dirname(execPath)/bin/cu-server.exe）一致。
    extraResource,
  },
  makers: [
    {
      name: '@electron-forge/maker-squirrel',
      config: {
        name: 'opc-agent-frontend',
        authors: 'opc-agent',
        description: 'OWNER · 一人公司 agent',
        // 未提供证书时不签名；不得把 unsigned 安装包称为已签名。
      },
    },
    { name: '@electron-forge/maker-zip', config: {} },
  ],
  plugins: [],
};

export default config;
