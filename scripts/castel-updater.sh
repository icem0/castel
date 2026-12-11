#!/bin/sh
#
# castel updater (runs in the `updater` service of docker-compose.yml).
#
# The ONLY container with the Docker socket. It has no network (network_mode:
# none) and no port: the API cannot reach it and nothing else can either. The
# API and this script share the volume `update-signal` and talk through files:
#
#   request.json   written by the API (POST /api/admin/update/start, admin only)
#   status.json    written here: phase, step, log tail, versions
#   heartbeat      written here every poll: epoch seconds (API shows "online")
#
# The content of request.json is not trusted: only a sanitised id is read.
# The script runs a fixed sequence and never executes anything from the file.
#
# Sequence (aktion "update", the default):
#   1. config check: the compose config seen here must match the running
#      containers (same config hash, or at least the same JWT_SECRET and
#      DATABASE_URL). Otherwise abort: the API could be recreated with
#      missing secrets.
#   2. keep the running images: tag them `<repo>:castel-vorher`
#   3. docker compose pull <services>
#   4. docker compose up -d --no-deps <services>
#   5. wait until the api container is healthy
#   If 4 or 5 fails, the kept images are tagged back and started again
#   (automatic rollback). The API took a database backup before it wrote
#   request.json; its file name is reported in status.json.
#
# Aktion "rollback" (admin button): tag the kept images back, restart,
# wait for health. Database migrations only go forward: after a rollback
# the older version runs on the newer schema (migrations are additive). If
# that is not enough, restore the backup taken before the update.
#
# POSIX sh (busybox in docker:cli).

set -u

SIGNAL_DIR="${CASTEL_SIGNAL_DIR:-/signal}"
PROJECT_DIR="${CASTEL_PROJECT_DIR:-/project}"
SERVICES="${CASTEL_UPDATE_SERVICES:-api pwa}"
POLL_SEC="${CASTEL_UPDATE_POLL_SEC:-5}"
HEALTH_TIMEOUT_SEC="${CASTEL_HEALTH_TIMEOUT_SEC:-180}"

LOG_FILE="$SIGNAL_DIR/run.log"
REQUEST="$SIGNAL_DIR/request.json"
RUNNING="$SIGNAL_DIR/running.json"

PREV_TAG="castel-vorher"
PREV_LIST="$SIGNAL_DIR/previous.list"

RUN_ID=""
STARTED_AT=""
VERSION_BEFORE=""
AKTION="update"
BACKUP=""
ROLLED_BACK=false

now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" >>"$LOG_FILE"; }

# Escapes stdin for a JSON string value (backslash, quote, tab, newline).
json_escape() {
  sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\t/ /g' | tr -d '\r' | awk '{ printf "%s\\n", $0 }'
}

json_str() {
  if [ -z "$1" ]; then printf 'null'; else printf '"%s"' "$(printf '%s' "$1" | json_escape | sed 's/\\n$//')"; fi
}

# write_status <phase> <ok:true|false|null> <step> <message> [versionAfter]
write_status() {
  _log=""
  [ -f "$LOG_FILE" ] && _log="$(tail -n 60 "$LOG_FILE" | json_escape)"
  _finished="null"
  case "$1" in done | failed) _finished="\"$(now_iso)\"" ;; esac
  _prev=false
  previous_available && _prev=true
  cat >"$SIGNAL_DIR/status.json.tmp" <<EOF
{"id":$(json_str "$RUN_ID"),"aktion":"$AKTION","phase":"$1","ok":$2,"step":$(json_str "$3"),"message":$(json_str "$4"),"startedAt":$(json_str "$STARTED_AT"),"finishedAt":$_finished,"versionBefore":$(json_str "$VERSION_BEFORE"),"versionAfter":$(json_str "${5:-}"),"backup":$(json_str "$BACKUP"),"rolledBack":$ROLLED_BACK,"previousAvailable":$_prev,"log":"$_log"}
EOF
  mv -f "$SIGNAL_DIR/status.json.tmp" "$SIGNAL_DIR/status.json"
}

