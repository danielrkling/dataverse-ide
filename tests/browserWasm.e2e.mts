/*
 * Browser E2E matrix for the workspace wasm runtime and esbuild plugin host.
 *
 * Run: npx tsx tests/browserWasm.e2e.mts
 *
 * Starts Vite, opens a fresh Chromium context, creates a browser workspace,
 * installs real wasm packages through the in-browser npm installer, and runs
 * an esbuild script config that exercises:
 *   - @swc/wasm (fs-loaded wasm)
 *   - sql.js (Emscripten)
 *   - @solidjs/compiler-wasm32-wasi
 *   - @tailwindcss/oxide-wasm32-wasi scanFiles() and scan()
 *   - general worker_threads Worker script messaging
 *
 * Requires network access to registry.npmjs.org and a Chromium/Chrome binary
 * (set CHROME_PATH to override auto-detection).
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer as createNetServer } from "node:net";

import { chromium } from "playwright-core";
import { createServer } from "vite";

const WASM_PACKAGES = [
  "@swc/wasm",
  "sql.js",
  "@solidjs/compiler-wasm32-wasi",
  "@tailwindcss/oxide-wasm32-wasi",
];

function findChromiumExecutable(): string | undefined {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter((candidate): candidate is string => candidate != null && candidate.length > 0);

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  try {
    const bundled = chromium.executablePath();
    return existsSync(bundled) ? bundled : undefined;
  } catch {
    return undefined;
  }
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address == null || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate a local port.")));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

const packageJson = JSON.stringify(
  {
    name: "wasm-e2e-workspace",
    version: "0.1.0",
    private: true,
    devDependencies: Object.fromEntries(WASM_PACKAGES.map((name) => [name, "latest"])),
  },
  null,
  2,
);

const appSource = `import { render } from "@solidjs/web";

interface Props {
  name: string;
}

export default function App(props: Props) {
  return <div class="bg-sky-700 text-white">Hello {props.name}</div>;
}

console.log(render(() => <App name="wasm matrix" />, document.body));
`;

const workerScript = `
const { parentPort, workerData } = require("node:worker_threads");

parentPort.on("message", (message) => {
  parentPort.postMessage({
    doubled: workerData.value * 2,
    echoed: message.ping,
  });
});
`;

const esbuildConfig = `import { readFileSync, promises as fsPromises } from "node:fs";
import { Worker } from "node:worker_threads";
import * as swc from "@swc/wasm";
import initSqlJs from "sql.js";
import { transform as solidTransform } from "@solidjs/compiler-wasm32-wasi";
import * as oxide from "@tailwindcss/oxide-wasm32-wasi";

function assert(condition, message) {
  if (!condition) {
    throw new Error("[wasm-matrix] " + message);
  }
}

export default async function () {
  const swcOut = swc.transformSync("const value: number = 41 + 1;", {
    jsc: { parser: { syntax: "typescript" } },
  });
  assert(!swcOut.code.includes(": number"), "@swc/wasm did not strip TypeScript");

  await fsPromises.readFile("node_modules/sql.js/dist/sql-wasm.wasm");
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run("CREATE TABLE items (id INTEGER, name TEXT); INSERT INTO items VALUES (1, 'sql-ok');");
  const rows = db.exec("SELECT id, name FROM items;");
  db.close();
  assert(rows[0].values[0][1] === "sql-ok", "sql.js query failed");

  const source = readFileSync("src/app.tsx", "utf8");
  const solid = solidTransform(source, { filename: "src/app.tsx" });
  assert(/template|createComponent/.test(solid.code), "Solid wasm transform failed");

  const scanner = new oxide.Scanner({ sources: [] });
  const candidates = scanner.scanFiles([{ content: source, extension: "tsx" }]);
  assert(candidates.includes("bg-sky-700"), "Tailwind scanFiles missed bg-sky-700: " + JSON.stringify(candidates));

  const globScanner = new oxide.Scanner({
    sources: [{ base: "/", pattern: "src/**/*.tsx", negated: false }],
  });
  const globCandidates = globScanner.scan();
  assert(globCandidates.includes("bg-sky-700"), "Tailwind scan() missed bg-sky-700: " + JSON.stringify(globCandidates));

  const worker = new Worker("src/worker-script.js", { workerData: { value: 21 } });
  const workerResult = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("[wasm-matrix] worker timed out")), 8000);
    worker.once("message", (message) => {
      clearTimeout(timer);
      resolve(message);
    });
    worker.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    worker.postMessage({ ping: "hello" });
  });
  await worker.terminate();
  assert(workerResult.doubled === 42, "workerData mismatch: " + JSON.stringify(workerResult));
  assert(workerResult.echoed === "hello", "worker message mismatch: " + JSON.stringify(workerResult));

  return {
    entryPoints: ["src/app.tsx"],
    outdir: "dist-wasm-e2e",
    format: "esm",
    bundle: true,
    external: ["@solidjs/web"],
    sourcemap: false,
    plugins: [
      {
        name: "workspace-wasm-matrix",
        setup(build) {
          build.onLoad(
            { filter: /\\.tsx$/, namespace: "workspace" },
            (args) => {
              const fileSource = readFileSync(args.path, "utf8");
              const output = solidTransform(fileSource, { filename: args.path });
              return { contents: output.code ?? "", loader: "ts" };
            },
          );
        },
      },
    ],
  };
}
`;

async function runCommandPalette(
  page: import("playwright-core").Page,
  command: string,
): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    await page.keyboard.press("F1");
    await page.waitForTimeout(400);

    const input = page.getByRole("textbox", {
      name: /Type the name of a command/i,
    });

    try {
      await input.waitFor({ state: "visible", timeout: 5000 });
      await input.fill(command, { timeout: 5000 });
      await page.waitForTimeout(300);
      await page.keyboard.press("Enter");
      return;
    } catch {
      await page.waitForTimeout(400);
    }
  }

  throw new Error(`Could not run command palette entry "${command}".`);
}

async function waitForBrowserLog(
  logs: readonly string[],
  needle: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (logs.some((line) => line.includes(needle))) {
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(
    `Timed out waiting for browser log "${needle}". Recent logs:\n${logs.slice(-40).join("\n")}`,
  );
}

async function verifyHangWatchdog(
  page: import("playwright-core").Page,
  baseUrl: string,
  browserLogs: string[],
): Promise<void> {
  browserLogs.length = 0;
  const workspace = (await page.evaluate(`(async () => {
    const mirror = await import("/src/workspace/mirrorRuntime.ts");
    const handleFs = await import("/src/workspace/handleFs.ts");
    const session = await mirror.createBrowserOnlyMirroredWorkspace({
      name: "wasm-hang-" + Date.now(),
    });
    const root = session.mirrorHandle;
    const encoder = new TextEncoder();
    await handleFs.writeHandleFile(
      root,
      "esbuild.config.ts",
      encoder.encode("while (true) { /* deliberate hang */ }\\n"),
    );
    return session.record.id;
  })()`)) as string;

  await page.goto("about:blank");
  await page.goto(`${baseUrl}#/workspace/${workspace.replace(/^mirror:/, "")}`, {
    waitUntil: "load",
  });
  await page.waitForFunction(
    () => {
      const text = document.body.innerText.replace(/\u00a0/g, " ");
      return text.includes("esbuild.config.ts") && text.includes("esbuild:");
    },
    undefined,
    { timeout: 90_000, polling: 100 },
  );
  await waitForBrowserLog(browserLogs, 'Extension "esbuild" activated.', 90_000);
  await page.waitForTimeout(500);
  await page.bringToFront();
  await runCommandPalette(page, ">esbuild: Build Configured Entries");

  await page.waitForFunction(
    () => {
      const text = document.body.innerText.replace(/\u00a0/g, " ");
      return text.includes("config load timed out after 20000ms");
    },
    undefined,
    { timeout: 50_000, polling: 250 },
  );

  /* The timed-out compiler worker must restart and accept the next config. */
  await page.evaluate(`(async () => {
    const mirror = await import("/src/workspace/mirrorRuntime.ts");
    const handleFs = await import("/src/workspace/handleFs.ts");
    const root = mirror.getActiveMirrorSession().mirrorHandle;
    const encoder = new TextEncoder();
    await handleFs.writeHandleFile(
      root,
      "src/app.tsx",
      encoder.encode("console.log('recovered');\\n"),
    );
    await handleFs.writeHandleFile(
      root,
      "esbuild.config.ts",
      encoder.encode(
        "export default { entryPoints: ['src/app.tsx'], outdir: 'dist-recovered', format: 'esm', bundle: true };\\n",
      ),
    );
  })()`);

  await runCommandPalette(page, ">esbuild: Build Configured Entries");

  await page.waitForFunction(
    () => document.body.innerText.replace(/\u00a0/g, " ").includes("Built src/app.tsx"),
    undefined,
    { timeout: 30_000, polling: 100 },
  );

  /* Config load errors must come back promptly instead of timing out. */
  await page.evaluate(`(async () => {
    const mirror = await import("/src/workspace/mirrorRuntime.ts");
    const handleFs = await import("/src/workspace/handleFs.ts");
    const root = mirror.getActiveMirrorSession().mirrorHandle;
    const encoder = new TextEncoder();
    await handleFs.writeHandleFile(
      root,
      "esbuild.config.ts",
      encoder.encode('export default async function () { throw new Error("config boom"); }\\n'),
    );
  })()`);

  await runCommandPalette(page, ">esbuild: Build Configured Entries");

  await page.waitForFunction(
    () => {
      const text = document.body.innerText.replace(/\u00a0/g, " ");
      return text.includes("config boom") || text.includes("Build failed");
    },
    undefined,
    { timeout: 10_000, polling: 100 },
  );

  console.log("browser wasm hang watchdog: ok");
}

