/// <reference lib="webworker" />

import { createOpfsWorkspaceFs } from "../node-runtime/opfsWorkspace.js";
import {
  installPackages,
  type NpmDependencySection,
  type DirectInstallOptions,
} from "./installCore.js";

type NpmWorkerIncoming = {
  type: "install";
  mirrorRoot: FileSystemDirectoryHandle;
  options: DirectInstallOptions;
  section: NpmDependencySection;
};

type NpmWorkerOutgoing =
  | { type: "progress"; message: string }
  | { type: "done"; result: Awaited<ReturnType<typeof installPackages>> }
  | { type: "error"; message: string; name?: string };

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.addEventListener("message", (event: MessageEvent<NpmWorkerIncoming>) => {
  const message = event.data;

  if (message.type !== "install") {
    return;
  }

  void (async () => {
    try {
      const workspace = createOpfsWorkspaceFs(message.mirrorRoot, { writable: true });
      const result = await installPackages(
        {
          readFile: (path) => workspace.readBytes(path),
          writeFile: (path, content) => workspace.writeFile(path, content),
          ensureDirectory: (path) => workspace.createDirectory(path),
        },
        {
          ...message.options,
          onProgress: (text) =>
            scope.postMessage({ type: "progress", message: text } satisfies NpmWorkerOutgoing),
        },
        message.section,
      );

      scope.postMessage({ type: "done", result } satisfies NpmWorkerOutgoing);
    } catch (error) {
      scope.postMessage({
        type: "error",
        name: error instanceof Error ? error.name : undefined,
        message: error instanceof Error ? error.message : String(error),
      } satisfies NpmWorkerOutgoing);
    }
  })();
});
