import * as git from 'isomorphic-git'

/*
 * Browser HTTP transport for the smart git protocol (used by clone/fetch/
 * push/pull; typings require it explicitly).
 */
import webHttp from 'isomorphic-git/http/web'
import type { HttpClient } from 'isomorphic-git'

import {
  createFileSystemAccessGitFs,
} from './gitFs.js'

const GIT_DIR = '/'
const DEFAULT_GIT_METADATA_DIR_NAME = '.git'

/*
 * Network transport. Defaults to isomorphic-git's browser client and can be
 * replaced with the shared pass-through proxy transport.
 */
let gitHttp: HttpClient = webHttp

export function configureGitHttpClient(http: HttpClient | undefined): void {
  gitHttp = http ?? webHttp
}

let gitMetadataDirName = DEFAULT_GIT_METADATA_DIR_NAME
let GIT_METADATA_DIR = `/${gitMetadataDirName}`

/*
 * Merge state markers (the browser equivalent of .git/MERGE_HEAD and
 * .git/MERGE_MSG). isomorphic-git writes conflict markers and index entries,
 * but does not remember the other parent, so the extension persists it here
 * until the merge is committed or aborted.
 */
const MERGE_HEAD_FILE = 'MERGE_HEAD'
const MERGE_MSG_FILE = 'MERGE_MSG'
const MERGE_CONFLICTS_FILE = 'MERGE_CONFLICTS'

/*
 * Physical directory used for Git metadata. Defaults to `.git`. Users can
 * choose a non-reserved name such as `_git` when browser write restrictions
 * make `.git` unusable.
 */
export function getGitMetadataDirectoryName(): string {
  return gitMetadataDirName
}

export function normalizeGitMetadataDirectoryName(name: string | undefined): string {
  const trimmed = name?.trim()

  return trimmed == null ||
    trimmed.length === 0 ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
    ? DEFAULT_GIT_METADATA_DIR_NAME
    : trimmed
}

export function configureGitMetadataDirectoryName(name: string | undefined): void {
  gitMetadataDirName = normalizeGitMetadataDirectoryName(name)

  GIT_METADATA_DIR = `/${gitMetadataDirName}`
}

function isGitMetadataPath(filepath: string): boolean {
  const normalized = filepath.replaceAll('\\', '/')

  return (
    normalized === gitMetadataDirName ||
    normalized.startsWith(`${gitMetadataDirName}/`)
  )
}

export type GitFileStatus =
  | 'clean'
  | 'untracked'
  | 'added'
  | 'modified'
  | 'deleted'
  | 'modified-and-staged'
  | 'deleted-and-staged'
  | 'conflicted'

export type GitTreeEntry = {
  path: string
  status: GitFileStatus

  /*
   * Raw isomorphic-git statusMatrix values:
   *
   * HEAD     = prior committed content
   * WORKDIR  = current working-tree content
   * STAGE    = next committed content
   */
  head: number
  workdir: number
  stage: number

  /*
   * These are the authoritative group assignments:
   *
   * Unstaged change: WORKDIR differs from STAGE.
   * Staged change:   HEAD differs from STAGE.
   */
  changed: boolean
  staged: boolean
}

export type GitRepositorySnapshot = {
  isRepository: boolean
  branch?: string
  head?: string
  entries: GitTreeEntry[]
}

export type GitBranch = {
    name: string
    current: boolean
  }

  export type GitCommitSummary = {
    oid: string
    message: string
    authorName: string
    authorEmail: string
    timestamp: number
  }

  export type GitSyncStatus = {
    upstream?: string
    ahead: number
    behind: number
  }

  export type GitMergeState = {
    inProgress: boolean
    theirs?: string
    message?: string
    conflicts?: string[]
  }

  export type GitMergeResult = {
    kind: 'already-merged' | 'fast-forward' | 'merge-commit' | 'conflict'
    branch: string
    oid?: string
    files?: string[]
  }

  export type GitConflictSide = 'current' | 'incoming' | 'resolved'

  export type GitStashEntry = {
    index: number
    label: string
  }

  /*
   * Descriptor for a staged change applied by the inline "stage selected
   * lines" flow: the desired index content of a single file.
   */
  export type GitStagedContentInput = {
    filepath: string
    content: Uint8Array
    workingTreeContent: Uint8Array
  }

export type GitCredentials = {
  username?: string
  password?: string
}

export type GitCredentialsProvider = (
  url: string,
) => Promise<GitCredentials>

export type GitRemote = {
  name: string
  url: string
}

export type GitRemoteSyncResult = {
  remote: string
  url: string
  fetchedRef?: string
  pushedRef?: string
}

export type GitPullResult = GitRemoteSyncResult & {
  strategy: 'fast-forward' | 'merge'
  merge?: GitMergeResult
}

function toGitTreeEntry(
  path: string,
  head: number,
  workdir: number,
  stage: number,
): GitTreeEntry {
  return {
    path,
    status: getStatus(head, workdir, stage),
    head,
    workdir,
    stage,
    changed: workdir !== stage,
    staged: head !== stage,
  }
}

function getStatus(
  head: number,
  workdir: number,
  stage: number,
): GitFileStatus {
  if (head === workdir && workdir === stage) {
    return 'clean'
  }

  if (head === 0 && workdir !== 0 && stage === 0) {
    return 'untracked'
  }

  if (workdir === 0 && stage === 0) {
    return 'deleted-and-staged'
  }

  if (workdir === 0) {
    return 'deleted'
  }

  if (head === 0 && stage !== 0) {
    return 'added'
  }

  if (head !== stage && workdir !== stage) {
    return 'modified-and-staged'
  }

  return 'modified'
}

function getFs(workspaceHandle: FileSystemDirectoryHandle) {
  return createFileSystemAccessGitFs(workspaceHandle, {
    metadataDirectoryName: gitMetadataDirName,
  })
}

async function readMetadataFile(
  workspaceHandle: FileSystemDirectoryHandle,
  name: string,
): Promise<string | undefined> {
  const fs = getFs(workspaceHandle)

  try {
    const content = await fs.promises.readFile(
      `${GIT_METADATA_DIR}/${name}`,
      'utf8',
    )

    return typeof content === 'string'
      ? content
      : new TextDecoder().decode(content)
  } catch {
    return undefined
  }
}

async function writeMetadataFile(
  workspaceHandle: FileSystemDirectoryHandle,
  name: string,
  content: string,
): Promise<void> {
  const fs = getFs(workspaceHandle)

  await fs.promises.writeFile(`${GIT_METADATA_DIR}/${name}`, content)
}

async function removeMetadataFile(
  workspaceHandle: FileSystemDirectoryHandle,
  name: string,
): Promise<void> {
  const fs = getFs(workspaceHandle)

  try {
    await fs.promises.unlink(`${GIT_METADATA_DIR}/${name}`)
  } catch {
    /* the marker may already be gone */
  }
}

