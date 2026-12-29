import type * as vscodeType from "vscode";

import {
  FileChangeType,
  type FileType,
  type HTMLFileSystemProvider,
  type IFileChange,
  type IFileDeleteOptions,
  type IFileOverwriteOptions,
  type IFileSystemProviderWithFileReadWriteCapability,
  type IFileWriteOptions,
  type IStat,
  type IWatchOptions,
} from "@codingame/monaco-vscode-files-service-override";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import type { IFileReadStreamOptions } from "@codingame/monaco-vscode-api/vscode/vs/platform/files/common/files";
import type { ReadableStreamEvents } from "@codingame/monaco-vscode-api/vscode/vs/base/common/stream";
import type { CancellationToken } from "@codingame/monaco-vscode-api/vscode/vs/base/common/cancellation";

import { relativeFromUriPath } from "./mirrorModel.js";

type Listener<T> = (value: T) => void;

type DisposableLike = { dispose(): unknown };

class SimpleEmitter<T> {
  private readonly listeners = new Set<Listener<T>>();

  readonly event = (listener: Listener<T>): DisposableLike => {
    this.listeners.add(listener);

    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  };

  fire(value: T): void {
    for (const listener of [...this.listeners]) {
      listener(value);
    }
  }

  dispose(): void {
    this.listeners.clear();
  }
}

export type MirrorMutationKind = "write" | "delete";

/*
 * File provider for a mirrored workspace.
 *
 * Delegates everything to the OPFS-backed HTMLFileSystemProvider and reports
 * mutations to the mirror sync engine so the status bar and background
 * write-back stay up to date. Also fires workspace change events for pulls
 * applied directly through OPFS handles.
 */
export class MirrorWorkspaceFileSystemProvider implements IFileSystemProviderWithFileReadWriteCapability {
  private readonly changeEmitter = new SimpleEmitter<readonly IFileChange[]>();
  private readonly baseChangeDisposable: DisposableLike;

  readonly onDidChangeFile = this.changeEmitter.event;

  readonly onDidChangeCapabilities = (listener: () => void): DisposableLike =>
    this.base.onDidChangeCapabilities(listener);

  readonly capabilities;

  constructor(
    private readonly rootPath: string,
    private readonly storageRootPath: string,
    private readonly base: HTMLFileSystemProvider,
    private readonly onMutation: (relativePath: string, kind: MirrorMutationKind) => void,
  ) {
    this.capabilities = base.capabilities;
    this.baseChangeDisposable = base.onDidChangeFile((changes) => {
      this.changeEmitter.fire(
        changes.map((change) => ({
          ...change,
          resource: this.fromStorageUri(change.resource),
        })),
      );
    });
  }

  private uriFor(relativePath: string): vscodeType.Uri {
    const root = this.rootPath.replace(/\/+$/, "");

    return URI.from({
      scheme: "file",
      path: `${root}/${relativePath}`,
    });
  }

  private relativeOf(uri: vscodeType.Uri): string | undefined {
    if (uri.scheme !== "file") {
      return undefined;
    }

    const relative = relativeFromUriPath(this.rootPath, uri.path);

    return relative == null || relative.length === 0 ? undefined : relative;
  }

  /*
   * The public workspace URI uses the workspace display name, while the base
   * HTMLFileSystemProvider registers the OPFS mirror directory name (which
   * may be sanitized or carry a uniqueness suffix). Translate between them so
   * the Explorer root, title and terminal paths show the friendly name.
   */
  private toStorageUri(uri: vscodeType.Uri): vscodeType.Uri {
    if (uri.scheme !== "file") {
      return uri;
    }

    const relative = relativeFromUriPath(this.rootPath, uri.path);

    if (relative == null) {
      return uri;
    }

    const path =
      relative.length === 0
        ? this.storageRootPath
        : `${this.storageRootPath.replace(/\/+$/, "")}/${relative}`;

    return uri.with({ path });
  }

