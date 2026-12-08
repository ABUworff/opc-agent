# ONLYOFFICE Document Server — 私有化部署

人类用的在线编辑器：浏览器里像 Google Docs 一样编辑 Word/Excel/PPT，文件落在被控电脑本地。
架构：`React 前端 → relay-office WOPI 网关 ⇄ ONLYOFFICE Document Server`。

## 一键启动

```bash
cd /workspace/relay-office/deploy
# 1. 生成 proof key（网关与 ONLYOFFICE 共享一把，用于校验请求签名）
export WOPI_PROOF_KEY=$(openssl rand -base64 32)

# 2. 生成 JWT secret（ONLYOFFICE 与网关共享）
export JWT_SECRET=$(openssl rand -hex 32)

# 3. 启动
docker compose up -d

# 4. 健康检查
curl http://localhost:8080/health          # WOPI 网关
curl http://localhost:9980/healthcheck      # ONLYOFFICE
```

首次启动 ONLYOFFICE 需要 1-3 分钟初始化。默认镜像约 1.6GB、空闲内存 500MB+。
