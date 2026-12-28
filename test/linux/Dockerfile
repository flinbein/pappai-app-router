# The controller's test image with the packages installed as a user would: from their archives.
FROM pappai-test-agents
WORKDIR /workspace/pkgs
# Codex is large and changes rarely.
RUN npm init -y >/dev/null && npm i --no-audit --no-fund --silent @openai/codex@0.180.0 ws@8
COPY kit.tgz tui.tgz codex.tgz router.tgz ./
# The number of a release comes from its publication; here the source is newer than any.
RUN for p in kit tui; do mkdir $p && tar xzf $p.tgz -C $p --strip-components=1 && (cd $p && npm pkg set version=0.1.999 && npm pack --silent >/dev/null) && mv $p/*.tgz $p.tgz && rm -r $p; done
RUN npm i --ignore-scripts --no-audit --no-fund --silent ./kit.tgz ./tui.tgz ./codex.tgz ./router.tgz @xterm/headless@6.0.0
COPY provider.mjs linux/bot.mjs linux/terminal.py ./tests/
COPY linux/router.test.mjs /opt/pappai/tests/router.test.ts
WORKDIR /opt/pappai
