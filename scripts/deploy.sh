#!/usr/bin/env bash
# Deploy the committed HEAD to the production server.
# See docs/MANUAL-INSTALL.md#deploy-from-a-workstation.
#
# Only committed files are shipped: the tree comes from `git archive HEAD`, so
# uncommitted edits and untracked files never reach the server. The server's
# .env.production is preserved.
#
# The deploy narrates itself: every command is printed before it runs, each
# step reports how long it took, the remote build streams to this terminal,
# and the health check announces every attempt. VERBOSE=1 adds a shell trace
# (set -x) and an itemised rsync listing.
set -euo pipefail

# No defaults: the deploy target is per-developer and must never be committed.
# `make deploy` passes these through from a gitignored Makefile.local, copied
# from Makefile.local.example. The
# server's .env.production stays on the server; the deploy never parses it, but
# asks Compose, on the server, for APP_URL and where the LiveKit
# config is.
PROD_HOST="${PROD_HOST:-}"
PROD_KEY="${PROD_KEY:-}"
PROD_DIR="${PROD_DIR:-}"
VERBOSE="${VERBOSE:-0}"

if [[ "$VERBOSE" == "1" ]]; then
  set -x
fi

if [[ -z "$PROD_HOST" || -z "$PROD_KEY" || -z "$PROD_DIR" ]]; then
  echo "error[DEPLOY_TARGET_UNSET]: PROD_HOST, PROD_KEY and PROD_DIR are not all set, so there is no server and directory to reach; nothing was run." >&2
  echo "Fix: cp Makefile.local.example Makefile.local, fill in PROD_HOST, PROD_KEY and PROD_DIR there, then run: make deploy" >&2
  echo "See docs/MANUAL-INSTALL.md#deploy-from-a-workstation." >&2
  exit 1
fi

# PROD_DIR as one clean absolute path, which is how Compose reports the paths it
# resolves on the server. The sync compares the server's real paths (symlinks
# resolved there), but the check's container holds PROD_DIR as spelled, so a
# config path under it is recognised textually too.
# Doubled slashes, a trailing slash and . segments are dropped; a relative path
# (ssh would take it from the deploy user's home) and .. (which the server's
# links decide) are refused rather than guessed at.
prod_dir_refused() {
  printf 'error[DEPLOY_PROD_DIR]: PROD_DIR is %s, %s\n' "'$PROD_DIR'" "$1" >&2
  printf 'Fix: set PROD_DIR to the absolute path of the deploy directory on the server, e.g. PROD_DIR = /opt/huddlecafe in Makefile.local\n' >&2
  exit 1
}
case "$PROD_DIR" in
  /*) ;;
  *) prod_dir_refused "which is not an absolute path" ;;
esac
prod_dir_rest="$PROD_DIR"
prod_dir_clean=""
while [[ -n "$prod_dir_rest" ]]; do
  prod_dir_part="${prod_dir_rest%%/*}"
  if [[ "$prod_dir_rest" == */* ]]; then prod_dir_rest="${prod_dir_rest#*/}"; else prod_dir_rest=""; fi
  case "$prod_dir_part" in
    "" | .) ;;
    ..) prod_dir_refused "which has a .. segment" ;;
    *) prod_dir_clean+="/$prod_dir_part" ;;
  esac
done
if [[ -z "$prod_dir_clean" ]]; then
  prod_dir_refused "which is the filesystem root"
fi
PROD_DIR="$prod_dir_clean"

SSH=(ssh -o BatchMode=yes -o IdentitiesOnly=yes -i "$PROD_KEY")
COMPOSE="docker compose --env-file .env.production -f docker-compose.production.yml"
# The environment check runs on the Node image the app is built from (the same
# pinned reference), so it checks with the same Node the app runs on. Docker pulls
# it on the first deploy that uses it.
NODE_IMAGE="node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5"
# Prints two lines read from `docker compose config --format json` on stdin: the
# app service's APP_URL, then the host path Compose bind-mounts at the
# livekit service's /etc/livekit.yaml (empty when there is none). It runs in
# $NODE_IMAGE with no network, and prints nothing else: the configuration holds
# secrets. A control character in either value would break the two lines, so it
# is refused. No single quotes: the server's shell gets it in them.
SERVER_VALUES_JS='let c;try{c=JSON.parse(require("fs").readFileSync(0,"utf8"))}catch{console.error("not a Compose configuration");process.exit(1)}const u=String(c.services?.app?.environment?.APP_URL??""),s=(c.services?.livekit?.volumes??[]).filter(v=>v.type==="bind"&&v.target==="/etc/livekit.yaml").map(v=>String(v.source));if([u,...s].some(v=>/[\x00-\x1f]/.test(v))){console.error("APP_URL or the LiveKit config path holds a control character");process.exit(1)}console.log(u);console.log(s[0]??"")'
# Reads those two lines on stdin and prints them, then the deploy directory (the
# working directory) and that LiveKit config with every symlink resolved, so a
# PROD_DIR that is a symlink and a config spelled by the directory it points to
# (or the reverse) are still seen as one directory. The config may not exist
# yet, so its directory is resolved and its name appended; a directory that does
# not exist leaves the path as Compose spelled it. cd and pwd -P, because GNU
# realpath -m is not on every system. No single quotes: the server's shell gets
# it in them.
# shellcheck disable=SC2016 # expanded by the server's shell, not here
SERVER_PATHS_SH='{ IFS= read -r u && IFS= read -r s && printf "%s\n%s\n" "$u" "$s" && pwd -P && case "$s" in /*) { p="$(cd "${s%/*}/" 2>/dev/null && pwd -P)" && printf "%s\n" "${p%/}/${s##*/}"; } || printf "%s\n" "$s" ;; *) echo ;; esac; }'

