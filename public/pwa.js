const appUrl = new URL('./index.html', window.location.href)
const appScopeUrl = new URL('./', window.location.href)
const serviceWorkerUrl = new URL('./sw.js', window.location.href)

/*
 * Dataverse web resources do not support a .webmanifest/.json resource type.
 * Generate the browser manifest in memory instead.
 *
 * Use absolute URLs because relative URLs in a data: manifest would be resolved
 * against the data URL rather than against the Dataverse web-resource folder.
 */
const FAVORITE_WORKSPACES_STORAGE_KEY = 'dataverse-ide.favorite-workspaces'

const shortcutIcons = [
  {
    src: new URL('./icons/dataverse-ide-192.png', appScopeUrl).href,
    sizes: '192x192',
    type: 'image/png',
  },
]

/*
 * Favorites are stored in localStorage so they can be read synchronously here
 * while generating the manifest. Keep the key in sync with src/workspace/favorites.ts.
 * Shortcut updates remain install/refresh-time only; the browser owns the OS
 * Start Menu / taskbar entries.
 */
function favoriteWorkspaceShortcuts() {
  try {
    const raw = window.localStorage.getItem(FAVORITE_WORKSPACES_STORAGE_KEY)

    if (raw == null) {
      return []
    }

    const parsed = JSON.parse(raw)

    if (!Array.isArray(parsed)) {
      return []
    }

    const seen = new Set()

    return parsed
      .filter((entry) => {
        if (
          typeof entry !== 'object' ||
          entry == null ||
          typeof entry.id !== 'string' ||
          entry.id.length === 0 ||
          typeof entry.name !== 'string' ||
          entry.name.length === 0 ||
          typeof entry.hash !== 'string' ||
          !entry.hash.startsWith('#/') ||
          seen.has(entry.id)
        ) {
          return false
        }

        seen.add(entry.id)
        return true
      })
      .slice(0, 4)
      .map((entry) => ({
        name: entry.name,
        short_name:
          entry.name.length > 12 ? `${entry.name.slice(0, 11)}…` : entry.name,
        description: 'Open favorite workspace',
        url: new URL(`./index.html${entry.hash}`, appScopeUrl).href,
        icons: shortcutIcons,
      }))
  } catch {
    return []
  }
}

const actionShortcuts = [
  {
    name: 'New Browser Workspace',
    short_name: 'New Workspace',
    description: 'Create a new browser workspace',
    url: new URL('./index.html#/new-browser', appScopeUrl).href,
    icons: shortcutIcons,
  },
]

function buildManifest() {
  return {
    id: appUrl.href,
    name: 'Dataverse IDE',
    short_name: 'DV IDE',
    description: 'A browser IDE powered by monaco-vscode-api.',
    start_url: appUrl.href,
    scope: appScopeUrl.href,
    display: 'standalone',
    background_color: '#1f1f1f',
    theme_color: '#0f3b5e',

    icons: [
      {
        src: new URL(
          './icons/dataverse-ide-192.png',
          appScopeUrl,
        ).href,
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: new URL(
          './icons/dataverse-ide-512.png',
          appScopeUrl,
        ).href,
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
    ],

    /*
     * Windows Start Menu / taskbar tasks (and equivalents on other platforms).
     * Favorites appear first, followed by always-available actions. Installed
     * app jump lists are populated by the browser from the manifest, not
     * mutable from page JavaScript.
     */
    shortcuts: [...favoriteWorkspaceShortcuts(), ...actionShortcuts],
  }
}

let manifestLink = document.querySelector('link[rel="manifest"]')

function refreshManifest() {
  const manifest = buildManifest()
  const href = `data:application/manifest+json;charset=utf-8,${encodeURIComponent(
    JSON.stringify(manifest),
  )}`

  if (manifestLink == null) {
    manifestLink = document.createElement('link')
    manifestLink.rel = 'manifest'
    manifestLink.type = 'application/manifest+json'
    document.head.appendChild(manifestLink)
  }

  manifestLink.href = href
}

refreshManifest()
window.addEventListener('dataverse-manifest-refresh', refreshManifest)

/*
 * Capture Chromium's deferred install prompt so the in-app "Install App"
 * command can request installation. The event is single-use and unavailable
 * for already-installed apps.
 */
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault()
  window.__dataverseIdeInstallPrompt = event
  window.dispatchEvent(new Event('dataverse-pwa-install-changed'))
})

window.addEventListener('appinstalled', () => {
  window.__dataverseIdeInstallPrompt = undefined
  window.dispatchEvent(new Event('dataverse-pwa-install-changed'))
})

/*
 * The service worker's stale-while-revalidate cache is for production
 * (Dataverse) only. On localhost it would cache vite's dev module URLs
 * (/src/*.ts) and serve stale source files after edits.
 *
 * In dev: skip registration and unregister any worker from an earlier
 * session so the tab reloads fresh sources.
 */
const isDevEnvironment =
  window.location.protocol === 'http:' &&
  (window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1')

if ('serviceWorker' in navigator && isDevEnvironment) {
  void navigator.serviceWorker
    .getRegistrations()
    .then((registrations) => {
      for (const registration of registrations) {
        void registration.unregister()
      }

      if (registrations.length > 0) {
        console.info(
          '[Dataverse IDE] Dev environment: unregistered service worker(s) so modules reload fresh.',
        )
      }
    })
}

if ('serviceWorker' in navigator && !isDevEnvironment) {
  const wasControlled = navigator.serviceWorker.controller != null
  let reloadedForInitialControl = false

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    /*
     * A newly registered worker cannot control the document that registered it.
     * Reload once when the first worker takes control.
     */
    if (!wasControlled && !reloadedForInitialControl) {
      reloadedForInitialControl = true
      window.location.reload()
    }
  })


    const registration = navigator.serviceWorker.register(
      serviceWorkerUrl.href,
      {
        scope: appScopeUrl.pathname,
        updateViaCache: 'none',
      },
    )

  /*
   * Check for a new worker on every load. The default update check can be
   * satisfied from the HTTP cache, which keeps an older app shell after a
   * solution import.
   */
  void registration.then((worker) => worker.update()).catch(() => undefined)
}