  private fromStorageUri(uri: vscodeType.Uri): vscodeType.Uri {
    if (uri.scheme !== "file") {
      return uri;
    }

    const relative = relativeFromUriPath(this.storageRootPath, uri.path);

    if (relative == null) {
      return uri;
    }

    const path =
      relative.length === 0
        ? this.rootPath
        : `${this.rootPath.replace(/\/+$/, "")}/${relative}`;

    return uri.with({ path });
  }

  private emitChange(relativePath: string, type: FileChangeType): void {
    this.changeEmitter.fire([
      {
        resource: this.uriFor(relativePath),
        type,
      },
    ]);
  }

  notifyPaths(relativePaths: readonly string[], kind: "add" | "change" | "delete"): void {
    const type =
      kind === "add"
        ? FileChangeType.ADDED
        : kind === "delete"
          ? FileChangeType.DELETED
          : FileChangeType.UPDATED;
    const changes: IFileChange[] = [];

    for (const relativePath of relativePaths) {
      if (relativePath.length === 0) {
        continue;
      }

      changes.push({ resource: this.uriFor(relativePath), type });
    }

    if (changes.length > 0) {
      this.changeEmitter.fire(changes);
    }
  }

  stat(uri: vscodeType.Uri): Promise<IStat> {
    return this.base.stat(this.toStorageUri(uri));
  }

  readdir(uri: vscodeType.Uri): Promise<[string, FileType][]> {
    return this.base.readdir(this.toStorageUri(uri));
  }

  readFile(uri: vscodeType.Uri): Promise<Uint8Array> {
    return this.base.readFile(this.toStorageUri(uri));
  }

  readFileStream(
    uri: vscodeType.Uri,
    opts: IFileReadStreamOptions,
    token: CancellationToken,
  ): ReadableStreamEvents<Uint8Array> {
    return this.base.readFileStream(this.toStorageUri(uri), opts, token);
  }

  async writeFile(
    uri: vscodeType.Uri,
    content: Uint8Array,
    opts: IFileWriteOptions,
  ): Promise<void> {
    const relative = this.relativeOf(uri);
    let existed = true;

    const storageUri = this.toStorageUri(uri);

    if (relative != null) {
      try {
        await this.base.stat(storageUri);
      } catch {
        existed = false;
      }
    }

    await this.base.writeFile(storageUri, content, opts);

    if (relative != null) {
      this.onMutation(relative, "write");
      this.emitChange(relative, existed ? FileChangeType.UPDATED : FileChangeType.ADDED);
    }
  }

  async mkdir(uri: vscodeType.Uri): Promise<void> {
    await this.base.mkdir(this.toStorageUri(uri));

    const relative = this.relativeOf(uri);

    if (relative != null) {
      this.emitChange(relative, FileChangeType.ADDED);
    }
  }

  async delete(uri: vscodeType.Uri, opts: IFileDeleteOptions): Promise<void> {
    const relative = this.relativeOf(uri);

    await this.base.delete(this.toStorageUri(uri), opts);

    if (relative != null) {
      this.onMutation(relative, "delete");
      this.emitChange(relative, FileChangeType.DELETED);
    }
  }

  async rename(
    from: vscodeType.Uri,
    to: vscodeType.Uri,
    opts: IFileOverwriteOptions,
  ): Promise<void> {
    const fromRelative = this.relativeOf(from);
    const toRelative = this.relativeOf(to);

    await this.base.rename(this.toStorageUri(from), this.toStorageUri(to), opts);

    if (fromRelative != null) {
      this.onMutation(fromRelative, "delete");
      this.emitChange(fromRelative, FileChangeType.DELETED);
    }

    if (toRelative != null) {
      this.onMutation(toRelative, "write");
      this.emitChange(toRelative, FileChangeType.ADDED);
    }
  }

  watch(uri: vscodeType.Uri, opts: IWatchOptions): DisposableLike {
    return this.base.watch(this.toStorageUri(uri), opts);
  }

  dispose(): void {
    this.baseChangeDisposable.dispose();
    this.changeEmitter.dispose();
  }
}
