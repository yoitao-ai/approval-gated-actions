# 许可、依赖、版权与发行元数据核对

| 项 | 结论 | 依据 |
|---|---|---|
| 项目许可 | MIT | `LICENSE`、`package.json#license` |
| 版权 | `Copyright (c) 2026 Haisa Pan` | `LICENSE` 第 3 行 |
| 运行时依赖 | **0**（无 `dependencies`） | `package.json` |
| 开发依赖 | 123 个（含传递）：MIT 118、Apache-2.0 2、ISC 2、BSD-3-Clause 1；均不进发行包 | `package-lock.json` 统计 |
| 开发依赖安全 | `npm audit` 0 项。原锁定的 vitest 3.2.7 / tinypool 有 3 条公告；已升到 `vitest@4.1.12` + `vite@6.4.6`（精确版本，锁文件由 Node 20.18.1 / npm 10.8.2 生成），其运行要求仍覆盖 Node 20，Node 20.18.1 与 22.19.0 的 `verify:clean` 均通过。未采用 vitest 5：它要求 Node ≥22.12，Node 20.18.1 上干净安装后无法启动 | `npm audit`；两个 Node 版本的 `verify:clean` |
| 演示代码来源 | 本仓库自写；只引用 Node 内置模块与 `src/hash.ts` | `src/demo/*` |
| 外部材料 | 无；示例数据全部虚构 | 人工核对 + `grep` 无外部地址 |
| 入包内容 | **白名单**（`package.json#files`）：`dist/`、`sql/schema.sql`、`docs/SALES_DEMO.md`、`docs/PACKAGING.md`、`README.md`、`LICENSE`，外加 npm 自动包含的 `package.json`。`docs/` 下其它文件不会入包 | `verify:clean` 对 `npm pack --json` 清单做白名单断言 |
| 构建 | `tsc -p tsconfig.build.json`，Node ≥ 20 | `package.json`、CI（Node 20/22） |
| 录屏 | 无；可选方案见 `SALES_DEMO.md` | — |

## 干净环境复核

`npm run verify:clean`：把 git 跟踪与未忽略文件复制到全新临时目录 → `npm ci` → 类型检查 → 测试 → 构建 → 两个旧示例 → 场景重放 → `npm pack` 并断言文件白名单 → 在另一个空目录安装 tarball，导入入口并在已安装的 CLI 上跑 `init → 未批准被拒 → approve → run`。旧示例或任何一步失败都会让脚本非零退出。

发布前应以固定提交构建，并核对将要分发的 tarball 清单；`verify:clean` 会复制工作区里未被忽略的未跟踪文件，白名单是最后一道防线。该脚本只在本地临时目录中运行，不会发布或上传任何内容。

## 基线

- 基线（HEAD 269b880）：4 个测试文件、27 个测试，`npm pack` 40 个文件。
- 销售演示提交（14e19c7）：5 个测试文件、39 个测试；`npm pack` 50 个文件（比基线多 8 个演示编译文件与 2 篇文档），清单见上表白名单。
- Agent harness 分支：11 个测试文件、63 个测试；`npm pack` 86 个文件（新增 `dist/harness/` 与 `dist/demo/harness-*` 编译产物），仍全部在白名单内。`ui/` 是独立包，不进入发行包；运行时依赖仍为 0。
