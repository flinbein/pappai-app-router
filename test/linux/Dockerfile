# The controller's test image with the packages installed as a user would: from their archives.
FROM pappai-test-agents
WORKDIR /workspace/pkgs
# Codex is large and changes rarely.
RUN npm init -y >/dev/null && npm i --no-audit --no-fund --silent @openai/codex@0.180.0 ws@8
COPY kit.tgz codex.tgz router.tgz ./
# The number of a release comes from its publication; here the source is newer than any.
RUN mkdir kit && tar xzf kit.tgz -C kit --strip-components=1 && (cd kit && npm pkg set version=0.1.999 && npm pack --silent >/dev/null) && mv kit/*.tgz kit.tgz && rm -r kit
RUN npm i --ignore-scripts --no-audit --no-fund --silent ./kit.tgz ./codex.tgz ./router.tgz
COPY provider.mjs linux/bot.mjs ./tests/
COPY linux/router.test.mjs /opt/pappai/tests/router.test.ts
WORKDIR /opt/pappai
