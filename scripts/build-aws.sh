#!/usr/bin/env bash
set -Eeuo pipefail
umask 022

fail() { printf 'AWS build: %s\n' "$*" >&2; exit 1; }
# Build in the same OS/runtime/CPU family as the private instances. A macOS or
# Ubuntu-native bundle must not silently become an Amazon Linux artifact.
[[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]] || fail 'Use an Amazon Linux 2023 x86-64 build environment; macOS and ARM builds are refused.'
[[ -r /etc/os-release ]] || fail '/etc/os-release is required.'
# shellcheck source=/dev/null
source /etc/os-release
[[ "${ID:-}" == amzn && "${VERSION_ID:-}" == 2023 ]] || fail 'Run this script inside Amazon Linux 2023, as the GitHub artifact workflow does.'
for tool in node npm git tar gzip sha256sum mktemp; do command -v "$tool" >/dev/null || fail "Required build tool is missing: $tool"; done
[[ "$(node -p 'process.versions.node.split(".")[0]')" == 22 ]] || fail 'Node.js 22 is required.'
[[ "$(node -p 'process.platform+"/"+process.arch')" == linux/x64 ]] || fail 'The Node.js runtime must target Linux x64.'
[[ "$(tar --version)" == *'GNU tar'* ]] || fail 'GNU tar is required for normalized archive metadata.'

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$PROJECT_ROOT"
[[ -f package-lock.json ]] || fail 'package-lock.json is required.'
COMMIT_SHA="${GITHUB_SHA:-$(git rev-parse HEAD)}"
[[ "$COMMIT_SHA" =~ ^[a-f0-9]{40}$ ]] || fail 'GITHUB_SHA must be a full 40-character Git commit SHA.'
[[ "$(git rev-parse HEAD)" == "$COMMIT_SHA" ]] || fail 'The checked-out commit must match GITHUB_SHA.'
[[ -z "$(git status --porcelain --untracked-files=normal)" ]] || fail 'Build a clean, committed checkout so the artifact matches its Git SHA.'
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git show -s --format=%ct "$COMMIT_SHA")}"
[[ "$SOURCE_DATE_EPOCH" =~ ^[0-9]+$ ]] || fail 'SOURCE_DATE_EPOCH must be a whole Unix timestamp.'
export SOURCE_DATE_EPOCH GITHUB_SHA="$COMMIT_SHA" NEXT_TELEMETRY_DISABLED=1

OUTPUT_DIRECTORY="${1:-$PROJECT_ROOT/.next/aws-artifacts}"
[[ "$OUTPUT_DIRECTORY" == /* ]] || OUTPUT_DIRECTORY="$PROJECT_ROOT/$OUTPUT_DIRECTORY"
mkdir -p "$OUTPUT_DIRECTORY"
OUTPUT_DIRECTORY="$(cd "$OUTPUT_DIRECTORY" && pwd)"
ARTIFACT="$OUTPUT_DIRECTORY/bloodlink-$COMMIT_SHA.tar.gz"
[[ ! -e "$ARTIFACT" && ! -e "$ARTIFACT.sha256" && ! -e "$OUTPUT_DIRECTORY/bloodlink-$COMMIT_SHA.metadata.json" ]] || fail 'This immutable commit artifact already exists. Select an empty output directory.'
BUILD_TEMP="$(mktemp -d)"
cleanup() {
 local result=$?; trap - EXIT
 node -e 'require("node:fs").rmSync(process.argv[1],{recursive:true,force:true})' "$BUILD_TEMP"
 if (( result != 0 )); then node -e 'const fs=require("node:fs");for(const file of process.argv.slice(1))try{fs.unlinkSync(file)}catch(error){if(error.code!=="ENOENT")throw error}' "$ARTIFACT" "$ARTIFACT.sha256" "$OUTPUT_DIRECTORY/bloodlink-$COMMIT_SHA.metadata.json"; fi
 exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Explicitly copy only build/runtime inputs, never .env files or the user's
# dependency/cache trees. Runtime credentials are supplied by EC2 at startup.
node scripts/package-aws.mjs stage "$PROJECT_ROOT" "$BUILD_TEMP/source"
(
 cd "$BUILD_TEMP/source"
 npm ci --no-audit --no-fund
 DATABASE_URL=postgresql://build:build@127.0.0.1:9/bloodlink_build \
 RESEND_EMAIL_MODE=off RESEND_API_KEY= RESEND_DONOR_ALERT_TEMPLATE_ID= \
 RESEND_FROM= RESEND_TEST_TO= RESEND_LOCAL_TEST_RECIPIENTS= \
 BLOODLINK_APP_URL= COOKIE_SECURE=true NODE_ENV=production npm run build
)
node scripts/package-aws.mjs assemble "$BUILD_TEMP/source" "$BUILD_TEMP/runtime"
# Load the actual raw-worker dependencies without starting its loop or opening
# a database connection. This catches dependencies omitted by standalone tracing.
(
 cd "$BUILD_TEMP/runtime"
 NODE_ENV=production RESEND_EMAIL_MODE=off node --input-type=module -e 'await import("./scripts/worker.mjs"); console.log("Packaged worker imports successfully.")'
)
node scripts/package-aws.mjs audit "$BUILD_TEMP/runtime"
node scripts/package-aws.mjs smoke "$BUILD_TEMP/runtime"
LC_ALL=C tar --sort=name --format=gnu --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner --hard-dereference -C "$BUILD_TEMP/runtime" -cf - . | gzip -n -9 > "$ARTIFACT"
node scripts/package-aws.mjs metadata "$ARTIFACT" "$COMMIT_SHA" "$SOURCE_DATE_EPOCH"
printf 'AWS artifact ready: %s\n' "$ARTIFACT"
