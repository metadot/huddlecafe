#!/usr/bin/env bash
# The real-Docker CI job (.github/workflows/real-docker.yml). On a disposable
# GitHub runner it builds this commit's images, publishes four releases to a
# local server and drives the real installer, update, backup and restore with
# real Docker and systemd. Never run it on a real server: it writes
# /etc/huddlecafe/test-harness (scripts/cli/test-harness.mjs).
#
#   scripts/ci/real-docker.sh <step>...
#
# Steps: free-port images releases host install nightly update broken-update backup-restore
# interrupt-shim interrupt-unit candidate-mail fresh-server restore-install (the main job, in
# that order), or free-port images releases host with INSTALL_TAG=v0.2.1, then install and
# update (the job that updates across two releases). Each checks what it did
# and exits non-zero on the first surprise; `report` prints what a failed run
# needs to be read.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
# Per run attempt (found in review: nothing from another job's run can authorize a wipe).
WORK=${HC_CI_WORK:-/tmp/hc-ci-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-0}}
RUN_TOKEN="${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-0}-$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo boot)"
REG=localhost:5000
ORIGIN=http://127.0.0.1:8099
# A documentation address (TEST-NET-3): sslip.io names resolve to it publicly,
# so install's DNS check passes, and nothing is ever sent to it (install's
# HTTPS checks connect to 127.0.0.1).
IP=203.0.113.10
APP=app.203-0-113-10.sslip.io
LIVEKIT=livekit.203-0-113-10.sslip.io
ADMIN=admin@203-0-113-10.sslip.io
REGISTRY_IMAGE=registry@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373
OLD_REDIS_IMAGE=docker.io/library/redis:7.4.11-alpine@sha256:d9436322172a5b482c187bf1f363d3c4fea086fcca6b9c8a94de8f0f39ed3193
MAILPIT_IMAGE=axllent/mailpit@sha256:e22dce5b36f93c77082e204a3942fb6b283b7896e057458400a4c88344c3df68
# v0.2.1 and v0.2.2: this commit's app, on an older Redis (the update replaces it). v0.2.3: plus a fixture migration.
# v0.2.4: v0.2.3 whose app migrates the database, then exits (a broken release).
# v0.2.5 and v0.2.6: v0.2.3 again, as later releases for the interruptions.
# v0.2.7: v0.2.3 that reports v0.2.3's commit, so its candidate runs, then fails
# validation (a rollback after the candidate ran). v0.2.8: v0.2.3 again.
TAGS=(v0.2.1 v0.2.2 v0.2.3 v0.2.4 v0.2.5 v0.2.6 v0.2.7 v0.2.8)
INSTALL_TAG=${INSTALL_TAG:-v0.2.2}

say() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
# The release.json commit for a tag: 40 hex characters, as a real one.
commit_for() { printf 'huddlecafe-ci-%s' "$1" | sha1sum | cut -c1-40; }
digest_of() { docker image inspect "$1" --format '{{index .RepoDigests 0}}'; }
health() { curl -sk --max-time 5 --resolve "$APP:443:127.0.0.1" "https://$APP/api/health"; }
health_commit() { health | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).commit??"")}catch{console.log("")}})'; }
set_latest() { ln -sfn "../download/$1" "$WORK/srv/releases/latest/download"; }
# Runs huddlecafe, expecting an exit code and no Docker error line in what the
# operator sees (found by this job: the unit's stop step used to print one).
expect_exit() {
	local want=$1 rc=0
	shift
	sudo huddlecafe "$@" 2>&1 | tee "$WORK/last.out" || rc=${PIPESTATUS[0]}
	[ "$rc" = "$want" ] || fail "huddlecafe $* exited $rc, expected $want"
	if grep -q 'Error response from daemon' "$WORK/last.out"; then fail "huddlecafe $* showed a Docker error"; fi
}
sqlite_has_table() {
	sudo docker exec huddlecafe-app-1 node -e "const db=new (require('better-sqlite3'))('/app/data/huddlecafe.db',{readonly:true});process.exit(db.prepare(\"select 1 from sqlite_master where type='table' and name=?\").get(process.argv[1])?0:1)" "$1"
}

