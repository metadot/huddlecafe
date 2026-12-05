#!/usr/bin/env bash
# huddlecafe-pre-push-guard: refuses pushes to the public Huddle Cafe repository
# that would publish private history, a personal email address or a private term.
#
# A maintainer opt-in: `make maintainer-guard` copies this file into the
# checkout's hooks directory. It is a copy, not core.hooksPath, so no branch that
# is checked out can change the hook that runs. Remove it with
#   rm "$(git rev-parse --git-path hooks)/pre-push"
#
# Until git config huddlecafe.privateRoot holds the private repository's first
# commit (make maintainer-guard PRIVATE_ROOT=<sha> records it), it refuses every
# push to the public repository.
#
# It acts only when the remote URL is the public repository, github.com/metadot/
# huddlecafe in any spelling (scp-like or with a scheme, with or without user
# info, a port, .git or a trailing slash, in any letter case, with or without
# the trailing dot of a fully qualified host (github.com.), and through
# ssh.github.com, GitHub's SSH on port 443), and refuses:
#   - a tip from which the private root commit (huddlecafe.privateRoot) is
#     reachable: this covers the first push to an empty remote and a merge
#     that joins the two histories;
#   - a tip with a root other than the root of the remote's main, once main exists;
#   - a commit (or annotated tag) whose author, committer or tagger email is not
#     a GitHub noreply address;
#   - an added line or a message that matches the guard list (git config
#     huddlecafe.guardList: case-insensitive extended regexes, one per line, the
#     first tab-separated field) or the literal denylist (git config
#     huddlecafe.denylist: fixed strings, one per line). In both, blank lines and
#     lines starting with # are ignored. A configured list that is missing,
#     empty or invalid refuses every push.
# Every refusal names the commit and the list line, never the matched text.
# Written for bash 3.2 (macOS /bin/bash) as well as current bash.
set -uo pipefail
export LC_ALL=C

remote=${1:-}
url=${2:-}

# Whether a URL names the public repository: the scheme, user info, port, .git
# and trailing slashes are dropped, as is one trailing dot of the host (a fully
# qualified name), and the rest is lower-cased, so only host github.com
# (or ssh.github.com, GitHub's SSH on port 443 for networks that block
# port 22; recognised under any scheme, which can only refuse more) with path
# metadot/huddlecafe matches. The tests point the guard at
# a local repository with HUDDLECAFE_PUBLIC_REMOTE_RE, an extended regex.
is_public_remote() { # <url>
  local u host path
  if [ -n "${HUDDLECAFE_PUBLIC_REMOTE_RE:-}" ]; then
    printf '%s\n' "$1" | grep -Eiq -e "$HUDDLECAFE_PUBLIC_REMOTE_RE"
    return
  fi
  u=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')
  case $u in
    *://*)
      u=${u#*://}
      host=${u%%/*}
      path=${u#"$host"} ;;
    *)
      # scp-like [user@]host:path; a local path has a slash before any colon.
      case ${u%%/*} in *:*) ;; *) return 1 ;; esac
      host=${u%%:*}
      path=${u#*:} ;;
  esac
  host=${host##*@}
  host=${host%%:*}
  # A fully qualified name (github.com.) is the same host.
  host=${host%.}
  while :; do case $path in /*) path=${path#/} ;; *) break ;; esac; done
  while :; do case $path in */) path=${path%/} ;; *) break ;; esac; done
  path=${path%.git}
  while :; do case $path in */) path=${path%/} ;; *) break ;; esac; done
  case $host in github.com | ssh.github.com) ;; *) return 1 ;; esac
  [ "$path" = metadot/huddlecafe ]
}

if ! is_public_remote "$url"; then
  exit 0
fi

failed=0
refuse() {
  printf 'error[%s]: %s\nFix: %s\n' "$1" "$2" "$3" >&2
  failed=1
}
finish() {
  if [ "$failed" -ne 0 ]; then
    printf 'pre-push guard: refused the push to %s; nothing was pushed.\n' "$url" >&2
    exit 1
  fi
  exit 0
}
is_zero() { case $1 in *[!0]*) return 1 ;; *) return 0 ;; esac; }
short() { git rev-parse --short "$1" 2>/dev/null || printf '%.12s' "$1"; }

work=$(mktemp -d "${TMPDIR:-/tmp}/huddlecafe-guard.XXXXXX") || {
  refuse PUSH_LIST_MISSING "could not create a temporary directory, so the checks cannot run" "Free some disk space, then push again."
  finish
}
trap 'rm -rf "$work"' EXIT
cat > "$work/updates"

