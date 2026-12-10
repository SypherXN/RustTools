#!/usr/bin/env bash
# Back up the RustTools Docker data volume (SQLite, FCM config, procgen files).
#
# Usage (on VM, from repo root):
#   ./scripts/backup-vm.sh                 # safe default: stops the API while archiving
#   ./scripts/backup-vm.sh --no-pause      # UNSAFE: archive while the API is still writing
#   ./scripts/backup-vm.sh --restore ~/backups/rusttools-20260629-1200.tar.gz
#
# Environment (or .env in repo root):
#   BACKUP_DIR                  Output directory (default: ~/backups)
#   BACKUP_RETENTION_DAYS       Delete backups older than N days (default: 28)
#   BACKUP_PAUSE_API            Pause API writes during backup (default: true)
#   BACKUP_REMOTE               Optional rclone destination (e.g. remote:rusttools-backups)
#
# SQLite note: by default the API is stopped for consistent SQLite + WAL/SHM capture.
# The bot pauses only if the API was also running. Services resume before pruning/upload.
# Pass --no-pause (or BACKUP_PAUSE_API=false) only if you accept a possibly inconsistent
# snapshot. Restore requires rusttools.db at the archive root.
#
# Cron example (weekly, Sunday 03:15 UTC) — includes a short API restart:
#   15 3 * * 0 cd /home/ubuntu/RustTools && ./scripts/backup-vm.sh >>/tmp/rusttools-backup.log 2>&1
#
# Archives contain DB secrets/tokens: they are written with mode 0600.
#
# Optional off-site copy (install rclone, configure remote first):
#   BACKUP_REMOTE=gdrive:RustTools/backups ./scripts/backup-vm.sh
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

MODE=backup
RESTORE_ARCHIVE=""
PAUSE_CLI=""

for arg in "$@"; do
  case "$arg" in
    --restore)
      MODE=restore
      ;;
    --no-pause)
      PAUSE_CLI=false
      ;;
    --pause)
      PAUSE_CLI=true
      ;;
    -h|--help)
      awk '/^set -euo pipefail$/ { exit } NR > 1 { sub(/^# ?/, ""); print }' "$0"
      exit 0
      ;;
    *)
      if [[ "$MODE" == "restore" && -z "$RESTORE_ARCHIVE" ]]; then
        RESTORE_ARCHIVE="$arg"
      elif [[ "$MODE" == "restore" ]]; then
        echo "Unexpected argument: $arg" >&2
        exit 2
      else
        echo "Unknown option: $arg (try --help or --restore <archive>)" >&2
        exit 2
      fi
      ;;
  esac
done

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

if [[ ! -f docker-compose.yml ]]; then
  echo "Run this from the RustTools repo root (expected docker-compose.yml)." >&2
  exit 1
fi

BACKUP_DIR="${BACKUP_DIR:-$HOME/backups}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-28}"
BACKUP_PAUSE_API="${BACKUP_PAUSE_API:-true}"
if [[ -n "$PAUSE_CLI" ]]; then
  BACKUP_PAUSE_API="$PAUSE_CLI"
fi
BACKUP_REMOTE="${BACKUP_REMOTE:-}"

resolve_data_volume() {
  local volume
  volume="$(docker volume ls --format '{{.Name}}' | grep -E 'rusttools-data$' | head -1 || true)"
  if [[ -z "$volume" ]]; then
    echo "Could not find Docker volume ending in rusttools-data." >&2
    echo "Is the stack running? Try: docker compose up -d" >&2
    echo "Volumes:" >&2
    docker volume ls >&2 || true
    exit 1
  fi
  printf '%s' "$volume"
}

RESTART_SERVICES=()
TMP_ARCHIVE=""
STAGE_VOLUME=""
REPLACING_DATA=false

pause_services() {
  local running
  local -a to_stop=(api)
  running="$(docker compose ps --services --filter status=running api discord-bot)"
  if grep -Fxq api <<< "$running"; then
    RESTART_SERVICES=(api)
    # Starting the bot alone can also start its API dependency.
    if grep -Fxq discord-bot <<< "$running"; then
      RESTART_SERVICES+=(discord-bot)
      to_stop+=(discord-bot)
    fi
  fi
  echo "==> Stopping ${to_stop[*]}..."
  docker compose stop "${to_stop[@]}"
}