async function readMergeConflicts(
  workspaceHandle: FileSystemDirectoryHandle,
): Promise<string[]> {
  const content = await readMetadataFile(
    workspaceHandle,
    MERGE_CONFLICTS_FILE,
  )

  if (content == null || content.trim().length === 0) {
    return []
  }

  try {
    const parsed: unknown = JSON.parse(content)

    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === 'string')
      : []
  } catch {
    return []
  }
}

async function writeMergeConflicts(
  workspaceHandle: FileSystemDirectoryHandle,
  filepaths: string[],
): Promise<void> {
  await writeMetadataFile(
    workspaceHandle,
    MERGE_CONFLICTS_FILE,
    JSON.stringify(filepaths),
  )
}

async function removeMergeMarkers(
  workspaceHandle: FileSystemDirectoryHandle,
): Promise<void> {
  await removeMetadataFile(workspaceHandle, MERGE_HEAD_FILE)
  await removeMetadataFile(workspaceHandle, MERGE_MSG_FILE)
  await removeMetadataFile(workspaceHandle, MERGE_CONFLICTS_FILE)
}

export async function getMergeState(
  workspaceHandle: FileSystemDirectoryHandle,
): Promise<GitMergeState> {
  const theirs = (await readMetadataFile(workspaceHandle, MERGE_HEAD_FILE))?.trim()

  if (theirs == null || theirs.length === 0) {
    return { inProgress: false }
  }

  const message = (await readMetadataFile(workspaceHandle, MERGE_MSG_FILE))?.trim()
  const conflicts = await readMergeConflicts(workspaceHandle)

  return {
    inProgress: true,
    theirs,
    message: message != null && message.length > 0 ? message : undefined,
    conflicts,
  }
}

function validateBranchName(branchName: string): string {
    const name = branchName.trim()
  
    if (name.length === 0) {
      throw new Error('A branch name is required.')
    }
  
    if (
      name.startsWith('/') ||
      name.endsWith('/') ||
      name.startsWith('.') ||
      name.endsWith('.') ||
      name.includes('..') ||
      name.includes('//') ||
      name.includes('\\') ||
      name.includes('@{') ||
      /[\s~^:?*\[\]]/.test(name)
    ) {
      throw new Error(
        'The branch name contains unsupported Git reference characters.',
      )
    }
  
    return name
  }
  
  async function ensureRepository(
    workspaceHandle: FileSystemDirectoryHandle,
  ): Promise<void> {
    const snapshot = await getGitRepositorySnapshot(workspaceHandle)
  
    if (!snapshot.isRepository) {
      throw new Error(
        'The current workspace is not initialized as a Git repository.',
      )
    }
  }
  
  async function ensureCleanWorkingTree(
    workspaceHandle: FileSystemDirectoryHandle,
  ): Promise<void> {
    const snapshot = await getGitRepositorySnapshot(workspaceHandle)
  
    if (snapshot.entries.length > 0) {
      throw new Error(
        'Commit, stage, or discard all changes before switching or deleting branches.',
      )
    }
  }
  
  async function ensureNoTrackedChanges(
    workspaceHandle: FileSystemDirectoryHandle,
  ): Promise<void> {
    const snapshot = await getGitRepositorySnapshot(workspaceHandle)
    const tracked = snapshot.entries.filter(
      (entry) => entry.status !== 'untracked',
    )

    if (tracked.length > 0) {
      throw new Error(
        'Commit, stash, or discard tracked changes before applying a stash.',
      )
    }
  }

  async function ensureInitialCommit(
    workspaceHandle: FileSystemDirectoryHandle,
  ): Promise<void> {
    const fs = getFs(workspaceHandle)
  
    try {
      await git.resolveRef({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        ref: 'HEAD',
      })
    } catch {
      throw new Error(
        'Create an initial commit before creating or switching branches.',
      )
    }
  }

  export async function getGitRepositorySnapshot(
    workspaceHandle: FileSystemDirectoryHandle,
  ): Promise<GitRepositorySnapshot> {
    const fs = getFs(workspaceHandle)
  
    try {
      await fs.promises.readFile(`${GIT_METADATA_DIR}/HEAD`, 'utf8')
    } catch {
      return {
        isRepository: false,
        entries: [],
      }
    }
  
    /*
     * A freshly initialized repository has an unborn HEAD:
     *
     *   HEAD -> refs/heads/main
     *
     * but refs/heads/main does not exist until the first commit. That is valid
     * Git state, so do not let resolveRef("HEAD") fail the entire snapshot.
     */
    const [branch, matrix, head] = await Promise.all([
      git.currentBranch({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        fullname: false,
      }),
  
      git.statusMatrix({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        refresh: true,
  
        filter: (filepath) => !isGitMetadataPath(filepath),
      }),
  
      git.resolveRef({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        ref: 'HEAD',
      }).catch(() => undefined),
    ])
  
    const conflicts = await readMergeConflicts(workspaceHandle)
    const conflictSet = new Set(conflicts)

    const entries = matrix
      .map(([path, headStatus, workdirStatus, stageStatus]) =>
        toGitTreeEntry(
          path as string,
          headStatus as number,
          workdirStatus as number,
          stageStatus as number,
        ),
      )
      .filter((entry) => entry.changed || entry.staged)

    /*
     * statusMatrix cannot distinguish an unmerged index entry from a normal
     * staged+modified file, so merge conflicts are tracked explicitly in
     * MERGE_CONFLICTS and override the computed status.
     */
    for (const entry of entries) {
      if (conflictSet.has(entry.path)) {
        entry.status = 'conflicted'
        entry.changed = true
        entry.staged = false
      }
    }

    for (const filepath of conflicts) {
      if (!entries.some((entry) => entry.path === filepath)) {
        entries.push({
          path: filepath,
          status: 'conflicted',
          head: 1,
          workdir: 0,
          stage: 0,
          changed: true,
          staged: false,
        })
      }
    }

    /*
     * Desktop VS Code hides untracked files that match .gitignore (or other
     * ignore rules) from the Source Control view.
     */
    const visibleEntries = await filterIgnored(fs, entries)

    return {
      isRepository: true,
  
      /*
       * currentBranch() should return "main" after initializeRepository()
       * repoints HEAD, even before the first commit.
       */
      branch: branch ?? 'main',
  
      /*
       * Undefined is expected until an initial commit exists.
       */
      head,
  
      entries: visibleEntries,
    }
  }

  async function filterIgnored(
    fs: ReturnType<typeof getFs>,
    entries: GitTreeEntry[],
  ): Promise<GitTreeEntry[]> {
    const visible: GitTreeEntry[] = []

    for (const entry of entries) {
      if (entry.status === 'untracked') {
        try {
          const ignored = await git.isIgnored({
            fs,
            dir: GIT_DIR,
            gitdir: GIT_METADATA_DIR,
            filepath: entry.path,
          })

          if (ignored) {
            continue
          }
        } catch {
          /* ignore rule evaluation failures do not block the snapshot */
        }
      }

      visible.push(entry)
    }

    return visible
  }

  /**
   * Status for a single working-tree path. This is the targeted counterpart to
   * getGitRepositorySnapshot(): it only walks the requested path instead of the
   * whole workspace, which keeps save-triggered refreshes cheap.
   *
   * Returns undefined when the path is clean or ignored.
   */
  export async function getGitPathEntry(
    workspaceHandle: FileSystemDirectoryHandle,
    filepath: string,
  ): Promise<GitTreeEntry | undefined> {
    if (filepath.length === 0 || isGitMetadataPath(filepath)) {
      return undefined
    }

    const fs = getFs(workspaceHandle)

    const matrix = (await git.statusMatrix({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      refresh: true,

      /*
       * Restrict the tree walk as well as the emitted rows. `filter` alone
       * would still visit every directory; `filepaths` prunes the walk to the
       * requested file.
       */
      filepaths: [filepath],
      filter: (candidate) => candidate === filepath,
    })) as Array<[string, number, number, number]>

    const row = matrix[0]

    if (row == null) {
      return undefined
    }

    const entry = toGitTreeEntry(row[0], row[1], row[2], row[3])
    const conflicts = await readMergeConflicts(workspaceHandle)
    const conflicted = conflicts.includes(filepath)

    if (!entry.changed && !entry.staged && !conflicted) {
      return undefined
    }

    if (conflicted) {
      entry.status = 'conflicted'
      entry.changed = true
      entry.staged = false
    }

    if (entry.status === 'untracked') {
      try {
        const ignored = await git.isIgnored({
          fs,
          dir: GIT_DIR,
          gitdir: GIT_METADATA_DIR,
          filepath,
        })

        if (ignored) {
          return undefined
        }
      } catch {
        /* ignore rule evaluation failures do not hide the entry */
      }
    }

    return entry
  }

