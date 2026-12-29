import { createModuleWorker } from "../../util/moduleWorker.js";
import type * as vscodeType from "vscode";

import { getActiveMirrorSession } from "../../workspace/mirrorRuntime.js";
import {
  installPackages,
  packageNodeSegments,
  type DirectInstallOptions,
  type InstallWorkspaceFs,
  type NpmDependencySection,
  type ResolvedMap,
} from "./installCore.js";

export { packageNodeSegments };
export type { DirectInstallOptions, NpmDependencySection };

export type DirectInstallResult = {
  installed: string[];
  resolved: ResolvedMap;
};

type WorkerOutgoing =
  | { type: "progress"; message: string }
  | {
      type: "done";
      result: {
        installed: string[];
        resolvedEntries: Array<[string, import("./registry.js").ResolvedPackage]>;
        changedPaths: string[];
        createdPackageJson: boolean;
      };
    }
  | { type: "error"; message: string; name?: string };

function createVscodeFsAdapter(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
): InstallWorkspaceFs {
  const uriFor = (path: string): vscodeType.Uri =>
    vscode.Uri.joinPath(rootUri, ...path.split("/").filter((part) => part.length > 0));

  return {
    async readFile(path) {
      try {
        return await vscode.workspace.fs.readFile(uriFor(path));
      } catch {
        return undefined;
      }
    },

    async writeFile(path, content) {
      const uri = uriFor(path);
      const slash = path.lastIndexOf("/");

      if (slash > 0) {
        try {
          await vscode.workspace.fs.createDirectory(uriFor(path.slice(0, slash)));
        } catch {
          /* Directory may already exist. */
        }
      }

      await vscode.workspace.fs.writeFile(uri, content);
    },

    async ensureDirectory(path) {
      try {
        await vscode.workspace.fs.createDirectory(uriFor(path));
      } catch {
        /* Directory may already exist. */
      }
    },
  };
}

export async function directInstall(
  vscode: typeof vscodeType,
  rootUri: vscodeType.Uri,
  options: DirectInstallOptions,
  section: NpmDependencySection = "dependencies",
): Promise<DirectInstallResult> {
  const session = getActiveMirrorSession();

  if (session == null) {
    // Non-mirror test harness fallback.
    const result = await installPackages(createVscodeFsAdapter(vscode, rootUri), options, section);

    return {
      installed: result.installed,
      resolved: new Map(result.resolvedEntries),
    };
  }

  const { onProgress, ...plainOptions } = options;
  const { default: workerUrl } = await import("./worker.ts?worker&url");
  const result = await new Promise<{
    installed: string[];
    resolvedEntries: Array<[string, import("./registry.js").ResolvedPackage]>;
    changedPaths: string[];
    createdPackageJson: boolean;
  }>((resolve, reject) => {
    const worker = createModuleWorker(workerUrl, {
      name: "dataverse-npm-installer",
    });

    worker.addEventListener("message", (event: MessageEvent<WorkerOutgoing>) => {
      const message = event.data;

      if (message.type === "progress") {
        onProgress?.(message.message);
        return;
      }

      if (message.type === "done") {
        worker.terminate();
        resolve(message.result);
        return;
      }

      if (message.type === "error") {
        worker.terminate();
        const error = new Error(message.message);
        if (message.name != null) error.name = message.name;
        reject(error);
      }
    });

    worker.addEventListener("error", (event) => {
      worker.terminate();
      reject(new Error(event.message || "npm installer worker failed."));
    });

    worker.postMessage({
      type: "install",
      mirrorRoot: session.mirrorHandle,
      options: plainOptions,
      section,
    });
  });

  if (result.changedPaths.length > 0) {
    session.engine.notifyExternalMirrorChanges(result.changedPaths, "write");
  }

  if (result.createdPackageJson) {
    const packageJsonUri = vscode.Uri.joinPath(rootUri, "package.json");
    void vscode.window
      .showInformationMessage("npm: created a starter package.json in the workspace root.", "Open")
      .then((choice) => {
        if (choice === "Open") {
          void vscode.commands.executeCommand("vscode.open", packageJsonUri);
        }
      });
  }

  try {
    await vscode.commands.executeCommand("dataverseGit.refreshPaths", result.changedPaths);
  } catch {
    /* Git may be unavailable. */
  }

  return {
    installed: result.installed,
    resolved: new Map(result.resolvedEntries),
  };
}