# A signed-in session (the admin's, through a sign-in link) in $WORK/jar.
sign_in() {
	local token status
	token=$(sudo docker exec huddlecafe-app-1 node scripts/login-link.mjs --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(new URL(JSON.parse(s).url).searchParams.get("token")))')
	status=$(curl -sk --resolve "$APP:443:127.0.0.1" -c "$WORK/jar" -H 'Content-Type: application/json' \
		--data "{\"token\":\"$token\"}" -o /dev/null -w '%{http_code}' "https://$APP/api/auth/verify")
	[ "$status" = 200 ] || fail "signing in with a sign-in link answered $status"
}
# Whether the session in $WORK/jar is signed in (the participants poll answers 401 otherwise).
signed_in() { [ "$(curl -sk --resolve "$APP:443:127.0.0.1" -b "$WORK/jar" -o /dev/null -w '%{http_code}' "https://$APP/api/livekit/participants?rooms=none")" = 200 ]; }
# A 1x1 PNG, the smallest image the chat upload takes.
pixel() { printf 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' | base64 -d > "$WORK/pixel.png"; }
# Uploads a chat image every 2 s; each one acknowledged (201) goes to $WORK/acked, every status to $WORK/writes.
writer_start() {
	: > "$WORK/acked"; : > "$WORK/writes"
	( while :; do
		local out status
		# Found in review: a user holds at most 20 unsent images and later steps upload too, so after 8 the
		# writer only asks (a read the maintenance gate also answers with 503).
		if [ "$(wc -l < "$WORK/acked")" -ge 8 ]; then
			curl -sk --max-time 10 --resolve "$APP:443:127.0.0.1" -b "$WORK/jar" -o /dev/null -w '%{http_code}\n' "https://$APP/api/chat/images/none" >> "$WORK/writes" 2>/dev/null || true
			sleep 2
			continue
		fi
		out=$(curl -sk --max-time 10 --resolve "$APP:443:127.0.0.1" -b "$WORK/jar" -F "file=@$WORK/pixel.png;type=image/png" \
			-w '\n%{http_code}' "https://$APP/api/chat/images" 2>/dev/null) || true
		status=${out##*$'\n'}
		echo "$status" >> "$WORK/writes"
		[ "$status" != 201 ] || printf '%s\n' "${out%$'\n'*}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).id))' >> "$WORK/acked"
		sleep 2
	done ) &
	WRITER_PID=$!
}
# One chat image upload: prints its id, or fails.
upload() {
	local out
	out=$(curl -sk --max-time 10 --resolve "$APP:443:127.0.0.1" -b "$WORK/jar" -F "file=@$WORK/pixel.png;type=image/png" -w '\n%{http_code}' "https://$APP/api/chat/images") || return 1
	[ "${out##*$'\n'}" = 201 ] || return 1
	printf '%s\n' "${out%$'\n'*}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).id))'
}
image_status() { curl -sk --resolve "$APP:443:127.0.0.1" -b "$WORK/jar" -o /dev/null -w '%{http_code}' "https://$APP/api/chat/images/$1"; }
writer_stop() { kill "$WRITER_PID" 2>/dev/null || true; wait "$WRITER_PID" 2>/dev/null || true; }
# Mail in Mailpit whose subject is exactly $1.
mail_count() { curl -s "http://127.0.0.1:8025/api/v1/search?query=$(node -e 'console.log(encodeURIComponent(`subject:"${process.argv[1]}"`))' "$1")" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).messages_count))'; }
# Puts one sign-in mail straight into the outbox of the database the app runs on. With a second argument
# (seconds), it is recorded as tried once and due again that many seconds from now (the first retry waits 120 s).
queue_mail() {
	sudo docker run --rm -v huddlecafe_app_data:/app/data --entrypoint node "$REG/huddlecafe:base" -e '
		const db = new (require("better-sqlite3"))("/app/data/huddlecafe.db");
		const now = Math.floor(Date.now() / 1000), due = process.argv[2];
		db.prepare("insert into mail_outbox (id, kind, delivery_policy, to_address, subject, text_body, attempts, last_attempt_at, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)")
			.run("ci-" + Date.now(), "signin", "standard", "ci-mail@203-0-113-10.sslip.io", process.argv[1], "CI", due ? 1 : 0, due ? now - 120 + Number(due) : null, now);' "$1" "${2:-}"
}
app_is_candidate() { sudo docker inspect huddlecafe-app-1 --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | grep -qx 'HUDDLECAFE_CANDIDATE=1'; }
wait_for_candidate() {
	local _
	for _ in $(seq 1 240); do
		if app_is_candidate && curl -sf --max-time 2 http://127.0.0.1:3000/api/health >/dev/null 2>&1; then return 0; fi
		sleep 0.5
	done
	fail "no candidate answered"
}

# Some GitHub-hosted runners start with GitHub's own egress proxy, outbound-proxy, on 127.0.0.2:443
# (actions/runner-images#15496). The installer rightly refuses a taken port 443, so the proxy is stopped here.
# The runner's DNS sends api.github.com to that proxy, so DNS goes back to systemd-resolved first. Any other
# program on the port is left for the installer to report.
step_free_port() {
	say "port 443: free of the runner's own proxy"
	local listener _
	listener=$(sudo ss -Hltnp 'sport = :443') || fail "could not list what listens on port 443"
	case "$listener" in
		*'"outbound-proxy"'*) printf '%s\n' "$listener" ;;
		*) echo "outbound-proxy is not on port 443; nothing to stop"; return 0 ;;
	esac
	sudo ln -sfn /run/systemd/resolve/stub-resolv.conf /etc/resolv.conf
	sudo pkill -x dns-resolver || true
	sudo pkill -x outbound-proxy || true
	# It must stay stopped: something that starts it again would take the port back before the install.
	for _ in 1 2 3 4 5; do
		sleep 1
		listener=$(sudo ss -Hltnp 'sport = :443') || fail "could not list what listens on port 443"
	done
	[ -z "$listener" ] || fail "port 443 is still taken after stopping outbound-proxy: $listener"
	getent hosts api.github.com || fail "DNS does not answer after stopping outbound-proxy"
	echo "stopped outbound-proxy; port 443 is free"
}