export async function stagePaths(
  workspaceHandle: FileSystemDirectoryHandle,
  filepaths: string[],
): Promise<void> {
  const fs = getFs(workspaceHandle)
  const snapshot = await getGitRepositorySnapshot(workspaceHandle)

  for (const filepath of filepaths) {
    const entry = snapshot.entries.find(
      (candidate) => candidate.path === filepath,
    )

    if (entry == null || !entry.changed) {
      continue
    }

    /*
     * A missing working-tree file is staged as a removal. git.remove() updates
     * the index only; it does not delete a file from the working directory.
     */
    if (entry.workdir === 0) {
      await git.remove({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        filepath,
      })
    } else {
      await git.add({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        filepath,
      })
    }
  }
}

export async function stageAll(
  workspaceHandle: FileSystemDirectoryHandle,
): Promise<void> {
  const snapshot = await getGitRepositorySnapshot(workspaceHandle)

  await stagePaths(
    workspaceHandle,
    snapshot.entries
      .filter((entry) => entry.changed)
      .map((entry) => entry.path),
  )
}

export async function unstagePaths(
  workspaceHandle: FileSystemDirectoryHandle,
  filepaths: string[],
): Promise<void> {
  const fs = getFs(workspaceHandle)
  const snapshot = await getGitRepositorySnapshot(workspaceHandle)

  for (const filepath of filepaths) {
    const entry = snapshot.entries.find(
      (candidate) => candidate.path === filepath,
    )

    if (entry == null || !entry.staged) {
      continue
    }

    await git.resetIndex({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      filepath,
      ref: 'HEAD',
    })
  }
}

export async function unstageAll(
  workspaceHandle: FileSystemDirectoryHandle,
): Promise<void> {
  const snapshot = await getGitRepositorySnapshot(workspaceHandle)

  await unstagePaths(
    workspaceHandle,
    snapshot.entries
      .filter((entry) => entry.staged)
      .map((entry) => entry.path),
  )
}

function translateCommitError(error: unknown): never {
  if (error instanceof git.Errors.UnmergedPathsError) {
    throw new Error(
      'Resolve the merge conflicts and stage the files before committing.',
    )
  }

  throw error
}

export async function createCommit(
  workspaceHandle: FileSystemDirectoryHandle,
  input: {
    message: string
    author: {
      name: string
      email: string
    }
    amend?: boolean
  },
): Promise<string> {
  const message = input.message.trim()

  if (message.length === 0 && !input.amend) {
    throw new Error('A commit message is required.')
  }

  const snapshot = await getGitRepositorySnapshot(workspaceHandle)

  if (!snapshot.isRepository) {
    throw new Error('The current workspace is not a Git repository.')
  }

  const mergeState = await getMergeState(workspaceHandle)

  if (input.amend) {
    await ensureInitialCommit(workspaceHandle)
  } else if (
    !mergeState.inProgress &&
    !snapshot.entries.some((entry) => entry.staged)
  ) {
    throw new Error('Stage at least one change before committing.')
  }

  const fs = getFs(workspaceHandle)

  /*
   * Finish a conflicted merge as a real merge commit: HEAD is still the first
   * parent and MERGE_HEAD records the branch that was merged in.
   */
  if (!input.amend) {
    const mergeHead = (await readMetadataFile(
      workspaceHandle,
      MERGE_HEAD_FILE,
    ))?.trim()

    if (mergeHead != null && mergeHead.length > 0) {
      const head = await git.resolveRef({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        ref: 'HEAD',
      })

      let oid: string

      try {
        oid = await git.commit({
          fs,
          dir: GIT_DIR,
          gitdir: GIT_METADATA_DIR,
          message,
          author: input.author,
          parent: [head, mergeHead],
        })
      } catch (error) {
        translateCommitError(error)
      }

      await removeMergeMarkers(workspaceHandle)

      return oid
    }
  }

  try {
    return await git.commit({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      message,
      author: input.author,
      amend: input.amend,
    })
  } catch (error) {
    translateCommitError(error)
  }
}


/**
 * Checkout a specific commit (detached HEAD). The working tree must be clean.
 */
export async function checkoutCommit(
  workspaceHandle: FileSystemDirectoryHandle,
  commitId: string,
): Promise<void> {
  await ensureRepository(workspaceHandle)
  await ensureInitialCommit(workspaceHandle)
  await ensureCleanWorkingTree(workspaceHandle)

  const fs = getFs(workspaceHandle)

  await git.checkout({
    fs,
    dir: GIT_DIR,
    gitdir: GIT_METADATA_DIR,
    ref: commitId,
  })
}


