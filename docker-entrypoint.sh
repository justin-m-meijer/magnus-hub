#!/bin/sh
# Runs as root just long enough to hand /data to the "node" user, then drops privileges.
# PUID/PGID (as on Unraid and Synology) pick another owner for /data and the process.
set -e
uid=${PUID:-1000}; gid=${PGID:-1000}
if [ "$(id -u)" = "0" ]; then
  mkdir -p "${MAGNUS_DATA:-/data}"
  chown -R "$uid:$gid" "${MAGNUS_DATA:-/data}" 2>/dev/null || true
  exec su-exec "$uid:$gid" "$@"
fi
exec "$@"