step_images() {
	say "registry and images"
	docker run -d --name ci-registry --restart always -p 127.0.0.1:5000:5000 "$REGISTRY_IMAGE" >/dev/null
	docker build -q -t "$REG/huddlecafe:base" "$ROOT" >/dev/null
	docker build -q -f "$ROOT/Dockerfile.cli" -t "$REG/huddlecafe-cli:ci" "$ROOT" >/dev/null
	docker push -q "$REG/huddlecafe-cli:ci" >/dev/null

	# The fixture migration: one more entry in drizzle's journal and its SQL.
	local ctx="$WORK/derive"
	rm -rf "$ctx" && mkdir -p "$ctx"
	cp -R "$ROOT/drizzle" "$ctx/drizzle"
	local fixture
	fixture=$(node -e '
		const fs = require("fs"), file = process.argv[1] + "/drizzle/meta/_journal.json";
		const journal = JSON.parse(fs.readFileSync(file, "utf8"));
		const idx = journal.entries.at(-1).idx + 1, tag = String(idx).padStart(4, "0") + "_ci_fixture";
		journal.entries.push({ idx, version: journal.entries.at(-1).version, when: Date.now(), tag, breakpoints: true });
		fs.writeFileSync(file, JSON.stringify(journal, null, 2));
		console.log(tag);' "$ctx")
	printf 'CREATE TABLE `ci_fixture` (`id` integer PRIMARY KEY NOT NULL);\n' > "$ctx/drizzle/$fixture.sql"

	local tag from
	for tag in "${TAGS[@]}"; do
		from="$REG/huddlecafe:base"
		{
			case "$tag" in
				v0.2.4|v0.2.5|v0.2.6|v0.2.7|v0.2.8) printf 'FROM %s\n' "$REG/huddlecafe:v0.2.3" ;;
				*) printf 'FROM %s\n' "$from" ;;
			esac
			[ "$tag" = v0.2.3 ] && printf 'COPY drizzle ./drizzle\n'
			if [ "$tag" = v0.2.7 ]; then printf 'ENV APP_COMMIT=%s\n' "$(commit_for v0.2.3)"; else printf 'ENV APP_COMMIT=%s\n' "$(commit_for "$tag")"; fi
			[ "$tag" = v0.2.4 ] && printf 'CMD ["sh", "-c", "node scripts/migrate-production.mjs && echo broken on purpose && exit 1"]\n'
			true
		} > "$ctx/Dockerfile.$tag"
		docker build -q -f "$ctx/Dockerfile.$tag" -t "$REG/huddlecafe:$tag" "$ctx" >/dev/null
		docker push -q "$REG/huddlecafe:$tag" >/dev/null
	done
	{
		printf 'CLI_IMAGE=%s\n' "$(digest_of "$REG/huddlecafe-cli:ci")"
		for tag in "${TAGS[@]}"; do printf 'APP_%s=%s\n' "${tag//./_}" "$(digest_of "$REG/huddlecafe:$tag")"; done
	} > "$WORK/images.env"
	cat "$WORK/images.env"
}

step_releases() {
	say "releases on $ORIGIN"
	# shellcheck disable=SC1091
	. "$WORK/images.env"
	local tag var
	mkdir -p "$WORK/srv/releases/download" "$WORK/srv/releases/latest"
	for tag in "${TAGS[@]}"; do
		var="APP_${tag//./_}"
		(cd "$ROOT" && node scripts/release/render-release.mjs --tag "$tag" --commit "$(commit_for "$tag")" \
			--app-image "${!var}" --cli-image "$CLI_IMAGE" --out "$WORK/srv/releases/download/$tag" >/dev/null)
	done
	# An older Redis in the two releases the updates start from, with the checksums redone.
	local dir redis file
	for tag in v0.2.1 v0.2.2; do
		dir="$WORK/srv/releases/download/$tag"
		redis=$(jq -r .images.redis "$dir/release.json")
		[ "$redis" != "$OLD_REDIS_IMAGE" ] || fail "OLD_REDIS_IMAGE is the Redis this commit pins; name an older one"
		for file in release.json docker-compose.production.yml; do
			grep -qF "$redis" "$dir/$file" || fail "$tag's $file does not name $redis"
			sed -i "s|$redis|$OLD_REDIS_IMAGE|" "$dir/$file"
		done
		(cd "$dir" && awk '{ print $2 }' SHA256SUMS | xargs sha256sum > "$WORK/sums" && cp "$WORK/sums" SHA256SUMS)
	done
	set_latest v0.2.2
	nohup python3 -m http.server 8099 --bind 127.0.0.1 --directory "$WORK/srv" > "$WORK/http.log" 2>&1 &
	local _
	for _ in $(seq 1 20); do curl -fsS "$ORIGIN/releases/latest/download/release.json" >/dev/null 2>&1 && return 0; sleep 0.5; done
	fail "the release server did not start"
}

