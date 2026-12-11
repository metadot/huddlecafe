.DEFAULT_GOAL := help
.NOTPARALLEL:
PORT ?= 3000
.PHONY: help dev setup doctor down logs seed seed-screenshots migrate db-reload-dev test check themes vapid-keys cli-docs prod-status prod-logs prod-update prod-backup prod-env-check prod-login-link prod-instance prod-workspace-creation prod-signup-policy prod-top prod-ssh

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
	  'make vapid-keys  Print a push key pair, only to override the generated one' \
	  '' \
	  'Production, over SSH to a server installed with the huddlecafe command (docs/OPERATIONS.md#from-your-workstation):' \
	  'make prod-status      Version, containers, DNS, certificates and the last backup' \
	  'make prod-logs [SERVICE=app|livekit|caddy|redis]  Follow the container logs' \
	  'make prod-update [TO=vX.Y.Z]  Update to the latest release, or to TO; asks first' \
	  'make prod-backup      Back up the data, settings and Caddy sites now' \
	  'make prod-env-check   Check an edited .env.production, restart the app with it, then test mail' \
	  'make prod-login-link [EMAIL=<admin>]  Print a single-use admin sign-in link, valid 15 minutes' \
	  'make prod-instance    Show who may sign up and create workspaces, and the instance admins counted' \
	  'make prod-workspace-creation CREATION=everyone|admins  Set who may create workspaces' \
	  'make prod-signup-policy POLICY=invite_only|open  Set who may open an account' \
	  'make prod-top         Show production load, top processes, memory, uptime, and disk usage' \
	  'make prod-ssh         Open a shell on the production server'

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
	@printf '\n%s\n' 'Ready. With the app running (make dev starts it): 1) open http://localhost:$(PORT)  2) Log in as Admin  3) in a private window, Log in as Alex and knock on Admin'"'"'s door.'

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

# Not needed for production: the server makes and keeps its own pair
# (data/vapid.json on the app_data volume). Use this only to set the pair
# yourself through .env.production. Changing the pair ends every existing
# subscription until each browser loads Huddle Cafe again.
vapid-keys:
	@node -e 'const { publicKey, privateKey } = require("web-push").generateVAPIDKeys(); console.log(`VAPID_PUBLIC_KEY=$${publicKey}\nVAPID_PRIVATE_KEY=$${privateKey}`)'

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

# The production server. No defaults: set these in a gitignored Makefile.local
# (copied from Makefile.local.example) so no host or key is committed. The
# server was installed with the huddlecafe command, which finds its own install
# directory, so no path is needed here.
-include Makefile.local
PROD_HOST ?=
PROD_KEY ?=

# Every prod target needs a host and key; fail with instructions, not a
# confusing ssh error.
define require_prod_target
	@if [ -z "$(PROD_HOST)" ] || [ -z "$(PROD_KEY)" ]; then \
		echo "error[PROD_TARGET_UNSET]: PROD_HOST and PROD_KEY are not both set, so there is no server to reach; nothing was run." >&2; \
		echo "Fix: cp Makefile.local.example Makefile.local, then fill in PROD_HOST and PROD_KEY there." >&2; \
		echo "See docs/OPERATIONS.md#from-your-workstation." >&2; \
		exit 1; \
	fi
endef
PROD_SSH = ssh -o IdentitiesOnly=yes -i $(PROD_KEY)
# Run as root on the server: directly when PROD_HOST logs in as root, else
# through sudo. A terminal (-t) so the command can ask before it changes the
# install, sudo can ask for a password, and Ctrl-C stops a followed log.
PROD_ROOT = $(PROD_SSH) -t $(PROD_HOST) 'S=; [ "$$(id -u)" = 0 ] || S=sudo;'
PROD_HUDDLECAFE = $(PROD_ROOT) 'exec $$S huddlecafe'
# The app container of the huddlecafe Compose project, found by its labels, so
# it works whatever directory the install is in.
PROD_APP_EXEC = $(PROD_ROOT) 'c=$$($$S docker ps -q --filter label=com.docker.compose.project=huddlecafe --filter label=com.docker.compose.service=app);' \
	'[ -n "$$c" ] || { echo "error[PROD_APP_NOT_RUNNING]: no running app container in the Compose project huddlecafe." >&2; echo "Fix: make prod-status" >&2; exit 1; };' \
	'exec $$S docker exec -i "$$c"'

