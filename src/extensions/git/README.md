# Git

A browser implementation of Git built on isomorphic-git. It talks to HTTPS remotes
directly from the workspace, so you can initialize a repository, stage and commit changes,
work with branches, review history, and push or pull without a desktop Git installation.

Use it for source control on a local folder workspace. The extension writes its Git metadata
directory through the same File System Access handle as the editor. The directory is `.git`
by default, but can be changed with `dataverseIde.git.metadataDirectoryName`. The suggested
alternative, `_git`, is hidden from the explorer and search by default and is skipped by the
workspace scanning tools.

## Before you start

- **Open a local folder.** The extension needs the directory handle; browser (OPFS)
  workspaces cannot use it and activation fails.
- **Have an HTTPS remote.** Clone, fetch, pull and push use HTTPS. SSH remotes are not
  supported.
- **Know your token.** For GitHub use a personal access token with the username
  `x-access-token` (or leave the username blank). For GitLab use `oauth2` and a PAT with
  `read_repository`/`write_repository`. Credentials are requested the first time a remote
  operation needs them and cached per host in secret storage — never written to
  the Git metadata directory.

## Quick start

### Start a new repository

1. Open the folder you want to version.
2. Run `Git: Initialize Repository`.
3. Stage files with `Git: Stage All Changes` (or stage selected lines while reviewing a
   diff), then `Git: Commit Staged Changes`.
4. Run `Git: Add Remote` and enter `origin` plus the HTTPS URL.
5. Run `Git: Push`.

### Work with an existing repository

1. Run `Git: Clone Repository` and paste the HTTPS URL.
2. Confirm **Clone Here**. The clone goes into the current workspace folder (you are warned
   when it is not empty); the default depth is 50 commits.
3. Edit, stage and commit as usual.

From the Dataverse shell, the common flows are available directly: `git status`,
`git add .`, `git commit -m "message"`, `git log`, `git branch`, `git switch <branch>`,
`git merge <branch>`, `git merge --abort`, `git stash`, `git stash pop`, `git fetch`,
`git pull` and `git push`.

The Source Control view follows the standard VS Code layout: **Merge Changes**, **Staged
Changes**, **Changes**, then **Untracked Changes**. Empty groups are hidden and file counts
are unique per path. Untracked files can be mixed into Changes, kept in their own group, or
hidden with `dataverseIde.git.untrackedChanges`. The same operations are available from the
command palette.

## Commands

| Command                                                     | What it does                                                   |
| ----------------------------------------------------------- | -------------------------------------------------------------- |
| `Git: Initialize Repository`                                | Creates the Git metadata directory (`.git` by default).        |
| `Git: Clone Repository`                                     | Shallow-clones an HTTPS URL into the current workspace folder. |
| `Git: Refresh Status`                                       | Re-reads the working tree and decorations.                     |
| `Git: Stage Changes` / `Stage All Changes`                  | Stages selected files or everything.                           |
| `Git: Unstage Changes` / `Unstage All Changes`              | Moves changes back to the working tree.                        |
| `Git: Stage Selected Lines` / `Discard Selected Lines`      | Line-level staging and discarding from a diff.                 |
| `Git: Commit Staged Changes`                                | Commits with the configured or prompted author.                |
| `Git: Commit (Amend Last Commit)`                           | Rewrites the previous commit.                                  |
| `Git: Discard Changes` / `Discard All Changes`              | Throws away working-tree edits.                                |
| `Git: Open Changes`                                         | Opens the diff for a file.                                     |
| `Git: Create Branch` / `Switch Branch` / `Delete Branch`    | Branch management.                                             |
| `Git: Merge Branch into Current…`                           | Fast-forwards or creates a merge commit; leaves conflicts in the working tree. |
| `Git: Abort Merge`                                          | Restores the branch and discards an in-progress merge.          |
| `Git: Stash Changes…` / `Apply Stash…` / `Pop Stash…` / `Drop Stash…` | Shelve tracked changes and restore them later.          |
| `Git: Accept Current Change` / `Accept Incoming Change`     | Resolve a conflicted file from the Merge Changes group.        |
| `Git: Mark Conflict Resolved`                               | Stage the edited file and remove it from Merge Changes.        |
| `Git: Show Commit History`                                  | Repository history; check out or reset the branch to a commit. |
| `Git: Show File History (Timeline)`                         | Per-file history; open a revision or restore a file from a commit. |
| `Git: Reset Branch to Commit…`                              | Moves the current branch to a commit and discards tracked changes. |
| `Git: Sync`                                                 | Fast-forward pull, then push, on the selected remote.          |
| `Git: Add Remote` / `Remove Remote`                         | Remote management.                                             |
| `Git: Fetch` / `Pull` / `Push`                              | Individual remote operations.                                  |
| `Git: Forget Stored Remote Credentials`                     | Clears the cached token for a host.                            |
| `Git: Add to .gitignore`                                    | Appends a path to `.gitignore`.                                |

Long-running actions show a progress notification in the workbench — clone, fetch, pull,
push and sync, plus local work such as refreshing status, staging or discarding large change
sets, committing, switching or merging branches, applying stashes, and checking out or
restoring revisions. Status refreshes triggered automatically by file saves stay quiet.

## Settings

| Setting                             | Default | Notes                                                                                          |
| ----------------------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `dataverseIde.git.authorName`       | `""`    | Commit author name. Set it with the email to skip the author prompt.                           |
| `dataverseIde.git.authorEmail`      | `""`    | Commit author email.                                                                           |
| `dataverseIde.git.untrackedChanges` | `mixed` | `mixed` shows untracked files in Changes, `separate` adds an Untracked Changes group, `hidden` removes them from Source Control. |
| `dataverseIde.git.autoFetchMinutes` | `0`     | Fetch from the configured remote every N minutes while the workspace is open. `0` disables it. |
| `dataverseIde.git.metadataDirectoryName` | `.git` | Directory used for Git metadata. Use a non-reserved name such as `_git` if the browser blocks writes to `.git`. Changing this does not move an existing repository; rename the directory to migrate. |