step_host() {
	say "host: disk, mail, harness"
	sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /opt/hostedtoolcache/CodeQL
	df -h / | tail -n 1
	# On the host's network: the app's Compose network cannot reach a port published from
	# another bridge (Docker isolates bridges), and the app must deliver to it.
	docker run -d --name ci-mailpit --restart always --network host "$MAILPIT_IMAGE" >/dev/null
	# A real install leaves Caddy's global block empty; the job itself always sets it, so check the empty
	# form adapts with the pinned Caddy (found in review).
	local caddy_image
	caddy_image=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).images.caddy)' "$ROOT/release.base.json")
	docker run --rm -e APP_DOMAIN="$APP" -e LIVEKIT_DOMAIN="$LIVEKIT" -e HUDDLECAFE_CADDY_GLOBAL= -v "$ROOT/Caddyfile:/etc/caddy/Caddyfile:ro" \
		"$caddy_image" caddy adapt --config /etc/caddy/Caddyfile >/dev/null || fail "the release Caddyfile does not load with an empty global block"
	sudo mkdir -p /etc/huddlecafe
	printf 'RELEASE_ORIGIN=%s\nTLS=hostname-only\nCADDY=local_certs\n' "$ORIGIN" | sudo tee /etc/huddlecafe/test-harness >/dev/null
	sudo chmod 600 /etc/huddlecafe/test-harness
}

step_install() {
	say "install $INSTALL_TAG with the release's bootstrap"
	set_latest "$INSTALL_TAG"
	curl -fsS "$ORIGIN/releases/download/$INSTALL_TAG/install.sh" | sudo bash -s -- --yes \
		--app-domain "$APP" --livekit-domain "$LIVEKIT" --public-ip "$IP" --admin-email "$ADMIN" \
		--smtp-preset other --smtp-host 172.17.0.1 --smtp-port 1025 --smtp-secure none --smtp-user "" \
		--smtp-from "noreply@203-0-113-10.sslip.io" --dns-wait 0
	[ "$(health_commit)" = "$(commit_for "$INSTALL_TAG")" ] || fail "after install, /api/health does not report $INSTALL_TAG's commit"
	printf '%s %s\n' "$RUN_TOKEN" "$(sudo cat /etc/huddlecafe/install.conf | sha256sum | cut -c1-16)" > "$WORK/installed-by-this-run"
	sudo huddlecafe status
	sudo huddlecafe status --json | grep -q '"test_harness":"/etc/huddlecafe/test-harness"' || fail "status does not name the test harness"
}

# The nightly backup on a real systemd host: install's timer, one run, and a run that meets a held lock.
step_nightly() {
	say "the nightly backup's timer, one run, and a run that meets the lock"
	systemctl is-enabled huddlecafe-backup.timer >/dev/null || fail "install did not enable the nightly backup timer"
	systemctl is-active huddlecafe-backup.timer >/dev/null || fail "the nightly backup timer is not active"
	grep -qx 'OnCalendar=\*-\*-\* 03:30:00' /etc/systemd/system/huddlecafe-backup.timer || fail "the timer is not at BACKUP_AT"
	sudo systemctl start --wait huddlecafe-backup.service || fail "the nightly backup service failed"
	sudo grep -q '"exit":0' /etc/huddlecafe/backup-last.json || fail "the nightly run was not recorded as a success"
	sudo huddlecafe status | grep -q 'Nightly backup: every day at 03:30; the run at' || fail "status does not show the nightly run"
	# Another operation holds the lock: the run waits (5 s here, through the test harness), stops and is recorded.
	sudo systemctl set-environment HC_LOCK_WAIT_SECONDS=5
	# Found in review: held until released here, not for a fixed time a slow runner could outlast.
	# -o: only flock holds the lock, so killing it releases it (its sleep would otherwise keep it; found in review).
	sudo flock -o /etc/huddlecafe/.lock sleep 600 &
	local holder=$!
	# Found in review: waited for until it is held, not for a fixed time.
	local taken=no
	for _ in $(seq 1 50); do if ! sudo flock -n /etc/huddlecafe/.lock true; then taken=yes; break; fi; sleep 0.2; done
	[ "$taken" = yes ] || fail "the test could not take the lock"
	local held=no
	sudo systemctl start --wait huddlecafe-backup.service || held=yes
	sudo kill "$holder" 2>/dev/null || true
	wait "$holder" 2>/dev/null || true
	sudo systemctl unset-environment HC_LOCK_WAIT_SECONDS
	[ "$held" = yes ] || fail "the nightly run did not stop at the held lock"
	sudo flock -w 30 /etc/huddlecafe/.lock true || fail "the test's lock was not released"
	sudo grep -q '"code":"HC_LOCK_TIMEOUT"' /etc/huddlecafe/backup-last.json || fail "the lock timeout was not recorded"
	sudo huddlecafe status | grep -q 'Nightly backup: the run at .* failed (HC_LOCK_TIMEOUT' || fail "status does not show the failed nightly run"
	# A new time is applied with --schedule; the default is put back for the steps after this one.
	sudo sed -i 's/^BACKUP_AT=.*/BACKUP_AT=22:05/' /etc/huddlecafe/install.conf
	sudo huddlecafe backup --schedule
	grep -qx 'OnCalendar=\*-\*-\* 22:05:00' /etc/systemd/system/huddlecafe-backup.timer || fail "--schedule did not apply BACKUP_AT"
	sudo sed -i 's/^BACKUP_AT=.*/BACKUP_AT=03:30/' /etc/huddlecafe/install.conf
	sudo huddlecafe backup --schedule
}

