#!/usr/bin/env bash
# Huddle Cafe's installer bootstrap, published with each release as install.sh:
#
#   curl -fsSL https://github.com/metadot/huddlecafe/releases/latest/download/install.sh | sudo bash
#
# It downloads this release's files from GitHub, checks each against the
# release's SHA256SUMS, installs the huddlecafe command to /usr/local/bin, keeps
# the release files in /etc/huddlecafe/release/ (readable by root only), then runs
# `huddlecafe install` with the arguments it was given. A leading "install" is
# accepted (`bash -s -- install --yes ...`), so both forms in the docs work; a
# leading "restore" runs `huddlecafe restore --install` instead (`bash -s --
# restore /root/huddlecafe-<time>.tar.gz`), to set up a server from a backup.
#
# scripts/release/render-release.mjs writes the release's tag into it; the copy
# in the repository is a template and refuses to run. Its body is one function
# called on the last line, so a download cut short runs nothing.
set -euo pipefail

main() {
	local tag="__HUDDLECAFE_RELEASE_TAG__"
	# Every download comes from here, whatever URL served this script.
	local origin="https://github.com/metadot/huddlecafe"
	local bin_dir="${HUDDLECAFE_BIN_DIR:-/usr/local/bin}"
	local config_dir="${HC_CONFIG_DIR:-/etc/huddlecafe}"
	# The files `huddlecafe install` needs, each listed in SHA256SUMS.
	local assets=(huddlecafe release.json docker-compose.production.yml Caddyfile livekit.production.yaml)
	local release_url="$origin/releases/tag/$tag"

	refuse() {
		printf 'error[%s]: %s\nFix: %s\n' "$1" "$2" "$3" >&2
		exit "${4:-3}"
	}
	# A download or checksum failure: what failed, and that nothing changed.
	fetch_failed() {
		printf 'error[HC_BOOTSTRAP_DOWNLOAD]: %s\n' "$1" >&2
		shift
		printf '  %s\n' "$@" >&2
		printf '  side effects: none (nothing was installed or changed)\n' >&2
		printf 'Fix: do not bypass this check. Run the command once more; if it fails again, report it with this output.\n' >&2
		printf '  Release: %s\n' "$release_url" >&2
		exit 3
	}

	case "$tag" in
		v[0-9]*) ;;
		*) refuse HC_BOOTSTRAP_TEMPLATE "this is the template in the repository, not a release's install.sh." "Download install.sh from a release: $origin/releases/latest" 2 ;;
	esac
	# Only install, or a restore onto this new server: anything else is refused
	# before a download or a change.
	local run=(install)
	if [ "${1:-}" = install ]; then shift
	elif [ "${1:-}" = restore ]; then shift; run=(restore --install)
		# The archive may follow flags; huddlecafe itself finds it (and refuses a missing one first).
		local arg given=no
		for arg in "$@"; do case "$arg" in -*) ;; *) given=yes ;; esac; done
		[ "$given" = yes ] || refuse HC_USAGE "restore needs the archive's path." "Pass it after restore: bash -s -- restore /root/huddlecafe-<time>.tar.gz" 2
	fi
	case "${run[0]}:${1:-}" in
		restore:*|install:|install:-*) ;;
		*) refuse HC_USAGE "the installer only installs or restores; it was given \"${1//[^a-z-]/}\"." "Run sudo huddlecafe ${1//[^a-z-]/} instead." 2 ;;
	esac
	[ "$(id -u)" = 0 ] || refuse HC_SHIM_NOT_ROOT "the installer sets up the server as root." "Run it with sudo: curl -fsSL $origin/releases/latest/download/install.sh | sudo bash"
	local arch
	arch=$(uname -m)
	case "$arch" in
		x86_64|amd64|aarch64|arm64) ;;
		*) refuse HC_BOOTSTRAP_ARCH "this server's architecture is $arch; Huddle Cafe runs on x86_64 (amd64) and aarch64 (arm64)." "Use a server with one of those architectures." ;;
	esac
	local tool
	for tool in curl sha256sum; do
		command -v "$tool" >/dev/null 2>&1 || refuse HC_BOOTSTRAP_TOOL "$tool is not installed." "Install it (apt-get install -y curl coreutils), then run this again."
	done

	# The project's CI job only (scripts/cli/test-harness.mjs): releases from a
	# local server instead. No real server has this file.
	local proto='=https' follow=-L
	# -L too: found in review, a link to nothing is not "no file".
	if [ -e "$config_dir/test-harness" ] || [ -L "$config_dir/test-harness" ]; then
		local harness="$config_dir/test-harness" test_origin bad
		local remove="Remove $harness: it is only for the project's CI job."
		# The same rules as scripts/cli/test-harness.mjs: a root-only file of known settings.
		[ ! -L "$harness" ] && [ -f "$harness" ] || refuse HC_TEST_HARNESS "$harness is not a plain file." "$remove"
		[ -O "$harness" ] || refuse HC_TEST_HARNESS "$harness is not owned by root." "$remove"
		[ -r "$harness" ] || refuse HC_TEST_HARNESS "$harness exists but cannot be read." "$remove"
		[ -z "$(find "$harness" \( -perm -g+w -o -perm -o+w \) -print)" ] || refuse HC_TEST_HARNESS "$harness is writable by other users." "$remove"
		bad=$(awk '!/^[[:space:]]*(#|$)/ && !/^(RELEASE_ORIGIN|TLS|CADDY)=/ { sub(/=.*/, ""); print; exit }' "$harness")
		[ -z "$bad" ] || refuse HC_TEST_HARNESS "$harness sets $bad, which is not a test harness setting." "$remove"
		# Found in review: the values too, as the CLI checks them, before anything is downloaded.
		# Values as the CLI reads them (found in review): surrounding spaces, a CRLF's \r and one pair of quotes dropped.
		bad=$(awk -F= '/^(TLS|CADDY)=/ { v = substr($0, index($0, "=") + 1); gsub(/^[ \t\r]+|[ \t\r]+$/, "", v); if (v ~ /^".*"$/ || v ~ /^'"'"'.*'"'"'$/) v = substr(v, 2, length(v) - 2)
			if (($1 == "TLS" && v != "hostname-only") || ($1 == "CADDY" && v != "local_certs")) { print $1 "=" v; exit } }' "$harness")
		[ -z "$bad" ] || refuse HC_TEST_HARNESS "$harness sets $bad, which is not allowed." "$remove"
		test_origin=$(awk 'index($0, "RELEASE_ORIGIN=") == 1 { v = substr($0, 16) } END { print v }' "$harness")
		if [ -z "$test_origin" ]; then :
		# Only this host: the file names where root gets the release and its checksums.
		elif [[ "$test_origin" =~ ^https?://127\.0\.0\.1(:[0-9]+)?(/[^[:space:]]*)?$ ]]; then origin=${test_origin%/}; proto='=http,https'; follow=""
		else refuse HC_TEST_HARNESS "$harness sets RELEASE_ORIGIN=$test_origin, which is not allowed." "$remove"
		fi
		release_url="$origin/releases/tag/$tag"
		printf 'Test harness: %s is present; this is not a real install.\n' "$harness" >&2
	fi

	local work
	work=$(mktemp -d)
	# shellcheck disable=SC2064 # expanded now, on purpose: work is local
	trap "rm -rf '$work'" EXIT

	# One asset of this release; any answer but 200, or a transfer curl did not
	# finish (cut off or timed out after a 200), stops here as a download failure,
	# not as a checksum mismatch.
	download() {
		local name=$1 url="$origin/releases/download/$tag/$1" status rc=0
		# shellcheck disable=SC2086 # $follow is -L or nothing (found in review: no redirect off a harness's local server)
		status=$(curl -sS $follow --proto "$proto" --retry 2 --connect-timeout 20 --max-time 300 -o "$work/$name" -w '%{http_code}' "$url" 2>"$work/curl.err") || rc=$?
		if [ "$rc" != 0 ] || [ "$status" != 200 ]; then
			fetch_failed "could not download $name." "URL: $url" "HTTP status: ${status:-000}$( [ "$rc" = 0 ] || printf ', curl exit %s' "$rc")$( [ -s "$work/curl.err" ] && printf ' (%s)' "$(head -c 200 "$work/curl.err" | tr '\n' ' ')")"
		fi
	}

	printf 'Huddle Cafe %s: downloading the release files from %s\n' "$tag" "$origin" >&2
	download SHA256SUMS
	local name expected actual
	for name in "${assets[@]}"; do
		expected=$(awk -v n="$name" '$2 == n || $2 == "*" n { print $1; exit }' "$work/SHA256SUMS")
		[[ "$expected" =~ ^[0-9a-f]{64}$ ]] || fetch_failed "the release's SHA256SUMS lists no checksum for $name." "URL: $origin/releases/download/$tag/SHA256SUMS"
		download "$name"
		actual=$(sha256sum "$work/$name" | cut -d' ' -f1)
		if [ "$actual" != "$expected" ]; then
			fetch_failed "$name does not match the release's checksum." "URL: $origin/releases/download/$tag/$name" "Asset: $name" "Expected SHA-256: $expected" "Actual SHA-256:   $actual"
		fi
	done

	# The huddlecafe command. A newer one already installed (from a later update)
	# is kept: an older release's must not replace it.
	local installed=0 shipped
	shipped=$(sed -n 's/^SHIM_VERSION=\([0-9][0-9]*\)$/\1/p' "$work/huddlecafe" | head -n 1)
	[ -n "$shipped" ] || fetch_failed "the release's huddlecafe command has no version." "Asset: huddlecafe"
	if [ -x "$bin_dir/huddlecafe" ]; then
		installed=$("$bin_dir/huddlecafe" --shim-version 2>/dev/null | sed -n 's/^huddlecafe shim \([0-9][0-9]*\)$/\1/p' || true)
		installed=${installed:-0}
	fi
	if [ "$installed" -gt "$shipped" ]; then
		printf 'Keeping the newer huddlecafe command already in %s (version %s).\n' "$bin_dir" "$installed" >&2
	else
		mkdir -p "$bin_dir"
		install -m 0755 "$work/huddlecafe" "$bin_dir/huddlecafe.new"
		mv -f "$bin_dir/huddlecafe.new" "$bin_dir/huddlecafe"
	fi

	# The release files, for `huddlecafe install`: swapped in whole, so a reader
	# never sees half of one release and half of another.
	mkdir -p "$config_dir"
	chmod 700 "$config_dir"
	rm -rf "$config_dir/release.new" "$config_dir/release.old"
	mkdir -m 700 "$config_dir/release.new"
	for name in SHA256SUMS "${assets[@]}"; do
		[ "$name" = huddlecafe ] || install -m 0600 "$work/$name" "$config_dir/release.new/$name"
	done
	if [ -d "$config_dir/release" ]; then mv "$config_dir/release" "$config_dir/release.old"; fi
	mv "$config_dir/release.new" "$config_dir/release"
	rm -rf "$config_dir/release.old"
	printf 'Checked every file against SHA256SUMS; installed %s/huddlecafe.\n' "$bin_dir" >&2

	# exec skips the EXIT trap: the downloads are removed first.
	rm -rf "$work"
	trap - EXIT
	# Questions are read from the terminal: this script's own stdin is the download.
	if { : </dev/tty; } 2>/dev/null; then
		exec "$bin_dir/huddlecafe" "${run[@]}" "$@" </dev/tty
	fi
	exec "$bin_dir/huddlecafe" "${run[@]}" "$@" </dev/null
}

main "$@"