# One argument for the server's shell, whatever it holds.
shell_quote() {
  local quote="'\\''"
  printf "'%s'" "${1//\'/$quote}"
}

started_at="$(date +%s)"
step_no=0
total_steps=7
step_started="$started_at"
step_title=""

step() {
  step_no=$((step_no + 1))
  step_title="$*"
  step_started="$(date +%s)"
  printf '\n==> [%d/%d] %s\n' "$step_no" "$total_steps" "$step_title"
}

step_done() {
  printf '    ok (%ds)\n' "$(( $(date +%s) - step_started ))"
}

# Print a command exactly as it is about to run, so the transcript shows
# what happened even when the command itself is quiet.
show() {
  printf '    $ %s\n' "$*"
}

on_error() {
  local rc=$?
  printf '\nDeploy FAILED at step %d/%d (%s) after %ds (exit %d).\n' \
    "$step_no" "$total_steps" "${step_title:-setup}" "$(( $(date +%s) - started_at ))" "$rc" >&2
  printf 'Nothing was rolled back; check the output above, or: make prod-logs\n' >&2
  printf 'REVISION still names the previously deployed commit: it is written only once /api/health reports this one.\n' >&2
}
trap on_error ERR

revision="$(git rev-parse HEAD)"
short_revision="$(git log -1 --format='%h')"
subject="$(git log -1 --format='%s')"
branch="$(git rev-parse --abbrev-ref HEAD)"
dirty_count="$(git status --porcelain | wc -l | tr -d ' ')"

printf 'Deploying Huddle Cafe\n'
printf '  commit   %s %s (%s)\n' "$short_revision" "$subject" "$branch"
printf '  sha      %s\n' "$revision"
printf '  target   %s:%s\n' "$PROD_HOST" "$PROD_DIR"
printf '  ssh      ssh -o BatchMode=yes -o IdentitiesOnly=yes -i %s %s\n' "$PROD_KEY" "$PROD_HOST"
printf '  started  %s\n' "$(date '+%Y-%m-%d %H:%M:%S %Z')"
if [[ "$VERBOSE" == "1" ]]; then
  printf '  verbose  on (VERBOSE=1: shell trace + itemised rsync)\n'
fi
if [[ "$dirty_count" != "0" ]]; then
  printf '  note     %s uncommitted/untracked path(s) are NOT deployed; only %s is shipped.\n' "$dirty_count" "$short_revision"
else
  printf '  note     working tree clean; shipping exactly %s.\n' "$short_revision"
fi

step "Checking $PROD_DIR/.env.production exists on the server"
show "${SSH[*]} $PROD_HOST \"test -f $PROD_DIR/.env.production && hostname && docker --version && cd $PROD_DIR && $COMPOSE version && df -h $PROD_DIR | tail -1\""
if ! "${SSH[@]}" "$PROD_HOST" "test -f $PROD_DIR/.env.production && hostname && docker --version && cd $PROD_DIR && $COMPOSE version && df -h $PROD_DIR | tail -1"; then
  echo "Deploy failed: $PROD_DIR/.env.production is missing on $PROD_HOST, or the server is unreachable. Before the first deploy, create it as docs/MANUAL-INSTALL.md#deploy-from-a-workstation says." >&2
  exit 1
fi
echo "    .env.production present; server reachable (details above)"
step_done

step "Packaging committed HEAD"
build_dir="$(mktemp -d)"
trap 'rm -rf "$build_dir"' EXIT
show "git archive HEAD | tar -x -C $build_dir"
git archive HEAD | tar -x -C "$build_dir"
file_count="$(find "$build_dir" -type f | wc -l | tr -d ' ')"
tree_size="$(du -sh "$build_dir" | cut -f1)"
echo "    $file_count files from $short_revision, $tree_size total"
echo "    top level: $(find "$build_dir" -mindepth 1 -maxdepth 1 -exec basename {} \; | sort | paste -sd ' ' -)"
step_done

