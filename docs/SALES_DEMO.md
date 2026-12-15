# 合成销售审批演示

用本库的闸门思路（审批绑定内容哈希、先写意图、读回确认、幂等）做的一个**独立、可复跑**的小演示。
代码：`src/demo/sales.ts`、`src/demo/cli.ts`；测试：`tests/sales-demo.test.ts`；场景脚本：`scripts/demo-sales.sh`。

## 一键复跑

```bash
npm ci && npm run build
npm run demo:sales:replay        # 含真实 SIGKILL，结果确定
npm test                         # 含同一场景的自动化断言
npm run verify:clean             # 干净临时目录：ci→类型检查→测试→构建→打包→装 tarball 再跑
```

## 流程（每步都有对应测试/脚本检查）

1. `init`：生成 2 行**合成**销售草稿（`sale-001`、`sale-002`），内容哈希固定，均未批准。
2. 未批准执行 → 拒绝（`Approval required`）。
3. `approve <目录> <行ID> <审批人>`：**逐行**批准，批准记录绑定该行哈希；批准一行不影响另一行。
4. `run`：先落盘「意图」，再按**业务动作编号**（`sale-001`）读回目标；不存在才写；写后再读回确认，最后落盘回执。
5. 结果未知（`--read-unknown` 模拟）→ 报错停止，**不写入**。
6. 写入后、回执前进程被 `kill -9` → 重启后读回发现已写，直接补回执（`recovered by read-back`），目标 `writes` 仍为 1。
7. 草稿被篡改（哈希不符）或目标同编号内容不同 → 停止（`Draft changed` / `Target conflict`）。

## 合成与模拟的部分（务必知晓）

- 客户、商品、金额全是虚构（`Example Oak` 等），不含任何真实或私有数据。
- 「目标系统」是本地文件 `fake-target.json`，`fakeExecutor` 是假执行器；**没有任何网络、真实模型或外部系统调用，零花费**。
- 「未知结果」由 `--read-unknown` 参数确定性注入；「写后崩溃」由 `--pause-after-write` 在写入后暂停，再由脚本/测试发送真实 SIGKILL。真实进程确被杀死，但故障点是人为选定的，不是随机故障。
- 最小执行合同即 `Executor` 接口：`read(actionId)`（found/absent/unknown）+ `write(action, hash)`（对同编号同哈希幂等，不同哈希报冲突）。

## 局限

- 仅单进程、顺序操作；无锁，两个进程并发执行同一行不受保护。
- 与生产库的分工：库里的 PostgreSQL store 提供「执行权」的并发保护；但若进程在取得执行权后、保存回执前被终止，`ApprovalGate` 下次只会看到 `executing`，等待到期后抛 `ExecutionInProgressError`（源码核对，未用真实 PostgreSQL 复跑）。外部写入的崩溃恢复要靠**稳定的业务动作编号、目标端幂等，以及结果含糊时返回 `unknown` 的读取合同**——本演示展示的正是这一层。`absent` 必须表示目标端能确认该编号没有写入结果，否则应返回 `unknown`。
- 「审批人」只是字符串，无身份认证与授权；演示的是**流程与证据**，不是权限系统。
- journal 与 target 是两个独立文件，用「临时文件 + fsync + rename」保证单文件原子，但不覆盖断电/磁盘错误的全部情形。
- `init` 在写 `fake-target.json` 与 `journal.json` 两个文件之间被中断时，同目录再次 `init` 会报 `Demo state already exists`；请换新目录重新开始（写后崩溃恢复不受影响，已有测试与重放覆盖）。
- 假执行器对同编号同内容的重复 `write` 不报错但会累加 `writes`，因此 `writes === 1` 能证明没有重复写入。
- 只覆盖「创建」类动作；不含撤销、修改、过期、批量。
- 与库内 `ApprovalGate`/Store 并行存在，未复用其状态机（演示刻意保持自包含，只复用 `computePayloadHash`）。

## 可选录屏

未录制、未上传。若需要：`scripts/demo-sales.sh` 输出已按步骤分段，可直接用 `asciinema rec -c scripts/demo-sales.sh` 本地录制（需自行安装，非项目依赖）；录制文件不要提交。