# Server actions during an update: a background loop records each answer's status and type.
gate_watch_start() {
	: > "$WORK/gate.log"
	( while :; do curl -sk --max-time 3 --resolve "$APP:443:127.0.0.1" -X POST -H 'Next-Action: ci' -o /dev/null \
		-w '%{http_code} %{content_type}\n' "https://$APP/" >> "$WORK/gate.log" 2>/dev/null || true; sleep 0.3; done ) &
	GATE_PID=$!
}
gate_watch_stop() { kill "$GATE_PID" 2>/dev/null || true; wait "$GATE_PID" 2>/dev/null || true; }

# When a service's container last started, in nanoseconds.
started_ns() { date -d "$(sudo docker inspect "huddlecafe-$1-1" --format '{{.State.StartedAt}}')" +%s%N; }

step_update() {
	say "update $INSTALL_TAG -> v0.2.3 (a migration), with server actions answered 503 meanwhile"
	local redis_before
	redis_before=$(sudo docker inspect huddlecafe-redis-1 --format '{{.Config.Image}}')
	# The release that changes Redis must keep LiveKit's own files, or LiveKit is recreated anyway and proves nothing.
	cmp "$WORK/srv/releases/download/$INSTALL_TAG/livekit.production.yaml" "$WORK/srv/releases/download/v0.2.3/livekit.production.yaml" || fail "v0.2.3 changes livekit.production.yaml"
	# A release never signs anyone out: a session from before the update still works after it.
	sign_in
	signed_in || fail "the session from the sign-in link does not work before the update"
	set_latest v0.2.3
	gate_watch_start
	expect_exit 0 update --yes
	gate_watch_stop
	[ "$(health_commit)" = "$(commit_for v0.2.3)" ] || fail "after the update, /api/health does not report v0.2.3's commit"
	sqlite_has_table ci_fixture || fail "the update did not apply v0.2.3's migration"
	signed_in || fail "the update signed people out: the session from before it no longer works"
	# Found on a live server: Redis holds the list of who is in each room, so a new Redis must come with a restarted LiveKit.
	local redis
	redis=$(sudo docker inspect huddlecafe-redis-1 --format '{{.Config.Image}}')
	[ "$redis" = "$(jq -r .images.redis "$WORK/srv/releases/download/v0.2.3/release.json")" ] || fail "the update did not replace Redis (it runs $redis)"
	[ "$redis_before" = "$OLD_REDIS_IMAGE" ] || fail "before the update, Redis ran $redis_before, not $OLD_REDIS_IMAGE"
	started_ns livekit && started_ns redis
	[ "$(started_ns livekit)" -gt "$(started_ns redis)" ] || fail "LiveKit was not restarted after the update replaced Redis, so rooms look empty"
	grep -q '^503 application/problem+json' "$WORK/gate.log" || { sort "$WORK/gate.log" | uniq -c; fail "no server action got the 503 problem body during the update"; }
}

step_broken_update() {
	say "update v0.2.3 -> v0.2.4 (broken): rolled back, exit 10"
	set_latest v0.2.4
	# A continuous writer: every upload the app acknowledged must still be there after the rollback.
	pixel
	sign_in
	writer_start
	sleep 6
	expect_exit 10 update --yes
	writer_stop
	[ "$(health_commit)" = "$(commit_for v0.2.3)" ] || fail "after the rollback, /api/health does not report v0.2.3's commit"
	sort "$WORK/writes" | uniq -c
	[ -s "$WORK/acked" ] || fail "the writer got no upload acknowledged"
	grep -qx 503 "$WORK/writes" || fail "the writer never met the maintenance gate"
	local id lost=0
	while read -r id; do
		[ "$(curl -sk --resolve "$APP:443:127.0.0.1" -b "$WORK/jar" -o /dev/null -w '%{http_code}' "https://$APP/api/chat/images/$id")" = 200 ] || { echo "lost: $id"; lost=$((lost + 1)); }
	done < "$WORK/acked"
	[ "$lost" = 0 ] || fail "$lost acknowledged upload(s) were lost by the rollback"
	# Every service runs the image v0.2.3's release names, by digest.
	local release="$WORK/srv/releases/download/v0.2.3/release.json" service want got
	for service in app livekit caddy redis; do
		want=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).images[process.argv[2]])' "$release" "$service")
		got=$(sudo docker inspect "huddlecafe-$service-1" --format '{{.Config.Image}}')
		[ "$got" = "$want" ] || fail "after the rollback, $service runs $got, not v0.2.3's $want"
	done
	sudo docker run --rm -v huddlecafe_app_data:/data --entrypoint sh "$REG/huddlecafe:base" -c 'ls /data/failed-*.db' >/dev/null || fail "the failed database was not kept"
	set_latest v0.2.3
}