# Copy each effective list line into "<line number><TAB><pattern>", so a hit can
# be reported by line number instead of by the text it matched.
load_list() { # <config key> <path> <out file> <grep mode>
  local key=$1 file=$2 out=$3 mode=$4 n=0 line pattern status
  : > "$out"
  [ -n "$file" ] || return 0
  if [ ! -f "$file" ] || [ ! -r "$file" ]; then
    refuse PUSH_LIST_MISSING "$key points to $file, which is missing or unreadable, so the private-term checks cannot run" \
      "Restore $file, or point $key at the list: git config $key <path>"
    return 1
  fi
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    line=${line%$'\r'}
    case $line in '' | '#'*) continue ;; esac
    pattern=$line
    [ "$mode" = -E ] && pattern=${line%%$'\t'*}
    [ -n "$pattern" ] || continue
    printf '' | grep "$mode" -q -e "$pattern" 2>/dev/null
    status=$?
    if [ "$status" -gt 1 ]; then
      refuse PUSH_LIST_MISSING "line $n of $file is not a valid pattern, so the private-term checks cannot run" "Fix line $n of $file, then push again."
      return 1
    fi
    printf '%s\t%s\n' "$n" "$pattern" >> "$out"
  done < "$file"
  if [ ! -s "$out" ]; then
    refuse PUSH_LIST_MISSING "$file ($key) has no patterns, so the private-term checks cannot run" "Add its patterns back, then push again."
    return 1
  fi
}

private_root=$(git config --get huddlecafe.privateRoot 2>/dev/null)
guard_list=$(git config --path --get huddlecafe.guardList 2>/dev/null)
denylist=$(git config --path --get huddlecafe.denylist 2>/dev/null)
load_list huddlecafe.guardList "$guard_list" "$work/guard" -E
load_list huddlecafe.denylist "$denylist" "$work/deny" -F
# Without the private root the guard cannot tell a push of the private history
# from any other, so it refuses rather than let one through.
if [ -z "$private_root" ]; then
  refuse PUSH_GUARD_UNCONFIGURED "git config huddlecafe.privateRoot is not set, so the guard cannot tell whether this push would publish the private history" \
    "git config huddlecafe.privateRoot <sha of the private repository's first commit>"
elif ! printf '%s\n' "$private_root" | grep -Eiqx '[0-9a-f]{40}'; then
  refuse PUSH_GUARD_UNCONFIGURED "git config huddlecafe.privateRoot is not a full 40-character commit id, so the guard cannot tell whether this push would publish the private history" \
    "git config huddlecafe.privateRoot <sha of the private repository's first commit>"
fi
[ "$failed" -eq 0 ] || finish

if ! git ls-remote "$url" > "$work/remote-refs" 2> "$work/ls-remote.err"; then
  refuse PUSH_FOREIGN_ROOT "cannot list the refs of $url, so the pushed roots cannot be compared with its main" \
    "Check the connection with: git ls-remote $url"
  finish
fi

# Commits the remote already has are not checked again; only the ones this
# clone holds can be excluded, so an unfetched remote means more checking.
awk '{ print $1 }' "$work/remote-refs" | sort -u | git cat-file --batch-check='%(objectname) %(objecttype)' 2>/dev/null |
  awk '$2 == "commit" || $2 == "tag" { print "^" $1 }' > "$work/known"

: > "$work/public-roots"
main_sha=$(awk '$2 == "refs/heads/main" { print $1 }' "$work/remote-refs")
if [ -n "$main_sha" ]; then
  if ! git cat-file -e "$main_sha^{commit}" 2>/dev/null; then
    refuse PUSH_FOREIGN_ROOT "main on $remote is at $(short "$main_sha"), which this clone does not have, so its root cannot be compared" \
      "Fetch it first: git fetch $remote main"
    finish
  fi
  git rev-list --max-parents=0 "$main_sha" > "$work/public-roots"
fi
empty_tree=$(git hash-object -t tree /dev/null)
rebuild_fix="Start the branch from main of $remote and copy only your commits onto it: git fetch $remote main && git switch -c <new-branch> FETCH_HEAD && git cherry-pick <your commits>"

# Report the first hit of each list line in a text file: the commit message, or
# the added lines of a diff (with the matching path from a parallel file).
scan() { # <text file> <paths file or empty> <where> <ref> <fix>
  local text=$1 paths=$2 where=$3 ref=$4 fix=$5 list n pattern mode file hit path
  for list in guard deny; do
    if [ "$list" = guard ]; then mode=-Ei; file=$guard_list; else mode=-F; file=$denylist; fi
    while IFS=$'\t' read -r n pattern; do
      grep "$mode" -q -e "$pattern" "$text" || continue
      if [ -n "$paths" ]; then
        hit=$(grep "$mode" -n -m 1 -e "$pattern" "$text" | cut -d: -f1)
        path=$(sed -n "${hit}p" "$paths")
        refuse PUSH_PRIVATE_TERM "$where on $ref adds a line to $path that matches line $n of $file" "$fix If line $n should not match public text, narrow it in $file."
      else
        refuse PUSH_PRIVATE_TERM "$where on $ref matches line $n of $file" "$fix If line $n should not match public text, narrow it in $file."
      fi
    done < "$work/$list"
  done
}

noreply() {
  case $(printf '%s' "$1" | tr '[:upper:]' '[:lower:]') in
    *@users.noreply.github.com | noreply@github.com) return 0 ;;
    *) return 1 ;;
  esac
}

