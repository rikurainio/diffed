<img src="assets/icon.svg" width="64" height="64" alt="">

# diffed

A tiny local git diff viewer and editor. One Node file, one HTML file, no dependencies, no build.

```sh
node diffed.mjs [path-to-repo] [--port 4455] [--no-open]
```

Or `npm link` once and run `diffed` anywhere. Started outside a repository, it opens on the repo picker.

- **search bar** (top, ⌘P) — one box for everything: file names, folders, and text inside files. Start with `>` (or press ⌘⇧P) to list and run commands. ↑ ↓ to move, ↵ to choose, Esc to close.
- **repo name** (top left, ⌘O) — open another repository: **choose folder…** shows the system folder dialog, or pick a recent repo or a sibling folder, or type a path. Each browser tab holds its own repo.
- **changes / files** — the sidebar lists changed files or the whole tree; type to filter.
- **edit / diff / split** — edit a file, see its diff, or both side by side. The diff updates as you type.
- **↺** on a change reverts just that change (undo with ⌘Z); on a deleted file it restores the file.
- **branch vs base** (second row) — your current branch and what it is compared against.
  - Click the branch to switch: local and remote branches are listed with their age and how far ahead or behind they are. Type a new name to create a branch. If your changes block the switch, it offers to stash them first, and to restore them later.
  - Click the base to compare against another branch or a recent commit, or type a tag or commit id.
- **↓n ↑n** (top right of the sidebar) — commits to pull and to push, kept fresh by a quiet fetch every five minutes. Click it to fetch, pull or push. Pull only ever fast-forwards; a branch not yet on the remote gets *publish branch*.
- **commit** (bottom of the sidebar) — write a message and press ↵. Every changed file is included unless you untick it (✓) in the changes list; unsaved edits to those files are saved first.
- **↺** on a file in the changes list discards all of that file's changes, after a second click to confirm.
- Files changed on disk or by git reload on their own; unsaved edits are never overwritten.
- A refresh brings everything back: open file, scroll position, compare target, folders, commit message, and edits you had not saved yet.

| key | action |
| --- | --- |
| ⌘S | save |
| ⌘P | search files, folders and text |
| ⌘⇧P | commands |
| ⌘O | open repo |
| ⌥↑ / ⌥↓ | previous / next change |
| ⌥1 ⌥2 ⌥3 | edit / diff / split |

On Windows and Linux use Ctrl in place of ⌘. The server only listens on localhost.
