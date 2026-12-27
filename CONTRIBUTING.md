# Contributing

## Every pull request links an issue

**A pull request must link an issue. This is a requirement, not a preference.** Open the issue first, or find the one that already describes the problem, then start the pull request's description with:

- `Closes #N` when the pull request finishes the issue, or
- `Part of #N` when it does only part of it.

The `Linked issue` check fails a pull request whose description names no open or closed issue of this repository, and a pull request with a failing check is not merged. A pull request number does not count.

One finding is one issue and one pull request. Two speed-ups, or a bug and the speed-up found next to it, are two issues and two pull requests, so each can be reviewed, merged, or reverted on its own.

## Issues

Use a template: **Bug** for something that does the wrong thing, **Performance** for something that does the right thing too slowly or at too high a cost. Each issue gets one triage label and one `area:` label ([docs/agents/triage-labels.md](docs/agents/triage-labels.md), [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md)). A ticket specified under `.scratch/` keeps its file as the source of truth; its issue says where the file is.

## Branches and commits

- A branch per issue, from `master`: `fix/<slug>` for a bug or a speed-up, `feat/<slug>` for a feature, `docs/<slug>` for documentation alone.
- [Conventional Commits](https://www.conventionalcommits.org/): `fix(ingest): ...`, `perf(dashboard): ...`, `docs: ...`. One commit per ticket.
- Pull requests are merged into `master` with a merge commit, never squashed or rebased. Never rewrite history that has been pushed: a test server pulls the working branch.

## Before opening a pull request

- Run the checks in the README, [Tests and checks](README.md#tests-and-checks): the backend's typechecks and tests against MySQL, the frontend's typecheck, lint and tests, and whatever else the change touches. CI runs the same ones.
- A bug fix comes with a test that fails without it.
- A speed-up says what it was measured on (how many Devices, how many days of Readings, which browser), before and after, with the runs interleaved so a busy machine slows both alike. Where a test can tell the two apart, such as a query plan, add one that fails without the change.
- Read [PRODUCT.md](PRODUCT.md) and [DESIGN.md](DESIGN.md) before changing anything a person sees.

## Never commit

`arduino/TemperatureAlarms/config.h`, the signing keys (`private.key`, `public.key`), firmware images (`.bin`), `.env` files, or the district's domain names. The repository says `YOUR_DOMAIN`.
