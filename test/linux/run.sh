#!/bin/sh
# Tests the installed packages in a real pappai, with the real Codex, a stand-in for OpenAI and one for Telegram:
# sh test/linux/run.sh PAPPAI_SOURCE. Needs Docker, and pappai-agent-kit, pappai-tui and pappai-app-codex next to this folder.
set -eu
here=$(cd "$(dirname "$0")/../.." && pwd)
kit=$(cd "${KIT_SOURCE:-$here/../pappai-agent-kit}" && pwd)
tui=$(cd "${TUI_SOURCE:-$here/../pappai-tui}" && pwd)
codex=$(cd "${CODEX_SOURCE:-$here/../pappai-app-codex}" && pwd)
ctx=$(mktemp -d)
docker build -q -t pappai-test-agents -f "$1/Dockerfile.test" "$1" >/dev/null
for p in "$kit" "$tui" "$codex" "$here"; do (cd "$p" && npm pack --silent --pack-destination "$ctx" >/dev/null) & done; wait
mv "$ctx"/flinbein-pappai-agent-kit-*.tgz "$ctx/kit.tgz"
mv "$ctx"/flinbein-pappai-tui-*.tgz "$ctx/tui.tgz"
mv "$ctx"/flinbein-pappai-app-codex-*.tgz "$ctx/codex.tgz"
mv "$ctx"/flinbein-pappai-app-router-*.tgz "$ctx/router.tgz"
cp -r "$here/test/linux" "$codex/test/provider.mjs" "$ctx/"
docker build -q -t pappai-test-router -f "$ctx/linux/Dockerfile" "$ctx" >/dev/null
# Every test has a workspace of its own, so the parts run in containers of their own at the same time.
shards=${SHARDS:-3} i=0 failed=0 pids=
while [ $i -lt "$shards" ]; do
  i=$((i + 1))
  docker run --rm --tmpfs /tmp:exec,size=1g --tmpfs /workspace/data:exec,size=1g --cap-add SYS_ADMIN --security-opt seccomp=unconfined --cgroupns=private -e "SHARD=$i/$shards" pappai-test-router \
    node --enable-experimental-regexp-engine-on-excessive-backtracks --test --test-force-exit --test-timeout=60000 --test-reporter=spec ${TEST_OPTIONS:-} tests/router.test.ts > "$ctx/$i.log" 2>&1 &
  pids="$pids $!"
done
for p in $pids; do wait "$p" || failed=1; done
cat "$ctx"/*.log
exit $failed