heartbeat() {
  date +%s >"$SIGNAL_DIR/heartbeat.tmp" && mv -f "$SIGNAL_DIR/heartbeat.tmp" "$SIGNAL_DIR/heartbeat"
}

PROJECT="$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$(hostname)" 2>/dev/null || true)"

compose() {
  docker compose --project-directory "$PROJECT_DIR" -f "$PROJECT_DIR/docker-compose.yml" -p "$PROJECT" "$@"
}

container_of() { compose ps -q "$1" 2>/dev/null | head -n 1; }

git_commit_of() {
  _cid="$(container_of "$1")"
  [ -n "$_cid" ] || return 0
  docker inspect -f '{{ range .Config.Env }}{{ println . }}{{ end }}' "$_cid" 2>/dev/null |
    sed -n 's/^GIT_COMMIT=//p' | head -n 1
}

fail() {
  log "FEHLER: $1"
  write_status failed false "$CURRENT_STEP" "$1"
}

# Repository part of an image reference (tag removed, registry port kept).
repo_of() { printf '%s' "$1" | sed 's/:[^:/]*$//'; }

# Keeps the images the services run on right now as <repo>:castel-vorher
# and records "<service> <image-ref>" lines for the way back.
keep_previous() {
  : >"$PREV_LIST.tmp"
  for svc in $SERVICES; do
    _cid="$(container_of "$svc")"
    [ -n "$_cid" ] || return 1
    _ref="$(docker inspect -f '{{ .Config.Image }}' "$_cid" 2>>"$LOG_FILE")"
    _id="$(docker inspect -f '{{ .Image }}' "$_cid" 2>>"$LOG_FILE")"
    { [ -n "$_ref" ] && [ -n "$_id" ]; } || return 1
    docker tag "$_id" "$(repo_of "$_ref"):$PREV_TAG" >>"$LOG_FILE" 2>&1 || return 1
    printf '%s %s\n' "$svc" "$_ref" >>"$PREV_LIST.tmp"
  done
  mv -f "$PREV_LIST.tmp" "$PREV_LIST"
}

# True when a kept image exists for every service.
previous_available() {
  [ -s "$PREV_LIST" ] || return 1
  while read -r _svc _ref; do
    [ -n "$_ref" ] || continue
    docker image inspect "$(repo_of "$_ref"):$PREV_TAG" >/dev/null 2>&1 || return 1
  done <"$PREV_LIST"
  return 0
}

# Tags the kept images back to the refs compose uses and restarts the
# services. Compose starts the local image; nothing is pulled.
restore_previous() {
  previous_available || return 1
  while read -r _svc _ref; do
    [ -n "$_ref" ] || continue
    docker tag "$(repo_of "$_ref"):$PREV_TAG" "$_ref" >>"$LOG_FILE" 2>&1 || return 1
  done <"$PREV_LIST"
  # shellcheck disable=SC2086
  compose up -d --no-deps $SERVICES >>"$LOG_FILE" 2>&1 || return 1
  wait_healthy
}

# After a failed update: back to the kept images.
rollback_after() {
  CURRENT_STEP="rollback"
  log "$1 Stelle die vorherige Version wieder her."
  write_status running null "$CURRENT_STEP" "Update fehlgeschlagen, vorherige Version wird wiederhergestellt"
  if restore_previous; then
    ROLLED_BACK=true
    log "Vorherige Version läuft wieder."
    write_status failed false "$CURRENT_STEP" "$1 Die vorherige Version läuft wieder." "$(git_commit_of api)"
  else
    fail "$1 Auch die Rückkehr zur vorherigen Version schlug fehl. Logs: docker compose logs api"
  fi
}

# Value of an env var in the running container of a service.
running_env() {
  docker inspect -f '{{ range .Config.Env }}{{ println . }}{{ end }}' "$1" 2>/dev/null |
    sed -n "s/^$2=//p" | head -n 1
}