async function verifyWorkerDataverseApi(
  page: import("playwright-core").Page,
  baseUrl: string,
  browserLogs: string[],
  apiHits: Array<{ method?: string; cookie?: string; odata?: string }>,
): Promise<void> {
  browserLogs.length = 0;
  apiHits.length = 0;
  await page.context().addCookies([{ name: "session", value: "abc123", url: baseUrl }]);

  const result = (await page.evaluate(`(async () => {
    const mirror = await import("/src/workspace/mirrorRuntime.ts");
    const handleFs = await import("/src/workspace/handleFs.ts");
    const { createModuleWorker } = await import("/src/util/moduleWorker.ts");
    const session = await mirror.createBrowserOnlyMirroredWorkspace({
      name: "worker-api-e2e-" + Date.now(),
    });
    const root = session.mirrorHandle;
    const encoder = new TextEncoder();
    const script = [
      'console.log("worker-api-start");',
      'const headers = { Accept: "application/json", "OData-MaxVersion": "4.0", "OData-Version": "4.0" };',
      'const response = await fetch("/api/data/v9.2/WhoAmI", { headers, credentials: "include" });',
      'console.log("fetch", response.status, await response.text());',
      'const xhrResult = await new Promise((resolve, reject) => {',
      '  const xhr = new XMLHttpRequest();',
      '  xhr.open("GET", "/api/data/v9.2/WhoAmI");',
      '  xhr.setRequestHeader("OData-MaxVersion", "4.0");',
      '  xhr.onload = () => resolve(xhr.status + ":" + xhr.responseText);',
      '  xhr.onerror = () => reject(new Error("xhr failed: " + xhr.status));',
      '  xhr.send();',
      '});',
      'console.log("xhr", xhrResult);',
    ].join("\\n");
    await handleFs.writeHandleFile(root, "scripts/worker-api.js", encoder.encode(script));
    const worker = createModuleWorker("/src/extensions/node-runtime/worker.ts", {
      name: "dataverse-api-worker",
    });
    const messages = [];
    const done = new Promise((resolve) => {
      worker.addEventListener("message", (event) => {
        messages.push(event.data);
        if (event.data?.type === "exit") resolve(event.data);
      });
    });
    worker.addEventListener("error", (event) => {
      messages.push({ type: "error", message: event.message });
      resolve({ type: "error" });
    });
    worker.postMessage({
      type: "run",
      runId: 1,
      mirrorRoot: root,
      entryPath: "scripts/worker-api.js",
      level: "trusted",
      fsCache: "lazy",
      baseUrl: document.baseURI,
      consoleToOutputChannel: false,
      prefixConsole: false,
    });
    const timeout = new Promise((resolve) => setTimeout(() => resolve({ type: "timeout" }), 15000));
    const exit = await Promise.race([done, timeout]);
    worker.terminate();
    return { exit, messages };
  })()`)) as {
    exit: { type: string; exitCode?: number };
    messages: Array<{ type: string; data?: string; message?: string }>;
  };

  const stdout = result.messages
    .filter((message) => message.type === "stdout")
    .map((message) => message.data ?? "")
    .join("");
  const stderr = result.messages
    .filter((message) => message.type === "stderr")
    .map((message) => message.data ?? "")
    .join("");

  assert.equal(
    result.exit.type,
    "exit",
    `Worker Dataverse API call did not finish: ${JSON.stringify(result.messages)}`,
  );
  assert.equal(result.exit.exitCode, 0, `Worker API script failed:\n${stdout}\n${stderr}`);
  assert.match(stdout, /fetch 200 .*"UserId":"user-1"/);
  assert.match(stdout, /xhr 200:.*"UserId":"user-1"/);
  assert.ok(apiHits.length >= 2, `Expected fetch and XHR API hits, got ${apiHits.length}`);
  assert.ok(
    apiHits.every(
      (hit) =>
        hit.method === "GET" && hit.cookie?.includes("session=abc123") && hit.odata === "4.0",
    ),
    `API requests did not carry expected cookies/headers: ${JSON.stringify(apiHits)}`,
  );

  console.log("browser worker Dataverse API fetch + XHR: ok");
}

