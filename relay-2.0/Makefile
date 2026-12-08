SHELL := /usr/bin/env bash
CARGO ?= cargo
PNPM ?= pnpm
WEB := web

.PHONY: help task-0 task-1 task-2 task-3 task-4 task-5 verify verify-0 verify-1 verify-2 verify-3 verify-4 verify-5 fmt test web-build bindings clean

help:
	@echo "Relay v2 挂机任务入口"
	@echo "  make task-N     执行第 N 个任务的门禁"
	@echo "  make verify-N   同 task-N（别名）"
	@echo "  make verify     全量：cargo test --workspace + web build"
	@echo "  make bindings   只重新生成 TS 类型（cargo test -p relay-shared）"
	@echo "  make web-build  只构建前端"

# T0：脚手架与契约
task-0: bindings
	$(CARGO) test -p relay-shared
	cd $(WEB) && $(PNPM) build
verify-0: task-0

# T1：core 内核（含旧库兼容）
task-1:
	$(CARGO) test -p relay-core
verify-1: task-1

# T2：workspace（路径越界 / 命令白名单 / 授权代际）
task-2:
	$(CARGO) test -p relay-workspace
verify-2: task-2

# T3：design + context（BM25 / 模板 golden）
task-3:
	$(CARGO) test -p relay-context -p relay-design
verify-3: task-3

# T4：skills + media（zip / ffmpeg 拼装 mock）
task-4:
	$(CARGO) test -p relay-skills -p relay-media
verify-4: task-4

# T5：CU 常驻会话（无头假桌面）
task-5:
	$(CARGO) test -p relay-cu
verify-5: task-5

# 全量门禁
verify: fmt test web-build
	@echo "verify: all gates passed"

fmt:
	$(CARGO) fmt --all -- --check

test:
	$(CARGO) test --workspace

bindings:
	$(CARGO) test -p relay-shared --quiet

web-build: bindings
	cd $(WEB) && $(PNPM) install --prefer-offline --no-frozen-lockfile && $(PNPM) build

clean:
	$(CARGO) clean
	rm -rf $(WEB)/dist
