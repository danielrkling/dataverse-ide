import type { ExtensionDefinition } from "./kernel.js";

/*
 * Single source of truth for the IDE's in-house extensions.
 *
 * Each definition carries the manifest identity, lazy module loader, and
 * kernel policy (activation timeout / README flag). Placeholder manifests,
 * the Extensions view entries, enablement checks and activation all derive
 * from this list.
 *
 * To add a feature: create src/extensions/<feature>/extension.ts exporting
 * `default` as an IdeExtension, then add a definition here.
 */
export const extensionDefinitions: readonly ExtensionDefinition[] = [
  {
    id: "proxy",
    publisher: "dataverse-ide",
    name: "dataverse-ide-proxy",
    displayName: "Dataverse IDE Proxy",
    description:
      "Pass-through HTTP proxy for AI chat, Git, and other extensions (Power Automate, Azure Functions, and similar endpoints).",
    load: () => import("./proxy/extension.js"),
  },
  {
    id: "git",
    publisher: "dataverse",
    name: "dataverse-git",
    displayName: "Dataverse IDE Git",
    description: "Browser-based Git status integration for Dataverse IDE.",
    load: () => import("./git/extension.js"),
  },
  {
    id: "dataverse",
    publisher: "dataverse-ide",
    name: "dataverse-ide-dataverse",
    displayName: "Dataverse IDE Dataverse",
    description: "Web resource upload, schema provisioning, and settings management.",
    load: () => import("./dataverse/extension.js"),
  },
  {
    id: "esbuild",
    publisher: "dataverse-ide",
    name: "dataverse-ide-esbuild",
    displayName: "Dataverse IDE esbuild",
    description: "esbuild-wasm bundling for workspace files.",
    load: () => import("./esbuild/extension.js"),
  },
  {
    id: "html",
    publisher: "dataverse-ide",
    name: "dataverse-ide-html",
    displayName: "Dataverse IDE HTML",
    description: "Inline local scripts, stylesheets, SVGs and assets into self-contained HTML.",
    load: () => import("./html/extension.js"),
  },
  {
    id: "node-runtime",
    publisher: "dataverse-ide",
    name: "dataverse-ide-node-runtime",
    displayName: "Dataverse IDE Node Runtime",
    description: "Run JavaScript/TypeScript files against the workspace filesystem directly.",
    load: () => import("./node-runtime/extension.js"),
  },
  {
    id: "chat-bridge",
    publisher: "dataverse-ide",
    name: "dataverse-ide-chat-bridge",
    displayName: "Dataverse IDE Chat Bridge",
    description:
      "One clipboard workflow for external chat: context, READ requests, patches and deletions.",
    load: () => import("./chat-bridge/extension.js"),
  },
  {
    id: "terminal",
    publisher: "dataverse-ide",
    name: "dataverse-ide-terminal",
    displayName: "Dataverse IDE Terminal",
    description: "Browser shell backed by just-bash and the workspace filesystem.",
    load: () => import("./terminal/extension.js"),
  },
  {
    id: "npm",
    publisher: "dataverse-ide",
    name: "dataverse-ide-npm",
    displayName: "Dataverse IDE npm",
    description: "Install and manage npm packages in the workspace.",
    load: () => import("./npm/extension.js"),
  },
  {
    id: "gitlab",
    publisher: "dataverse-ide",
    name: "dataverse-ide-gitlab",
    displayName: "Dataverse IDE GitLab",
    description: "Clone projects and manage merge requests, issues and pipelines for GitLab.",
    load: () => import("./gitlab/extension.js"),
  },
  {
    id: "tailwind",
    publisher: "dataverse-ide",
    name: "dataverse-ide-tailwind",
    displayName: "Dataverse IDE Tailwind",
    description: "Compile Tailwind CSS for the workspace.",
    load: () => import("./tailwind/extension.js"),
  },
  {
    id: "welcome",
    publisher: "dataverse-ide",
    name: "dataverse-ide-welcome",
    displayName: "Dataverse IDE Welcome",
    description: "Landing page describing the IDE's features and extensions.",
    load: () => import("./welcome/extension.js"),
  },
  {
    id: "markdown",
    publisher: "dataverse-ide",
    name: "dataverse-ide-markdown",
    displayName: "Dataverse IDE Markdown",
    description: "DOM-based Markdown preview that does not require webviews or service workers.",
    load: () => import("./markdown/extension.js"),
  },
  {
    id: "ai-chat",
    publisher: "dataverse-ide",
    name: "dataverse-ide-ai-chat",
    displayName: "Dataverse IDE AI Chat",
    description:
      "Workspace agent with a sidebar view and editor tab, powered by any OpenAI-compatible endpoint.",
    load: () => import("./ai-chat/extension.js"),
  },
  {
    id: "vsix",
    publisher: "dataverse-ide",
    name: "dataverse-ide-vsix",
    displayName: "Dataverse IDE VSIX Installer",
    description: "Install and manage browser extensions from .vsix files.",
    load: () => import("./vsix/extension.js"),
  },
];
