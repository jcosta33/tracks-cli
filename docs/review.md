# Review and merge readiness

[Back to the README](../README.md)

Run `tracks readiness ID --json` as the track owner. Read `result.ready` and
`result.blockers`. A successful query can report a blocked track. It checks the
current merge conditions without merging or recording a verdict. It returns
the revision evidence, approval policy, review counts, checks and any required
thread count when available. A stale checkout, inaccessible host or pending
operation can prevent a full assessment. Missing results are unknown. The
snapshot grants no authority. Merge rechecks the conditions and the host can
still refuse a write.

The default is one eligible independent approval. Configure `approvals` and
`reviewers` in committed policy. Local identities are cooperative labels.
GitHub uses accounts and excludes the PR author. Tracks leaves review methods
to the participants. Each eligible reviewer counts once. A request for changes
on the current revision blocks merge.

GitHub policies can opt into either setting independently.

```toml
allowGitHubApprovals = false
requireResolvedThreads = false
```

- By default an approval needs a matching Tracks evidence signature covering
  the track, target, base, merge base, head, patch and policy. The signature
  identifies the reviewed inputs. GitHub authenticates the account.
- With `allowGitHubApprovals = true`, an eligible ordinary GitHub approval
  also counts on its exact PR head. It can survive a policy or base change
  with the same head. It provides no evidence of which base or policy the
  reviewer saw. A stale Tracks marker never falls back to this rule.
- With `requireResolvedThreads = true`, all GitHub review threads must be
  resolved. Missing, partial or unreadable thread data blocks merge. The
  account needs access to the PR through GitHub GraphQL. Enforce equivalent
  rules on the host to cover concurrent changes and merges outside Tracks.

A reviewer may attach an optional JSON summary to a verdict. Supply nonempty
`scope` and `checks` strings and optionally `limitations`, up to 2,000 characters
each. Local receipts appear in `tracks status`. Hosted summaries are public
to anyone who can read the PR. Omit secrets and private reviewer discussions.
A summary alone never supplies a verdict.

```sh
tracks review example --verdict approve --signature "$SIGNATURE" \
  --summary '{"scope":"Import","checks":"Round trip passed","limitations":"No large files"}'
```

## Findings, repairs and rounds

- `tracks review ID --bundle` writes the review into a folder instead of the output: `patch.diff`, a
  `manifest.json` with the evidence, changed files, results of your own [checks](policy.md#checks) and earlier
  findings, and `since-last-review.diff` when an eligible reviewer has judged an earlier commit. That
  last file helps to find what changed. The reviewer still judges the whole patch.
- A request for changes can point at changed lines:

  ```sh
  tracks review example --verdict request-changes --signature "$SIGNATURE" \
    --findings '[{"path":"src/a.ts","line":12,"text":"Fails for an empty list"}]'
  ```

  `side` is `new` by default, or `old` for a removed line. `--findings @FILE` reads a file. Every
  line is checked before anything is sent.
- `tracks findings ID` lists the threads on the pull request.
- `tracks repair ID --thread THREAD --summary TEXT [--commit SHA]` is the author's record, on the
  thread, of the published commit that answers a finding. It leaves the thread open.
- `tracks confirm ID` is the reviewer's agreement. It resolves the threads that the reviewer started
  and that have such a record, unless the reviewer replied after it, and lists the others with the
  reason. `--thread THREAD` confirms one, also when someone else started it or a rewritten history
  leaves doubt. Look at the repairs first: Tracks checks where the commit comes from, not that it
  works. A GitHub App needs write access to contents for this.
- `tracks hold ID --reason TEXT` marks a track as waiting for a person, which blocks `ready` and
  `merge` until `tracks resume ID`. Use it instead of guessing.

```toml
[review]
include = ["AGENTS.md"]      # copied into the bundle, as they are at the merge base
sensitive = ["test/", ".github/"] # changes below these paths are listed in review and readiness
roundLimit = 5               # from then on, advise asking the person; blocks nothing
requireSummary = true        # an approval needs --summary
requireFindings = true       # a request for changes needs --findings
approveAfterChecks = true    # an approval waits for what else a merge requires
```

All of these are off by default.
