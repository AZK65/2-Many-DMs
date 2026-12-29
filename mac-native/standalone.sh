#!/bin/bash
# Build the native client with an offline runtime. Only committed project
# sources and a new, empty database enter the archives.
set -euo pipefail
cd "$(dirname "$0")/.."
root="$PWD"
stage=$(mktemp -d "${TMPDIR:-/tmp}/tmd-build.XXXXXXXX")
trap 'python3 -c "import shutil,sys;shutil.rmtree(sys.argv[1])" "$stage"' EXIT
mkdir "$stage/runtime"
git archive HEAD src sync scripts public prisma/schema.prisma package.json package-lock.json tsconfig.json next.config.js tailwind.config.js postcss.config.js | tar -x -C "$stage/runtime"
(
  cd "$stage/runtime"
  export NEXT_TELEMETRY_DISABLED=1 DATABASE_URL=file:./blank.db COPYFILE_DISABLE=1
  unset NODE_OPTIONS
  npm ci --no-audit --no-fund
  mkdir bin
  cp "$(command -v node)" bin/node
  node scripts/build-x-mautrix.mjs
  mv .local/bin/x-mautrix-bridge bin/
  touch prisma/blank.db
  node node_modules/prisma/build/index.js generate
  node node_modules/prisma/build/index.js db push --skip-generate
  node node_modules/next/dist/bin/next build
  tar -czf ../source.tgz src
  tar --exclude='.next/cache' --exclude='node_modules/.cache' -czf ../runtime.tgz bin node_modules .next next.config.js package.json tsconfig.json sync scripts public prisma
)
bash mac-native/build.sh
bash mac-native/package-runtime.sh "$stage"