step_backup_restore() {
	say "backup, restore, restore --undo"
	local before after archive kept dropped
	# Found in review: one upload before the backup and one after, to see which data each step brings back.
	pixel
	sign_in
	kept=$(upload) || fail "the upload before the backup was refused"
	before=$(sudo ls /opt/huddlecafe/backups 2>/dev/null | wc -l)
	expect_exit 0 backup --yes
	after=$(sudo ls /opt/huddlecafe/backups | wc -l)
	[ "$after" -gt "$before" ] || fail "backup wrote no archive"
	# The directory is root's only: the glob runs as root.
	archive=$(sudo sh -c 'ls -t /opt/huddlecafe/backups/*.tar.gz' | head -n 1)
	dropped=$(upload) || fail "the upload after the backup was refused"
	expect_exit 0 restore "$archive" --yes
	[ "$(health_commit)" = "$(commit_for v0.2.3)" ] || fail "after the restore, /api/health does not report v0.2.3's commit"
	sign_in
	[ "$(image_status "$kept")" = 200 ] || fail "the restore lost the upload made before the backup"
	[ "$(image_status "$dropped")" = 404 ] || fail "the restore kept an upload made after the backup"
	local undo
	undo=$(grep -o 'restore --undo pre-restore-[0-9TZ]*' "$WORK/last.out" | head -n 1 | cut -d' ' -f3)
	[ -n "$undo" ] || fail "the restore did not print how to undo it"
	expect_exit 0 restore --undo "$undo" --yes
	[ "$(health_commit)" = "$(commit_for v0.2.3)" ] || fail "after restore --undo, /api/health does not report v0.2.3's commit"
	sign_in
	[ "$(image_status "$dropped")" = 200 ] || fail "restore --undo did not bring back the upload made after the backup"
	printf '%s\n' "$kept" > "$WORK/kept-upload"
	# Root's only, as backup wrote it (found in review: it holds the database and the secrets).
	sudo install -m 600 "$archive" "$WORK/backup.tar.gz"
}

# The update's unit, once it is running.
update_unit() { systemctl list-units --type=service --state=active --plain --no-legend 'huddlecafe-op-update-*' | awk '{ sub(/\.service$/, "", $1); print $1 }' | head -n 1; }
wait_for_update_unit() {
	local _ unit
	for _ in $(seq 1 120); do unit=$(update_unit); [ -n "$unit" ] && sudo test -s /etc/huddlecafe/journal && { echo "$unit"; return 0; }; sleep 0.5; done
	fail "no update unit started"
}
journal_clear() { ! sudo test -e /etc/huddlecafe/journal; }

step_interrupt_shim() {
	say "the shim is killed during an update: the update finishes in its unit, and a second update waits for it"
	set_latest v0.2.5
	# shellcheck disable=SC2024 # the output file is the runner user's, on purpose
	sudo huddlecafe update --yes > "$WORK/first.out" 2>&1 &
	local first=$! unit rc=0
	unit=$(wait_for_update_unit)
	sudo kill -TERM "$first" 2>/dev/null || true
	wait "$first" || true
	grep -q "The operation continues as systemd unit $unit" "$WORK/first.out" || { cat "$WORK/first.out"; fail "the killed shim did not say the update continues"; }
	# shellcheck disable=SC2024 # the output file is the runner user's, on purpose
	sudo huddlecafe update --yes > "$WORK/second.out" 2>&1 || rc=$?
	cat "$WORK/second.out"
	[ "$rc" = 0 ] || fail "the second update exited $rc"
	grep -q 'The update that was running has finished; nothing was left to do' "$WORK/second.out" || fail "the second update did not wait for the first"
	[ "$(health_commit)" = "$(commit_for v0.2.5)" ] || fail "the update the killed shim started did not finish"
	journal_clear || fail "the journal is not clear"
}

# Kills unit $1 as soon as the journal says its operation is at step $2. The candidate step can last a quarter of a
# second, so one root process watches, with nothing started per look but a 10 ms sleep. (Found by this job: a sudo
# and a node per look missed the step, and reading the journal the finished update had removed ended the job
# without a word.)
kill_unit_at_step() {
	# shellcheck disable=SC2016 # the inner shell expands these
	sudo bash -c '
		unit=$1 want=$2 journal=$3 last=none
		pattern="\"step\": *\"([a-z-]+)\""
		end=$((SECONDS + 60))
		while [ "$SECONDS" -lt "$end" ]; do
			text=""
			{ IFS= read -r -d "" text < "$journal"; } 2>/dev/null
			if [ -z "$text" ]; then echo "the operation finished before it was seen at step $want (last step seen: $last)" >&2; exit 1; fi
			if [[ $text =~ $pattern ]]; then last=${BASH_REMATCH[1]}; fi
			if [ "$last" = "$want" ]; then systemctl kill --signal=KILL "$unit"; exit; fi
			sleep 0.01
		done
		echo "the operation never reached step $want (last step seen: $last)" >&2
		exit 1' kill-unit-at-step "$1" "$2" "${3:-/etc/huddlecafe/journal}"
}

