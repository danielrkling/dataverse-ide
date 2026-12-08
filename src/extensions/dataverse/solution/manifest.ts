import type * as vscodeType from "vscode";

import { prettyJson, sha256Hex } from "./pure.js";

import type { SolutionManifest } from "./types.js";

export const MANIFEST_DIRECTORY = ".state";
export const LEGACY_MANIFEST_DIRECTORY = ".dataverse";
export const MANIFEST_FILE_NAME = "manifest.json";

export function manifestUri(vscode: typeof vscodeType, folderUri: vscodeType.Uri): vscodeType.Uri {
  return vscode.Uri.joinPath(folderUri, MANIFEST_DIRECTORY, MANIFEST_FILE_NAME);
}

export async function readManifest(
  vscode: typeof vscodeType,
  folderUri: vscodeType.Uri,
): Promise<SolutionManifest | undefined> {
  for (const directory of [MANIFEST_DIRECTORY, LEGACY_MANIFEST_DIRECTORY]) {
    try {
      const bytes = await vscode.workspace.fs.readFile(
        vscode.Uri.joinPath(folderUri, directory, MANIFEST_FILE_NAME),
      );
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as SolutionManifest;

      if (parsed != null && typeof parsed === "object" && parsed.files != null) {
        return parsed;
      }
    } catch {
      // Try the next location.
    }
  }

  return undefined;
}

export async function writeManifest(
  vscode: typeof vscodeType,
  folderUri: vscodeType.Uri,
  manifest: SolutionManifest,
): Promise<void> {
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(folderUri, MANIFEST_DIRECTORY));
  await vscode.workspace.fs.writeFile(
    manifestUri(vscode, folderUri),
    new TextEncoder().encode(prettyJson(manifest)),
  );
}

export async function writeManagedFile(
  vscode: typeof vscodeType,
  folderUri: vscodeType.Uri,
  relativePath: string,
  content: string,
  manifest: SolutionManifest | undefined,
  force: boolean,
): Promise<"written" | "unchanged" | "conflict"> {
  const uri = vscode.Uri.joinPath(folderUri, ...relativePath.split("/"));
  const newHash = await sha256Hex(content);
  let existing: string | undefined;

  try {
    existing = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
  } catch {
    existing = undefined;
  }

  if (existing === content) {
    await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(content));

    return "unchanged";
  }

  if (existing != null && !force) {
    const previousHash = manifest?.files[relativePath]?.hash;
    const trimmed = existing.trim();

    if (previousHash != null) {
      const currentHash = await sha256Hex(existing);

      if (currentHash !== previousHash) {
        /* Local edits with an unchanged remote file are not a pull conflict. */
        if (newHash === previousHash) {
          return "unchanged";
        }

        return "conflict";
      }
    } else if (trimmed !== "" && trimmed !== "[]" && trimmed !== "{}") {
      /* Existing authored content without pull state: do not overwrite it. */
      return "conflict";
    }
  }

  const segments = relativePath.split("/").slice(0, -1);

  if (segments.length > 0) {
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(folderUri, ...segments));
  }

  await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(content));

  return "written";
}

export async function fileHash(
  vscode: typeof vscodeType,
  uri: vscodeType.Uri,
): Promise<string | undefined> {
  try {
    const bytes = await vscode.workspace.fs.readFile(uri);

    return sha256Hex(bytes);
  } catch {
    return undefined;
  }
}
