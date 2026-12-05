#!/usr/bin/env bash
# Checks that this repository has one history: its branches and tags (local and
# remote-tracking) share a single root commit, and the private repository's root
# commit is reachable from none of them. Pull-request refs (refs/pull/* and
# refs/remotes/pull/*) are listed; they fail the check only when the private
# root is reachable from one, so an unrelated history in someone's pull request
# cannot keep it red. Other ref namespaces are ignored.
# Run by .github/workflows/root-commit-watch.yml in a full clone.
#
# Usage: check-single-root.sh [<private root commit>]   (or PRIVATE_ROOT=<sha>)
# Exit 0: one root and no private history. 1: MULTIPLE_ROOTS or
# PRIVATE_ROOT_REACHABLE. 2: ROOTS_UNVERIFIABLE (a shallow clone, no private
# root given, or git could not read the refs).
set -uo pipefail
export LC_ALL=C

private_root=${1:-${PRIVATE_ROOT:-}}
failed=0
fail() { printf 'error[%s]: %s\nFix: %s\n' "$1" "$2" "$3" >&2; failed=1; }
unverifiable() { printf 'error[ROOTS_UNVERIFIABLE]: %s\nFix: %s\n' "$1" "$2" >&2; exit 2; }
short() { git rev-parse --short "$1" 2>/dev/null || printf '%.12s' "$1"; }

[ -n "$private_root" ] || unverifiable "no private root commit was given, so the check cannot tell whether the private history is here" \
  "Pass it as the first argument or as PRIVATE_ROOT (in CI, the repository variable PRIVATE_ROOT)."
shallow=$(git rev-parse --is-shallow-repository 2>/dev/null) || unverifiable "this is not a git repository" "Run it inside a full clone."
[ "$shallow" = false ] || unverifiable "this is a shallow clone, so its root commits cannot be seen" \
  "Use a full clone: actions/checkout with fetch-depth: 0, or git fetch --unshallow."

work=$(mktemp -d "${TMPDIR:-/tmp}/huddlecafe-roots.XXXXXX") || unverifiable "could not create a temporary directory" "Free some disk space and run it again."
trap 'rm -rf "$work"' EXIT

git for-each-ref --format='%(objectname) %(refname)' refs/heads refs/tags refs/remotes refs/pull > "$work/refs" ||
  unverifiable "git could not list the refs" "Run git for-each-ref in this clone to see why."

# One "<root> <ref>" line per root of every ref that points at a commit.
: > "$work/branch-roots"
: > "$work/pull-roots"
private_present=0
git cat-file -e "$private_root^{commit}" 2>/dev/null && private_present=1
: > "$work/private-refs"
while read -r sha ref <&3; do
  case $ref in
    refs/remotes/*/HEAD) continue ;;
    refs/pull/* | refs/remotes/pull/*) out=$work/pull-roots ;;
    *) out=$work/branch-roots ;;
  esac
  commit=$(git rev-parse -q --verify "$sha^{commit}") || continue
  roots=$(git rev-list --max-parents=0 "$commit") || unverifiable "git could not walk $ref" "Run git fsck in this clone."
  for root in $roots; do printf '%s %s\n' "$root" "$ref" >> "$out"; done
  if [ "$private_present" -eq 1 ] && git merge-base --is-ancestor "$private_root" "$commit" 2>/dev/null; then
    printf '%s\n' "$ref" >> "$work/private-refs"
  fi
done 3< "$work/refs"

cut -d' ' -f1 "$work/branch-roots" | sort -u > "$work/roots"
count=$(wc -l < "$work/roots" | tr -d ' ')
[ "$count" -gt 0 ] || unverifiable "there are no branches or tags to check" "Run it in a clone that has the repository's branches."

if [ -s "$work/private-refs" ]; then
  fail PRIVATE_ROOT_REACHABLE "the private root commit $(short "$private_root") is reachable from: $(tr '\n' ' ' < "$work/private-refs")" \
    "Delete those refs now (git push origin --delete <ref>; a pull-request ref needs the pull request closed and GitHub Support to remove the ref), then treat the private history as published."
fi

if [ "$count" -gt 1 ]; then
  detail=""
  while read -r root; do
    holders=$(awk -v r="$root" '$1 == r { print $2 }' "$work/branch-roots" | head -n 5 | tr '\n' ' ')
    detail="$detail $(short "$root") (${holders% }),"
  done < "$work/roots"
  fail MULTIPLE_ROOTS "branches and tags have $count root commits:${detail%,}" \
    "Delete the refs that hold the extra root (git push origin --delete <ref>), or rebuild a branch you keep on main with git cherry-pick."
fi

pulls=$(cut -d' ' -f2 "$work/pull-roots" | sort -u | wc -l | tr -d ' ')
awk 'NR == FNR { ours[$1] = 1; next } !($1 in ours) { print $2 }' "$work/roots" "$work/pull-roots" | sort -u |
  while read -r ref; do
    printf 'note: %s has a root commit the branches do not have; reported, not failed.\n' "$ref"
  done

[ "$failed" -eq 0 ] || exit 1
printf 'One root commit, %s, across the branches and tags; the private root %s is not reachable from them or from %s pull-request refs.\n' \
  "$(short "$(head -n 1 "$work/roots")")" "$(short "$private_root")" "$pulls"
