#!/usr/bin/env bash
# Restore a redcolumn backup (database + blobs) and verify integrity.
#
# WARNING: This overwrites the current database contents. Stop traffic or stop
# the caddy service before restoring on a live host.
#
# Usage:
#   ./restore.sh <backup-directory> --yes

set -euo pipefail

if [[ $# -lt 1 || -z "${1:-}" ]]; then
  echo "Usage: $0 <backup-directory> --yes" >&2
  exit 1
fi

BACKUP_DIR="$1"
CONFIRM="${2:-}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP_IN_CONTAINER=""

if [[ "$CONFIRM" != "--yes" ]]; then
  echo "Error: restoring overwrites existing data. Re-run with --yes to confirm." >&2
  exit 1
fi

if [[ ! -f "$BACKUP_DIR/manifest.json" || ! -f "$BACKUP_DIR/database.dump" ]]; then
  echo "Error: '$BACKUP_DIR' does not look like a redcolumn backup (missing manifest.json or database.dump)." >&2
  exit 1
fi

cleanup() {
  if [[ -n "$TMP_IN_CONTAINER" ]]; then
    docker compose -f "$SCRIPT_DIR/compose.yaml" exec -T server rm -rf "$TMP_IN_CONTAINER" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "Copying backup into server container..."
TMP_IN_CONTAINER="$(docker compose -f "$SCRIPT_DIR/compose.yaml" exec -T server mktemp -d /tmp/redcolumn-restore.XXXXXX)"
tar -C "$BACKUP_DIR" -cf - . | docker compose -f "$SCRIPT_DIR/compose.yaml" exec -T server tar -xf - -C "$TMP_IN_CONTAINER"

echo "Running redcolumn-admin restore..."
RESTORE_STATUS=0
docker compose -f "$SCRIPT_DIR/compose.yaml" exec -T server \
  redcolumn-admin restore --from "$TMP_IN_CONTAINER" --yes || RESTORE_STATUS=$?

# A running server still accepts the positions it gave to apps before the restore, and an app that
# reconnects with one keeps changes the backup does not have. A new process makes every app load
# its documents again. Also after a failed restore, which may have replaced the database already.
echo "Restarting the server..."
RESTART_STATUS=0
docker compose -f "$SCRIPT_DIR/compose.yaml" restart server || RESTART_STATUS=$?
# The restarted server may still be migrating the restored database, so wait until it is healthy.
# --no-recreate keeps the container as it is, whatever has changed in the configuration since.
if [[ "$RESTART_STATUS" -eq 0 ]]; then
  docker compose -f "$SCRIPT_DIR/compose.yaml" up -d --no-deps --no-recreate --wait server || RESTART_STATUS=$?
fi

if [[ "$RESTORE_STATUS" -ne 0 ]]; then
  echo "Error: the restore failed." >&2
  if [[ "$RESTART_STATUS" -ne 0 ]]; then
    echo "The server also did not restart and become healthy. Check 'docker compose logs server'." >&2
  fi
  exit "$RESTORE_STATUS"
fi

if [[ "$RESTART_STATUS" -ne 0 ]]; then
  echo "Error: the database was restored, but the server did not restart and become healthy." >&2
  echo "Check 'docker compose logs server'. If it was not restarted, run 'docker compose restart server'." >&2
  echo "Once it is healthy, run 'docker compose exec server redcolumn-admin verify'." >&2
  exit "$RESTART_STATUS"
fi

echo "Running redcolumn-admin verify..."
docker compose -f "$SCRIPT_DIR/compose.yaml" exec -T server \
  redcolumn-admin verify

echo "Restore and verification complete."
