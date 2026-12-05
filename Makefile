.DEFAULT_GOAL := help
.NOTPARALLEL:
PORT ?= 3000
.PHONY: help dev setup doctor down logs seed seed-screenshots migrate db-reload-dev test check themes vapid-keys deploy prod-status prod-logs prod-instance prod-workspace-creation prod-signup-policy prod-top prod-ssh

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
	  'make vapid-keys  Print a push key pair, only to override the generated one' \
	  '' \
	  'Production (see PRODUCTION.md):' \
	  'make deploy       Ship the committed HEAD to the VPS, rebuild, and check the site (VERBOSE=1 make deploy for a full trace)' \
	  'make prod-status  Show production container status and deployed commit' \
	  'make prod-logs    Follow production app, LiveKit, and Caddy logs' \
	  'make prod-instance  Show who may create workspaces and how many instance admins there are' \
	  'make prod-workspace-creation CREATION=everyone|admins  Set who may create workspaces' \
	  'make prod-signup-policy POLICY=invite_only|open  Set who may open an account' \
	  'make prod-top     Show production load, top processes, memory, uptime, and disk usage' \
	  'make prod-ssh     Open a shell on the production VPS'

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

# Deployment target. No defaults: set these in a gitignored Makefile.local
# (copied from Makefile.local.example) so no host, key or path is committed.
-include Makefile.local
PROD_HOST ?=
PROD_KEY ?=
PROD_DIR ?=

# Every prod target needs a host and key; fail with instructions, not a
# confusing ssh error.
define require_prod_target
	@if [ -z "$(PROD_HOST)" ] || [ -z "$(PROD_KEY)" ] || [ -z "$(PROD_DIR)" ]; then \
		echo "error[DEPLOY_TARGET_UNSET]: PROD_HOST, PROD_KEY and PROD_DIR are not all set, so there is no server and directory to reach; nothing was run." >&2; \
		echo "Fix: cp Makefile.local.example Makefile.local, then fill in PROD_HOST, PROD_KEY and PROD_DIR there." >&2; \
		echo "See docs/MANUAL-INSTALL.md#deploy-from-a-workstation." >&2; \
		exit 1; \
	fi
endef
PROD_SSH = ssh -o IdentitiesOnly=yes -i $(PROD_KEY) $(PROD_HOST)
PROD_COMPOSE = cd $(PROD_DIR) && docker compose --env-file .env.production -f docker-compose.production.yml

# Not silenced with @: make echoes the invocation so the target, key and
# VERBOSE level are visible before the script starts narrating its steps.
VERBOSE ?= 0
deploy:
	$(require_prod_target)
	PROD_HOST=$(PROD_HOST) PROD_KEY=$(PROD_KEY) PROD_DIR=$(PROD_DIR) VERBOSE=$(VERBOSE) scripts/deploy.sh

prod-status:
	$(require_prod_target)
	@$(PROD_SSH) "$(PROD_COMPOSE) ps --format '{{.Name}}\t{{.Status}}' && printf 'Deployed commit: ' && cat $(PROD_DIR)/REVISION"

prod-logs:
	$(require_prod_target)
	$(PROD_SSH) "$(PROD_COMPOSE) logs --follow --tail=100 app livekit caddy"

# Who may create workspaces on the install, and the instance admins counted.
prod-instance:
	$(require_prod_target)
	$(PROD_SSH) "$(PROD_COMPOSE) exec -T app node scripts/instance-settings.mjs"

# Set who may create workspaces: make prod-workspace-creation CREATION=everyone (or admins).
# Also clears a recreated settings row's degraded health.
prod-workspace-creation:
	$(require_prod_target)
	$(if $(and $(filter 1,$(words $(CREATION))),$(filter everyone admins,$(CREATION))),,$(error Set CREATION=everyone or CREATION=admins))
	$(PROD_SSH) "$(PROD_COMPOSE) exec -T app node scripts/instance-settings.mjs --workspace-creation $(CREATION)"

# Set who may open an account: make prod-signup-policy POLICY=invite_only (or open).
prod-signup-policy:
	$(require_prod_target)
	$(if $(and $(filter 1,$(words $(POLICY))),$(filter invite_only open,$(POLICY))),,$(error Set POLICY=invite_only or POLICY=open))
	$(PROD_SSH) "$(PROD_COMPOSE) exec -T app node scripts/instance-settings.mjs --signup-policy $(POLICY)"

prod-top:
	$(require_prod_target)
	@$(PROD_SSH) "printf '\n=== Uptime and load average ===\n'; uptime; printf '\n=== Top processes by CPU ===\n'; ps -eo pid,user,%cpu,%mem,comm --sort=-%cpu | head -n 6; printf '\n=== Memory ===\n'; free -h; printf '\n=== Disk space ===\n'; df -h -x tmpfs -x devtmpfs"

prod-ssh:
	$(require_prod_target)
	$(PROD_SSH)

.PHONY: test-admin-api-edge
test-admin-api-edge:
	node scripts/test-admin-api-edge.mjs

.PHONY: cli-docs
cli-docs: ## Regenerate docs/CLI.md from the CLI's --help
	node scripts/cli/gen-docs.mjs
