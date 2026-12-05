## What changed and why

<!-- What a person using Huddle Cafe notices, and the reason. For a feature, link the issue where it was agreed. -->

## How it was tested

<!-- The test that failed before this change and passes now, and anything you checked by hand in the running app. -->

## Checklist

- [ ] `make check` passes (lint, type-check, tests and build, as CI runs them).
- [ ] A bug fix or new behaviour comes with a test that failed before the change.
- [ ] A schema change ships as a migration generated with `pnpm db:generate`, and I say above whether the previous release still runs on the new schema.
- [ ] Nothing here breaks the [Working in public](https://github.com/metadot/huddlecafe/blob/main/CONTRIBUTING.md#working-in-public) rules: no customer or requester names, ticket text, internal URLs, hostnames, or screenshots of a real workspace, in the code, the commits or this description.
- [ ] I have signed the [Contributor License Agreement](https://github.com/metadot/huddlecafe/blob/main/CLA.md) (the CLA assistant asks on your first pull request), and anything here from someone else carries its license notice in the repository (a header in the file or an entry in `THIRD_PARTY_NOTICES.md`).

An automated reviewer comments on every push first; the maintainer reads it and decides. See [CONTRIBUTING.md](https://github.com/metadot/huddlecafe/blob/main/CONTRIBUTING.md#review).