check_commit() { # <commit> <ref>
  local c=$1 ref=$2 id bad="" parent fix
  id="commit $(short "$c")"
  noreply "$(git log -1 --format=%ae "$c")" || bad="author"
  noreply "$(git log -1 --format=%ce "$c")" || bad="${bad:+$bad and }committer"
  if [ -n "$bad" ]; then
    refuse PUSH_EMAIL "$id on $ref uses an email that is not a GitHub noreply address as $bad" \
      "Set git config user.email <id>+<login>@users.noreply.github.com, then rewrite the commits from it on: git rebase -r --exec 'git commit --amend --no-edit --reset-author' $(short "$c")^"
  fi
  [ -s "$work/guard" ] || [ -s "$work/deny" ] || return 0
  fix="Remove it from $id (git commit --amend if it is the last commit, otherwise git rebase -i $(short "$c")^), then push again."
  git log -1 --format=%B "$c" > "$work/message"
  scan "$work/message" "" "the message of $id" "$ref" "$fix"
  parent=$(git rev-parse -q --verify "$c^1") || parent=$empty_tree
  # A merge is compared with its first parent, so it shows everything it brings
  # in. --text keeps a value inside a binary file visible to the check.
  git -c core.quotePath=false diff --no-color --no-ext-diff --no-textconv --text -U0 \
    --src-prefix=a/ --dst-prefix=b/ "$parent" "$c" | tr -d '\000' |
    awk -v added="$work/added" -v paths="$work/paths" '
      BEGIN { printf "" > added; printf "" > paths }
      /^diff --git / { inhunk = 0; next }
      !inhunk && /^\+\+\+ / { path = substr($0, 5); sub(/^b\//, "", path); next }
      /^@@/ { inhunk = 1; next }
      inhunk && /^\+/ { print substr($0, 2) > added; print path > paths }'
  scan "$work/added" "$work/paths" "$id" "$ref" "$fix"
}

# A tag can point at another annotated tag (git tag -a outer inner), and pushing
# the outer one publishes every tag object down the chain, so each one is checked.
check_tag() { # <tag object> <ref>
  local tag=$1 ref=$2 tagger where
  while [ "$(git cat-file -t "$tag" 2>/dev/null)" = tag ]; do
    if [ "$tag" = "$1" ]; then where="the tag"; else where="the nested tag $(short "$tag")"; fi
    git cat-file tag "$tag" > "$work/tag"
    tagger=$(sed -n '/^$/q; s/^tagger .*<\(.*\)> .*/\1/p' "$work/tag" | head -n 1)
    if [ -n "$tagger" ] && ! noreply "$tagger"; then
      refuse PUSH_EMAIL "$where on $ref has a tagger email that is not a GitHub noreply address" \
        "Set git config user.email <id>+<login>@users.noreply.github.com, then make the tags again down to the commit: git tag -f -a <tag> <commit>"
    fi
    sed '1,/^$/d' "$work/tag" > "$work/message"
    scan "$work/message" "" "the message of $where" "$ref" "Make the tags again down to the commit with clean messages: git tag -f -a <tag> <commit>."
    tag=$(sed -n '/^$/q; s/^object //p' "$work/tag" | head -n 1)
    [ -n "$tag" ] || break
  done
}

while read -r _ local_sha ref remote_sha <&3; do
  [ -n "${local_sha:-}" ] || continue
  is_zero "$local_sha" && continue
  [ "$(git cat-file -t "$local_sha" 2>/dev/null)" = tag ] && check_tag "$local_sha" "$ref"
  tip=$(git rev-parse -q --verify "$local_sha^{commit}") || continue

  if [ -n "$private_root" ] && git merge-base --is-ancestor "$private_root" "$tip" 2>/dev/null; then
    refuse PUSH_PRIVATE_ROOT "$ref ($(short "$tip")) reaches the private root commit $(short "$private_root"), so this push would publish the private history" "$rebuild_fix"
    continue
  fi

  if [ -s "$work/public-roots" ]; then
    foreign=""
    for root in $(git rev-list --max-parents=0 "$tip"); do
      grep -Fxq "$root" "$work/public-roots" || { foreign=$root; break; }
    done
    if [ -n "$foreign" ]; then
      refuse PUSH_FOREIGN_ROOT "$ref ($(short "$tip")) starts at root commit $(short "$foreign"), but main on $remote starts at $(short "$(head -n 1 "$work/public-roots")"), so this push would add a second history" "$rebuild_fix"
      continue
    fi
  fi

  {
    cat "$work/known"
    if ! is_zero "${remote_sha:-0}" && git cat-file -e "$remote_sha^{commit}" 2>/dev/null; then echo "^$remote_sha"; fi
    echo "$tip"
  } | git rev-list --stdin > "$work/commits"
  while read -r c <&4; do
    check_commit "$c" "$ref"
  done 4< "$work/commits"
done 3< "$work/updates"

finish