restart_services() {
  if (( ${#RESTART_SERVICES[@]} )); then
    echo "==> Starting ${RESTART_SERVICES[*]}..."
    docker compose start "${RESTART_SERVICES[@]}" || return
    RESTART_SERVICES=()
  fi
}

cleanup() {
  local status=$?
  if [[ "$REPLACING_DATA" == "true" ]]; then
    echo "Restore failed during live replacement. API left stopped; verify or restore the data before restarting." >&2
  elif ! restart_services; then
    echo "Could not restart services; check docker compose ps." >&2
    (( status != 0 )) || status=1
  fi
  if [[ -n "$TMP_ARCHIVE" ]]; then
    rm -f -- "$TMP_ARCHIVE" || { (( status != 0 )) || status=1; }
  fi
  if [[ -n "$STAGE_VOLUME" ]]; then
    docker volume rm "$STAGE_VOLUME" >/dev/null || { (( status != 0 )) || status=1; }
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ "$MODE" == "restore" ]]; then
  if [[ -z "$RESTORE_ARCHIVE" ]]; then
    echo "Usage: $0 --restore /path/to/rusttools-YYYYMMDD-HHMM.tar.gz" >&2
    exit 2
  fi
  if [[ ! -f "$RESTORE_ARCHIVE" ]]; then
    echo "Archive not found: $RESTORE_ARCHIVE" >&2
    exit 1
  fi
  if [[ ! -r "$RESTORE_ARCHIVE" ]]; then
    echo "Archive is not readable: $RESTORE_ARCHIVE" >&2
    exit 1
  fi

  # Docker bind mounts need an absolute source; resolve symlinks when possible.
  if command -v realpath >/dev/null 2>&1; then
    ARCHIVE_PATH="$(realpath -- "$RESTORE_ARCHIVE")"
  else
    ARCHIVE_PATH="$(cd -- "$(dirname -- "$RESTORE_ARCHIVE")" && pwd)/$(basename -- "$RESTORE_ARCHIVE")"
  fi

  VOLUME="$(resolve_data_volume)"
  echo "==> Restoring $RESTORE_ARCHIVE into volume $VOLUME"
  echo "    This replaces all files in /app/data."
  read -r -p "Continue? [y/N] " confirm
  if [[ "$confirm" != "y" && "$confirm" != "Y" ]]; then
    echo "Aborted."
    exit 1
  fi

  echo "==> Staging and validating archive..."
  STAGE_VOLUME="$(docker volume create)"
  if ! docker run --rm \
      -v "${STAGE_VOLUME}:/stage" \
      -v "${ARCHIVE_PATH}:/backup/archive.tar.gz:ro" \
      alpine:3.20 \
      sh -ec '
        gzip -t /backup/archive.tar.gz
        tar -xzf /backup/archive.tar.gz -C /stage
        db=/stage/rusttools.db
        test -f "$db" && test ! -L "$db" &&
          test "$(head -c 15 "$db")" = "SQLite format 3"
      '; then
    echo "Could not stage a valid tar.gz archive with the expected rusttools.db: $RESTORE_ARCHIVE" >&2
    exit 1
  fi

  pause_services

  # A failed delete/copy may leave partial data. Do not start services over it.
  REPLACING_DATA=true
  docker run --rm \
    -v "${VOLUME}:/data" \
    -v "${STAGE_VOLUME}:/stage:ro" \
    alpine:3.20 \
    sh -ec 'cd /data; rm -rf -- ./* ./.[!.]* ./..?*; cp -a /stage/. .'
  REPLACING_DATA=false

  restart_services
  echo "Restore complete."
  exit 0
fi

VOLUME="$(resolve_data_volume)"
STAMP="$(date -u +"%Y%m%d-%H%M")"
ARCHIVE="${BACKUP_DIR}/rusttools-${STAMP}.tar.gz"

mkdir -p "$BACKUP_DIR"
TMP_ARCHIVE="$(mktemp -- "${ARCHIVE}.partial.XXXXXX")"
chmod 600 "$TMP_ARCHIVE"

if [[ "$BACKUP_PAUSE_API" == "true" ]]; then
  pause_services
fi

echo "==> Backing up volume $VOLUME to $ARCHIVE"
# Stream into the host's private temporary file, then publish it atomically.
if ! docker run --rm \
    -v "${VOLUME}:/data:ro" \
    alpine:3.20 \
    tar czf - -C /data . > "$TMP_ARCHIVE"; then
  echo "Backup failed (archive not written)." >&2
  exit 1
fi
mv -fT -- "$TMP_ARCHIVE" "$ARCHIVE"
TMP_ARCHIVE=""
restart_services

SIZE="$(du -h "$ARCHIVE" | cut -f1)"
echo "Backup created: $ARCHIVE ($SIZE)"

if [[ "$BACKUP_RETENTION_DAYS" =~ ^[0-9]+$ ]] && [[ "$BACKUP_RETENTION_DAYS" -gt 0 ]]; then
  echo "==> Pruning backups older than ${BACKUP_RETENTION_DAYS} days in $BACKUP_DIR"
  find "$BACKUP_DIR" -maxdepth 1 -type f -name 'rusttools-*.tar.gz' -mtime "+${BACKUP_RETENTION_DAYS}" -print -delete || true
fi

if [[ -n "$BACKUP_REMOTE" ]]; then
  if command -v rclone >/dev/null 2>&1; then
    echo "==> Copying to $BACKUP_REMOTE"
    rclone copy "$ARCHIVE" "$BACKUP_REMOTE/"
  else
    echo "BACKUP_REMOTE is set but rclone is not installed — local backup only." >&2
    echo "Install: https://rclone.org/install/" >&2
  fi
fi

echo "Done."