step_interrupt_unit() {
	say "the update's own unit is killed: the next update reconciles it"
	set_latest v0.2.6
	# shellcheck disable=SC2024 # the output file is the runner user's, on purpose
	sudo huddlecafe update --yes > "$WORK/killed.out" 2>&1 &
	local first=$! unit
	unit=$(wait_for_update_unit)
	# Killed while Docker creates the candidate, before the commit: Compose is part-way through a recreate, and the
	# next start must clear what that leaves (found by this job: the rollback used to leave the app "Created").
	kill_unit_at_step "$unit" candidate || { cat "$WORK/killed.out"; fail "the update was not killed at its candidate step"; }
	wait "$first" || true
	# The unit's stop step removes the operation's container (its output is discarded, its work is not).
	for _ in $(seq 1 20); do [ -z "$(sudo docker ps -aq --filter "name=^$unit\$")" ] && break; sleep 0.5; done
	[ -z "$(sudo docker ps -aq --filter "name=^$unit\$")" ] || fail "the killed unit's container $unit was not removed"
	sudo test -s /etc/huddlecafe/journal || fail "killing the update's unit left no journal to reconcile"
	# What a recreate killed half-way leaves: the never-started replacement under the temporary name
	# <old id[:12]>_huddlecafe-app-1. The kill rarely lands in that window, so it is made on purpose when the
	# kill did not leave one (found in review: and kept when it did).
	local leftover current
	leftover=$(sudo docker ps -a --filter label=com.docker.compose.project=huddlecafe --format '{{.Names}}' | grep -E '^[0-9a-f]{12}_huddlecafe-app-1$' | head -n 1 || true)
	if [ -z "$leftover" ]; then
		current=$(sudo docker inspect huddlecafe-app-1 --format '{{.Id}}' 2>/dev/null | cut -c1-12 || true)
		[ -n "$current" ] || fail "neither huddlecafe-app-1 nor a leftover of its recreate is there after the kill"
		leftover="${current}_huddlecafe-app-1"
		sudo docker create --name "$leftover" --label com.docker.compose.project=huddlecafe --label com.docker.compose.service=app \
			--label com.docker.compose.container-number=1 "$(sudo docker inspect huddlecafe-app-1 --format '{{.Config.Image}}')" >/dev/null
	fi
	echo "leftover of the interrupted recreate: $leftover"
	# Before its commit, the next update puts v0.2.5 back and exits 10 (HC_UPDATE_ROLLED_BACK);
	# after it, the next update finishes it and exits 0.
	local rc=0 now
	sudo huddlecafe update --yes 2>&1 | tee "$WORK/last.out" || rc=${PIPESTATUS[0]}
	journal_clear || fail "the journal is not clear after the reconciling update"
	now=$(health_commit)
	# Killed before its commit (found in review: a kill after it would not test the rollback).
	[ "$rc:$now" = "10:$(commit_for v0.2.5)" ] || fail "the reconciling update exited $rc with /api/health reporting $now; expected the rollback to v0.2.5 (exit 10)"
	grep -q 'HC_UPDATE_ROLLED_BACK' "$WORK/last.out" || fail "the rollback did not say so"
	[ -z "$(sudo docker ps -aq --filter "name=^${leftover}\$")" ] || fail "the leftover of the interrupted recreate is still there"
	expect_exit 0 update --yes
	[ "$(health_commit)" = "$(commit_for v0.2.6)" ] || fail "the update after the reconcile did not reach v0.2.6"
}

step_candidate_mail() {
	say "a candidate sends no mail: rolled back, the mail it held is never sent; promoted, it is sent once"
	set_latest v0.2.7
	# Found in review: mail queued before the update, due while it runs, arrives once after the rollback
	# (the candidate that held it does not send it, and the restored database still has it queued).
	queue_mail "CI queued before a rolled-back update" 60
	sudo huddlecafe update --yes > /dev/null 2>&1 &
	local first=$! rc=0
	wait_for_candidate
	# Found in review: still unsent when the candidate takes over, so the rollback's own delivery is what is tested.
	[ "$(mail_count "CI queued before a rolled-back update")" = 0 ] || fail "the queued mail went out before the update stopped the app; the test proves nothing"
	queue_mail "CI held by a rolled-back candidate"
	wait "$first" || rc=$?
	[ "$rc" = 10 ] || fail "the update to v0.2.7 exited $rc, expected 10 (its candidate reports the wrong commit)"
	[ "$(health_commit)" = "$(commit_for v0.2.6)" ] || fail "after the rollback, /api/health does not report v0.2.6's commit"
	local _ n=0
	for _ in $(seq 1 45); do n=$(mail_count "CI queued before a rolled-back update"); [ "$n" = 0 ] || break; sleep 2; done
	sleep 10
	n=$(mail_count "CI queued before a rolled-back update")
	[ "$n" = 1 ] || fail "mail queued before the rolled-back update arrived $n time(s), expected once"
	[ "$(mail_count "CI held by a rolled-back candidate")" = 0 ] || fail "a rolled-back candidate sent mail"

	set_latest v0.2.8
	sudo huddlecafe update --yes > /dev/null 2>&1 &
	first=$!; rc=0
	wait_for_candidate
	queue_mail "CI sent after promotion"
	wait "$first" || rc=$?
	[ "$rc" = 0 ] || fail "the update to v0.2.8 exited $rc"
	n=0
	for _ in $(seq 1 30); do n=$(mail_count "CI sent after promotion"); [ "$n" = 0 ] || break; sleep 2; done
	[ "$n" = 1 ] || fail "the promoted version sent the queued mail $n time(s), expected once"
}