export async function getCurrentBranchName(
  workspaceHandle: FileSystemDirectoryHandle,
): Promise<string | undefined> {
  await ensureRepository(workspaceHandle)

  const fs = getFs(workspaceHandle)

  const branch = await git.currentBranch({
    fs,
    dir: GIT_DIR,
    gitdir: GIT_METADATA_DIR,
    fullname: false,
  })

  return branch ?? undefined
}


/**
 * Move the current branch to commitId and force the index/working tree to
 * match that commit. This is the equivalent of `git reset --hard <commit>`
 * while staying on the current branch.
 */
export async function resetBranchToCommit(
  workspaceHandle: FileSystemDirectoryHandle,
  commitId: string,
): Promise<void> {
  await ensureRepository(workspaceHandle)
  await ensureInitialCommit(workspaceHandle)

  const fs = getFs(workspaceHandle)

  const branch = await git.currentBranch({
    fs,
    dir: GIT_DIR,
    gitdir: GIT_METADATA_DIR,
    fullname: false,
  })

  if (branch == null) {
    throw new Error('Check out a branch before resetting it to a commit.')
  }

  try {
    await git.readCommit({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      oid: commitId,
    })
  } catch {
    throw new Error('The selected commit could not be found.')
  }

  await git.writeRef({
    fs,
    dir: GIT_DIR,
    gitdir: GIT_METADATA_DIR,
    ref: `refs/heads/${branch}`,
    value: commitId,
    force: true,
  })

  /*
   * The branch ref now points at the target. Checking it out with force
   * rewrites the index and working tree and keeps HEAD attached to the branch.
   */
  await git.checkout({
    fs,
    dir: GIT_DIR,
    gitdir: GIT_METADATA_DIR,
    ref: branch,
    force: true,
  })
}


/**
 * Restore one file and its index entry from a commit without moving HEAD.
 */
export async function restoreFileFromCommit(
  workspaceHandle: FileSystemDirectoryHandle,
  commitId: string,
  filepath: string,
): Promise<void> {
  await ensureRepository(workspaceHandle)
  await ensureInitialCommit(workspaceHandle)

  if (filepath.length === 0 || isGitMetadataPath(filepath)) {
    throw new Error('That path cannot be restored from a commit.')
  }

  const fs = getFs(workspaceHandle)

  try {
    await git.readCommit({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      oid: commitId,
    })
  } catch {
    throw new Error('The selected commit could not be found.')
  }

  if ((await readBlobAt(workspaceHandle, commitId, filepath)) == null) {
    throw new Error(`"${filepath}" did not exist in the selected commit.`)
  }

  await git.checkout({
    fs,
    dir: GIT_DIR,
    gitdir: GIT_METADATA_DIR,
    ref: commitId,
    filepaths: [filepath],
    force: true,
    noUpdateHead: true,
  })
}


/**
 * Read a working-tree file through the isomorphic-git filesystem adapter
 * (same path normalization as statusMatrix, i.e. relative to the workspace
 * root, no leading slash). Returns undefined when the file does not exist.
 */
export async function readWorkdirFile(
  workspaceHandle: FileSystemDirectoryHandle,
  filepath: string,
): Promise<Uint8Array | undefined> {
  const fs = getFs(workspaceHandle)

  try {
    const content = await fs.promises.readFile(`/${filepath}`)

    return typeof content === 'string'
      ? new TextEncoder().encode(content)
      : content
  } catch {
    return undefined
  }
}

/**
 * Write a working-tree file through the same adapter.
 */
export async function writeWorkdirFile(
  workspaceHandle: FileSystemDirectoryHandle,
  filepath: string,
  content: Uint8Array,
): Promise<void> {
  const fs = getFs(workspaceHandle)
  const parent = filepath.includes('/')
    ? filepath.slice(0, filepath.lastIndexOf('/'))
    : ''

  if (parent.length > 0) {
    await fs.promises.mkdir(`/${parent}`)
  }

  await fs.promises.writeFile(`/${filepath}`, content)
}

export async function deleteWorkdirFile(
  workspaceHandle: FileSystemDirectoryHandle,
  filepath: string,
): Promise<void> {
  const fs = getFs(workspaceHandle)

  try {
    await fs.promises.unlink(`/${filepath}`)
  } catch {
    /* the file may already be absent */
  }
}

/**
 * Stage exact content that may differ from the working tree: transiently
 * write the desired content to the file, git.add() it, then restore the
 * working-tree content. This powers "stage selected lines".
 */
export async function stageExactContent(
  workspaceHandle: FileSystemDirectoryHandle,
  filepath: string,
  stagedContent: Uint8Array,
  workingTreeContent: Uint8Array,
): Promise<void> {
  const fs = getFs(workspaceHandle)

  try {
    await fs.promises.writeFile(`/${filepath}`, stagedContent)
    await git.add({ fs, dir: GIT_DIR, gitdir: GIT_METADATA_DIR, filepath })
  } finally {
    await fs.promises.writeFile(`/${filepath}`, workingTreeContent)
  }
}