step "Syncing tree to $PROD_HOST:$PROD_DIR"
# The LiveKit config Compose mounts may be the operator's own file in the
# deploy directory; --delete must not remove it, or Docker mounts an empty
# directory in its place. A config the repository tracks is shipped as usual.
# Compose itself says which file that is, and the same lookup gives the app URL
# the health poll asks, so trimming, quoting, comments and relative paths are
# never guessed at here. It reads this release's compose file from stdin, so a
# server with no tree yet (the first deploy) needs only .env.production, which
# step 1 found.
resolve_command="cd $PROD_DIR && docker compose --env-file .env.production -f - config --format json | docker run --rm -i --network none $NODE_IMAGE node -e '$SERVER_VALUES_JS' | $SERVER_PATHS_SH"
show "${SSH[*]} $PROD_HOST \"$resolve_command\" < docker-compose.production.yml (this release's)"
if ! server_values="$("${SSH[@]}" "$PROD_HOST" "$resolve_command" < "$build_dir/docker-compose.production.yml")"; then
  echo "Compose could not resolve $PROD_DIR/.env.production with this release's compose file, or Docker could not pull $NODE_IMAGE (above), so the deploy cannot tell which LiveKit config to keep or which URL to poll; nothing was synced and the previous version is still running." >&2
  exit 1
fi
# $(...) drops the trailing newlines, so with no config mounted the last line is
# missing.
app_url="" livekit_config="" prod_dir_real="" livekit_config_real=""
{
  IFS= read -r app_url || true
  IFS= read -r livekit_config || true
  IFS= read -r prod_dir_real || true
  IFS= read -r livekit_config_real || true
} <<< "$server_values"
echo "    app URL (as Compose resolves APP_URL): $app_url"
echo "    LiveKit config (as Compose resolves LIVEKIT_CONFIG): ${livekit_config:-none mounted}"
if [[ "$prod_dir_real" != "$PROD_DIR" || "$livekit_config_real" != "$livekit_config" ]]; then
  echo "    through symlinks on the server: deploy directory $prod_dir_real, LiveKit config ${livekit_config_real:-none mounted}"
fi
# Whether the config is in the deploy directory is decided on the server's real
# paths: the sync deletes by what is actually there, whatever either is called.
livekit_config_relative=""
case "$livekit_config_real" in
  "$prod_dir_real"/*) livekit_config_relative="${livekit_config_real#"$prod_dir_real"/}" ;;
esac
# maintenance/ is Caddy's live mount for an update's gate (gitignored): deleting it
# would leave Caddy on a removed directory, so the next update's gate never shows.
EXCLUDES=(--exclude '.env*' --exclude 'data/*.db*' --exclude REVISION --exclude '*.local.yaml' --exclude '/maintenance/')
if [[ -n "$livekit_config_relative" && ! -e "$build_dir/$livekit_config_relative" ]]; then
  # Anchored, so it keeps that one path and nothing else of the same name. rsync
  # reads *, ? and [ as wildcards, and once a pattern holds one of them it reads
  # a backslash as an escape, so then each of the four is escaped; a name with
  # no wildcard is matched as written, backslash and all.
  livekit_config_pattern="$livekit_config_relative"
  case "$livekit_config_pattern" in
    *[*?[]*) livekit_config_pattern="$(printf '%s' "$livekit_config_pattern" | sed 's/[\\*?[]/\\&/g')" ;;
  esac
  EXCLUDES+=(--exclude "/$livekit_config_pattern")
  echo "    excluded: .env* (server secrets stay), data/*.db* (live database stays), REVISION (written after start), *.local.yaml and $livekit_config_relative (operator's own files stay)"
else
  echo "    excluded: .env* (server secrets stay), data/*.db* (live database stays), REVISION (written after start), *.local.yaml (operator's own files stay)"
fi
RSYNC_FLAGS=(-az --delete --stats)
if [[ "$VERBOSE" == "1" ]]; then
  RSYNC_FLAGS+=(-v --itemize-changes)
fi
show "rsync ${RSYNC_FLAGS[*]} ${EXCLUDES[*]} -e \"${SSH[*]}\" $build_dir/ $PROD_HOST:$PROD_DIR/"
rsync "${RSYNC_FLAGS[@]}" "${EXCLUDES[@]}" \
  -e "${SSH[*]}" "$build_dir/" "$PROD_HOST:$PROD_DIR/"
step_done

step "Checking the production environment on $PROD_HOST"
# Compose resolves .env.production itself and the check reads its JSON, so
# there is no second parser to disagree with it. The config holds secrets: it
# goes straight into a container with no network and is never printed.
# The check looks for the LiveKit config at the host path Compose resolved, so
# the container sees the deploy directory, and a config directory outside it,
# read-only at the same paths. --mount fails on a missing directory instead of
# creating one. Docker refuses / as a target, so a config directly under / is
# mounted as itself; a missing one then stops docker run, and the deploy, here.
# Docker reads --mount as one CSV record, so the path goes in quoted fields,
# with any double quote doubled, and a comma in it does not start a new field.
# Unlike the sync, this goes by the paths as spelled: the check reads the config
# where Compose spelled it, and the container holds PROD_DIR only as spelled, so
# a config that is the deploy directory's under another name is mounted again.
check_mounts="-v $PROD_DIR:$PROD_DIR:ro"
case "$livekit_config" in
  "$PROD_DIR"/*) ;;
  /*/*) livekit_config_dir="${livekit_config%/*}" ;;
  /?*) livekit_config_dir="$livekit_config" ;;
