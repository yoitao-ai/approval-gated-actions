#!/usr/bin/env bash
# 干净环境复核：git 跟踪+未忽略文件 -> 全新临时目录 -> npm ci -> 类型检查 -> 测试 -> 构建 -> 旧示例 -> 场景重放
# -> npm pack 并断言文件白名单 -> 在另一个空目录安装 tarball，导入入口并跑 init/approve/run。
# 任一命令失败（含旧示例、安装包 CLI）即非零退出。只在本地临时目录运行，不发布、不上传。
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
W="$(mktemp -d "${TMPDIR:-/tmp}/ag-clean.XXXXXX")"
T0=$(date +%s)
echo "# node $(node -v) npm $(npm -v) $(date -u +%FT%TZ)  workdir=$W"
(cd "$SRC" && git ls-files -co --exclude-standard -z | tar --null -T - -cf -) | tar -xf - -C "$W"
cd "$W"
npm ci --no-audit --no-fund
npm run typecheck
npm test
npm run build
npm run example:inventory > example-inventory.log || { cat example-inventory.log; exit 1; }
npm run example:mcp > example-mcp.log || { cat example-mcp.log; exit 1; }
echo "examples OK"
npm run demo:sales:replay
npm run demo:harness
echo "## 发行包内容检查（白名单）"; npm pack --json --silent > pack.json
node -e '
const p=require("./pack.json")[0];const f=p.files.map(x=>x.path);
const allow=/^(dist\/.+|sql\/schema\.sql|docs\/SALES_DEMO\.md|docs\/PACKAGING\.md|README\.md|LICENSE|package\.json)$/;
const bad=f.filter(x=>!allow.test(x));if(bad.length)throw new Error("不在白名单: "+bad.join(", "));
for(const need of ["LICENSE","README.md","package.json","dist/index.js","dist/demo/cli.js","docs/SALES_DEMO.md","docs/PACKAGING.md"])if(!f.includes(need))throw new Error("缺少: "+need);
console.log(p.filename,p.size+"B",f.length+" files, 全部在白名单内")'
mkdir "$W/consumer" && cd "$W/consumer" && npm init -y >/dev/null
npm install --no-audit --no-fund "$W"/approval-gated-actions-*.tgz >/dev/null
node --input-type=module -e 'import * as m from "approval-gated-actions";if(!m.ApprovalGate)throw new Error("入口缺 ApprovalGate");console.log("tarball import OK")'
C="node node_modules/approval-gated-actions/dist/demo/cli.js"; S="$W/consumer/state"
$C init "$S"
set +e; DENIED="$($C run "$S" sale-001 2>&1)"; DRC=$?; set -e
[ "$DRC" -ne 0 ] || { echo "FAIL: 安装包未批准 run 却退出 0: $DENIED"; exit 1; }
grep -q "Approval required: sale-001" <<<"$DENIED" || { echo "FAIL: 安装包拒绝原因不符: $DENIED"; exit 1; }
$C approve "$S" sale-001 reviewer-a
OUT="$($C run "$S" sale-001)"; [ "$OUT" = "written and verified" ] || { echo "FAIL: 安装包 run 输出 '$OUT'"; exit 1; }
echo "tarball CLI init/approve/run OK"
echo "# 干净复核通过，用时 $(( $(date +%s)-T0 ))s"; rm -rf "$W"
