/*
 * Host facade for the Git service.
 *
 * Real workspaces use a tracked FileSystemDirectoryHandle backed by
 * vscode.workspace.fs; those calls run in the Git worker. Lightweight
 * test handles fall back to running the core directly.
 */

import type * as serviceCore from "./serviceCore.js";
import type { GitCredentials } from "./serviceCore.js";
import { isVscodeFsHandle } from "../../workspace/vscodeHandle.js";
import { callGitService, configureGitWorker } from "./workerClient.js";

export type * from "./serviceCore.js";

let currentMetadataDirectoryName = ".git";
let currentProxyUrl: string | undefined;

export function getGitMetadataDirectoryName(): string {
  return currentMetadataDirectoryName;
}

export function normalizeGitMetadataDirectoryName(name: string | undefined): string {
  const trimmed = name?.trim();

  return trimmed == null ||
    trimmed.length === 0 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
    ? ".git"
    : trimmed;
}

export function configureGitMetadataDirectoryName(name: string | undefined): void {
  currentMetadataDirectoryName = normalizeGitMetadataDirectoryName(name);
  configureGitWorker({
    metadataDirectoryName: currentMetadataDirectoryName,
    proxyUrl: currentProxyUrl,
  });
}

export function configureGitProxyUrl(proxyUrl: string | undefined): void {
  currentProxyUrl = proxyUrl;
  configureGitWorker({
    metadataDirectoryName: currentMetadataDirectoryName,
    proxyUrl: currentProxyUrl,
  });
}

/* Retained for callers that still import it; proxy config uses configureGitProxyUrl. */
export function configureGitHttpClient(_http: unknown): void {}

const REMOTE_METHODS = new Set(["cloneRepository", "fetchRemote", "pullRemote", "pushRemote"]);

async function dispatch(
  method: string,
  workspaceHandle: FileSystemDirectoryHandle,
  args: unknown[],
): Promise<unknown> {
  if (!isVscodeFsHandle(workspaceHandle)) {
    const core = await import("./serviceCore.js");
    const fn = (core as unknown as Record<string, unknown>)[method] as
      | ((...parameters: unknown[]) => Promise<unknown>)
      | undefined;

    if (fn == null) {
      throw new Error(`Unknown git service method: ${method}`);
    }

    return fn.call(core, workspaceHandle, ...args);
  }

  let forwardedArgs = args;
  let callbacks: {
    credentialsProvider?: (url: string) => Promise<GitCredentials>;
    getAuthor?: () => Promise<{ name: string; email: string } | undefined>;
  } = {};

  if (REMOTE_METHODS.has(method) && args[1] != null && typeof args[1] === "object") {
    const options = { ...(args[1] as Record<string, unknown>) };

    if (typeof options.credentialsProvider === "function") {
      callbacks.credentialsProvider = options.credentialsProvider as (url: string) => Promise<GitCredentials>;
    }

    if (typeof options.getAuthor === "function") {
      callbacks.getAuthor = options.getAuthor as () => Promise<{ name: string; email: string } | undefined>;
    }

    options.hasCredentialsProvider = callbacks.credentialsProvider != null;
    options.hasGetAuthor = callbacks.getAuthor != null;
    delete options.credentialsProvider;
    delete options.getAuthor;
    forwardedArgs = [args[0], options, ...args.slice(2)];
  }

  return callGitService(method, forwardedArgs, callbacks);
}

export const getMergeState = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("getMergeState", workspaceHandle, args)) as unknown as typeof serviceCore.getMergeState;

export const getGitRepositorySnapshot = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("getGitRepositorySnapshot", workspaceHandle, args)) as unknown as typeof serviceCore.getGitRepositorySnapshot;

export const getGitPathEntry = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("getGitPathEntry", workspaceHandle, args)) as unknown as typeof serviceCore.getGitPathEntry;

export const stagePaths = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("stagePaths", workspaceHandle, args)) as unknown as typeof serviceCore.stagePaths;

export const stageAll = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("stageAll", workspaceHandle, args)) as unknown as typeof serviceCore.stageAll;

export const unstagePaths = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("unstagePaths", workspaceHandle, args)) as unknown as typeof serviceCore.unstagePaths;

export const unstageAll = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("unstageAll", workspaceHandle, args)) as unknown as typeof serviceCore.unstageAll;

export const createCommit = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("createCommit", workspaceHandle, args)) as unknown as typeof serviceCore.createCommit;

export const checkoutCommit = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("checkoutCommit", workspaceHandle, args)) as unknown as typeof serviceCore.checkoutCommit;

