<img src="assets/icon.svg" width="64" height="64" alt="">

# diffed

A tiny local git diff viewer and editor. One Node file, one HTML file, no dependencies, no build.

**[diffed.boksi.lol](https://diffed.boksi.lol)**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/hero-dark.png">
  <img src="assets/screenshots/hero-light.png" alt="diffed showing a side-by-side diff with the changes list and commit box">
</picture>

```sh
npx github:rikurainio/diffed            # try it without installing
node diffed.mjs [path-to-repo] [--port 4455] [--no-open]
```

Or `npm link` once and run `diffed` anywhere. Started outside a repository, it opens on the repo picker.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/search-dark.png">
  <img src="assets/screenshots/search-light.png" alt="the search bar finding a symbol across files">
</picture>

- **search bar** (top, ⌘P) — one box for everything: file names, folders, and text inside files. ↑ ↓ to move, ↵ to choose, Esc to close. What you start with changes what it searches:
  - `>` — commands (also ⌘⇧P). Around 60 of them, found by any word: `> folder` finds *open folder…*, *reveal file in Finder*, *open repository folder in Finder*. They cover new / rename / duplicate / delete file, copy path, open in VS Code / Finder / Terminal, open on GitHub, create pull request, stash, discard all, compare against, toggle sidebar, and more. Clear matches also show up without the `>`.
  - `:` — go to a line (⌘G).
  - `/` — every line in this file that matches (⌘F; starts with the selected text).
  - `>?` — all keyboard shortcuts (⌘/).
- **right-click** anything for a menu that fits it. Shift+right-click (or a text field) gives the browser's own menu.
  - a file: open, include in or leave out of the commit, commit only this file, discard, rename or move, duplicate, delete, new file beside it, copy path, reveal in Finder, open in VS Code or on GitHub.
  - a folder: new file here, search in this folder, rename or move, discard or commit just its changes, open a terminal there.
  - the editor: cut / copy / paste, find or search the word under the cursor, open the file an import or path points at, revert or copy the old version of the change you clicked, open that line on GitHub.
  - the diff: copy a line or the old / new side of a change, revert it, jump to it in the editor, show hidden unchanged lines.
  - the repo, branch, compare target, sync counts and commit button each list their own actions.
  - Anything destructive is red and needs a second click. ↑ ↓ ↵ and Esc work, and typing a letter jumps to a row.
- **repo name** (top left, ⌘O) — open another repository: **choose folder…** shows the system folder dialog, or pick a recent repo or a sibling folder, or type a path. Each browser tab holds its own repo.
- **changes / files** — the sidebar lists changed files or the whole tree; type to filter. A tiny green and red bar beside each changed file shows how many lines it adds and removes.
- **edit / diff / split** — edit a file, see its diff, or both side by side. The diff updates as you type.
  - Every change has a tick beside the scrollbar; click one to jump to it.
  - As you scroll, the function, class or heading you are inside stays pinned at the top. Click it to go there, even when the diff has folded it away.
- **↺** on a change reverts just that change (undo with ⌘Z); on a deleted file it restores the file.
- **branch vs base** (second row) — your current branch and what it is compared against.
  - Click the branch to switch: local and remote branches are listed with their age and how far ahead or behind they are. Type a new name to create a branch. If your changes block the switch, it offers to stash them first, and to restore them later.
  - Click the base to compare against another branch or a recent commit, or type a tag or commit id.
  - ☆ next to a branch (or ⌥S) stars it: starred branches sit at the top of both menus. Stars are kept per repo.
- **↓n ↑n** (top right of the sidebar) — commits to pull and to push, kept fresh by a quiet fetch every five minutes. Click it to fetch, pull or push. Pull only ever fast-forwards; a branch not yet on the remote gets *publish branch*.
- **commit** (bottom of the sidebar) — write a message and press ↵. Every changed file is included unless you untick it (✓) in the changes list; unsaved edits to those files are saved first.
- **↺** on a file in the changes list discards all of that file's changes, after a second click to confirm.
- **themes** — run the *theme* command (⌘⇧P, then `theme`) and move through the list to preview each one live: light, dark and system, originals like synthwave, phosphor and amber CRT (scanlines and glow), paper and sakura, plus ports of popular palettes (dracula, nord, gruvbox, tokyo night, catppuccin, rosé pine, solarized). ↵ keeps it, Esc puts the old one back.

  <img src="assets/screenshots/themes.png" alt="synthwave, phosphor, paper and nord themes">

- Files changed on disk or by git reload on their own, and the lines that changed glow softly for a moment; unsaved edits are never overwritten.
- A refresh brings everything back: open file, scroll position, compare target, folders, commit message, and edits you had not saved yet.

| key | action |
| --- | --- |
| ⌘P / ⌘K | search files, folders and text |
| ⌘⇧P | commands |
| ⌘E | recent files |
| ⌘F | find in this file |
| ⌘G | go to line |
| ⌘O | open repo (recent, nearby, or choose folder…) |
| ⌘⇧O | system folder dialog |
| ⌘S / ⌘⌥S | save / save all |
| ⌘↵ | commit (or jump to the message box) |
| ⌘B | toggle sidebar |
| ⌘/ | list shortcuts |
| ⌥N / ⌥R | new file / rename or move file |
| ⌥B | switch branch |
| ⌥S | star or unstar the branch under the cursor |
| ⌥↑ / ⌥↓ | previous / next change |
| ⌥[ / ⌥] | previous / next changed file |
| ⌥1 ⌥2 ⌥3 | edit / diff / split |

On Windows and Linux use Ctrl in place of ⌘ and Alt in place of ⌥. The server only listens on localhost.

## AI agents (MCP)

`diffed mcp` is an [MCP](https://modelcontextprotocol.io) server, so an AI agent can work in diffed with you. It uses the diffed you have open, and starts one when none is running.

- **view** — what you are looking at: file, cursor line, selected text, edit / diff / split, and what you compare against. Ask “what does this do?” with code selected.
- **show** — opens a file at a line or range in your tab, in the view and against the base it chooses, with a short note at the top. The agent can point at what it means or what it just changed.
- **changes** — the changed files you see, against your tab's compare target, optionally with the patch.

Claude Code, from inside a repo:

```sh
claude mcp add diffed -- npx -y github:rikurainio/diffed mcp
```

Any other client: run `npx -y github:rikurainio/diffed mcp` (or `diffed mcp` after `npm link`), started in the repository. `diffed mcp path/to/repo` works too.

## License

MIT, see [LICENSE](LICENSE).
