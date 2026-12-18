#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
PREFIX="${1:-weekly}"
KEEP="${2:-}"

if [[ -z "${KEEP}" ]]; then
  if [[ "${PREFIX}" == "weekly" ]]; then
    KEEP=8
  else
    KEEP=10
  fi
fi

if [[ ! "${PREFIX}" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "Invalid backup prefix: ${PREFIX}" >&2
  exit 1
fi

if [[ ! "${KEEP}" =~ ^[1-9][0-9]*$ ]]; then
  echo "Invalid retention count: ${KEEP}" >&2
  exit 1
fi

BACKUP_DIR="${XEON_BACKUP_DIR:-${APP_DIR}/backups}"
LOCK_FILE="${XEON_BACKUP_LOCK:-/var/lock/xeoncraft-backup.lock}"

install -d -m 700 "${BACKUP_DIR}"
mkdir -p "$(dirname -- "${LOCK_FILE}")"

exec 9>"${LOCK_FILE}"
flock -w 120 9

cd "${APP_DIR}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TARGET="${BACKUP_DIR}/${PREFIX}-${STAMP}.sqlite3"

python3 "${APP_DIR}/deploy/transfer.py" backup "${TARGET}"
chmod 600 "${TARGET}"

mapfile -t EXISTING < <(ls -1t -- "${BACKUP_DIR}/${PREFIX}-"*.sqlite3 2>/dev/null || true)
if (( ${#EXISTING[@]} > KEEP )); then
  for old in "${EXISTING[@]:KEEP}"; do
    rm -f -- "${old}"
  done
fi

echo "Backup ready: ${TARGET} (kept $(( ${#EXISTING[@]} > KEEP ? KEEP : ${#EXISTING[@]} )) of ${PREFIX}-*.sqlite3)"
