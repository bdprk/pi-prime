#!/usr/bin/env bash
set -euo pipefail

# A release candidate must use the same ESM bundle and native build as CI.
# Keep both the installed package and the corpus outside the source tree.
scratch="$(cd "$RUNNER_TEMP" && pwd -P)"
bench="$scratch/bench-pkg"
mkdir -p "$bench"
packages=(@earendil-works/pi-coding-agent)
if [[ "$PI_PRIME_VER" == checkout ]]; then
  rustup toolchain install --no-self-update
  PI_PRIME_SKIP_NATIVE_INSTALL=1 npm ci --legacy-peer-deps
  npm run build
  npm run pack:extension
  dest="$bench/pi-prime-pkg"
  target=$(node -p 'process.platform+"-"+process.arch')
  name="pi-prime-$(node -p 'require("./package.json").version')"
  helper="$dest/node_modules/@l1ngzi/pi-prime-$target"
  mkdir -p "$helper"
  # Git Bash tar cannot reliably resolve a Windows drive path passed to -C.
  (cd "$dest" && tar -xzf - --strip-components=1) < "dist/$name.tgz"
  (cd "$helper" && tar -xzf - --strip-components=1) < "dist/host/$name-$target.tgz"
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
if [[ -d pi-prime-pkg/bin ]]; then
  ls -lh pi-prime-pkg/bin/
else
  (cd pi-prime-pkg && node -e 'console.log("Native package", require("@l1ngzi/pi-prime-"+process.platform+"-"+process.arch+"/package.json").version)')
fi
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
git init -q "$scratch/vscode"
cd "$scratch/vscode"
git fetch --depth=1 https://github.com/microsoft/vscode.git "$VSCODE_COMMIT"
git checkout --detach FETCH_HEAD
echo "Commit: $(git rev-parse HEAD)"
echo "Tracked files: $(git ls-files | wc -l)"