async function verifyRolldownAndFormatter(
  page: import("playwright-core").Page,
  baseUrl: string,
  browserLogs: string[],
): Promise<void> {
  browserLogs.length = 0;
  const setup = (await page.evaluate(`(async () => {
    const mirror = await import("/src/workspace/mirrorRuntime.ts");
    const handleFs = await import("/src/workspace/handleFs.ts");
    const session = await mirror.createBrowserOnlyMirroredWorkspace({
      name: "rolldown-e2e-" + Date.now(),
    });
    const root = session.mirrorHandle;
    const encoder = new TextEncoder();
    const writeText = async (filePath, content) => {
      await handleFs.writeHandleFile(root, filePath, encoder.encode(content));
    };

    await writeText(
      "package.json",
      JSON.stringify({ name: "rolldown-e2e", version: "0.1.0", private: true }, null, 2),
    );
    await writeText("src/entry.js", 'import { message } from "./dep.js";\\nconsole.log(message);\\n');
    await writeText("src/dep.js", 'export const message = "rolldown-wasm-ok";\\n');
    await writeText("src/app.ts", 'console.log("package-check");\\n');
    await writeText(
      "esbuild.config.ts",
      [
        "export default async function () {",
        '  console.log("[rolldown-e2e] importing oxc_fmt");',
        '  const { format } = await import("@wasm-fmt/oxc_fmt");',
        '  console.log("[rolldown-e2e] oxc_fmt imported");',
        '  const { rolldown } = await import("rolldown");',
        '  console.log("[rolldown-e2e] rolldown imported");',
        '  const formatted = format(\\'const foo  =  "bar"\\', "index.js");',
        '  console.log("[rolldown-e2e] formatted", JSON.stringify(formatted));',
        "  if (!formatted.includes('const foo = \\"bar\\"')) {",
        '    throw new Error("[rolldown-e2e] Oxc formatter output mismatch: " + JSON.stringify(formatted));',
        "  }",
        '  console.log("[rolldown-e2e] calling rolldown");',
        '  const bundle = await rolldown({ input: "/src/entry.js" });',
        '  console.log("[rolldown-e2e] bundle created");',
        '  const { output } = await bundle.generate({ format: "esm" });',
        '  console.log("[rolldown-e2e] generated");',
        "  const code = output",
        '    .map((item) => (item.type === "chunk" ? item.code : ""))',
        '    .join("\\\\n");',
        '  await bundle.close();',
        "  if (!code.includes('rolldown-wasm-ok')) {",
        '    throw new Error("[rolldown-e2e] Rolldown output missing marker: " + code.slice(0, 240));',
        "  }",
        '  return { entryPoints: ["src/app.ts"], outdir: "dist-package-check", format: "esm", bundle: true };',
        "}",
        "",
      ].join("\\n"),
    );

    const { installPackages } = await import("/src/extensions/npm/installCore.ts");
    const installed = await installPackages(
      {
        readFile: (filePath) => handleFs.readHandleFile(root, filePath),
        writeFile: (filePath, content) =>
          handleFs.writeHandleFile(root, filePath, content).then(() => undefined),
        ensureDirectory: (dirPath) =>
          handleFs.ensureHandleDirectory(root, dirPath).then(() => undefined),
      },
      {
        specs: ["rolldown", "@wasm-fmt/oxc_fmt"],
        save: false,
        onProgress: () => {},
      },
      "devDependencies",
    );

    return { id: session.record.id, installed: installed.installed };
  })()`)) as { id: string; installed: string[] };

  assert(
    setup.installed.includes("@rolldown/binding-wasm32-wasi"),
    `Rolldown wasm binding was not installed: ${JSON.stringify(setup.installed)}`,
  );
  assert(
    !setup.installed.some(
      (name) => name.startsWith("@rolldown/binding-") && !name.includes("wasm32"),
    ),
    `Native Rolldown bindings should be skipped in the browser: ${JSON.stringify(setup.installed)}`,
  );

  await page.goto("about:blank");
  await page.goto(`${baseUrl}#/workspace/${setup.id.replace(/^mirror:/, "")}`, {
    waitUntil: "load",
  });
  await page.waitForFunction(
    () => {
      const text = document.body.innerText.replace(/\u00a0/g, " ");
      return text.includes("esbuild.config.ts") && text.includes("esbuild:");
    },
    undefined,
    { timeout: 90_000, polling: 100 },
  );
  await waitForBrowserLog(browserLogs, 'Extension "esbuild" activated.', 90_000);
  await page.waitForTimeout(500);

  await runCommandPalette(page, ">esbuild: Build Configured Entries");
  await page.waitForFunction(
    () => {
      const text = document.body.innerText.replace(/\u00a0/g, " ");
      return text.includes("Built src/app.ts") || text.includes("Build failed");
    },
    undefined,
    { timeout: 90_000, polling: 100 },
  );

  const status = (await page.evaluate(
    `document.body.innerText.replace(/\\u00a0/g, " ").split("\\n").filter((line) => /esbuild:|Build failed|Built /i.test(line)).join("\\n")`,
  )) as string;

  assert(
    status.includes("Built src/app.ts"),
    `Rolldown/Oxc formatter build failed:\n${status}\n\n${browserLogs.slice(-40).join("\n")}`,
  );

  console.log("browser rolldown + oxc formatter: ok");
}

