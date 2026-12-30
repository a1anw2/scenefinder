#!/usr/bin/env bash
# Pull the current branch, install dependencies, build, and restart the systemd user service.
#   npm run deploy
set -euo pipefail

UNIT=scenefinder.service
HEALTH_TIMEOUT=90
STEP='startup checks'

info() { printf '==> %s\n' "$*"; }
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

# Say which step failed and whether the running daemon was touched.
on_error() {
  local code=$?
  printf '\nerror: deploy failed during: %s (exit %s)\n' "${STEP}" "${code}" >&2
  if [[ "${STEP}" == restart ]]; then
    printf 'error: check: systemctl --user status %s\n' "${UNIT}" >&2
  else
    printf 'error: the service was not restarted.\n' >&2
  fi
  exit "${code}"
}

check_unit() {
  systemctl --user cat "${UNIT}" >/dev/null 2>&1 ||
    die "${UNIT} not found for user $(id -un). Run this on the server, as the service's user (see README, Daemon)."
  local dir
  dir="$(systemctl --user show -p WorkingDirectory --value "${UNIT}")"
  [[ "${dir}" -ef "${ROOT}" ]] ||
    die "${UNIT} runs from ${dir}, but this checkout is ${ROOT}. Deploy from there."
}

# Type=simple units count as started as soon as the process exists, so wait until it answers.
wait_until_healthy() {
  local url token deadline
  url="$(node --input-type=module -e '
    const { config } = await import("./dist/config/index.js");
    const { host, port } = config.server;
    const local = ["0.0.0.0", "::", ""].includes(host) ? "127.0.0.1" : host;
    console.log(`http://${local.includes(":") ? `[${local}]` : local}:${port}/status.json`);
  ')"
  token="$(node --input-type=module -e '
    const { config } = await import("./dist/config/index.js");
    console.log(config.server.authToken);
  ')"
  info "waiting for ${url}"
  deadline=$((SECONDS + HEALTH_TIMEOUT))
  while ((SECONDS < deadline)); do
    # The header comes from a file descriptor so the token never shows up in the process list.
    if curl -fsS --max-time 10 -o /dev/null \
      -H @<(printf 'Authorization: Bearer %s\n' "${token}") "${url}" 2>/dev/null &&
      systemctl --user is-active --quiet "${UNIT}"; then
      return 0
    fi
    sleep 2
  done
  return 1
}

# Everything runs from main so bash has read the whole script before git pull can replace it.
main() {
  ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
  cd "${ROOT}"
  trap on_error ERR
  check_unit

  STEP='git pull'
  info 'git pull --ff-only'
  git pull --ff-only

  # npm install, not npm ci: ci deletes node_modules, which the running daemon is still using.
  # --no-save keeps package-lock.json untouched so the next pull stays clean.
  # Dev dependencies are needed even with NODE_ENV=production: tsc builds, tsx runs the daemon.
  STEP='npm install'
  info 'npm install'
  npm install --no-save --include=dev

  STEP='build'
  info 'npm run build'
  npm run build

  STEP='restart'
  info "restarting ${UNIT}"
  systemctl --user restart "${UNIT}"
  if ! wait_until_healthy; then
    die "restarted, but no answer after ${HEALTH_TIMEOUT}s. Check: journalctl --user -u ${UNIT} -n 100"
  fi
  info "deployed $(git log -1 --format='%h %s')"
}

main "$@"
exit
