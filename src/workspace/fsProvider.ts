import {
  createHTMLFileSystemProvider,
  registerCustomProvider,
  type HTMLFileSystemProvider,
} from "@codingame/monaco-vscode-files-service-override";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import type * as vscode from "vscode";
import { MirrorWorkspaceFileSystemProvider } from "./mirrorWorkspaceProvider.js";
import type { MirrorSession } from "./mirrorRuntime.js";

export let provider: HTMLFileSystemProvider;
export let workspaceFileSystemProvider: MirrorWorkspaceFileSystemProvider;
export let rootUri: vscode.Uri;

/*
 * Mount a mirrored workspace: all files live in the OPFS mirror directory, so
 * no overlay/prefix router is needed. The provider reports writes back to the
 * sync engine for unsynced status and background write-back, and receives
 * change notifications after pulls.
 */
export function workspaceRootPathForName(name: string): string {
  const cleaned = name.replace(/[\\/]+/g, "-").trim();

  return `/${cleaned.length > 0 ? cleaned : "workspace"}`;
}

export function workspaceRootUriForName(name: string): vscode.Uri {
  return URI.from({
    scheme: "file",
    path: workspaceRootPathForName(name),
  });
}

export async function openMirroredWorkspace(session: MirrorSession): Promise<vscode.Uri> {
  const realFs = createHTMLFileSystemProvider();

  const storageRootUri = await realFs.registerDirectoryHandle(session.mirrorHandle);
  rootUri = workspaceRootUriForName(session.record.name);

  const workspaceFs = new MirrorWorkspaceFileSystemProvider(
    rootUri.path,
    storageRootUri.path,
    realFs,
    (relativePath, kind) => {
      session.engine.recordMirrorMutation(relativePath, kind);
    },
  );

  session.engine.setMirrorChangeNotifier((paths, kind) => {
    workspaceFs.notifyPaths(paths, kind);
  });

  workspaceFileSystemProvider = workspaceFs;

  registerCustomProvider("file", workspaceFs);

  provider = realFs;

  return rootUri;
}

export async function ensureWorkspacePermission(
  handle: FileSystemDirectoryHandle,
): Promise<boolean> {
  const options: FileSystemHandlePermissionDescriptor = {
    mode: "readwrite",
  };

  try {
    const currentPermission = await handle.queryPermission(options);

    if (currentPermission === "granted") {
      return true;
    }

    /*
     * Call only from a user click handler.
     */
    return (await handle.requestPermission(options)) === "granted";
  } catch {
    return false;
  }
}
