# Issues

[Back to the README](../README.md)

An optional `[tracker]` table lets agents claim issues so that two of them never start the same one.

```toml
[tracker]
provider = "github"
repository = "owner/repo"   # defaults to the top-level repository
claimants = []              # accounts whose claims count; empty means owners, members and collaborators

[tracker.statuses]          # these are the defaults
backlog = "Backlog"
ready = "Todo"
active = "In progress"
review = "In review"
```

- `tracks issue claim NUMBER` accepts only an open issue in the ready status. It posts a claim
  comment, checks that no other claim is active, and moves the issue to the active status. If two
  agents claim at once, at least one withdraws. Keep the returned `token`.
- `tracks issue release NUMBER --claim TOKEN` ends that claim. The issue returns to ready only if
  it is still in the active status and nobody else holds it. `statusChanged` says whether it moved.
- `tracks issue show NUMBER` prints the status and the active claim.
- `tracks issue handback NUMBER --claim TOKEN --to ready|backlog [--label NAME]` ends the claim when a
  part has merged and the rest is for somebody else. It needs a merged track for that issue here and
  none that still works on it.
- `tracks issue file --title TITLE --body TEXT|@FILE` files an issue, optionally with `--label`,
  `--milestone` and `--to ready|backlog`. It refuses labels and milestones that do not exist, and a
  title that an open issue already has.
- `tracks issue edit NUMBER --edits '[{"from":"- [ ] Import","to":"- [x] Import"}]'` changes the text.
  Each `from` must be there exactly once. Text that is already as `to` says is left alone.
- `tracks issue close NUMBER --by NUMBER` or `--reason TEXT` closes an issue as not planned and says
  why. It refuses while somebody holds a claim.

After an interruption, repeat a release, handback, edit or close. It finishes what is missing. An edit
that only removes text cannot tell, and says that the text is not there. A repeated `file` refuses when
the issue is there. An interrupted claim leaves its comment on the issue: release it with the token
from that comment.

Closing or reopening an issue ends its claims. The token in `GH_TOKEN` needs write access to
issues. Without `claimants`, repository owners, members and collaborators can claim. List them
explicitly in an organization, because GitHub can report membership differently to different
tokens. An App account must always be listed, such as `my-app[bot]`. See
[adapters](adapters.md) for supporting another tracker and for the Sourdaw port.
