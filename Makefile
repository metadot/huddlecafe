.DEFAULT_GOAL := help
.NOTPARALLEL:
PORT ?= 3000
.PHONY: help dev setup doctor down logs seed seed-screenshots migrate db-reload-dev test check themes cli-docs

# Nothing leaves a development machine on its own: Next.js telemetry is off for
# every target here (make dev, make check, ...). A bare `pnpm dev` follows the
# developer's own Next.js setting.
export NEXT_TELEMETRY_DISABLED := 1

help:
	@printf '%s\n' \
	  'make dev     Install, configure, start services, migrate, seed, and run the app (PORT=3000)' \
	  '             Listens on this machine only; DEV_HOST=0.0.0.0 make dev opens it to your network' \
	  'make setup   Prepare everything without starting Next.js' \
	  'make doctor  Check prerequisites, start and repair Docker services, test connections' \
	  'make down    Stop LiveKit and Mailpit; keep database and containers' \
	  'make logs    Follow LiveKit and Mailpit logs' \
	  'make seed    Apply migrations and add missing development seed data' \
	  'make seed-screenshots  Add the invented people the README screenshots show (development only)' \
	  'make maintainer-guard PRIVATE_ROOT=<sha>  Install the push guard for the public repository (maintainers only)' \
	  'make export-public [TAG=vX.Y.Z] [PUSH=1]  Copy origin/master to the public repository as one commit; a dry run unless PUSH=1 (maintainers only)' \
	  'make migrate Apply database migrations' \
	  'make db-reload-dev  Delete the development database, then migrate and seed it from scratch' \
	  'make themes  Regenerate the theme CSS and manifest from the palettes in scripts/theme-palettes.mjs' \
	  'make test    Run regression tests' \
	  'make check   Lint, type-check, test and build, as CI does; run it before a PR' \
	  'make cli-docs  Regenerate docs/CLI.md from huddlecafe --help' \
	  'Production operators use the separate huddlecafe-devops repository.'

# Email links must point at the port the app actually runs on.
ifneq ($(PORT),3000)
dev: export APP_URL := http://localhost:$(PORT)
endif

dev:
	@node scripts/dev.mjs port $(PORT)
	@$(MAKE) --no-print-directory setup
	pnpm dev --port $(PORT)

setup:
	@node scripts/dev.mjs prerequisites
	pnpm install --frozen-lockfile
	@node scripts/dev.mjs env
	node scripts/doctor.mjs
	pnpm exec tsx scripts/check-services.mts
	pnpm db:seed
	@printf '\n%s\n' 'Ready. With the app running (make dev starts it): 1) open http://localhost:$(PORT)  2) Sign in as Admin  3) in a private window, Sign in as Alex and knock on Admin'"'"'s door.'

doctor:
	@node scripts/dev.mjs prerequisites
	@node scripts/doctor.mjs push-guard
	node scripts/doctor.mjs
	pnpm exec tsx scripts/check-services.mts --once

down:
	node scripts/dev.mjs compose stop livekit mailpit

logs:
	node scripts/dev.mjs compose logs --follow --tail=100 livekit mailpit

seed-screenshots:
	pnpm exec tsx scripts/seed-screenshot.mts

seed:
	pnpm db:seed

migrate:
	pnpm db:migrate

# Stop make dev first: a running Next.js keeps the deleted file open and never sees the new one.
db-reload-dev:
	node scripts/dev.mjs db-reset
	pnpm db:seed

test:
	pnpm test

# CI runs exactly this. The build gets a throwaway database so next build never
# opens the real database. It gets no public URLs: they are read at runtime, and
# a build that needed them would bake one domain into the image.
check:
	pnpm lint
	pnpm exec tsc --noEmit
	pnpm test
	DATABASE_PATH=./data/ci.db pnpm build

# src/styles/themes/*.css and src/lib/themes.ts are generated. Edit the palettes in
# scripts/theme-palettes.mjs and run this, then `make test` to enforce the contract on
# what was written. The emitter refuses to write a palette that cannot carry text.
themes:
	pnpm themes
	pnpm test:themes

# Maintainers only, and never part of setup: copy the push guard into this
# checkout's hooks directory (shared by its worktrees). A copy, not
# core.hooksPath, so no checked-out branch can change the hook that runs. An
# older copy of the guard is replaced; any other pre-push hook needs FORCE=1.
# PRIVATE_ROOT=<sha> (the private repository's first commit, which a public
# clone does not hold) is recorded as git config huddlecafe.privateRoot; without
# it the guard refuses every public push. Later runs reuse the recorded value.
.PHONY: maintainer-guard
maintainer-guard:
	@if [ -n "$$(git config --get core.hooksPath)" ]; then \
	  echo "error[GUARD_HOOKS_PATH]: core.hooksPath is set to $$(git config --get core.hooksPath), so git would not run a hook in .git/hooks; nothing was installed." >&2; \
	  echo "Fix: git config --unset core.hooksPath, then run make maintainer-guard again." >&2; \
	  exit 1; \
	fi; \
	root='$(PRIVATE_ROOT)'; [ -n "$$root" ] || root="$$(git config --get huddlecafe.privateRoot)"; \
	root="$$(printf '%s' "$$root" | tr '[:upper:]' '[:lower:]')"; \
	if ! printf '%s\n' "$$root" | grep -Eqx '[0-9a-f]{40}'; then \
	  echo "error[GUARD_PRIVATE_ROOT]: PRIVATE_ROOT is $${root:-not set}, not the full 40-character id of the private repository's first commit; nothing was installed." >&2; \
	  echo "Fix: make maintainer-guard PRIVATE_ROOT=<sha> (in the private repository: git rev-list --max-parents=0 HEAD)" >&2; \
	  exit 1; \
	fi; \
	hook="$$(git rev-parse --path-format=absolute --git-path hooks/pre-push)" || exit 1; \
	if [ -e "$$hook" ] && ! cmp -s scripts/pre-push-guard.sh "$$hook" && ! grep -q huddlecafe-pre-push-guard "$$hook" && [ "$(FORCE)" != 1 ]; then \
	  echo "error[GUARD_HOOK_EXISTS]: $$hook is another pre-push hook; it was left as it is and the guard was not installed." >&2; \
	  echo "Fix: move it aside (mv $$hook $$hook.old), or replace it with make maintainer-guard FORCE=1." >&2; \
	  exit 1; \
	fi; \
	git config huddlecafe.privateRoot "$$root" && mkdir -p "$$(dirname "$$hook")" && cp scripts/pre-push-guard.sh "$$hook" && chmod 755 "$$hook" || exit 1; \
	echo "Installed the push guard as $$hook, a copy of scripts/pre-push-guard.sh (run this again after the script changes)."; \
	echo "Recorded the private root $$root as git config huddlecafe.privateRoot; the guard refuses any push from which it is reachable."; \
	echo "It checks pushes to the public repository and also reads git config huddlecafe.guardList and huddlecafe.denylist."; \
	echo "Remove it with: rm $$hook"

# Maintainers only: copy origin/master to the public repository as one new
# commit on its own history, and with TAG=vX.Y.Z tag it (docs/RELEASING.md).
# Says what it would publish unless PUSH=1.
.PHONY: export-public
export-public:
	@git fetch --quiet origin
	@node scripts/export-public.mjs $(if $(TAG),--tag $(TAG)) $(if $(filter 1,$(PUSH)),--push)

.PHONY: test-admin-api-edge
test-admin-api-edge:
	node scripts/test-admin-api-edge.mjs

cli-docs: ## Regenerate docs/CLI.md from the CLI's --help
	node scripts/cli/gen-docs.mjs
