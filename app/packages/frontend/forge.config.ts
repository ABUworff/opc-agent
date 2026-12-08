/**
 * Electron Forge：只负责把已构建的 .vite 目录打成 Windows 应用与 Squirrel 安装包。
 * 构建入口统一由 app/scripts/build-frontend.mjs 负责，避免两套 Vite 配置协议互相覆盖。
 */
import type { ForgeConfig } from '@electron-forge/shared-types';
import { resolve } from 'node:path';

const config: ForgeConfig = {
  packagerConfig: {
    name: 'opc-agent-frontend',
    executableName: 'opc-agent-frontend',
    asar: true,
    // Windows 跨系统临时目录 rename 在本机被拦截；让 staging 与最终输出同盘。
    tmpdir: resolve(__dirname, '.pack-tmp'),
    ignore: (file: string) => Boolean(file) && !file.startsWith('/.vite') && file !== '/package.json',
  },
  makers: [
    {
      name: '@electron-forge/maker-squirrel',
      config: {
        name: 'opc-agent-frontend',
        authors: 'opc-agent',
        description: 'OPC 一人公司员工工作台',
        // 未提供证书时不签名；不得把 unsigned 安装包称为已签名。
      },
    },
    { name: '@electron-forge/maker-zip', config: {} },
  ],
  plugins: [],
};

export default config;