# A value that goes into the server's shell: letters, digits and . _ @ + - only.
prod_word = $(if $(and $(if $(findstring ',$(1)),,ok),$(shell printf '%s\n' '$(1)' | LC_ALL=C grep -q '^[A-Za-z0-9._@+-]*$$' && echo ok)),,$(error $(2)))

prod-status:
	$(require_prod_target)
	@$(PROD_HUDDLECAFE) status

prod-logs:
	$(require_prod_target)
	$(if $(filter-out app livekit caddy redis,$(SERVICE)),$(error Set SERVICE to app, livekit, caddy or redis, or leave it out for all of them))
	@$(PROD_HUDDLECAFE) logs --follow $(SERVICE)

# make prod-update, or make prod-update TO=v0.2.1. The command shows what changes and asks first.
prod-update:
	$(require_prod_target)
	$(call prod_word,$(TO),Set TO to a release tag such as v0.2.1)
	@$(PROD_HUDDLECAFE) update $(if $(TO),--to $(TO))

prod-backup:
	$(require_prod_target)
	@$(PROD_HUDDLECAFE) backup

# After editing .env.production on the server (make prod-ssh). Asks before it restarts the app.
prod-env-check:
	$(require_prod_target)
	$(call prod_word,$(EMAIL),Set EMAIL to one address)
	@$(PROD_HUDDLECAFE) status --env-check $(if $(EMAIL),--email $(EMAIL))

prod-login-link:
	$(require_prod_target)
	$(call prod_word,$(EMAIL),Set EMAIL to one address)
	@$(PROD_HUDDLECAFE) login-link $(if $(EMAIL),--email $(EMAIL))

# Who may sign up and create workspaces on the install, and the instance admins counted.
prod-instance:
	$(require_prod_target)
	@$(PROD_APP_EXEC) node scripts/instance-settings.mjs

# Set who may create workspaces: make prod-workspace-creation CREATION=everyone (or admins).
# Also clears a recreated settings row's degraded health.
prod-workspace-creation:
	$(require_prod_target)
	$(if $(and $(filter 1,$(words $(CREATION))),$(filter everyone admins,$(CREATION))),,$(error Set CREATION=everyone or CREATION=admins))
	@$(PROD_APP_EXEC) node scripts/instance-settings.mjs --workspace-creation $(CREATION)

# Set who may open an account: make prod-signup-policy POLICY=invite_only (or open).
prod-signup-policy:
	$(require_prod_target)
	$(if $(and $(filter 1,$(words $(POLICY))),$(filter invite_only open,$(POLICY))),,$(error Set POLICY=invite_only or POLICY=open))
	@$(PROD_APP_EXEC) node scripts/instance-settings.mjs --signup-policy $(POLICY)

prod-top:
	$(require_prod_target)
	@$(PROD_SSH) $(PROD_HOST) "printf '\n=== Uptime and load average ===\n'; uptime; printf '\n=== Top processes by CPU ===\n'; ps -eo pid,user,%cpu,%mem,comm --sort=-%cpu | head -n 6; printf '\n=== Memory ===\n'; free -h; printf '\n=== Disk space ===\n'; df -h -x tmpfs -x devtmpfs"

prod-ssh:
	$(require_prod_target)
	$(PROD_SSH) $(PROD_HOST)

.PHONY: test-admin-api-edge
test-admin-api-edge:
	node scripts/test-admin-api-edge.mjs

cli-docs: ## Regenerate docs/CLI.md from the CLI's --help
	node scripts/cli/gen-docs.mjs
