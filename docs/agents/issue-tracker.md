# Issue tracker

Issues live on GitHub at [TomStrepsil/replace-content-transformer](https://github.com/TomStrepsil/replace-content-transformer/issues).

Read them with the `gh` CLI:

```bash
gh issue list --repo TomStrepsil/replace-content-transformer --state open
gh issue view <number> --repo TomStrepsil/replace-content-transformer --comments
```

Work names its issue by number. Branches are named `<number>_<slug>` ([Create a Branch](../CONTRIBUTING.md#1-create-a-branch)), and PR titles start `[<number>]`, which becomes the subject of the squashed commit on `main`. Commits on a branch needn't carry it.

A change can have no issue. Its branch is named `no-issue_<slug>` and its PR title starts `[NO ISSUE]`. Don't stop for want of an issue number, or make one up.

Don't create, edit or comment on issues directly. Draft new issues as `ISSUE-<slug>.md` files following the repo's issue template, and the maintainer posts them.