`Dataverse: Load User Identity` fills the author settings with the signed-in Dataverse user,
so commits and web resource metadata agree.

## Proxying Git traffic

Git uses the shared pass-through proxy when **`dataverseIde.proxy.proxyUrl`** is set **and**
**`dataverseIde.proxy.useForGit`** is enabled. This is the same endpoint AI chat uses,
configured from the **Dataverse IDE Proxy** extension. Clone, fetch, pull, push and
`Git: Sync` are tunnelled through it, including the smart HTTP protocol and remote credentials.

The proxy must forward arbitrary HTTP methods, headers, and request bodies to the target URL
and return the upstream response. Text pkt-line bodies are sent as UTF-8; binary push pack
files add `bodyEncoding: "base64"`. See the Proxy extension README for the envelope. Leave the
setting empty or disabling `useForGit` to talk to remotes directly. If no proxy URL is
configured, the old `dataverseIde.ai-chat.proxyUrl` value is used as a fallback.

## How merging behaves

`Git: Merge Branch into Current…` merges a local branch into the checked-out branch. It
fast-forwards when possible, otherwise it creates a merge commit. The commit author comes
from `dataverseIde.git.authorName`/`authorEmail` (or the usual prompt).

When files conflict, the merge stops with conflict markers in the working tree and a
`Merging` item in the SCM status bar. Conflicted files move into a **Merge Changes** group,
where each file offers **Accept Current Change**, **Accept Incoming Change**, and **Mark
Conflict Resolved**; the normal diff view is available too. After resolving, stage the file
and commit — the commit is recorded with both parents, so it is a real merge commit. Use
`Git: Abort Merge` (or `git merge --abort` in the Shell) to discard the merge and restore
the branch.

`Git: Pull` and `Git: Sync` try a fast-forward first and fall back to a merge when the
branch has diverged. If that merge conflicts, sync stops before pushing so the conflicts can
be resolved.

## How stashing behaves

`Git: Stash Changes…` shelves tracked staged and unstaged changes (untracked files are left
alone) and restores the branch to a clean working tree, so you can switch branches without
committing. `Apply Stash…` restores a stash and keeps it; `Pop Stash…` restores and removes
it; `Drop Stash…` removes it without applying. Stash operations require a clean working tree
when applying, and the configured author is written to the repository config so
isomorphic-git can create stash commits.

isomorphic-git updates branch refs but not the index or working tree, so the extension
explicitly checks the branch out again after a branch creation, fast-forward or merge
commit. This keeps the files on disk in sync with the new HEAD.

## How sync behaves

`Git: Sync` pulls (fast-forward or merge) and then pushes. If the pull produces merge
conflicts, sync stops before pushing; resolve the conflicts, stage the files, commit, then
sync again. If the remote branch does not exist yet (first push), the pull is skipped and
the push publishes the branch.

## Recipes

### Commit as the Dataverse user

1. Run `Dataverse: Load User Identity` (requires the Dataverse extension and a local folder).
2. Commit. The author name and email come from `dataverseIde.git.authorName/authorEmail`;
   no prompt appears.

### Switch between GitHub and GitLab remotes

Credentials are cached per host, so a GitHub PAT and a GitLab PAT can coexist. Use
`Git: Add Remote` for each remote and pick one during a push/pull/sync. If a token expires,
run `Git: Forget Stored Remote Credentials` and retry.

### Review a file before committing

Open the file's diff (`Git: Open Changes`), select lines, and use
`Git: Stage Selected Lines`. The explorer decorations show staged, modified, deleted and
untracked files.

## Troubleshooting

| Symptom                                                              | Cause and fix                                                                                                                                                |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `The git extension requires a local workspace directory handle.`     | Browser/OPFS workspace. Open a local folder.                                                                                                                 |
| `Git remote credentials are not configured for this workspace type.` | Sync/push/pull needs the local folder handle and credential store.                                                                                           |
| Authentication failed                                                | The token is expired or lacks repository scope. Forget the credentials and retry with a new PAT. GitHub: `x-access-token` as the username; GitLab: `oauth2`. |
| Push rejected (non-fast-forward)                                     | The branch diverged. Pull/rebase, resolve conflicts, then push.                                                                                              |
| Merge reports conflicts                                              | Edit the marked files, stage them, and commit. Use `Git: Abort Merge` to start over.                                                                          |
| Merge says `MergeNotSupportedError`                                  | The branches have multiple merge bases; isomorphic-git does not implement the recursive strategy yet. Rebase or merge the intermediate branch first.           |
| Pull produced conflicts                                              | Resolve the files in **Merge Changes**, stage them, and commit. Sync stops until the merge is finished or aborted.                                              |
| `There are no tracked changes to stash.`                             | Stash only covers tracked files. Commit, stage, or discard untracked files separately.                                                                        |
| `Add a remote before pulling/pushing.`                               | Run `Git: Add Remote` first.                                                                                                                                 |
| Clone ends up mixed with existing files                              | Clone targets the current workspace folder. Use an empty folder for a clean clone.                                                                           |

## Limits

- HTTPS only — no SSH remotes, no credential helpers, no Git hooks, and no desktop Git
  binary.
- Clones use depth 50 by default, so older history is not available in the IDE.
- Stash covers tracked files only; untracked files stay in the working tree.
- Pull uses a fast-forward or merge; rebase-based pulls are not available in isomorphic-git.
- Large repositories are read and written through the File System Access API, so operations
  are slower than a native Git client.
