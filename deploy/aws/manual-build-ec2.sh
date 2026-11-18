#!/usr/bin/env bash
# Run on a separate AL2023 x86_64/Node 22 builder with npm registry access.
# This downloads source and builds only. --publish explicitly opts into S3 writes.
set -Eeuo pipefail
umask 077

fail(){ printf 'Manual AWS build: %s\n' "$*" >&2; return 1; }
usage(){
  cat <<'HELP'
Usage: bash manual-build-ec2.sh --source-key KEY --source-version-id VERSION \
  --source-sha256 SHA256 --commit FULL_GIT_SHA [--bucket BUCKET] \
  [--region REGION] [--work-dir ABSOLUTE_DIRECTORY] [--publish]

Defaults: bucket bloodlink-artifacts-753974371855, region ap-southeast-2,
work directory $HOME/bloodlink-build on a persistent Linux filesystem.
Requires AL2023 x86_64, Node.js 22, npm, Git, GNU tar, Python 3, AWS CLI v2,
flock/findmnt and >=6 GiB free. Run as an unprivileged build user.
AWS requests use the EC2 instance profile. Static credentials are ignored.
Without --publish, only the source download calls AWS; releases remain local.
HELP
}
parse_args(){
  ARTIFACT_BUCKET='bloodlink-artifacts-753974371855'
  BUILD_REGION='ap-southeast-2'
  SOURCE_KEY=''; SOURCE_VERSION_ID=''; SOURCE_SHA256=''; COMMIT_SHA=''
  BUILD_WORK_DIR="${HOME:?HOME must identify a persistent build home}/bloodlink-build"
  PUBLISH=0; SHOW_HELP=0
  while (( $# )); do
    case "$1" in
      --publish) PUBLISH=1; shift ;;
      --help|-h) SHOW_HELP=1; usage; return 0 ;;
      --source-key|--source-version-id|--source-sha256|--commit|--bucket|--region|--work-dir)
        (( $# >= 2 )) && [[ -n "$2" && "$2" != --* ]] || { fail "Missing value for $1."; return 1; }
        case "$1" in
          --source-key) SOURCE_KEY="$2" ;; --source-version-id) SOURCE_VERSION_ID="$2" ;;
          --source-sha256) SOURCE_SHA256="$2" ;; --commit) COMMIT_SHA="$2" ;;
          --bucket) ARTIFACT_BUCKET="$2" ;; --region) BUILD_REGION="$2" ;;
          --work-dir) BUILD_WORK_DIR="$2" ;;
        esac
        shift 2 ;;
      *) fail "Unknown argument: $1"; return 1 ;;
    esac
  done
  [[ -n "$SOURCE_KEY" && "$SOURCE_KEY" != *$'\n'* ]] || { fail '--source-key is required.'; return 1; }
  [[ -n "$SOURCE_VERSION_ID" && "$SOURCE_VERSION_ID" != null && "$SOURCE_VERSION_ID" != *$'\n'* ]] || { fail 'A versioned --source-version-id is required.'; return 1; }
  [[ "$SOURCE_SHA256" =~ ^[A-Fa-f0-9]{64}$ ]] || { fail '--source-sha256 must be the trusted full SHA-256.'; return 1; }
  [[ "$COMMIT_SHA" =~ ^[a-f0-9]{40}$ ]] || { fail '--commit must be a full lowercase Git commit SHA.'; return 1; }
  [[ "$ARTIFACT_BUCKET" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ && "$BUILD_REGION" =~ ^[a-z]{2}-[a-z]+-[0-9]+$ ]] || { fail 'Invalid S3 bucket or AWS Region.'; return 1; }
  [[ "$BUILD_WORK_DIR" == /* && "$BUILD_WORK_DIR" != / && "$BUILD_WORK_DIR" != *$'\n'* ]] || { fail '--work-dir must be an absolute persistent directory.'; return 1; }
  SOURCE_SHA256="$(printf '%s' "$SOURCE_SHA256" | tr '[:upper:]' '[:lower:]')"
}
require_platform(){
  [[ "$EUID" -ne 0 ]] || { fail 'Run the build as an unprivileged user, not root.'; return 1; }
  [[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 ]] || { fail 'The builder must be Linux x86_64.'; return 1; }
  [[ -r /etc/os-release ]] || { fail '/etc/os-release is required.'; return 1; }
  # shellcheck source=/dev/null
  source /etc/os-release
  [[ "${ID:-}" == amzn && "${VERSION_ID:-}" == 2023 ]] || { fail 'The builder must run Amazon Linux 2023.'; return 1; }
  for tool in node npm git tar gzip python3 aws sha256sum findmnt flock mktemp; do command -v "$tool" >/dev/null || { fail "Required builder tool is missing: $tool"; return 1; }; done
  [[ "$(node -p 'process.versions.node.split(".")[0]+"/"+process.platform+"/"+process.arch')" == '22/linux/x64' ]] || { fail 'Node.js 22 for Linux x64 is required.'; return 1; }
  [[ "$(tar --version)" == *'GNU tar'* ]] || { fail 'GNU tar is required.'; return 1; }
  [[ "$(aws --version 2>&1)" == aws-cli/2.* ]] || { fail 'AWS CLI v2 is required.'; return 1; }
  python3 -c 'import sys; assert sys.version_info >= (3,9)' || { fail 'Python 3.9 or newer is required.'; return 1; }
}
instance_credentials_only(){
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_SECURITY_TOKEN AWS_EC2_METADATA_SERVICE_ENDPOINT AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE AWS_PROFILE AWS_DEFAULT_PROFILE AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN AWS_ROLE_SESSION_NAME AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_CONTAINER_CREDENTIALS_FULL_URI AWS_CONTAINER_AUTHORIZATION_TOKEN AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE
  local name
  for name in ${!AWS_ENDPOINT_URL@}; do unset "$name"; done
  export AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_CONFIG_FILE=/dev/null AWS_CREDENTIAL_FILE=/dev/null BOTO_CONFIG=/dev/null AWS_EC2_METADATA_DISABLED=false AWS_EC2_METADATA_V1_DISABLED=true AWS_EC2_METADATA_SERVICE_ENDPOINT=http://169.254.169.254 AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE=IPv4 AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true AWS_CLI_AUTO_PROMPT=off AWS_PAGER='' AWS_RETRY_MODE=standard AWS_MAX_ATTEMPTS=5
  export NO_PROXY="${NO_PROXY:+$NO_PROXY,}169.254.169.254"
}
git_verification_environment(){
  local name
  for name in ${!GIT_@}; do unset "$name"; done
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ATTR_NOSYSTEM=1 GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 GIT_CONFIG_COUNT=0
}
prepare_work_directory(){
  python3 - "${1:-$BUILD_WORK_DIR}" <<'PY_WORK'
import os, pathlib, stat, sys
path = pathlib.Path(sys.argv[1])
if path.is_symlink():
    raise SystemExit('Manual AWS build: the work directory must not be a symlink.')
path.mkdir(mode=0o700, parents=True, exist_ok=True)
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
fd = os.open(path, flags)
try:
    info = os.fstat(fd)
    if info.st_uid != os.geteuid():
        raise SystemExit('Manual AWS build: the work directory must be owned by the current user.')
    os.fchmod(fd, 0o700)
    try:
        lock = os.stat('.manual-build.lock', dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        lock = None
    if lock is not None and (not stat.S_ISREG(lock.st_mode) or lock.st_uid != os.geteuid() or lock.st_nlink != 1):
        raise SystemExit('Manual AWS build: the build lock must be a regular file with one link owned by the current user.')
finally:
    os.close(fd)
PY_WORK
}
check_work_disk(){
  local filesystem
  filesystem="$(findmnt --noheadings --output FSTYPE --target "$BUILD_WORK_DIR")"
  case "$filesystem" in
    xfs|ext2|ext3|ext4|btrfs|nfs|nfs4) ;;
    *) fail 'Use a persistent Linux work volume, not tmpfs, ramfs or a container overlay.'; return 1 ;;
  esac
  python3 - "$BUILD_WORK_DIR" <<'PY_DISK'
import os, sys
stats = os.statvfs(sys.argv[1])
if stats.f_bavail * stats.f_frsize < 6 * 1024**3:
    raise SystemExit('Manual AWS build: at least 6 GiB free is required on the work volume.')
PY_DISK
}
extract_source(){
  python3 - "$1" "$2" <<'PY_SOURCE'
import os, pathlib, shutil, sys, tarfile
archive, destination = sys.argv[1:]
root = pathlib.Path(destination)
seen = set()
with tarfile.open(archive, 'r:gz') as source:
    members = source.getmembers()
    for member in members:
        path = pathlib.PurePosixPath(member.name)
        if path.is_absolute() or '..' in path.parts or '\\' in member.name or any(ord(char) < 32 or ord(char) == 127 for char in member.name) or not (member.isfile() or member.isdir()):
            raise SystemExit('Source archive contains an unsafe path or file type.')
        if any(part.startswith('.env') or part in ('node_modules', '.next', '.aws', '.ssh', '.npmrc', '.netrc') for part in path.parts):
            raise SystemExit('Source archive contains forbidden credentials or build output.')
        if str(path) in seen:
            raise SystemExit('Source archive contains duplicate paths.')
        seen.add(str(path))
    for member in members:
        path = root.joinpath(*pathlib.PurePosixPath(member.name).parts)
        if member.isdir():
            path.mkdir(parents=True, exist_ok=True)
            continue
        path.parent.mkdir(parents=True, exist_ok=True)
        with source.extractfile(member) as incoming, open(path, 'xb') as outgoing:
            shutil.copyfileobj(incoming, outgoing)
        os.chmod(path, 0o700 if member.mode & 0o111 else 0o600)
for required in ('scripts/manual-aws.mjs', 'scripts/build-aws.sh', '.git/bloodlink-source.json', '.git/HEAD'):
    if not root.joinpath(required).is_file():
        raise SystemExit('Source archive is missing required source verification files.')
PY_SOURCE
}
main(){
  parse_args "$@" || return "$?"
  (( SHOW_HELP == 0 )) || return 0
  require_platform
  [[ ! -L "$BUILD_WORK_DIR" ]] || { fail 'The work directory must not be a symlink.'; return 1; }
  prepare_work_directory
  BUILD_WORK_DIR="$(cd -P "$BUILD_WORK_DIR" && pwd)"
  check_work_disk
  exec 9>>"$BUILD_WORK_DIR/.manual-build.lock"
  flock -n 9 || { fail 'Another build is using this work directory.'; return 1; }
  for name in tmp npm-cache releases runs; do
    [[ ! -L "$BUILD_WORK_DIR/$name" && ( ! -e "$BUILD_WORK_DIR/$name" || -d "$BUILD_WORK_DIR/$name" ) ]] || { fail 'A work subdirectory has an unexpected type or symlink.'; return 1; }
    prepare_work_directory "$BUILD_WORK_DIR/$name"
  done
  local run_dir source_dir
  run_dir="$(mktemp -d "$BUILD_WORK_DIR/runs/build-$COMMIT_SHA.XXXXXXXX")"
  source_dir="$run_dir/source"
  printf 'Manual AWS build: source and diagnostics will remain in %s\n' "$run_dir"
  instance_credentials_only
  aws --region "$BUILD_REGION" --no-cli-pager --cli-connect-timeout 5 --cli-read-timeout 60 s3api get-object --bucket "$ARTIFACT_BUCKET" --key "$SOURCE_KEY" --version-id "$SOURCE_VERSION_ID" "$run_dir/source.tar.gz" >/dev/null
  printf '%s  %s\n' "$SOURCE_SHA256" "$run_dir/source.tar.gz" | sha256sum --check --status || { fail 'Source SHA-256 verification failed; nothing was extracted or executed.'; return 1; }
  mkdir "$source_dir"
  extract_source "$run_dir/source.tar.gz" "$source_dir"
  node "$source_dir/scripts/manual-aws.mjs" verify-source --source-dir "$source_dir" --commit "$COMMIT_SHA"
  # Verify the persistent volume once more using the committed source helper.
  node "$source_dir/scripts/manual-aws.mjs" check-disk --directory "$BUILD_WORK_DIR" --min-free-gib 6
  (
    cd "$source_dir"
    git_verification_environment
    unset NODE_ENV NODE_OPTIONS NPM_CONFIG_CACHE npm_config_omit NPM_CONFIG_OMIT
    export TMPDIR="$BUILD_WORK_DIR/tmp" npm_config_cache="$BUILD_WORK_DIR/npm-cache" GITHUB_SHA="$COMMIT_SHA"
    bash scripts/build-aws.sh "$BUILD_WORK_DIR/releases"
  )
  if (( PUBLISH )); then
    node "$source_dir/scripts/manual-aws.mjs" publish-release --directory "$BUILD_WORK_DIR/releases" --commit "$COMMIT_SHA" --bucket "$ARTIFACT_BUCKET" --region "$BUILD_REGION"
  else
    printf 'Manual AWS build: release built locally in %s; S3 upload was not requested.\n' "$BUILD_WORK_DIR/releases"
  fi
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then main "$@"; fi