export async function initializeRepository(
    workspaceHandle: FileSystemDirectoryHandle,
    initialBranch = 'main',
  ): Promise<void> {
    const fs = getFs(workspaceHandle)
  
    const branchName = validateBranchName(initialBranch)
  
    const snapshot = await getGitRepositorySnapshot(workspaceHandle)
  
    if (snapshot.isRepository) {
      throw new Error(
        'The current workspace is already a Git repository.',
      )
    }
  
    await git.init({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
    })
  
    /*
     * git.init() creates HEAD. Repoint it to the desired unborn initial branch
     * so the first commit creates refs/heads/main rather than a legacy default.
     */
    await git.writeRef({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      ref: 'HEAD',
      value: `refs/heads/${branchName}`,
      symbolic: true,
      force: true,
    })
  }
  
  export async function listLocalBranches(
    workspaceHandle: FileSystemDirectoryHandle,
  ): Promise<GitBranch[]> {
    await ensureRepository(workspaceHandle)
  
    const fs = getFs(workspaceHandle)
  
    const [branches, currentBranch] = await Promise.all([
      git.listBranches({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
      }),
  
      git.currentBranch({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        fullname: false,
      }),
    ])
  
    return branches
      .sort((left, right) => left.localeCompare(right))
      .map((name) => ({
        name,
        current: name === currentBranch,
      }))
  }
  
  export async function createBranch(
    workspaceHandle: FileSystemDirectoryHandle,
    branchName: string,
    options?: {
      checkout?: boolean
    },
  ): Promise<void> {
    await ensureRepository(workspaceHandle)
    await ensureInitialCommit(workspaceHandle)
  
    const fs = getFs(workspaceHandle)
    const ref = validateBranchName(branchName)
  
    await git.branch({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      ref,
      checkout: false,
    })

    /*
     * git.branch({ checkout: true }) only repoints HEAD. Materialize the new
     * branch explicitly so the index and working tree match it too.
     */
    if (options?.checkout ?? false) {
      await git.checkout({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        ref,
      })
    }
  }

  /**
   * Create a local branch from a specific starting point (e.g. a remote
   * tracking ref like "origin/feature-x") and optionally check it out.
   */
  export async function createBranchFrom(
    workspaceHandle: FileSystemDirectoryHandle,
    branchName: string,
    startPoint: string,
    options?: {
      checkout?: boolean
    },
  ): Promise<void> {
    await ensureRepository(workspaceHandle)
    await ensureInitialCommit(workspaceHandle)

    const fs = getFs(workspaceHandle)
    const ref = validateBranchName(branchName)

    await git.branch({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      ref,
      object: startPoint,
      checkout: false,
    })

    /*
     * git.branch({ checkout: true }) only repoints HEAD, so a branch created
     * from a different start point would keep the old working tree. Check the
     * branch out to apply its tree.
     */
    if (options?.checkout ?? false) {
      await ensureCleanWorkingTree(workspaceHandle)

      await git.checkout({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        ref,
      })
    }
  }

  /**
   * Remote-tracking branch names (without the "origin/" prefix), from the
   * local refs of the last fetch.
   */
  export async function listRemoteBranches(
    workspaceHandle: FileSystemDirectoryHandle,
    remote: string,
  ): Promise<string[]> {
    await ensureRepository(workspaceHandle)

    const fs = getFs(workspaceHandle)

    try {
      return await git.listBranches({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        remote,
      })
    } catch {
      return []
    }
  }
  
  export async function switchBranch(
    workspaceHandle: FileSystemDirectoryHandle,
    branchName: string,
  ): Promise<void> {
    await ensureRepository(workspaceHandle)
    await ensureInitialCommit(workspaceHandle)
    await ensureCleanWorkingTree(workspaceHandle)
  
    const fs = getFs(workspaceHandle)
    const ref = validateBranchName(branchName)
  
    await git.checkout({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      ref,
    })
  }
  
  export async function deleteLocalBranch(
    workspaceHandle: FileSystemDirectoryHandle,
    branchName: string,
  ): Promise<void> {
    await ensureRepository(workspaceHandle)
    await ensureCleanWorkingTree(workspaceHandle)
  
    const fs = getFs(workspaceHandle)
    const ref = validateBranchName(branchName)
  
    const currentBranch = await git.currentBranch({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      fullname: false,
    })
  
    if (ref === currentBranch) {
      throw new Error(
        'Switch to another branch before deleting the current branch.',
      )
    }
  
    await git.deleteBranch({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      ref,
    })
  }
  
  /**
   * Merge an arbitrary ref (local branch, remote-tracking branch, or commit)
   * into the checked-out branch.
   */
  async function mergeRefIntoCurrent(
    workspaceHandle: FileSystemDirectoryHandle,
    theirs: string,
    options: {
      author?: {
        name: string
        email: string
      }
      label: string
      message?: string
      fastForwardOnly?: boolean
    },
  ): Promise<GitMergeResult> {
    await ensureRepository(workspaceHandle)
    await ensureInitialCommit(workspaceHandle)
    await ensureCleanWorkingTree(workspaceHandle)

    const mergeState = await getMergeState(workspaceHandle)

    if (mergeState.inProgress) {
      throw new Error(
        'A merge is already in progress. Resolve and commit it, or abort the merge first.',
      )
    }

    const fs = getFs(workspaceHandle)
    const branch = await git.currentBranch({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      fullname: false,
    })

    if (branch == null) {
      throw new Error('Check out a branch before merging.')
    }

    let theirsOid: string

    try {
      theirsOid = await git.resolveRef({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        ref: theirs,
      })
    } catch {
      throw new Error(`"${options.label}" does not exist.`)
    }

    const message =
      options.message != null && options.message.trim().length > 0
        ? options.message.trim()
        : `Merge branch '${options.label}' into ${branch}`

    try {
      const result = await git.merge({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        ours: branch,
        theirs,
        fastForward: true,
        fastForwardOnly: options.fastForwardOnly ?? false,
        abortOnConflict: false,
        author: options.author,
        message,
      })

      /*
       * isomorphic-git moves the branch ref but leaves the index and working
       * tree at the pre-merge commit. Check the branch out again to apply the
       * merged tree, otherwise the next commit would silently revert it.
       */
      if (!result.alreadyMerged) {
        await git.checkout({
          fs,
          dir: GIT_DIR,
          gitdir: GIT_METADATA_DIR,
          ref: branch,
          force: true,
        })
      }

      return {
        kind: result.alreadyMerged
          ? 'already-merged'
          : result.fastForward
            ? 'fast-forward'
            : 'merge-commit',
        branch,
        oid: result.oid,
      }
    } catch (error) {
      if (!(error instanceof git.Errors.MergeConflictError)) {
        throw error
      }

      /*
       * Keep the conflict markers isomorphic-git wrote to the working tree.
       * Recording the other parent lets the next successful commit become a
       * real merge commit (see createCommit).
       */
      await writeMetadataFile(
        workspaceHandle,
        MERGE_HEAD_FILE,
        `${theirsOid}\n`,
      )
      await writeMetadataFile(workspaceHandle, MERGE_MSG_FILE, `${message}\n`)
      await writeMergeConflicts(workspaceHandle, error.data.filepaths)

      return {
        kind: 'conflict',
        branch,
        files: error.data.filepaths,
      }
    }
  }

  /**
   * Merge a local branch into the current branch. Fast-forwards when possible,
   * otherwise creates a merge commit. Conflicts are left in the working tree
   * with MERGE_HEAD set so createCommit() can finish the merge with the right
   * parents.
   */
  export async function mergeBranch(
    workspaceHandle: FileSystemDirectoryHandle,
    branchName: string,
    input: {
      author: {
        name: string
        email: string
      }
      message?: string
    },
  ): Promise<GitMergeResult> {
    await ensureRepository(workspaceHandle)
    await ensureInitialCommit(workspaceHandle)

    const fs = getFs(workspaceHandle)
    const ref = validateBranchName(branchName)

    const [branch, branches] = await Promise.all([
      git.currentBranch({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        fullname: false,
      }),

      git.listBranches({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
      }),
    ])

    if (branch == null) {
      throw new Error('Check out a branch before merging.')
    }

    if (branch === ref) {
      throw new Error(`"${ref}" is already the current branch.`)
    }

    if (!branches.includes(ref)) {
      throw new Error(`Branch "${ref}" does not exist.`)
    }

    return mergeRefIntoCurrent(workspaceHandle, `refs/heads/${ref}`, {
      author: input.author,
      label: ref,
      message: input.message,
    })
  }

  /**
   * Abort an in-progress merge: restore the current branch's tree and remove
   * the merge markers.
   */
  export async function abortMerge(
    workspaceHandle: FileSystemDirectoryHandle,
  ): Promise<void> {
    await ensureRepository(workspaceHandle)

    const mergeState = await getMergeState(workspaceHandle)

    if (!mergeState.inProgress) {
      throw new Error('There is no merge in progress.')
    }

    const fs = getFs(workspaceHandle)
    const branch = await git.currentBranch({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      fullname: false,
    })

    if (branch == null) {
      throw new Error('Check out a branch before aborting the merge.')
    }

    await git.checkout({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      ref: branch,
      force: true,
    })

    await removeMergeMarkers(workspaceHandle)
  }

  async function stageWorkdirPath(
    workspaceHandle: FileSystemDirectoryHandle,
    filepath: string,
  ): Promise<void> {
    const fs = getFs(workspaceHandle)
    const content = await readWorkdirFile(workspaceHandle, filepath)

    if (content == null) {
      try {
        await git.remove({
          fs,
          dir: GIT_DIR,
          gitdir: GIT_METADATA_DIR,
          filepath,
        })
      } catch {
        /* the path may already be absent from the index */
      }

      return
    }

    await git.add({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      filepath,
    })
  }

  async function removeConflictPath(
    workspaceHandle: FileSystemDirectoryHandle,
    filepath: string,
  ): Promise<void> {
    const conflicts = await readMergeConflicts(workspaceHandle)
    const remaining = conflicts.filter((candidate) => candidate !== filepath)

    if (remaining.length === conflicts.length) {
      return
    }

    if (remaining.length === 0) {
      await removeMetadataFile(workspaceHandle, MERGE_CONFLICTS_FILE)

      return
    }

    await writeMergeConflicts(workspaceHandle, remaining)
  }

  /**
   * Resolve one conflicted file by taking the current side, the incoming
   * side, or the contents already in the working tree ("mark resolved").
   */
  export async function resolveConflict(
    workspaceHandle: FileSystemDirectoryHandle,
    filepath: string,
    side: GitConflictSide,
  ): Promise<void> {
    await ensureRepository(workspaceHandle)

    if (filepath.length === 0 || isGitMetadataPath(filepath)) {
      throw new Error('That path cannot be resolved.')
    }

    const mergeState = await getMergeState(workspaceHandle)

    if (!mergeState.inProgress) {
      throw new Error('There is no merge in progress.')
    }

    if (side === 'resolved') {
      await stageWorkdirPath(workspaceHandle, filepath)
      await removeConflictPath(workspaceHandle, filepath)

      return
    }

    const oid =
      side === 'current' ? await getHeadCommit(workspaceHandle) : mergeState.theirs

    if (oid == null) {
      throw new Error('The merge parent could not be read.')
    }

    const blob = await readBlobAt(workspaceHandle, oid, filepath)

    if (blob == null) {
      await deleteWorkdirFile(workspaceHandle, filepath)
    } else {
      await writeWorkdirFile(workspaceHandle, filepath, blob)
    }

    await stageWorkdirPath(workspaceHandle, filepath)
    await removeConflictPath(workspaceHandle, filepath)
  }

  export async function getRecentCommits(
    workspaceHandle: FileSystemDirectoryHandle,
    depth = 20,
    options?: {
        filepath?: string
      },
  ): Promise<GitCommitSummary[]> {
    await ensureRepository(workspaceHandle)
  
    const fs = getFs(workspaceHandle)
    const filepath = options?.filepath
  
    try {
      const commits = await git.log({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        ref: 'HEAD',
        depth,
   
        /*
         * isomorphic-git walks the history graph and keeps only commits whose
         * tree contains the given path (like "git log -- <path>"), which is
         * the basis for the per-file timeline view.
         */
        ...(filepath != null && filepath.length > 0 ? { filepath } : {}),
      })
  
      return commits.map((entry) => ({
        oid: entry.oid,
        message: entry.commit.message.trim(),
        authorName: entry.commit.author.name,
        authorEmail: entry.commit.author.email,
        timestamp: entry.commit.author.timestamp,
      }))
    } catch {
      /*
       * An initialized repository with no initial commit has no log yet.
       */
      return []
    }
  }

  /**
   * Ahead/behind counts for the current branch vs its configured upstream,
   * mirroring the "N↓ M↑" sync status shown in desktop VS Code. Counts are
   * computed locally from the last known remote refs (like VS Code between
   * fetches); they are capped by history depth for performance.
   */
  export async function getSyncStatus(
    workspaceHandle: FileSystemDirectoryHandle,
    depth = 100,
  ): Promise<GitSyncStatus> {
    const fs = getFs(workspaceHandle)

    const branch = await git.currentBranch({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      fullname: false,
    })

    if (branch == null || branch.length === 0) {
      return {
        ahead: 0,
        behind: 0,
      }
    }

    const empty: GitSyncStatus = {
      ahead: 0,
      behind: 0,
    }

    /*
     * Read branch.<name>.remote and branch.<name>.merge like the real Git
     * integration does; fall back to pushing/pulling "origin/<branch>" when
     * the branch has no explicit tracking configuration.
     */
    let remoteName: string | undefined
    let mergeRef: string | undefined

    try {
      remoteName = (await git.getConfig({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        path: `branch.${branch}.remote`,
      })) || undefined
    } catch {
      remoteName = undefined
    }

    try {
      mergeRef = (await git.getConfig({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        path: `branch.${branch}.merge`,
      })) || undefined
    } catch {
      mergeRef = undefined
    }

    const upstream =
      remoteName != null && remoteName !== '.'
        ? `refs/remotes/${remoteName}/${branch}`
        : undefined

    if (upstream == null) {
      return empty
    }
    
    let localCommits: Awaited<ReturnType<typeof git.log>>
    let upstreamCommits: Awaited<ReturnType<typeof git.log>>

    try {
      ;[localCommits, upstreamCommits] = await Promise.all([
        git.log({
          fs,
          dir: GIT_DIR,
          gitdir: GIT_METADATA_DIR,
          ref: `refs/heads/${branch}`,
          depth,
        }),
        git.log({
          fs,
          dir: GIT_DIR,
          gitdir: GIT_METADATA_DIR,
          ref: upstream,
          depth,
        }),
      ])
    } catch {
      /*
       * The upstream ref does not exist yet (never pushed), which VS Code
       * displays as "publish branch" rather than ahead/behind numbers.
       */
      return { ...empty, upstream }
    }

    const upstreamOids = new Set(
      upstreamCommits.map((entry) => entry.oid),
    )
    const localOids = new Set(
      localCommits.map((entry) => entry.oid),
    )

    return {
      upstream,
   
      ahead: localCommits.filter(
        (entry) => !upstreamOids.has(entry.oid),
      ).length,
   
      behind: upstreamCommits.filter(
        (entry) => !localOids.has(entry.oid),
      ).length,
    }
  }

  /**
   * Read a single committed blob ("open revision"). Returns undefined when the
   * path did not exist in the given commit.
   */
  export async function readBlobAt(
    workspaceHandle: FileSystemDirectoryHandle,
    commitId: string,
    filepath: string,
  ): Promise<Uint8Array | undefined> {
    await ensureRepository(workspaceHandle)

    const fs = getFs(workspaceHandle)

    try {
      const result = await git.readBlob({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        oid: commitId,
        filepath,
      })

      return result.blob
    } catch {
      return undefined
    }
  }

  /**
   * Resolve the HEAD commit SHA. "Unborn HEAD" (initialized repository with
   * no commits) resolves to undefined.
   */
  export async function getHeadCommit(
    workspaceHandle: FileSystemDirectoryHandle,
  ): Promise<string | undefined> {
    await ensureRepository(workspaceHandle)

    const fs = getFs(workspaceHandle)

    try {
      return await git.resolveRef({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        ref: 'HEAD',
      })
    } catch {
      return undefined
    }
  }

  /**
   * Discard working-tree changes on the given paths, restoring them to the
   * HEAD state ("git checkout -- <path>"), and delete untracked files. This
   * is what desktop VS Code's per-file "Discard Changes" action does.
   */
  export async function discardPaths(
    workspaceHandle: FileSystemDirectoryHandle,
    paths: string[],
  ): Promise<void> {
    await ensureRepository(workspaceHandle)

    const fs = getFs(workspaceHandle)

    for (const path of paths) {
      const matrix = (await git.statusMatrix({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        refresh: true,

        filter: (filepath) => filepath === path,
      })) as Array<[string, number, number, number]>

      const entry = matrix[0]
      const workdir = entry?.[2] ?? 0
      const stage = entry?.[3] ?? 0

      if (workdir === 0 && stage === 0) {
        continue
      }

      if (stage === 0) {
        // Untracked file: discard deletes the file outright.
        await fs.promises.unlink(path)

        continue
      }

      const head = entry?.[1] ?? 0

      /*
       * If the change is staged, it must be unstaged first so the index
       * matches HEAD before restoring the worktree (desktop VS Code resets
       * to HEAD, which includes unstaging).
       */
      if (head !== stage) {
        await git.resetIndex({
          fs,
          dir: GIT_DIR,
          gitdir: GIT_METADATA_DIR,
          filepath: path,
        })
      }

      await git.checkout({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        ref: 'HEAD',
        force: true,
        filepaths: [path],
      })
    }
  }

  export async function listRemotes(
    workspaceHandle: FileSystemDirectoryHandle,
  ): Promise<GitRemote[]> {
    await ensureRepository(workspaceHandle)

    const fs = getFs(workspaceHandle)

    const remotes = await git.listRemotes({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
    })

    return remotes.map((entry) => ({
      name: entry.remote,
      url: entry.url,
    }))
  }

  export async function getRemoteUrl(
    workspaceHandle: FileSystemDirectoryHandle,
    remoteName: string,
  ): Promise<string | undefined> {
    await ensureRepository(workspaceHandle)

    const fs = getFs(workspaceHandle)

    try {
      return await git.getConfig({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        path: `remote.${remoteName}.url`,
      })
    } catch {
      return undefined
    }
  }

  export async function addRemote(
    workspaceHandle: FileSystemDirectoryHandle,
    remoteName: string,
    remoteUrl: string,
  ): Promise<void> {
    await ensureRepository(workspaceHandle)

    const name = remoteName.trim()

    if (name.length === 0) {
      throw new Error('A remote name is required.')
    }

    if (!/^[A-Za-z0-9._-]+$/.test(name)) {
      throw new Error(
        'The remote name may only contain letters, digits, ".", "_" and "-".',
      )
    }

    const url = validateRemoteUrl(remoteUrl)

    const fs = getFs(workspaceHandle)

    await git.addRemote({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      remote: name,
      url,
    })
  }

  export async function deleteRemote(
    workspaceHandle: FileSystemDirectoryHandle,
    remoteName: string,
  ): Promise<void> {
    await ensureRepository(workspaceHandle)

    const fs = getFs(workspaceHandle)

    await git.deleteRemote({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      remote: remoteName,
    })
  }

  function validateRemoteUrl(value: string): string {
    const url = value.trim()

    if (url.length === 0) {
      throw new Error('A remote URL is required.')
    }

    let parsed: URL

    try {
      parsed = new URL(url)
    } catch {
      throw new Error(
        'The remote URL must be an absolute HTTPS (or HTTP localhost) URL.',
      )
    }

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(
        'Only HTTPS remote URLs are supported in the browser.',
      )
    }

    return url
  }

  async function createOnAuth(
    credentialsProvider: GitCredentialsProvider,
  ): Promise<(url: string) => Promise<GitCredentials>> {
    return async (url) => {
      try {
        return await credentialsProvider(url)
      } catch {
        /*
         * Returning undefined lets isomorphic-git fall back to anonymous
         * access for public repositories.
         */
        return {}
      }
    }
  }

  export async function cloneRepository(
    workspaceHandle: FileSystemDirectoryHandle,
    remoteUrl: string,
    options?: {
      credentialsProvider?: GitCredentialsProvider
      depth?: number
      ref?: string
    },
  ): Promise<string> {
    const url = validateRemoteUrl(remoteUrl)

    const fs = getFs(workspaceHandle)

    const onAuth =
      options?.credentialsProvider != null
        ? await createOnAuth(options.credentialsProvider)
        : undefined

    await git.clone({
      fs,
      http: gitHttp,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      url,
      ref: options?.ref,
      depth: options?.depth,
      singleBranch: true,
      noCheckout: false,
      onAuth,
      
    })

    return url
  }

  export async function fetchRemote(
    workspaceHandle: FileSystemDirectoryHandle,
    remoteName: string,
    options?: {
      credentialsProvider?: GitCredentialsProvider
    },
  ): Promise<GitRemoteSyncResult> {
    await ensureRepository(workspaceHandle)

    const url = await getRemoteUrl(workspaceHandle, remoteName)

    if (url == null) {
      throw new Error(`Remote "${remoteName}" is not configured.`)
    }

    const fs = getFs(workspaceHandle)

    const onAuth =
      options?.credentialsProvider != null
        ? await createOnAuth(options.credentialsProvider)
        : undefined

    await git.fetch({
      http: gitHttp,
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      remote: remoteName,
      url,
      onAuth,
      
    })

    return {
      remote: remoteName,
      url,
    }
  }

  export async function pullRemote(
    workspaceHandle: FileSystemDirectoryHandle,
    remoteName: string,
    options?: {
      credentialsProvider?: GitCredentialsProvider
      fastForwardOnly?: boolean
      allowMerge?: boolean
      getAuthor?: () => Promise<
        | {
            name: string
            email: string
          }
        | undefined
      >
    },
  ): Promise<GitPullResult> {
    await ensureRepository(workspaceHandle)
    await ensureInitialCommit(workspaceHandle)

    const fetched = await fetchRemote(workspaceHandle, remoteName, options)

    const fs = getFs(workspaceHandle)
    const branch = await git.currentBranch({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      fullname: false,
    })

    if (branch == null) {
      throw new Error('The repository has no current branch to pull into.')
    }

    const remoteRef = `refs/remotes/${remoteName}/${branch}`
    const message = `Merge remote-tracking branch '${remoteName}/${branch}' into ${branch}`

    try {
      /*
       * Try a fast-forward first: it needs no commit author and covers the
       * common "remote is ahead" case.
       */
      const merge = await mergeRefIntoCurrent(workspaceHandle, remoteRef, {
        fastForwardOnly: true,
        label: `${remoteName}/${branch}`,
        message,
      })

      return {
        ...fetched,
        fetchedRef: `refs/heads/${branch}`,
        strategy:
          merge.kind === 'already-merged' || merge.kind === 'fast-forward'
            ? 'fast-forward'
            : 'merge',
        merge,
      }
    } catch (error) {
      if (
        options?.fastForwardOnly ||
        !options?.allowMerge ||
        !(error instanceof git.Errors.FastForwardError)
      ) {
        throw error
      }

      const author = await options.getAuthor?.()

      if (author == null) {
        throw new Error('Merging a diverged branch requires a commit author.')
      }

      const merge = await mergeRefIntoCurrent(workspaceHandle, remoteRef, {
        author,
        fastForwardOnly: false,
        label: `${remoteName}/${branch}`,
        message,
      })

      return {
        ...fetched,
        fetchedRef: `refs/heads/${branch}`,
        strategy: 'merge',
        merge,
      }
    }
  }

  async function ensureStashIdentity(
    workspaceHandle: FileSystemDirectoryHandle,
    author: {
      name: string
      email: string
    },
  ): Promise<void> {
    const fs = getFs(workspaceHandle)

    /*
     * isomorphic-git's stash implementation reads the commit identity from
     * the repository config, unlike commit() which accepts an author object.
     */
    await git.setConfig({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      path: 'user.name',
      value: author.name,
    })
    await git.setConfig({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      path: 'user.email',
      value: author.email,
    })
  }

  export async function createStash(
    workspaceHandle: FileSystemDirectoryHandle,
    input: {
      author: {
        name: string
        email: string
      }
      message?: string
    },
  ): Promise<void> {
    await ensureRepository(workspaceHandle)
    await ensureInitialCommit(workspaceHandle)

    const mergeState = await getMergeState(workspaceHandle)

    if (mergeState.inProgress) {
      throw new Error(
        'Commit or abort the merge before stashing changes.',
      )
    }

    const snapshot = await getGitRepositorySnapshot(workspaceHandle)
    const tracked = snapshot.entries.filter(
      (entry) => entry.status !== 'untracked' && entry.status !== 'conflicted',
    )

    if (tracked.length === 0) {
      throw new Error('There are no tracked changes to stash.')
    }

    await ensureStashIdentity(workspaceHandle, input.author)

    const fs = getFs(workspaceHandle)

    await git.stash({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      op: 'push',
      message: input.message?.trim() ?? '',
    })
  }

  export async function listStashes(
    workspaceHandle: FileSystemDirectoryHandle,
  ): Promise<GitStashEntry[]> {
    await ensureRepository(workspaceHandle)

    const fs = getFs(workspaceHandle)

    try {
      const entries = await git.stash({
        fs,
        dir: GIT_DIR,
        gitdir: GIT_METADATA_DIR,
        op: 'list',
      })

      if (!Array.isArray(entries)) {
        return []
      }

      return entries.map((label, index) => ({
        index,
        label: String(label),
      }))
    } catch {
      return []
    }
  }

  export async function applyStash(
    workspaceHandle: FileSystemDirectoryHandle,
    refIdx = 0,
    options?: {
      pop?: boolean
    },
  ): Promise<void> {
    await ensureRepository(workspaceHandle)
    await ensureInitialCommit(workspaceHandle)
    await ensureNoTrackedChanges(workspaceHandle)

    const fs = getFs(workspaceHandle)

    await git.stash({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      op: options?.pop ? 'pop' : 'apply',
      refIdx,
    })
  }

  export async function dropStash(
    workspaceHandle: FileSystemDirectoryHandle,
    refIdx = 0,
  ): Promise<void> {
    await ensureRepository(workspaceHandle)

    const fs = getFs(workspaceHandle)

    await git.stash({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      op: 'drop',
      refIdx,
    })
  }

  export async function clearStashes(
    workspaceHandle: FileSystemDirectoryHandle,
  ): Promise<void> {
    await ensureRepository(workspaceHandle)

    const fs = getFs(workspaceHandle)

    await git.stash({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      op: 'clear',
    })
  }

  export async function pushRemote(
    workspaceHandle: FileSystemDirectoryHandle,
    remoteName: string,
    options?: {
      credentialsProvider?: GitCredentialsProvider
      force?: boolean
    },
  ): Promise<GitRemoteSyncResult> {
    await ensureRepository(workspaceHandle)
    await ensureInitialCommit(workspaceHandle)

    const url = await getRemoteUrl(workspaceHandle, remoteName)

    if (url == null) {
      throw new Error(`Remote "${remoteName}" is not configured.`)
    }

    const fs = getFs(workspaceHandle)
    const branch = await git.currentBranch({
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      fullname: false,
    })

    if (branch == null) {
      throw new Error('The repository has no current branch to push.')
    }

    const onAuth =
      options?.credentialsProvider != null
        ? await createOnAuth(options.credentialsProvider)
        : undefined

    await git.push({
      http: gitHttp,
      fs,
      dir: GIT_DIR,
      gitdir: GIT_METADATA_DIR,
      remote: remoteName,
      url,
      ref: branch,
      remoteRef: branch,
      force: options?.force ?? false,
      onAuth,
      
    })

    return {
      remote: remoteName,
      url,
      pushedRef: `refs/heads/${branch}`,
    }
  }