step_fresh_server() {
	say "wipe the install, its volumes and its settings (keeping the test harness): a new server"
	# Found in review: only an install this run made, and only once its backup is safe.
	[ "$(cut -d' ' -f1 "$WORK/installed-by-this-run" 2>/dev/null)" = "$RUN_TOKEN" ] || fail "this run did not install Huddle Cafe here; nothing is wiped"
	sudo test -s /etc/huddlecafe/install.conf && sudo grep -Eq "^INSTALL_DIR=['\"]?/opt/huddlecafe['\"]?\$" /etc/huddlecafe/install.conf || fail "the install here is not the one this run made; nothing is wiped"
	sudo test -s "$WORK/backup.tar.gz" || fail "no backup archive from this run; nothing is wiped"
	# The installed files, not the checkout's (found in review): their volumes are the ones to remove.
	# Found in review: the teardown must succeed, and leave nothing, before the files needed to retry it go.
	sudo docker compose -p huddlecafe --project-directory /opt/huddlecafe --env-file /opt/huddlecafe/.env.production \
		-f /opt/huddlecafe/docker-compose.production.yml down -v --remove-orphans || fail "the teardown failed; nothing was deleted"
	# Found in review: a listing that fails says nothing is left, so its exit status counts too.
	local left
	left=$(sudo docker ps -aq --filter label=com.docker.compose.project=huddlecafe) || fail "docker ps failed; nothing was deleted"
	[ -z "$left" ] || fail "containers are left; nothing was deleted"
	left=$(sudo docker volume ls -q --filter name=huddlecafe_) || fail "docker volume ls failed; nothing was deleted"
	[ -z "$left" ] || fail "volumes are left; nothing was deleted"
	sudo find /etc/huddlecafe -mindepth 1 -maxdepth 1 ! -name test-harness -exec rm -rf {} +
	# A new server has no nightly backup yet: restore --install must set it up again.
	sudo systemctl disable --now huddlecafe-backup.timer 2>/dev/null || true
	sudo rm -f /etc/systemd/system/huddlecafe-backup.timer /etc/systemd/system/huddlecafe-backup.service
	sudo systemctl daemon-reload
	sudo rm -rf /opt/huddlecafe /usr/local/bin/huddlecafe
	[ -z "$(sudo docker volume ls -q --filter name=huddlecafe_)" ] || fail "volumes are left"
}

step_restore_install() {
	say "restore --install from the backup archive, with the release's bootstrap"
	sudo test -s "$WORK/backup.tar.gz" || fail "no archive from backup-restore"
	set_latest v0.2.3
	curl -fsS "$ORIGIN/releases/download/v0.2.3/install.sh" | sudo bash -s -- restore "$WORK/backup.tar.gz" --yes --public-ip "$IP" --dns-wait 0
	[ "$(health_commit)" = "$(commit_for v0.2.3)" ] || fail "after restore --install, /api/health does not report v0.2.3's commit"
	sqlite_has_table ci_fixture || fail "the restored database is not v0.2.3's"
	journal_clear || fail "the journal is not clear"
	pixel
	sign_in
	[ "$(image_status "$(cat "$WORK/kept-upload")")" = 200 ] || fail "restore --install lost the upload made before the backup"
	systemctl is-active huddlecafe-backup.timer >/dev/null || fail "restore --install did not set up the nightly backup"
	[ "$(find /etc/systemd/system -maxdepth 1 -name 'huddlecafe-backup.*' | wc -l)" = 2 ] || fail "restore --install left other than one timer and one service"
}

step_report() {
	say "report"
	sudo huddlecafe status || true
	sudo docker ps -a --format '{{.Names}} {{.Status}}' || true
	sudo journalctl -u 'huddlecafe-op-*' --no-pager -n 200 || true
	sudo sh -c 'tail -n 80 /opt/huddlecafe/logs/*.log' 2>/dev/null || true
	sudo docker logs --tail 60 huddlecafe-app-1 2>&1 || true
	sudo docker logs --tail 40 huddlecafe-caddy-1 2>&1 || true
	tail -n 20 "$WORK/http.log" 2>/dev/null || true
}

mkdir -p "$WORK"
[ "$#" -gt 0 ] || { sed -n '2,15p' "$0"; exit 2; }
# Every step name is checked before any runs: a typo must not leave a half-run job.
for step in "$@"; do
	case "$step" in
		free-port|images|releases|host|install|nightly|update|broken-update|backup-restore|interrupt-shim|interrupt-unit|candidate-mail|fresh-server|restore-install|report) ;;
		*) fail "unknown step $step" ;;
	esac
done
# Found in review: some steps wipe /opt/huddlecafe and /etc/huddlecafe; nothing runs outside a CI runner.
[ "${GITHUB_ACTIONS:-}" = true ] || fail "this script runs only on a GitHub Actions runner (it wipes and reinstalls Huddle Cafe)"
for step in "$@"; do "step_${step//-/_}"; done
