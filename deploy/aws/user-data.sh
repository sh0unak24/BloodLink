#!/bin/bash
# Amazon Linux 2023 x86_64 custom AMI: Node.js 22 at /usr/bin/node,
# AWS CLI v2, Python >=3.9 and standard systemd/coreutils/util-linux tools.
# Fill these non-secret release fields in the EC2 Launch Template User Data.
# The expected SHA-256 must come from trusted workflow metadata, not a checksum
# downloaded alongside an untrusted archive. Use a version-enabled S3 bucket.
AWS_REGION='ap-southeast-2'
ARTIFACT_BUCKET=''
ARTIFACT_KEY=''
ARTIFACT_VERSION_ID=''
ARTIFACT_SHA256=''
CONFIG_SECRET_ARN=''
CONFIG_SECRET_VERSION_ID='' # Optional: otherwise Secrets Manager uses AWSCURRENT.

set -Eeuo pipefail
umask 027
APP_ROOT='/opt/bloodlink'
NODE_BIN='/usr/bin/node'
SERVICE_FILE='/etc/systemd/system/bloodlink.service'
WORKER_SERVICE_FILE='/etc/systemd/system/bloodlink-worker.service'
WORK_DIR=''
ACTIVATED=0
PREVIOUS_CURRENT=''
PREVIOUS_ACTIVE=0
PREVIOUS_ENABLED=0
PREVIOUS_WORKER_ACTIVE=0
PREVIOUS_WORKER_ENABLED=0
FAILED_LINE=0

log(){ printf '[bloodlink-bootstrap] %s\n' "$*"; }
rollback(){
  local ok=0
  log 'Activation failed; restoring the previous release, configuration and services.'
  if [[ -f "$WORKER_SERVICE_FILE" ]] || (( PREVIOUS_WORKER_ACTIVE || PREVIOUS_WORKER_ENABLED )); then
    systemctl stop bloodlink-worker.service || return 1
    systemctl disable bloodlink-worker.service >/dev/null 2>&1 || return 1
  fi
  if [[ -f "$SERVICE_FILE" ]] || (( PREVIOUS_ACTIVE || PREVIOUS_ENABLED )); then
    systemctl stop bloodlink.service || return 1
    systemctl disable bloodlink.service >/dev/null 2>&1 || return 1
  fi
  if [[ -n "$PREVIOUS_CURRENT" ]]; then
    ln -s "$PREVIOUS_CURRENT" "$WORK_DIR/rollback-current" && mv -Tf "$WORK_DIR/rollback-current" "$APP_ROOT/current" || ok=1
  elif [[ -L "$APP_ROOT/current" ]]; then
    rm -- "$APP_ROOT/current" || ok=1
  fi
  if [[ -f "$WORK_DIR/previous.env" ]]; then
    install -m 0640 -o root -g bloodlink "$WORK_DIR/previous.env" "$APP_ROOT/shared/runtime.env" || ok=1
  else
    rm -f -- "$APP_ROOT/shared/runtime.env" || ok=1
  fi
  if [[ -f "$WORK_DIR/previous.service" ]]; then
    install -m 0644 -o root -g root "$WORK_DIR/previous.service" "$SERVICE_FILE" || ok=1
  else
    rm -f -- "$SERVICE_FILE" || ok=1
  fi
  if [[ -f "$WORK_DIR/previous.worker.service" ]]; then
    install -m 0644 -o root -g root "$WORK_DIR/previous.worker.service" "$WORKER_SERVICE_FILE" || ok=1
  else
    rm -f -- "$WORKER_SERVICE_FILE" || ok=1
  fi
  (( ok == 0 )) || return 1
  systemctl daemon-reload || return 1
  if (( PREVIOUS_ENABLED )); then systemctl enable bloodlink.service || ok=1; fi
  if (( PREVIOUS_WORKER_ENABLED )); then systemctl enable bloodlink-worker.service || ok=1; fi
  (( ok == 0 )) || return 1
  if (( PREVIOUS_ACTIVE )); then systemctl start bloodlink.service || return 1; fi
  if (( PREVIOUS_WORKER_ACTIVE )); then systemctl start bloodlink-worker.service || return 1; fi
  return "$ok"
}
finish(){
  local status="$?"
  trap - EXIT ERR
  set +e
  if (( status != 0 )); then
    log "Bootstrap failed near line ${FAILED_LINE}; inspect this log and the service journal."
    if (( ACTIVATED )); then rollback || { log "Rollback needs operator attention; private recovery files retained: $WORK_DIR"; WORK_DIR=''; }; else log 'The existing web service was not changed.'; fi
  fi
  if [[ -n "$WORK_DIR" && "$WORK_DIR" == "$APP_ROOT"/.bootstrap.* && -d "$WORK_DIR" ]]; then rm -rf -- "$WORK_DIR"; fi
  exit "$status"
}
trap 'FAILED_LINE=$LINENO' ERR
trap finish EXIT

