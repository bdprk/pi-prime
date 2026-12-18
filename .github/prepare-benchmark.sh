#!/usr/bin/env bash
set -euo pipefail

# A release candidate must use the same ESM bundle and native build as CI.
# Keep both the installed package and the corpus outside the source tree.
bench="$RUNNER_TEMP/bench-pkg"
mkdir -p "$bench"
packages=(@earendil-works/pi-coding-agent)
if [[ "$PI_PRIME_VER" == checkout ]]; then
  rustup toolchain install --no-self-update
  PI_PRIME_SKIP_NATIVE_INSTALL=1 npm ci --legacy-peer-deps
  npm run build
  npm run pack:extension
  dest="$bench/pi-prime-pkg"
  mkdir -p "$dest/bin"
  tar -xzf "dist/pi-prime-$(node -p 'require("./package.json").version').tgz" -C "$dest" --strip-components=1
  cp bin/pi-prime-terminal* "$dest/bin/"
  echo "Built checkout $GITHUB_SHA"
else
  packages+=("pi-prime@$PI_PRIME_VER")
fi

cd "$bench"
npm init -y >/dev/null
npm pkg set --json 'allowScripts={"pi-prime":true,"@anthropic-ai/claude-code":true}'
if [[ "$1" == harnesses ]]; then
  packages+=("@openai/codex@$CODEX_VER" "@anthropic-ai/claude-code@$CLAUDE_VER")
else
  packages+=(tsx)
fi
npm install "${packages[@]}" --omit=dev --legacy-peer-deps --no-audit --no-fund
if [[ "$PI_PRIME_VER" != checkout ]]; then
  # Historical TypeScript packages must be loaded outside node_modules.
  mv node_modules/pi-prime pi-prime-pkg
fi
ls -lh pi-prime-pkg/bin/
node -e 'const {version, gitHead} = require("./pi-prime-pkg/package.json"); console.log("pi-prime", version, gitHead)'
if [[ "$PI_PRIME_VER" == checkout ]]; then
  node -e 'console.log("Bundle SHA-256", require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync("pi-prime-pkg/index.js")).digest("hex"))'
fi
if [[ "$1" == harnesses ]]; then
  node node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js --version
  node node_modules/@openai/codex/bin/codex.js --version
  ./node_modules/@anthropic-ai/claude-code/bin/claude.exe --version
fi

[[ "$VSCODE_COMMIT" == HEAD || "$VSCODE_COMMIT" =~ ^[0-9a-fA-F]{40}$ ]] || exit 1
git init -q "$RUNNER_TEMP/vscode"
cd "$RUNNER_TEMP/vscode"
git fetch --depth=1 https://github.com/microsoft/vscode.git "$VSCODE_COMMIT"
git checkout --detach FETCH_HEAD
echo "Commit: $(git rev-parse HEAD)"
echo "Tracked files: $(git ls-files | wc -l)"