async function verifyTailwindCliWorkspace(page: import("playwright-core").Page): Promise<void> {
  const result = (await page.evaluate(`(async () => {
    const mirror = await import("/src/workspace/mirrorRuntime.ts");
    const handleFs = await import("/src/workspace/handleFs.ts");
    const { createModuleWorker } = await import("/src/util/moduleWorker.ts");
    const { installPackages } = await import("/src/extensions/npm/installCore.ts");
    const { startFsBroker, canUseFsBroker } = await import("/src/extensions/node-runtime/fsBrokerHost.ts");

    const session = await mirror.createBrowserOnlyMirroredWorkspace({
      name: "tailwind-cli-e2e-" + Date.now(),
    });
    const root = session.mirrorHandle;
    const encoder = new TextEncoder();
    const writeText = (filePath, content) =>
      handleFs.writeHandleFile(root, filePath, encoder.encode(content));

    await writeText(
      "package.json",
      JSON.stringify({ name: "tailwind-cli-e2e", version: "0.1.0", private: true }, null, 2),
    );
    await writeText("src/input.css", '@import "tailwindcss";\\n');
    await writeText("src/app.html", '<div class="text-red-500 p-4">Hello</div>\\n');

    const installed = await installPackages(
      {
        readFile: (filePath) => handleFs.readHandleFile(root, filePath),
        writeFile: (filePath, content) =>
          handleFs.writeHandleFile(root, filePath, content).then(() => undefined),
        ensureDirectory: (dirPath) =>
          handleFs.ensureHandleDirectory(root, dirPath).then(() => undefined),
      },
      {
        specs: ["@tailwindcss/cli", "tailwindcss"],
        save: false,
        onProgress: () => {},
      },
      "devDependencies",
    );

    const runCli = async (broker) => {
      const worker = createModuleWorker("/src/extensions/node-runtime/worker.ts", {
        name: "tailwind-cli-worker",
      });
      const messages = [];
      const done = new Promise((resolve) => {
        worker.addEventListener("message", (event) => {
          messages.push(event.data);
          if (event.data?.type === "exit") resolve(event.data);
        });
      });
      worker.postMessage({
        type: "run",
        runId: 1,
        mirrorRoot: root,
        fsBrokerSab: broker?.sab,
        entryPath: "node_modules/@tailwindcss/cli/dist/index.mjs",
        argv: ["-i", "src/input.css", "-o", "dist/out.css"],
        level: "trusted",
        fsCache: "lazy",
        baseUrl: document.baseURI,
        consoleToOutputChannel: false,
        prefixConsole: false,
      });
      const timeout = new Promise((resolve) =>
        setTimeout(() => resolve({ type: "timeout" }), 45000),
      );
      const exit = await Promise.race([done, timeout]);
      worker.terminate();

      let css = null;
      try {
        css = new TextDecoder().decode(
          await handleFs.readHandleFile(root, "dist/out.css"),
        );
      } catch {}

      return { exit, messages, css };
    };

    const lazy = await runCli(undefined);
    const broker = canUseFsBroker() ? await startFsBroker(root, true) : undefined;
    const brokered = await runCli(broker);
    broker?.worker.terminate();

    return {
      brokerUsed: broker != null,
      installed: installed.installed,
      lazy,
      brokered,
    };
  })()`)) as {
    brokerUsed: boolean;
    installed: string[];
    lazy: {
      exit: { type: string; exitCode?: number };
      messages: Array<{ type: string; data?: string; line?: string }>;
      css: string | null;
    };
    brokered: {
      exit: { type: string; exitCode?: number };
      messages: Array<{ type: string; data?: string; line?: string }>;
      css: string | null;
    };
  };

  const formatMessages = (
    messages: Array<{ type: string; data?: string; line?: string }>,
  ): string =>
    messages
      .filter(
        (message) =>
          message.type === "stdout" || message.type === "stderr" || message.type === "log",
      )
      .map((message) => message.data ?? message.line ?? "")
      .join("");

  assert(
    result.installed.includes("lightningcss-wasm"),
    `Tailwind CLI install did not include lightningcss-wasm: ${JSON.stringify(result.installed)}`,
  );
  assert(
    result.installed.includes("@tailwindcss/oxide-wasm32-wasi"),
    `Tailwind CLI install did not include oxide wasm: ${JSON.stringify(result.installed)}`,
  );
  assert.equal(
    result.lazy.exit.type,
    "exit",
    `Tailwind CLI (lazy) did not finish:\n${formatMessages(result.lazy.messages)}`,
  );
  assert.equal(
    result.lazy.exit.exitCode,
    0,
    `Tailwind CLI (lazy) failed:\n${formatMessages(result.lazy.messages)}`,
  );
  assert(
    result.lazy.css?.includes(".text-red-500") === true,
    `Tailwind CLI (lazy) output missing utility:\n${formatMessages(result.lazy.messages)}`,
  );
  assert.equal(
    result.brokered.exit.type,
    "exit",
    `Tailwind CLI (broker) did not finish:\n${formatMessages(result.brokered.messages)}`,
  );
  assert.equal(
    result.brokered.exit.exitCode,
    0,
    `Tailwind CLI (broker) failed:\n${formatMessages(result.brokered.messages)}`,
  );
  assert(
    result.brokered.css?.includes(".text-red-500") === true,
    `Tailwind CLI (broker) output missing utility:\n${formatMessages(result.brokered.messages)}`,
  );

  console.log(`browser Tailwind CLI workspace (broker=${result.brokerUsed}): ok`);
}

