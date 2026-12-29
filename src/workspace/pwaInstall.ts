import * as vscode from "vscode";

import { contributeCommandManifest } from "../extensions/api.js";

const COMMAND_INSTALL_APP = "dataverseIde.app.install";

type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
};

type PwaInstallWindow = typeof window & {
  __dataverseIdeInstallPrompt?: BeforeInstallPromptEvent;
};

function getInstallPrompt(): BeforeInstallPromptEvent | undefined {
  return (window as PwaInstallWindow).__dataverseIdeInstallPrompt;
}

function isStandalone(): boolean {
  try {
    return window.matchMedia("(display-mode: standalone)").matches;
  } catch {
    return false;
  }
}

export async function ensurePwaInstallSupport(): Promise<vscode.Disposable> {
  await contributeCommandManifest({
    id: "pwa-install",
    displayName: "Dataverse IDE App Install",
    description: "Install Dataverse IDE as a standalone app and expose Start Menu shortcuts.",
    commands: [
      {
        command: COMMAND_INSTALL_APP,
        title: "Dataverse IDE: Install App",
      },
    ],
  });

  const command = vscode.commands.registerCommand(COMMAND_INSTALL_APP, async () => {
    const prompt = getInstallPrompt();

    if (isStandalone()) {
      void vscode.window.showInformationMessage(
        "Dataverse IDE is already running as an installed app. To refresh Start Menu shortcuts, uninstall and reinstall it from your browser's Apps settings.",
      );
      return;
    }

    if (prompt == null) {
      void vscode.window.showInformationMessage(
        "Install is not available from this page yet. Use your browser's Apps / Install this site as an app menu. If Dataverse IDE is already installed, uninstall and reinstall it to refresh Start Menu shortcuts.",
      );
      return;
    }

    try {
      await prompt.prompt();
      const choice = await prompt.userChoice.catch(() => undefined);
      (window as PwaInstallWindow).__dataverseIdeInstallPrompt = undefined;

      if (choice?.outcome === "accepted") {
        void vscode.window.showInformationMessage("Installing Dataverse IDE app…");
      } else {
        void vscode.window.showInformationMessage(
          "App installation was dismissed. You can install it later from your browser's Apps menu.",
        );
      }
    } catch (error) {
      void vscode.window.showErrorMessage(
        `Could not start app installation: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  });

  return new vscode.Disposable(() => command.dispose());
}
