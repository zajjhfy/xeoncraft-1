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
    KEEP=4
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
MEDIA_BACKUP_DIR="${BACKUP_DIR}/media"
LOCK_FILE="${XEON_BACKUP_LOCK:-/var/lock/xeoncraft-backup.lock}"
MIN_FREE_KB="${XEON_BACKUP_MIN_FREE_KB:-131072}"

install -d -m 700 "${BACKUP_DIR}"
install -d -m 700 "${MEDIA_BACKUP_DIR}"
mkdir -p "$(dirname -- "${LOCK_FILE}")"

exec 9>"${LOCK_FILE}"
flock -w 120 9

AVAIL_KB="$(df -Pk "${BACKUP_DIR}" | awk 'NR==2 {print $4}')"
if [[ -z "${AVAIL_KB}" || "${AVAIL_KB}" -lt "${MIN_FREE_KB}" ]]; then
  echo "Insufficient free disk space in ${BACKUP_DIR}: ${AVAIL_KB:-0} KiB available, require at least ${MIN_FREE_KB} KiB" >&2
  exit 1
fi

cd "${APP_DIR}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TARGET="${BACKUP_DIR}/${PREFIX}-${STAMP}.sqlite3"

python3 "${APP_DIR}/deploy/transfer.py" backup --media-dir "${MEDIA_BACKUP_DIR}" "${TARGET}"
chmod 600 "${TARGET}"

mapfile -t EXISTING < <(ls -1t -- "${BACKUP_DIR}/${PREFIX}-"*.sqlite3 2>/dev/null || true)
if (( ${#EXISTING[@]} > KEEP )); then
  for old in "${EXISTING[@]:KEEP}"; do
    rm -f -- "${old}"
  done
fi

echo "Backup ready: ${TARGET} (kept $(( ${#EXISTING[@]} > KEEP ? KEEP : ${#EXISTING[@]} )) of ${PREFIX}-*.sqlite3)"
