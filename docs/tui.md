# The live screen

[Back to the README](../README.md)

`tracks tui` shows every track of a repository in the terminal and keeps it up to date while agents
work. It only reads: it takes no lock, records nothing and changes nothing on the host. To move a
track on, run the command it shows. Programs should read `tracks status --json` instead.

![Tracks grouped by what they wait for on the left, and the chosen track's blockers, review, checks and activity on the right.](tui.png)

## What it shows

| Tab | Shows |
| --- | --- |
| Tracks | Each open track, grouped by what it waits for. Those that need a person come first. |
| Activity | Every finished or refused step on this machine, newest first. |
| Numbers | What [`tracks stats`](lifecycle.md#history-and-health) counts, for all time, 7 or 30 days. |

The five marks after a track are commit, publish, review, checks and merge: `●` done, `◐` under way,
`✕` failed or ended, `○` not yet. The details list the blockers, approvals, checks and latest steps.
They stand beside the list from 100 columns on, and open with Enter in a smaller window.

| Key | Does |
| --- | --- |
| `↑` `↓`, `j` `k` | Move, or scroll the details |
| `Enter`, `Esc` | Go into the details and back |
| `Tab`, `1` `2` `3` | Change the tab |
| `/` | Filter by ID, owner, branch, type, issue, model or pull request number |
| `a` | Show or hide cleaned up tracks |
| `d` | Change the period, under Numbers |
| `r` | Read again now |
| `?`, `q` | Help, quit |

## How current it is

- Local state is read every three seconds, and less often when reading takes long.
- What the host knows, such as reviews and checks, is read again when the track changes here, every
  minute for the chosen track and every five minutes for the others.
- Blockers are shown as the owner of the track would see them. Reading uses the account you are
  signed in with, or the author account from your
  [user configuration](github.md#accounts-and-trusted-policy).
- When reading fails, the last state stays and the bottom line says why and how old it is.

Set `NO_COLOR` to turn colours off.
