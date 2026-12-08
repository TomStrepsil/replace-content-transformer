## Issue

resolves #_ISSUE_ID_

## Details

<!-- Brief summary of PR purpose and code changes. -->

## Performance

<!-- When `src/` changes, paste the summary `npm run bench:compare` prints, or say why it doesn't apply. It needs Docker, and Bun and Deno for changes it measures on every runtime. If the summary counts pairs unmeasured or measured in only one process, follow its advice: a larger `--budget`, or narrower `--subjects`. -->

## Scout rule

<!-- Any code cleaning performed (see https://biratkirat.medium.com/step-8-the-boy-scout-rule-robert-c-martin-uncle-bob-9ac839778385), unrelated to the issue (optional) -->

## Semantic Version Impact

<!-- Select ONE checkbox to indicate the semver impact of this change. Learn more at https://semver.org/. Leave all unchecked (or remove this section entirely) if the published package (`lib/`, `README.md`, `LICENSE` or the consumer-facing fields of `package.json`) is unchanged; CI checks this. -->

- [ ] **PATCH** - Bug fixes and minor changes (backwards compatible)
- [ ] **MINOR** - New features (backwards compatible)
- [ ] **MAJOR** - Breaking changes (not backwards compatible)

## Checklist

- [ ] PR starts with [_ISSUE_ID_], or `[NO ISSUE]`
- [ ] I have added an entry to the `[Unreleased]` section in [`CHANGELOG.md`](../docs/CHANGELOG.md), if the published package will change
- [ ] I have performed a self-review of my own code
- [ ] I have added tests that prove my fix is effective or that my feature works
- [ ] New and existing unit tests pass locally with my changes
- [ ] For a strategy, engine, adapter or buffering change: I have pasted the `npm run bench:compare` summary under Performance, run `npm run test:fuzz`, and killed or listed as equivalent the mutants `npm run test:mutation` left in the changed code (see [Verifying](../docs/CONTRIBUTING.md#-verifying-strategy-engine-adapter-and-buffering-changes))
