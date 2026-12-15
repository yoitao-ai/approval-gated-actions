#!/usr/bin/env bash
# 确定性复跑：合成销售场景 + 真实 SIGKILL。需先 npm run build。用法：scripts/demo-sales.sh [状态目录]
# 每一步都校验退出码与关键输出；任何一步不符立即以非零退出。
set -u
CLI="node dist/demo/cli.js"
DIR="${1:-$(mktemp -d "${TMPDIR:-/tmp}/approval-demo.XXXXXX")}"
[ -e "$DIR/journal.json" ] && { echo "目录已有演示状态: $DIR" >&2; exit 2; }
fail() { echo "FAIL: $*" >&2; exit 1; }
step() { printf '\n== %s\n' "$*"; }
# ok <期望输出片段> <命令...>：必须退出 0 且输出含片段
ok() { local want="$1"; shift; local out; out="$("$@" 2>&1)"; local rc=$?; printf '%s\n' "$out" | head -5
  [ $rc -eq 0 ] || fail "退出码 ${rc}（期望 0）: $*"; grep -qF -- "$want" <<<"$out" || fail "输出缺少 '$want': $*"; }
# no <期望错误片段> <命令...>：必须非零退出且输出含片段
no() { local want="$1"; shift; local out; out="$("$@" 2>&1)"; local rc=$?; printf '%s\n' "$out" | head -5
  [ $rc -ne 0 ] || fail "本应被拒绝却成功: $*"; grep -qF -- "$want" <<<"$out" || fail "拒绝原因不符，缺少 '$want': $*"; }

step "1 创建草稿（2 行，均未批准）";           ok "Draft created" $CLI init "$DIR"
step "2 未批准直接执行 -> 必须被拒绝";          no "Approval required: sale-001" $CLI run "$DIR" sale-001
step "3 逐行批准 sale-001";                     ok "Approved sale-001" $CLI approve "$DIR" sale-001 reviewer-a
step "4 执行并在写入目标后、记录回执前强杀进程"
$CLI run "$DIR" sale-001 --pause-after-write > "$DIR/run.out" 2>&1 &
PID=$!
for _ in $(seq 1 100); do grep -q AFTER_WRITE_READY_FOR_KILL "$DIR/run.out" 2>/dev/null && break; sleep 0.1; done
grep -q AFTER_WRITE_READY_FOR_KILL "$DIR/run.out" || { kill -9 $PID 2>/dev/null; fail "未到达写后暂停点"; }
kill -9 $PID || fail "kill -9 发送失败（进程已自行退出？）"
wait $PID 2>/dev/null; RC=$?
echo "SIGKILL 后退出码 $RC"; [ "$RC" -eq 137 ] || fail "SIGKILL 退出码应为 137，实际 $RC"
step "5 重启后读回结果未知 -> 必须停止、不写入"; no "Read-back unknown: sale-001" $CLI run "$DIR" sale-001 --read-unknown
step "6 重启后读回可用 -> 恢复，不重复写入";     ok "recovered by read-back" $CLI run "$DIR" sale-001
step "7 再次执行 -> 已完成，不重复写入";         ok "already completed" $CLI run "$DIR" sale-001
step "8 sale-002 未批准仍被拒绝（批准不跨行）";  no "Approval required: sale-002" $CLI run "$DIR" sale-002
step "9 批准并执行 sale-002";                    ok "Approved sale-002" $CLI approve "$DIR" sale-002 reviewer-b
ok "written and verified" $CLI run "$DIR" sale-002
step "10 最终核对：两个业务动作各写入 1 次、各有 1 张回执"
node -e '
const fs=require("fs");const d=process.argv[1];
const t=JSON.parse(fs.readFileSync(d+"/fake-target.json","utf8"));
const j=JSON.parse(fs.readFileSync(d+"/journal.json","utf8"));
const ids=["sale-001","sale-002"];const errs=[];
if(Object.keys(t).sort().join()!==ids.join())errs.push("目标动作集合不符: "+Object.keys(t));
for(const id of ids){
  if(t[id]?.writes!==1)errs.push(id+" writes="+t[id]?.writes);
  const r=j.rows.find(x=>x.action.id===id);
  if(!r?.receipt||r.receipt.hash!==r.hash)errs.push(id+" 缺少有效回执");
}
if(errs.length){console.error("FAIL: "+errs.join("; "));process.exit(1)}
console.log("OK: 2 个业务动作各写入 1 次、各有回执")' "$DIR" || exit 1