# Value of an env var as the compose config here would set it.
expected_env() {
  compose config --format json "$1" 2>>"$LOG_FILE" |
    sed -n "s/^ *\"$2\": *\"\(.*\)\",\{0,1\}$/\1/p" | head -n 1
}

# The compose config seen by the updater must describe the running stack.
# Fast path: identical config hash. Another compose version can hash
# differently, so the fallback compares the values that would break the app
# if they went missing (secret + database) with the running api container.
config_check() {
  _hash_ok=1
  for svc in $SERVICES; do
    _cid="$(container_of "$svc")"
    if [ -z "$_cid" ]; then
      echo "Dienst $svc läuft nicht"
      return 1
    fi
    _running="$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.config-hash" }}' "$_cid")"
    _expected="$(compose config --hash "$svc" 2>>"$LOG_FILE" | awk '{ print $2 }')"
    if [ -z "$_expected" ] || [ "$_running" != "$_expected" ]; then _hash_ok=0; fi
  done
  [ "$_hash_ok" = 1 ] && return 0

  log "Config-Hash weicht ab (z. B. andere Compose-Version), prüfe Schlüsselwerte"
  _api="$(container_of api)"
  for key in JWT_SECRET DATABASE_URL; do
    _want="$(expected_env api "$key")"
    _have="$(running_env "$_api" "$key")"
    if [ -z "$_want" ] || [ "$_want" != "$_have" ]; then
      echo "Die Konfiguration ($key) im Updater passt nicht zum laufenden Container (.env oder docker-compose.yml nicht im Projektordner?). Update abgebrochen, nichts geändert."
      return 1
    fi
  done
  log "Schlüsselwerte stimmen überein"
  return 0
}

wait_healthy() {
  _waited=0
  while [ "$_waited" -lt "$HEALTH_TIMEOUT_SEC" ]; do
    _cid="$(container_of api)"
    if [ -n "$_cid" ]; then
      _h="$(docker inspect -f '{{ if .State.Health }}{{ .State.Health.Status }}{{ else }}none{{ end }}' "$_cid" 2>/dev/null)"
      [ "$_h" = "healthy" ] || [ "$_h" = "none" ] && return 0
    fi
    sleep 3
    _waited=$((_waited + 3))
    heartbeat
  done
  return 1
}

read_request() {
  RUN_ID="$(sed -n 's/.*"id"[[:space:]]*:[[:space:]]*"\([A-Za-z0-9-]\{1,64\}\)".*/\1/p' "$RUNNING" | head -n 1)"
  AKTION="update"
  grep -q '"aktion"[[:space:]]*:[[:space:]]*"rollback"' "$RUNNING" && AKTION="rollback"
  BACKUP="$(sed -n 's/.*"backup"[[:space:]]*:[[:space:]]*"\(castel-backup-[A-Za-z0-9._-]\{1,80\}\.zip\)".*/\1/p' "$RUNNING" | head -n 1)"
  ROLLED_BACK=false
}