export const getCurrentBranchName = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("getCurrentBranchName", workspaceHandle, args)) as unknown as typeof serviceCore.getCurrentBranchName;

export const resetBranchToCommit = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("resetBranchToCommit", workspaceHandle, args)) as unknown as typeof serviceCore.resetBranchToCommit;

export const restoreFileFromCommit = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("restoreFileFromCommit", workspaceHandle, args)) as unknown as typeof serviceCore.restoreFileFromCommit;

export const readWorkdirFile = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("readWorkdirFile", workspaceHandle, args)) as unknown as typeof serviceCore.readWorkdirFile;

export const writeWorkdirFile = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("writeWorkdirFile", workspaceHandle, args)) as unknown as typeof serviceCore.writeWorkdirFile;

export const deleteWorkdirFile = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("deleteWorkdirFile", workspaceHandle, args)) as unknown as typeof serviceCore.deleteWorkdirFile;

export const stageExactContent = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("stageExactContent", workspaceHandle, args)) as unknown as typeof serviceCore.stageExactContent;

export const initializeRepository = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("initializeRepository", workspaceHandle, args)) as unknown as typeof serviceCore.initializeRepository;

export const listLocalBranches = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("listLocalBranches", workspaceHandle, args)) as unknown as typeof serviceCore.listLocalBranches;

export const createBranch = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("createBranch", workspaceHandle, args)) as unknown as typeof serviceCore.createBranch;

export const createBranchFrom = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("createBranchFrom", workspaceHandle, args)) as unknown as typeof serviceCore.createBranchFrom;

export const listRemoteBranches = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("listRemoteBranches", workspaceHandle, args)) as unknown as typeof serviceCore.listRemoteBranches;

export const switchBranch = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("switchBranch", workspaceHandle, args)) as unknown as typeof serviceCore.switchBranch;

export const deleteLocalBranch = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("deleteLocalBranch", workspaceHandle, args)) as unknown as typeof serviceCore.deleteLocalBranch;

export const mergeBranch = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("mergeBranch", workspaceHandle, args)) as unknown as typeof serviceCore.mergeBranch;

export const abortMerge = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("abortMerge", workspaceHandle, args)) as unknown as typeof serviceCore.abortMerge;

export const resolveConflict = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("resolveConflict", workspaceHandle, args)) as unknown as typeof serviceCore.resolveConflict;

export const getRecentCommits = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("getRecentCommits", workspaceHandle, args)) as unknown as typeof serviceCore.getRecentCommits;

export const getSyncStatus = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("getSyncStatus", workspaceHandle, args)) as unknown as typeof serviceCore.getSyncStatus;

export const readBlobAt = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("readBlobAt", workspaceHandle, args)) as unknown as typeof serviceCore.readBlobAt;

export const getHeadCommit = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("getHeadCommit", workspaceHandle, args)) as unknown as typeof serviceCore.getHeadCommit;

export const discardPaths = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("discardPaths", workspaceHandle, args)) as unknown as typeof serviceCore.discardPaths;

export const listRemotes = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("listRemotes", workspaceHandle, args)) as unknown as typeof serviceCore.listRemotes;

export const getRemoteUrl = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("getRemoteUrl", workspaceHandle, args)) as unknown as typeof serviceCore.getRemoteUrl;

export const addRemote = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("addRemote", workspaceHandle, args)) as unknown as typeof serviceCore.addRemote;

export const deleteRemote = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("deleteRemote", workspaceHandle, args)) as unknown as typeof serviceCore.deleteRemote;

export const cloneRepository = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("cloneRepository", workspaceHandle, args)) as unknown as typeof serviceCore.cloneRepository;

export const fetchRemote = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("fetchRemote", workspaceHandle, args)) as unknown as typeof serviceCore.fetchRemote;

export const pullRemote = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("pullRemote", workspaceHandle, args)) as unknown as typeof serviceCore.pullRemote;

export const createStash = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("createStash", workspaceHandle, args)) as unknown as typeof serviceCore.createStash;

export const listStashes = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("listStashes", workspaceHandle, args)) as unknown as typeof serviceCore.listStashes;

export const applyStash = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("applyStash", workspaceHandle, args)) as unknown as typeof serviceCore.applyStash;

export const dropStash = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("dropStash", workspaceHandle, args)) as unknown as typeof serviceCore.dropStash;

export const clearStashes = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("clearStashes", workspaceHandle, args)) as unknown as typeof serviceCore.clearStashes;

export const pushRemote = ((workspaceHandle: FileSystemDirectoryHandle, ...args: unknown[]) =>
  dispatch("pushRemote", workspaceHandle, args)) as unknown as typeof serviceCore.pushRemote;
