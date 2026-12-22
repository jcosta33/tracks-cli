# Stacks, cleanup and recovery

[Back to the README](../README.md)

## Ending tracks

- `tracks retire ID --reason TEXT` ends a track that will not merge. It comments on the pull request,
  closes it and keeps the branch, so no work is lost. It refuses uncommitted files, tracks that build
  on this one, and commits that only the pull request has.
  - `--by NUMBER` names the merged pull request that replaces it.
  - When review threads are open, `--findings '[{"thread":"ID","outcome":"Fixed in #12"}]'` must say
    what happens to each one. The refusal lists them.
- `tracks merge ID` also records a merge that somebody made on GitHub. It checks that exactly this
  track landed and says that Tracks did not check its reviews or checks.
- `tracks cleanup ID` removes the checkout of a merged or retired track and keeps the branch. It lists
  ignored files that look like credentials as `ignoredSecrets`, because Git deletes them too. Preview
  with `--dry-run`.
- `tracks cleanup --all` records merges made on GitHub and cleans up every finished track. It leaves a
  track alone and gives the reason when it holds other commits, uncommitted files, or ignored files
  outside folders that tools generate, such as `node_modules` and `dist`. Add names to `disposable` in
  the policy to let those go too. That makes it safe to schedule, for example with cron:

  ```sh
  0 * * * * cd /path/to/repository && tracks cleanup --all --json >> ~/tracks-cleanup.log 2>&1
  ```

- `tracks prune [ID]` deletes the branches of merged tracks that were cleaned up, here and on the
  remote. A branch that moved, is checked out here, or whose merge is gone from the base stays. The
  remote branch also stays while a pull request from it or into it is open. Branches of retired tracks
  always stay.

## History and health

Tracks appends each finished or refused step to `lanes/history.jsonl` in Git's common directory: the
time, track, step, duration, verdict and error code, and no texts. It stays on this machine. You can
delete it at any time.

`tracks stats [--days N]` reads it and shows the hours between opening, publishing, the first verdict,
approval and merge, how often changes were requested, pushes over running checks, and refusals by
code. With `--days` it counts what ended in that period. It knows only what ran on this machine, so
reviews made elsewhere are missing. Use it to see
whether a change in your process helped.

`tracks doctor` lists under `health` what slows down or blocks Git for every track: old lock files,
failed maintenance, a crowded object store and checkouts whose folder is gone. It changes nothing.

## Stacks

`tracks open ID --parent OTHER` starts a track on top of another. When the parent has merged, run
`tracks sync` on the child, then publish and review it again. This also works when the parent was
squashed or rebased: Tracks records the landed commits as already merged, so the parent's changes
neither conflict nor show up again in the child's review.

## Ownership and recovery

- Git identity or `--actor` identifies the operator. Local identities are
  cooperative labels. Keep credentials out of the repository.
- `claim` can adopt a clean checkout when its base is integrated. The first safe claim reserves ownership.
- Tracks stores mutable state under the Git common directory. Use `tracks recover ID`
  to reconcile a pending operation and inspect its result before continuing. The ID can be left
  out when only one track has one.
- Each track has its own lock and its own pending operation, so an interrupted or slow track does
  not hold up the others. A second command on the same track waits ten seconds, then refuses. A
  pending operation in `tracks status` can also mean that a command is still running.
- `cleanup` refuses ineligible work. Preserve unfinished work, dependent tracks
  and dirty worktrees. To roll back, stop operations and preserve the Git common
  directory and worktrees. Remove the executable only once no pending work needs recovery.

<details>
<summary>Concurrency limits and merge recovery</summary>

Direct Git changes can race local checks. Tracks supplies GitHub with the
expected head. When classic protection enforces strict up-to-date checks, the
host refuses a merge after the base moves. A ruleset without strict checks
cannot, so a base that moves between the final check and the merge lands before
Tracks detects it: Tracks then rejects the result and keeps the recovery journal.

GitHub conditions merge on the head only; a concurrent base change can take effect before it is detected. Tracks verifies the immutable result against the reviewed base, head, strategy and live base ancestry before recording completion. Rebase requires a nonempty linear series without empty commits. If a destination changes or a merge result does not match, recovery retains the journal; inspect the original destination and evidence before resolving it.

</details>

## Compatibility with existing repositories

The CLI calls each unit of work a track. For compatibility, version 1 keeps `lanes.toml`,
`lanes.policyRef`, `LANES_*` variables, branch and worktree defaults, JSON fields such as `lanes`,
and existing review and recovery state. Keep these in place. The first change saved by this
version upgrades the stored state, and older Tracks binaries then refuse to read it. Run `tracks init`
to add `.agents/skills/tracks/SKILL.md`. It leaves any old `lanes` skill untouched.
Check local customizations before retiring the old skill.