esac
if [[ -n "${livekit_config_dir:-}" ]]; then
  mount_path="${livekit_config_dir//\"/\"\"}"
  check_mounts+=" --mount $(shell_quote "type=bind,\"source=$mount_path\",\"target=$mount_path\",readonly")"
fi
check_command="cd $PROD_DIR && COMMIT=$revision $COMPOSE config --format json | docker run --rm -i --network none $check_mounts $NODE_IMAGE node $PROD_DIR/scripts/check-production-env.mjs --raw-env $PROD_DIR/.env.production --refuse-caddy-global"
show "${SSH[*]} $PROD_HOST \"$check_command\""
if ! "${SSH[@]}" "$PROD_HOST" "$check_command"; then
  echo "The environment check refused $PROD_DIR/.env.production (above); nothing was built and the previous version is still running." >&2
  exit 1
fi
step_done

step "Building images on $PROD_HOST (streamed live)"
build_log="$build_dir/build.log"
build_command="cd $PROD_DIR && COMMIT=$revision $COMPOSE build --progress=plain"
show "${SSH[*]} $PROD_HOST \"$build_command\"  (output tee'd to $build_log)"
echo "    this is the slow step; the previous version keeps running until it succeeds"
# pipefail (set above) makes the pipeline fail when ssh/the build fails,
# even though tee is the last command in it.
if ! "${SSH[@]}" "$PROD_HOST" "$build_command" 2>&1 | tee "$build_log"; then
  echo "Build failed; the previous version is still running. Last 40 lines of the build:" >&2
  tail -40 "$build_log" >&2
  exit 1
fi
echo "    build output: $(wc -l < "$build_log" | tr -d ' ') lines"
step_done

step "Starting the stack and waiting for the app's healthcheck"
# --wait returns once the app's Compose healthcheck (/api/health) passes, and
# fails if it never does. REVISION is not touched here.
up_command="cd $PROD_DIR && mkdir -p maintenance && COMMIT=$revision $COMPOSE up -d --wait --remove-orphans && $COMPOSE ps --format '{{.Name}}\t{{.Status}}'"
show "${SSH[*]} $PROD_HOST \"$up_command\""
"${SSH[@]}" "$PROD_HOST" "$up_command"
step_done

step "Waiting for /api/health to report $short_revision, then recording REVISION"
# Compose resolved the URL in step 3; it may end in a slash.
app_url="${app_url%/}"
echo "    polling $app_url/api/health through Caddy until it names $revision (up to 60s, every 2s)"
responded=""
for attempt in $(seq 1 30); do
  printf '    attempt %d/30 ... ' "$attempt"
  if health="$(curl -fsS "$app_url/api/health" 2>/dev/null)" && [[ "$health" == *"\"commit\":\"$revision\""* ]]; then
    printf 'healthy (%ds into this step): %s\n' "$(( $(date +%s) - step_started ))" "$health"
    responded=1
    break
  fi
  printf 'not yet%s\n' "${health:+ (answered: $health)}"
  health=""
  if [[ "$attempt" != "30" ]]; then
    sleep 2
  fi
done
if [[ -z "$responded" ]]; then
  echo "Deploy finished, but $app_url/api/health did not report $revision after 30 attempts; REVISION was not written. Check: make prod-logs" >&2
  exit 1
fi
show "${SSH[*]} $PROD_HOST \"cd $PROD_DIR && echo $revision > REVISION && cat REVISION\""
"${SSH[@]}" "$PROD_HOST" "cd $PROD_DIR && echo $revision > REVISION && printf 'REVISION on server: ' && cat REVISION"
step_done

trap - ERR
printf '\nDeployed %s (%s) to %s in %ss.\n' "$short_revision" "$revision" "$app_url" "$(( $(date +%s) - started_at ))"
printf '  target   %s:%s\n' "$PROD_HOST" "$PROD_DIR"
printf '  check    make prod-status   /   make prod-logs\n'
