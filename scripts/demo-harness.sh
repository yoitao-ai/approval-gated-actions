#!/usr/bin/env bash
# Crash-recovery replay for the agent harness sample task. Requires `npm run build`.
# Runs the task, SIGKILLs it after step-4's write and receipt are saved but before the task
# checkpoint, restarts it, and checks that every SKU was written exactly once.
# Usage: scripts/demo-harness.sh [state-dir]   (exits non-zero on any mismatch)
set -u
CLI="node dist/demo/harness-cli.js"
DIR="${1:-$(mktemp -d "${TMPDIR:-/tmp}/harness-demo.XXXXXX")}"
fail() { echo "FAIL: $*" >&2; exit 1; }
step() { printf '\n== %s\n' "$*"; }

step "1. Create the sample task (sandbox inventory, scripted planning model)"
$CLI init "$DIR" || fail "init"

step "2. Run with auto-approval; pause before the step-4 checkpoint, then kill -9"
$CLI run "$DIR" --approve-as-reviewer --pause-before-checkpoint step-4 > "$DIR/run-1.log" 2>&1 &
PID=$!
for _ in $(seq 1 150); do grep -q PAUSED_BEFORE_CHECKPOINT "$DIR/run-1.log" 2>/dev/null && break; sleep 0.1; done
grep -q PAUSED_BEFORE_CHECKPOINT "$DIR/run-1.log" || { kill -9 $PID 2>/dev/null; cat "$DIR/run-1.log"; fail "never reached the pause point"; }
kill -9 $PID || fail "kill -9 failed"
wait $PID 2>/dev/null; RC=$?
cat "$DIR/run-1.log"
echo "process killed, exit code $RC"
[ "$RC" -eq 137 ] || fail "expected exit code 137 after SIGKILL, got $RC"

step "3. State on disk after the crash"
$CLI show "$DIR" | tee "$DIR/show-1.log"
grep -q 'step-4:running' "$DIR/show-1.log" || fail "step-4 should still be running in the task checkpoint"

step "4. Restart: the runner resumes from the last checkpoint"
$CLI run "$DIR" --approve-as-reviewer | tee "$DIR/run-2.log"
grep -q '^#[0-9]* task.resumed step-4 previousStatus="running"' "$DIR/run-2.log" || fail "missing task.resumed for step-4"
grep -q '^#[0-9]* step.succeeded step-4 .*replayed=true' "$DIR/run-2.log" || fail "step-4 was not replayed from its receipt"
grep -q '^TASK completed' "$DIR/run-2.log" || fail "task did not complete"

step "5. Final check: one write per SKU"
$CLI show "$DIR" | tee "$DIR/show-2.log"
grep -qF 'writes=[{"sku":"SKU-1001","quantity":50},{"sku":"SKU-1002","quantity":20},{"sku":"SKU-1003","quantity":60}]' "$DIR/show-2.log" \
  || fail "sandbox writes differ from one write per SKU"
echo "OK: crash after the step-4 write was recovered without a second write"