async function main(): Promise<void> {
  const chrome = findChromiumExecutable();

  if (chrome == null) {
    throw new Error(
      "No Chromium/Chrome executable found. Set CHROME_PATH or install a Chromium browser.",
    );
  }

  const apiHits: Array<{ method?: string; cookie?: string; odata?: string }> = [];
  const port = await getFreePort();
  const vite = await createServer({
    server: {
      host: "127.0.0.1",
      port,
      strictPort: true,
    },
    logLevel: "warn",
    plugins: [
      {
        name: "mock-dataverse-api",
        configureServer(server) {
          server.middlewares.use("/api/data/v9.2/WhoAmI", (request, response) => {
            apiHits.push({
              method: request.method,
              cookie: request.headers.cookie,
              odata: request.headers["odata-maxversion"] as string | undefined,
            });
            response.setHeader("Content-Type", "application/json");
            response.end(JSON.stringify({ UserId: "user-1", OrganizationId: "org-1" }));
          });
        },
      },
    ],
  });

  await vite.listen();
  const baseUrl = `http://127.0.0.1:${port}/`;
  const browser = await chromium.launch({
    executablePath: chrome,
    headless: true,
    args: ["--disable-dev-shm-usage"],
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const page = await context.newPage();
    page.setDefaultTimeout(120_000);

    const browserLogs: string[] = [];
    page.on("console", (message) => {
      const text = message.text();
      browserLogs.push(`[${message.type()}] ${text}`);
      if (
        /\[wasm-matrix\]|\[rolldown-e2e\]|\[esbuild\].*(failed|timed out)|activation timed out/i.test(
          text,
        )
      ) {
        console.log("  browser:", text.slice(0, 300));
      }
    });
    page.on("pageerror", (error) => {
      browserLogs.push(`[pageerror] ${error.message}`);
    });

    await page.goto(baseUrl, { waitUntil: "load" });

    const setupScript = `(async () => {
      const packageJsonText = ${JSON.stringify(packageJson)};
      const appText = ${JSON.stringify(appSource)};
      const workerText = ${JSON.stringify(workerScript)};
      const configText = ${JSON.stringify(esbuildConfig)};
      const specs = ${JSON.stringify(WASM_PACKAGES)};
      const mirror = await import("/src/workspace/mirrorRuntime.ts");
      const handleFs = await import("/src/workspace/handleFs.ts");
      const session = await mirror.createBrowserOnlyMirroredWorkspace({
        name: "wasm-e2e-" + Date.now(),
      });
      const root = session.mirrorHandle;
      const encoder = new TextEncoder();
      const writeText = async (filePath, content) => {
        await handleFs.writeHandleFile(root, filePath, encoder.encode(content));
      };

      await writeText("package.json", packageJsonText);
      await writeText("src/app.tsx", appText);
      await writeText("src/worker-script.js", workerText);
      await writeText("esbuild.config.ts", configText);

      const { installPackages } = await import("/src/extensions/npm/installCore.ts");
      const progress = [];
      const installed = await installPackages(
        {
          readFile: (filePath) => handleFs.readHandleFile(root, filePath),
          writeFile: (filePath, content) =>
            handleFs.writeHandleFile(root, filePath, content).then(() => undefined),
          ensureDirectory: (dirPath) =>
            handleFs.ensureHandleDirectory(root, dirPath).then(() => undefined),
        },
        {
          specs,
          save: false,
          onProgress: (message) => {
            if (progress.length < 4 || /Installed|failed/i.test(message)) {
              progress.push(message);
            }
          },
        },
        "devDependencies",
      );

      return {
        id: session.record.id,
        installed: installed.installed,
        progress,
      };
    })()`;

    const workspace = (await page.evaluate(setupScript)) as {
      id: string;
      installed: string[];
      progress: string[];
    };

    console.log(`workspace created; installed ${workspace.installed.length} packages`);

    const workspaceUrl = `${baseUrl}#/workspace/${workspace.id.replace(/^mirror:/, "")}`;

    await page.goto("about:blank");
    await page.goto(workspaceUrl, { waitUntil: "load" });

    await page.waitForFunction(
      () => {
        const text = document.body.innerText.replace(/\u00a0/g, " ");
        return text.includes("esbuild.config.ts") && text.includes("esbuild:");
      },
      undefined,
      { timeout: 90_000, polling: 100 },
    );

    /* Give extensions (including esbuild prewarming its wasm worker pool) time to activate. */
    await page.waitForFunction(
      () => document.body.innerText.replace(/\u00a0/g, " ").includes("esbuild:"),
      undefined,
      { timeout: 90_000, polling: 100 },
    );
    await waitForBrowserLog(browserLogs, 'Extension "esbuild" activated.', 90_000);
    await page.waitForTimeout(500);

    await runCommandPalette(page, ">esbuild: Build Configured Entries");

    try {
      await page.waitForFunction(
        () => {
          const text = document.body.innerText.replace(/\u00a0/g, " ");
          return (
            text.includes("Built src/app.tsx") ||
            text.includes("Build failed") ||
            text.includes("activation timed out")
          );
        },
        undefined,
        { timeout: 60_000, polling: 100 },
      );
    } catch (error) {
      const pageText = await page.evaluate(`document.body.innerText.slice(-4000)`);
      console.error("E2E wait failure page text:\n", pageText);
      console.error("E2E recent browser logs:\n", browserLogs.slice(-80).join("\n"));
      throw error;
    }

    const statusText = (await page.evaluate(`(() => {
      const text = document.body.innerText.replace(/\\u00a0/g, " ");
      const lines = text.split("\\n").filter((line) => /esbuild:|Build failed|Built /i.test(line));
      return lines.join("\\n");
    })()`)) as string;

    assert(
      statusText.includes("Built src/app.tsx"),
      `Browser wasm build did not succeed:\n${statusText}\n\nRecent logs:\n${browserLogs
        .slice(-30)
        .join("\n")}`,
    );

    const outputText = (await page.evaluate(`(async () => {
      const mirror = await import("/src/workspace/mirrorRuntime.ts");
      const root = mirror.getActiveMirrorSession().mirrorHandle;
      const dist = await root.getDirectoryHandle("dist-wasm-e2e");
      const file = await dist.getFileHandle("app.js");
      return (await file.getFile()).text();
    })()`)) as string;

    assert(
      outputText.includes("template") || outputText.includes("createComponent"),
      "Built output did not include the Solid wasm transform.",
    );
    assert(
      !outputText.includes("interface Props"),
      "Built output still contains TypeScript syntax.",
    );

    /* Verify the loader did not silently skip the matrix assertions. */
    assert(browserLogs.every((line) => !line.includes("[wasm-matrix]")));
    assert(browserLogs.every((line) => !line.includes("Tarball integrity check failed")));

    console.log("browser wasm E2E matrix: ok");

    await verifyWorkerDataverseApi(page, baseUrl, browserLogs, apiHits);
    await verifyRolldownAndFormatter(page, baseUrl, browserLogs);
    await verifyTailwindCliWorkspace(page);
    await verifyHangWatchdog(page, baseUrl, browserLogs);
    await context.close();
  } finally {
    await browser.close();
    await vite.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