run_update() {
  STARTED_AT="$(now_iso)"
  : >"$LOG_FILE"
  VERSION_BEFORE="$(git_commit_of api)"
  log "Update $RUN_ID gestartet (Projekt $PROJECT, Dienste: $SERVICES)"
  [ -n "$BACKUP" ] && log "Sicherung vor dem Update: $BACKUP"

  CURRENT_STEP="pruefen"
  write_status running null "$CURRENT_STEP" "Konfiguration wird geprüft"
  if ! _msg="$(config_check)"; then fail "$_msg"; return; fi

  CURRENT_STEP="sichern"
  write_status running null "$CURRENT_STEP" "Aktuelle Version wird für die Rückkehr aufbewahrt"
  if ! keep_previous; then fail "Die laufenden Images konnten nicht aufbewahrt werden. Update abgebrochen, nichts geändert."; return; fi

  CURRENT_STEP="pull"
  write_status running null "$CURRENT_STEP" "Neue Images werden geladen"
  # shellcheck disable=SC2086
  if ! compose pull $SERVICES >>"$LOG_FILE" 2>&1; then fail "docker compose pull fehlgeschlagen. Nichts geändert."; return; fi

  CURRENT_STEP="neustart"
  write_status running null "$CURRENT_STEP" "Container werden neu gestartet"
  # shellcheck disable=SC2086
  if ! compose up -d --no-deps $SERVICES >>"$LOG_FILE" 2>&1; then rollback_after "docker compose up fehlgeschlagen."; return; fi

  CURRENT_STEP="health"
  write_status running null "$CURRENT_STEP" "Warte auf den Health-Check der API"
  if ! wait_healthy; then rollback_after "Die API war nach ${HEALTH_TIMEOUT_SEC}s nicht healthy."; return; fi

  _after="$(git_commit_of api)"
  log "Fertig: ${VERSION_BEFORE:-?} -> ${_after:-?}"
  # Removes only untagged images; the kept <repo>:castel-vorher stays.
  docker image prune -f >>"$LOG_FILE" 2>&1 || true
  write_status done true "fertig" "Update installiert" "$_after"
}

run_rollback() {
  STARTED_AT="$(now_iso)"
  : >"$LOG_FILE"
  VERSION_BEFORE="$(git_commit_of api)"
  log "Rückkehr zur vorherigen Version $RUN_ID gestartet (Projekt $PROJECT)"

  CURRENT_STEP="pruefen"
  write_status running null "$CURRENT_STEP" "Konfiguration wird geprüft"
  if ! _msg="$(config_check)"; then fail "$_msg"; return; fi
  if ! previous_available; then fail "Es ist keine vorherige Version aufbewahrt."; return; fi

  CURRENT_STEP="rollback"
  write_status running null "$CURRENT_STEP" "Vorherige Version wird gestartet"
  if ! restore_previous; then fail "Die vorherige Version startet nicht. Logs: docker compose logs api"; return; fi

  ROLLED_BACK=true
  # The kept images are in use now; drop the marker so the button goes away.
  while read -r _svc _ref; do
    [ -n "$_ref" ] && docker rmi "$(repo_of "$_ref"):$PREV_TAG" >>"$LOG_FILE" 2>&1
  done <"$PREV_LIST"
  rm -f "$PREV_LIST"
  _after="$(git_commit_of api)"
  log "Fertig: ${VERSION_BEFORE:-?} -> ${_after:-?}"
  write_status done true "fertig" "Vorherige Version wiederhergestellt" "$_after"
}

mkdir -p "$SIGNAL_DIR"
# The API runs as a non-root user and must be able to create request.json,
# whoever created the volume first. Only api and updater mount it.
chmod 0733 "$SIGNAL_DIR" 2>/dev/null || true
if [ -z "$PROJECT" ]; then
  echo "castel-updater: Compose-Projekt nicht ermittelbar (läuft der Updater über docker compose?)" >&2
  exit 1
fi
if [ ! -f "$PROJECT_DIR/docker-compose.yml" ]; then
  echo "castel-updater: $PROJECT_DIR/docker-compose.yml fehlt (Projektordner nicht gemountet?)" >&2
  exit 1
fi
echo "castel-updater: bereit (Projekt $PROJECT, Dienste: $SERVICES)"

# A run that was interrupted (updater restarted) is reported as failed.
if [ -f "$RUNNING" ]; then
  CURRENT_STEP="abgebrochen"
  read_request
  fail "Der Updater wurde während des Updates neu gestartet."
  rm -f "$RUNNING"
fi

while :; do
  heartbeat
  if [ -f "$REQUEST" ]; then
    mv -f "$REQUEST" "$RUNNING"
    read_request
    if [ "$AKTION" = "rollback" ]; then run_rollback; else run_update; fi
    rm -f "$RUNNING"
  fi
  sleep "$POLL_SEC"
done
