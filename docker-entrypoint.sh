#!/bin/sh
# Make the data volume writable for the unprivileged user, then drop root.
set -e
umask 077
mkdir -p "$SWITCHBOARD_DATA_DIR"
chown -R node:node "$SWITCHBOARD_DATA_DIR"

# Accept a dedicated local Docker volume at the fixed path, including on an
# existing stack with a bind-mounted /data. Compare backing paths on the same
# filesystem too, since two mount points can alias each other.
preview_volume() {
  [ "$SWITCHBOARD_DATA_DIR" = /data ] && [ -d /activity-previews ] && [ ! -L /activity-previews ] &&
  awk '
    $5 == "/activity-previews" {
      preview = $4; device = $3
      if ($4 !~ /\/volumes\/[^/]+\/_data$/ || $6 !~ /^rw(,|$)/) unsafe = 1
    }
    $5 == "/data" { data = 1 }
    $5 ~ /^\/(app|data)(\/|$)/ { paths[NR] = $4; devices[NR] = $3 }
    $5 ~ /^\/activity-previews\// { unsafe = 1 }
    END {
      if (!preview || !data || unsafe) exit 1
      for (i in paths) {
        if (devices[i] == device && (paths[i] == "/" || index(paths[i] "/", preview "/") == 1 || index(preview "/", paths[i] "/") == 1)) exit 1
      }
    }
  ' /proc/self/mountinfo
}
if [ "${SWITCHBOARD_INSTALL_MODE:-}" = compose ]; then
  requested=${SWITCHBOARD_ACTIVITY_PREVIEW_ROOT:-/activity-previews}
  unset SWITCHBOARD_ACTIVITY_PREVIEW_ROOT HUB_ACTIVITY_PREVIEW_ROOT
  if [ "$requested" = /activity-previews ] && preview_volume; then
    # Never recursively change an existing store or take ownership of unknown files.
    if entry=$(find /activity-previews -mindepth 1 -print -quit) && [ -z "$entry" ]; then
      chmod 700 /activity-previews && chown node:node /activity-previews || echo 'Cannot prepare activity preview volume' >&2
    fi
    export SWITCHBOARD_ACTIVITY_PREVIEW_ROOT=/activity-previews
  fi
fi
exec gosu node "$@"