[[ "$EUID" -eq 0 ]] || { log 'User Data must run as root.'; exit 1; }
[[ ! -L /var/log/bloodlink-bootstrap.log ]] || { log 'Unexpected bootstrap log symlink.'; exit 1; }
exec > >(tee -a /var/log/bloodlink-bootstrap.log) 2>&1
log 'Validating offline AMI prerequisites and release settings.'
for tool in aws python3 systemctl flock getent groupadd useradd install sha256sum uname readlink; do command -v "$tool" >/dev/null || { log "Required AMI tool is missing: $tool"; exit 1; }; done
[[ -x "$NODE_BIN" ]] || { log 'The AMI must provide Node.js 22 at /usr/bin/node.'; exit 1; }
[[ "$(uname -m)" == 'x86_64' ]] || { log 'This release requires an x86_64 AMI.'; exit 1; }
"$NODE_BIN" -e 'if(process.versions.node.split(".")[0]!=="22"||process.arch!=="x64")process.exit(1)' || { log 'This release requires Node.js 22 x64.'; exit 1; }
python3 -c 'import sys; assert sys.version_info >= (3,9)' || { log 'The AMI requires Python 3.9 or newer.'; exit 1; }
# shellcheck disable=SC1091
source /etc/os-release
[[ "${ID:-}" == 'amzn' && "${VERSION_ID:-}" == '2023' ]] || { log 'This User Data targets Amazon Linux 2023.'; exit 1; }
[[ "$AWS_REGION" =~ ^[a-z]{2}-[a-z]+-[0-9]+$ && "$ARTIFACT_BUCKET" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] || { log 'Set a valid AWS Region and private artifact bucket.'; exit 1; }
[[ -n "$ARTIFACT_KEY" && "$ARTIFACT_KEY" != *$'\n'* && -n "$ARTIFACT_VERSION_ID" && "$ARTIFACT_VERSION_ID" != 'null' && "$ARTIFACT_VERSION_ID" != *$'\n'* ]] || { log 'Set an artifact key and immutable S3 version ID.'; exit 1; }
[[ "$ARTIFACT_SHA256" =~ ^[A-Fa-f0-9]{64}$ ]] || { log 'Set the trusted artifact SHA-256 from release metadata.'; exit 1; }
[[ "$CONFIG_SECRET_ARN" =~ ^arn:aws:secretsmanager:${AWS_REGION}:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+$ ]] || { log 'Set the Secrets Manager ARN in the configured Region.'; exit 1; }
ARTIFACT_SHA256="${ARTIFACT_SHA256,,}"
[[ ! -L "$APP_ROOT" ]] || { log 'The application root must not be a symlink.'; exit 1; }

# Force the EC2 instance-profile credential chain; do not use baked credentials.
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE AWS_DEFAULT_PROFILE AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN AWS_ROLE_SESSION_NAME AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_CONTAINER_CREDENTIALS_FULL_URI AWS_CONTAINER_AUTHORIZATION_TOKEN AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE
export AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_CONFIG_FILE=/dev/null AWS_EC2_METADATA_DISABLED=false AWS_EC2_METADATA_V1_DISABLED=true AWS_PAGER='' AWS_RETRY_MODE=standard AWS_MAX_ATTEMPTS=5
AWS_ARGS=(--region "$AWS_REGION" --no-cli-pager --cli-connect-timeout 5 --cli-read-timeout 60)

getent group bloodlink >/dev/null || groupadd --system bloodlink
if ! id bloodlink >/dev/null 2>&1; then useradd --system --gid bloodlink --no-create-home --home-dir /var/lib/bloodlink --shell /sbin/nologin bloodlink; fi
[[ "$(id -u bloodlink)" != '0' && "$(id -gn bloodlink)" == 'bloodlink' && "$(id -nG bloodlink)" == 'bloodlink' ]] || { log 'The bloodlink account must be an unprivileged dedicated service user.'; exit 1; }
[[ ! -L "$APP_ROOT/releases" && ! -L "$APP_ROOT/shared" ]] || { log 'Unexpected deployment directory symlink.'; exit 1; }
install -d -m 0750 -o root -g bloodlink "$APP_ROOT" "$APP_ROOT/releases" "$APP_ROOT/shared"
exec 9>"$APP_ROOT/.bootstrap.lock"
flock -n 9 || { log 'Another BloodLink bootstrap is already running.'; exit 1; }
WORK_DIR="$(mktemp -d "$APP_ROOT/.bootstrap.XXXXXXXX")"
chown root:bloodlink "$WORK_DIR"
chmod 0710 "$WORK_DIR"
RELEASE="$APP_ROOT/releases/$ARTIFACT_SHA256"
if [[ -e "$APP_ROOT/current" && ! -L "$APP_ROOT/current" ]]; then log 'The existing current path must be a release symlink.'; exit 1; fi
if [[ -L "$APP_ROOT/current" ]]; then
  PREVIOUS_CURRENT="$(readlink -f "$APP_ROOT/current")"
  [[ "$PREVIOUS_CURRENT" =~ ^/opt/bloodlink/releases/[a-f0-9]{64}$ && -d "$PREVIOUS_CURRENT" ]] || { log 'The existing release symlink is invalid.'; exit 1; }
fi
[[ ! -L "$APP_ROOT/shared/runtime.env" && ! -L "$SERVICE_FILE" && ! -L "$WORKER_SERVICE_FILE" ]] || { log 'Unexpected runtime configuration or service symlink.'; exit 1; }
[[ ! -e "$WORKER_SERVICE_FILE" || -f "$WORKER_SERVICE_FILE" ]] || { log 'The worker unit path must be a regular file.'; exit 1; }
if [[ -f "$APP_ROOT/shared/runtime.env" ]]; then install -m 0600 "$APP_ROOT/shared/runtime.env" "$WORK_DIR/previous.env"; fi
if [[ -f "$SERVICE_FILE" ]]; then install -m 0600 "$SERVICE_FILE" "$WORK_DIR/previous.service"; fi
if [[ -f "$WORKER_SERVICE_FILE" ]]; then install -m 0600 "$WORKER_SERVICE_FILE" "$WORK_DIR/previous.worker.service"; fi
if systemctl is-active --quiet bloodlink.service; then PREVIOUS_ACTIVE=1; fi
if systemctl is-enabled --quiet bloodlink.service; then PREVIOUS_ENABLED=1; fi
if systemctl is-active --quiet bloodlink-worker.service; then PREVIOUS_WORKER_ACTIVE=1; fi
if systemctl is-enabled --quiet bloodlink-worker.service; then PREVIOUS_WORKER_ENABLED=1; fi

log 'Downloading the immutable application artifact through S3.'
aws "${AWS_ARGS[@]}" s3api get-object --bucket "$ARTIFACT_BUCKET" --key "$ARTIFACT_KEY" --version-id "$ARTIFACT_VERSION_ID" "$WORK_DIR/application.tar.gz" >/dev/null
printf '%s  %s\n' "$ARTIFACT_SHA256" "$WORK_DIR/application.tar.gz" | sha256sum --check --status || { log 'Artifact SHA-256 verification failed.'; exit 1; }
log 'Artifact integrity verified; validating and extracting runtime files.'
mkdir "$WORK_DIR/release"
python3 - "$WORK_DIR/application.tar.gz" "$WORK_DIR/release" <<'PY'
import os, pathlib, shutil, sys, tarfile
archive, destination = sys.argv[1:]
root = pathlib.Path(destination)
seen = set()
with tarfile.open(archive, 'r:gz') as source:
    members = source.getmembers()
    for member in members:
        path = pathlib.PurePosixPath(member.name)
        if path.is_absolute() or '..' in path.parts or '\\' in member.name or not (member.isfile() or member.isdir()):
            raise SystemExit('Archive contains an unsafe path or file type.')
        if any(part.startswith('.env') or part in ('.git', '.aws', '.ssh', '.npmrc') for part in path.parts):
            raise SystemExit('Archive contains a forbidden configuration path.')
        if str(path) in seen:
            raise SystemExit('Archive contains duplicate paths.')
        seen.add(str(path))
    for member in members:
        path = root.joinpath(*pathlib.PurePosixPath(member.name).parts)
        if member.isdir():
            path.mkdir(parents=True, exist_ok=True)
            continue
        path.parent.mkdir(parents=True, exist_ok=True)
        with source.extractfile(member) as incoming, open(path, 'xb') as outgoing:
            shutil.copyfileobj(incoming, outgoing)
        os.chmod(path, 0o750 if member.mode & 0o111 else 0o640)
for required in ('server.js', 'node_modules', '.next/static', 'lib', 'scripts/worker.mjs', 'deploy/aws/render-runtime.py', 'deploy/aws/bloodlink-worker.service.template'):
    if not root.joinpath(required).exists():
        raise SystemExit('Archive is missing a required runtime path.')
PY

# Permit the dedicated account to validate application imports without root.
chown -hR root:bloodlink "$WORK_DIR/release"
find "$WORK_DIR/release" -type d -exec chmod 0750 {} +
log 'Retrieving protected runtime configuration through Secrets Manager.'
SECRET_ARGS=(--secret-id "$CONFIG_SECRET_ARN" --query SecretString --output text)
if [[ -n "$CONFIG_SECRET_VERSION_ID" ]]; then SECRET_ARGS+=(--version-id "$CONFIG_SECRET_VERSION_ID"); fi
aws "${AWS_ARGS[@]}" secretsmanager get-secret-value "${SECRET_ARGS[@]}" >"$WORK_DIR/secret.json"
chmod 0600 "$WORK_DIR/secret.json"
python3 "$WORK_DIR/release/deploy/aws/render-runtime.py" --secret-file "$WORK_DIR/secret.json" --output "$WORK_DIR/runtime.env" --node "$NODE_BIN" --release "$WORK_DIR/release" --runtime-user bloodlink

# The release is immutable to the application user; only its cache/tmp are writable.
[[ ! -L /var/cache/bloodlink && ! -L /var/lib/bloodlink ]] || { log 'Unexpected runtime cache or state symlink.'; exit 1; }
install -d -m 0750 -o bloodlink -g bloodlink /var/cache/bloodlink /var/lib/bloodlink
if [[ -e "$WORK_DIR/release/.next/cache" || -L "$WORK_DIR/release/.next/cache" ]]; then log 'The artifact must not include a runtime cache.'; exit 1; fi
ln -s /var/cache/bloodlink "$WORK_DIR/release/.next/cache"
printf '%s\n' "$ARTIFACT_SHA256" >"$WORK_DIR/release/.artifact-sha256"
chown -hR root:bloodlink "$WORK_DIR/release"
find "$WORK_DIR/release" -type d -exec chmod 0750 {} +
if [[ -e "$RELEASE" || -L "$RELEASE" ]]; then
  [[ -d "$RELEASE" && ! -L "$RELEASE" && "$(cat "$RELEASE/.artifact-sha256")" == "$ARTIFACT_SHA256" ]] || { log 'An inconsistent release directory already exists.'; exit 1; }
else
  mv "$WORK_DIR/release" "$RELEASE"
fi

cat >"$WORK_DIR/bloodlink.service" <<'UNIT'
[Unit]
Description=BloodLink standalone web server
Wants=network-online.target
After=network-online.target
ConditionPathExists=/opt/bloodlink/current/server.js
ConditionPathExists=/opt/bloodlink/shared/runtime.env
StartLimitIntervalSec=300
StartLimitBurst=10

[Service]
Type=simple
User=bloodlink
Group=bloodlink
WorkingDirectory=/opt/bloodlink/current
EnvironmentFile=/opt/bloodlink/shared/runtime.env
Environment=TMPDIR=/run/bloodlink
ExecStart=/usr/bin/node /opt/bloodlink/current/server.js
Restart=always
RestartSec=5
TimeoutStopSec=30
KillSignal=SIGTERM
UMask=0027
RuntimeDirectory=bloodlink
RuntimeDirectoryMode=0750
CacheDirectory=bloodlink
CacheDirectoryMode=0750
StateDirectory=bloodlink
StateDirectoryMode=0750
NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true
CapabilityBoundingSet=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
StandardOutput=journal
StandardError=journal
SyslogIdentifier=bloodlink

[Install]
WantedBy=multi-user.target
UNIT

# All downloads, digest checks, extraction and configuration checks completed.
# Retain the previous state until both services are healthy; do not let an old
# worker process claim jobs after changing its release/configuration underneath it.
ACTIVATED=1
if [[ -f "$WORKER_SERVICE_FILE" ]] || (( PREVIOUS_WORKER_ACTIVE || PREVIOUS_WORKER_ENABLED )); then systemctl stop bloodlink-worker.service; fi
install -m 0640 -o root -g bloodlink "$WORK_DIR/runtime.env" "$APP_ROOT/shared/runtime.env.next"
mv -Tf "$APP_ROOT/shared/runtime.env.next" "$APP_ROOT/shared/runtime.env"
install -m 0644 -o root -g root "$WORK_DIR/bloodlink.service" "$SERVICE_FILE"
ln -s "$RELEASE" "$WORK_DIR/current-next"
mv -Tf "$WORK_DIR/current-next" "$APP_ROOT/current"
systemctl daemon-reload
systemctl restart bloodlink.service
python3 - <<'PY'
import json, time, urllib.request
end = time.monotonic() + 120
while time.monotonic() < end:
    try:
        with urllib.request.urlopen('http://127.0.0.1:3000/health', timeout=3) as response:
            payload = json.load(response)
            if response.status == 200 and payload.get('status') == 'ok' and payload.get('service') == 'bloodlink':
                break
    except Exception:
        pass
    time.sleep(2)
else:
    raise SystemExit('The local BloodLink health check did not become ready.')
PY
systemctl is-active --quiet bloodlink.service
systemctl enable bloodlink.service
install -m 0644 -o root -g root "$RELEASE/deploy/aws/bloodlink-worker.service.template" "$WORKER_SERVICE_FILE"
systemctl daemon-reload
systemctl enable bloodlink-worker.service
systemctl restart bloodlink-worker.service
systemctl is-enabled --quiet bloodlink-worker.service
systemctl is-active --quiet bloodlink-worker.service
ACTIVATED=0
log 'BloodLink web and notification worker services are active and enabled after reboot.'
