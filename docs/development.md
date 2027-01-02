# Development

## Prerequisites

- Node.js 24 (see `.nvmrc`; every CI workflow uses Node 24 too). The app runs on the Node embedded in Electron (Electron 45 ships Node 24.x, see `node_version` in Electron's `DEPS`), and `node:sqlite`, which is still young, changes between Node releases: running the tests on the same major keeps them faithful to what the packaged app does. When bumping Electron, check its embedded Node major and keep `.nvmrc` and the `node-version` of the workflows in line. Electron Forge 8 needs Node 22.13 or later, which Node 24 satisfies.
- npm (the repository ships a `package-lock.json`).

## Line endings

Every text file uses LF. `.editorconfig` tells editors so, and `.gitattributes` (`* text=auto eol=lf`) makes Git store and check out LF whatever the platform or `core.autocrlf` setting, so a Windows checkout no longer brings CRLF back. After pulling this change into an existing clone, `git add --renormalize .` converts any file still committed with CRLF.

## Commands

| Command | What it does |
|---|---|
| `npm install` | Installs dependencies. |
| `npm start` | `electron-forge start`: runs the app from the sources, with HMR on the renderer. Also regenerates `src/routeTree.gen.ts`. |
| `npm run dev` | The same, in [development mode](#development-mode): the app also restarts by itself when main-process code changes, and opens DevTools. |
| `npm start -- -- --debug` | The same, with the [debug logs](./architecture.md#debug-logs) on for the session (the app's `--debug` option). |
| `npm run lint` | ESLint (flat config: `typescript-eslint`, `import-x`, `react-hooks`, `react-refresh`), which also enforces single quotes (`quotes`: double quotes only for a string that holds a single quote, template literals allowed; JSX attributes keep their double quotes). `npx eslint . --fix` rewrites the quotes. |
| `npm run typecheck` | `tsc --noEmit`. |
| `npm test` | Vitest, once (`node` environment; a test that renders a component or a hook opts into jsdom, see [Testing components and hooks](#testing-components-and-hooks)). |
| `npm run test:e2e` | Playwright smoke tests of the packaged app (run `npm run package` first; on a headless Linux, prefix with `xvfb-run`). See [Smoke tests](#smoke-tests-of-the-packaged-app). |
| `npm run package` | `electron-forge package`: builds the app into `out/`. |
| `npm run make` | `electron-forge make`: builds installers for the current platform (Squirrel, ZIP on macOS, deb, rpm). |
| `npm run icons` | Renders `assets/icon.svg` into `assets/icon.png`, `icon.ico` and `icon.icns` (committed; run it after editing the SVG). |
| `npm run docs:gen` | Generates the database schema and IPC references, and checks the IPC channels of preload and main agree. |
| `npm run docs:api` | Generates the API reference with TypeDoc; fails on an undocumented export or a broken `{@link}`. |
| `npm run docs:check` | Checks that the npm scripts, file paths and relative links cited in the docs exist. |
| `npm run docs:build` | All of the above, then builds the static site with VitePress into `docs/.vitepress/dist` (fails on a dead link). |
| `npm run docs:dev` | Generates the references, then serves the docs site locally with hot reload. |

`npm run lint` and `npm test` only check the checkout they are run in: the git worktrees that agents create inside it (`.claude/worktrees/**`) are left out, and each one checks its own files when the commands are run from it.

Run a single test file or a single test by name with Vitest directly:

```sh
npx vitest run src/main/db/library-repository.test.ts
npx vitest run -t "clamps the current page"
```

## Development mode

`npm run dev` is the command to use while working on the code. What happens on a change depends on the process it belongs to:

| Code changed | Without restarting by hand |
|---|---|
| Renderer (`src/routes/`, `src/components/`, `src/hooks/`, `src/lib/`…) | Hot-replaced by Vite (HMR), the page keeps its state when it can. Same with `npm start`. |
| Preload (`src/preload.ts`) | Rebuilt, then the window reloads. Same with `npm start`. |
| Main process and decoder process (`src/main.ts`, `src/main/`, `src/shared/`) | Rebuilt, then the whole app restarts (the window closes and reopens). Only in development mode; with `npm start`, type `rs` in the terminal. |

DevTools open (detached) only in development mode, where `Ctrl+Shift+I` (the *View* menu on macOS) closes and opens them again; with `npm start` they aren't available.

How it's wired: `forge.config.ts` recognizes `npm run dev` from `npm_lifecycle_event` and sets `SKEUDENN_DEV=1`, which the Electron app inherits from Forge's process; `src/main.ts` opens DevTools when it is set and the app isn't packaged. The restart is a `postStart` hook watching `.vite/build/main.cjs`, `decoder-worker.cjs`, `pdf-process.cjs` and `backup-worker.cjs` and calling Forge's own restart (the one `rs` triggers). The Vite plugin's `hotRestart` option is not used: in Forge 8.0 it has no effect, its watch builds running in a subprocess that never receives it.

A restart kills the app without going through `will-quit`, so the database isn't closed cleanly; SQLite handles that, but a long write (a folder scan) is interrupted.

## Continuous integration

`.github/workflows/ci.yml` runs on every push to `master` and on every pull request, as independent parallel jobs: `lint`, `typecheck`, `test` and `docs` (`npm run docs:build`). `test` runs twice, on Ubuntu and on Windows (a matrix, `fail-fast` off so one platform's failure doesn't hide the other's), since the app ships for Windows and the file system code behaves differently there (see [Portable tests](#portable-tests)); the other jobs run on Ubuntu only.

`.github/workflows/e2e.yml` runs the [smoke tests](#smoke-tests-of-the-packaged-app) every night and on demand (`workflow_dispatch`), not on pull requests: it packages the app and drives it under xvfb.

Four other workflows run on GitHub:

- `.github/workflows/docs.yml` builds the documentation and publishes it to GitHub Pages on every push to `master`.
- `.github/workflows/release-please.yml` maintains a release pull request (version bump + `CHANGELOG.md`) from the Conventional Commits merged into `master`; merging that pull request tags the release.
- `.github/workflows/build.yml` builds the installers of a release tag (`npm run make`) and attaches them to its GitHub release: Squirrel (`.exe`) on Windows, ZIP on macOS (Apple silicon), `.deb` and `.rpm` on Linux. Each platform builds on its own runner, since only the native `@napi-rs/canvas` package of the machine that ran `npm ci` gets packaged (see [Build gotchas](./architecture.md#build-gotchas)). The job fails if the tag isn't `v` + `package.json`'s version. A tag created by release-please doesn't trigger workflows (it is pushed with the default `GITHUB_TOKEN`), so `release-please.yml` calls `build.yml` itself once it has created a release; the `push: tags` trigger covers a `v*` tag pushed by hand (the release is then created if missing), and `workflow_dispatch` rebuilds an existing tag. Once the installers are attached, its `notify` job posts the release (title, link and notes) to Discord to the English and French channels through the `DISCORD_WEBHOOK_URL_EN` and `DISCORD_WEBHOOK_URL_FR` repository secrets (a channel's webhook, Settings › Integrations); a channel whose secret is missing is skipped, and without any the job does nothing. A called workflow doesn't inherit the caller's secrets, so `release-please.yml` passes both to `build.yml` explicitly.
- `.github/workflows/pr-title.yml` checks that a pull request's title follows the [commit convention](https://github.com/arvarus/skeudenn/blob/master/CONTRIBUTING.md), since squash-merging turns it into the commit message on `master`.

**Token permissions**: each workflow declares the least `GITHUB_TOKEN` permissions it needs. `ci.yml`, `pr-title.yml` and `build.yml` default to `contents: read` at the workflow level; `build.yml` grants `contents: write` to its `release` job only (it creates the release and uploads the installers), so the `make` jobs, which run `npm ci` and third-party scripts, hold a read-only token. `docs.yml` adds `pages: write` and `id-token: write` for the Pages deployment, and `release-please.yml` needs `contents: write` and `pull-requests: write` to maintain the release pull request. A new workflow or job should start from `contents: read` and add only what it uses.

Dependabot (`.github/dependabot.yml`) opens one pull request a week, titled `ci(deps): Bump …` (Dependabot capitalizes it, which the `subject-case` rule of `commitlint.config.mjs` accepts), when the GitHub Actions used by these workflows have new versions. Every action is pinned to the commit SHA of its release (`uses: actions/checkout@<sha> # v7`, the tag kept as a comment), so a moved or hijacked tag can't change what runs, notably `release-please-action`, which has `contents: write`; Dependabot updates the SHA and the comment together.

## Portable tests

The unit tests pass on Linux, macOS and Windows, and CI runs them on Windows too. A test that touches paths or files keeps to what every platform accepts:

- **No POSIX path literals** where the code under test resolves, joins or compares paths: build them with `path.join()`/`path.resolve()` (`path.resolve('/comics')` is `C:\comics` on Windows), and expect the result built the same way. `path.relative()` answers with `\` separators on Windows, so a relative path fed to the code is `path.join('..', 'x')`, not `'../x'`.
- **Real files go in a temporary folder** (`mkdtemp(path.join(tmpdir(), …))`), removed after the test.
- **No `:`, `*`, `?`, `"`, `<`, `>`, `|` in a file name**, nor a trailing dot or space: Windows refuses them (a `:` even names an alternate data stream). When the case under test needs such a name, create it only off Windows (`process.platform === 'win32'`) and keep the assertion.
- **Symbolic links may be unavailable**: creating one on Windows needs administrator rights or Developer Mode. Skip the test at run time when `symlink()` fails with `EPERM` or `EACCES` (`ctx.skip()`, see `src/main/services/nfo.test.ts`), never silently pass it.
- **No tool writes RAR**: a CBR test builds its archive with `buildRar()` (`src/test/rar-fixture.ts`, stored entries only). Like the other helpers of `src/test/`, it is outside the TypeDoc scope and never run by Vitest, which only picks `*.test.*` files.
- **Heavy tests get their own timeout** (the last argument of `it()`): the suite runs files in parallel, and a test that takes one second alone can pass the default 5 s under load on a slower machine.

## Testing components and hooks

Logic stays pure and in `src/lib/` where it can, but a hook or a component has behaviour of its own (an effect, a retry button). Such a test is `*.test.tsx`, starts with `// @vitest-environment jsdom` (the rest of the suite keeps the faster `node` environment) and uses `@testing-library/react`:

- `window.skeudenn` doesn't exist in jsdom: `renderWithSkeudenn(ui, fake)` (`src/test/skeudenn.tsx`) installs a fake of it, typed by `SkeudennApi`, and renders `ui` in French inside the `I18nextProvider`. The test fakes only the methods it needs (`{ library: { removeMany: vi.fn(…) } }`); calling any other one rejects with "window.skeudenn.library.x is not faked by this test", so a forgotten method fails loudly, and a `on…` listener subscription is a no-op. Import the helper before the code under test (the data store keeps the `window.skeudenn` it finds when it is first imported). `libraryEntry()` (`src/test/fixtures.ts`) builds a `LibraryEntry`. For a dialog that starts a run, `src/test/runs.ts` gives `deferred()` (a promise the test settles, to look at the dialog while the run goes on) and `scanProgressChannel()` (a fake `library.onScanProgress` and `push()`, which sends a progress to every listener inside `act()`). The dialogs of Paramètres › Organisation keep their state in the module-level run store (`appRuns`, ADR 0036), which `renderWithSkeudenn()` empties before rendering; a test of a run sent to the background re-renders the dialog (`rerender()`) once without it and once with it, and reads the store (`appRuns.getSession()`) in between. A hook test that needs no component can call `installSkeudenn(fake)` alone.
- **What to cover in a dialog that writes** (modification, duplicates, cleanup, metadata lookup): the success path, the call that rejects (refused arguments, main process error) and the result union's `error` member. The dialog must stay open, say so with a translated message and let the user try again; a `try`/`finally` with no `catch`, or an `await` with no way out of its "busy" state, is the bug these tests exist for (`src/components/duplicates-dialog.test.tsx`, `cleanup-dialog.test.tsx`, `metadata-dialog.test.tsx`).
- jsdom has no `IntersectionObserver`/`ResizeObserver`: stub them with `vi.stubGlobal` (`src/components/reader/continuous-page.test.tsx` shows both), and `URL.createObjectURL`.
- A component using `useTranslation()` is wrapped in `<I18nextProvider i18n={i18n}>` (`@/shared/i18n`), the language set with `applyLanguage()`.
- Other examples: `src/hooks/use-comic.test.tsx` (reopening a book the decoder lost, with a guard against looping) and `src/components/reader/continuous-page.test.tsx`.
- A route's test goes beside it with a leading `-` (`src/routes/-index.test.tsx`), which the router plugin ignores (any other file of `src/routes/` becomes a route). It mocks `@tanstack/react-router` (`createFileRoute` returning the options, so the test renders `Route.options.component`; `Link` as a plain `<a>`), and can drive the real data store (`appData.start()` over the fake, then `data.onChanged`'s listener to play a `data:changed` event such as a switch of user).

## Smoke tests of the packaged app

Vitest runs in a `node` environment by default, so most React components are covered through their pure helpers in `src/lib/` (a few have their own tests, see below). `npm run test:e2e` completes that with a few [Playwright](https://playwright.dev) tests against the *packaged* app (`out/`, built by `npm run package`), which also catches what only breaks once packaged (see [Build gotchas](./architecture.md#build-gotchas)). They are not part of `npm test`: they need the package and a display, so on a headless Linux run `xvfb-run npm run test:e2e`.

What they cover (`e2e/smoke.e2e.ts`): the app starts and `window.skeudenn` exists; a CBZ opens from the library in single-page mode and its progress is saved; the continuous mode follows the scroll, saves the last page and resumes on the saved page without reporting page 1 over it; a book opened from a reading list offers the list's next book on its last page.

How it works:

- **Seeded user data**: each test starts the app on a throw-away `--user-data-dir`, whose database `e2e/app.ts` fills through the app's own `migrate()` and repositories (books, reading lists, settings), so no native file dialog is involved. The language is forced to English.
- **Generated CBZ**: `e2e/cbz.ts` builds the test books on the fly (a few tall PNGs drawn with `@napi-rs/canvas`, in an uncompressed ZIP): no binary in the repository.
- **CDP, not `_electron.launch()`**: Playwright's Electron launcher needs `--inspect`, which the packaged app refuses (the `EnableNodeCliInspectArguments` fuse is off, on purpose). The executable is started with Chromium's `--remote-debugging-port` and Playwright attaches over CDP (`chromium.connectOverCDP`), which leaves the fuses untouched. The cost: the main process can't be reached from the tests (no dialog stubbing), hence the seeding.
- **A copy in an ASCII path**: `e2e/global-setup.ts` copies the package to a temporary directory first. On Linux an earlier build of the app exited at once, silently, when it ran from a folder holding a decomposed non-ASCII character (the former product name had one); the copy is kept as a precaution, and the same files start fine from an ASCII path, as in the deb's `/usr/lib/skeudenn`.
- **CI**: `.github/workflows/e2e.yml`, nightly and on demand, on Linux only (packaging takes a few minutes and a pull request doesn't need it). It uploads `test-results/` when it fails. Packaging downloads Electron's zip from GitHub's releases, which sometimes answers a 504: the workflow caches it (`~/.cache/electron`, keyed on `package-lock.json`) and tries `npm run package` up to three times. The code of `e2e/app.ts` also handles the Windows and macOS executables, but only Linux has been run.

## Documentation

The site's sources are in `docs/`:

- hand-written pages: `docs/guide/`, `docs/architecture.md`, `docs/development.md`, `docs/decisions/` (ADRs);
- generated pages, never edited nor committed: `docs/reference/api/` (by TypeDoc), `docs/reference/schema.md` and `docs/reference/ipc.md` (by `scripts/gen-reference.mjs`).

The API reference covers the modules listed in `typedoc.json`'s `entryPoints`. Every exported symbol there must have a TSDoc comment, or `npm run docs:api` fails.

## Dependency audit

As of 2026-12-27, `npm audit --omit=dev` (the production tree) reports nothing, and `npm audit` (the full tree) reports 8 findings (1 critical, 1 high, 6 moderate), all in development dependencies, none of them in the packaged app nor reachable by a file or an answer the app handles:

- **`electron`** (GHSA-jr5w-w6x2-84p9: Electron releases before 44.9.1 still trust the compromised eMudhra intermediate certificates) is fixed: `electron` is a development dependency, but it is the runtime the packaged app runs on, and the main process's requests (metadata lookup, update check) go through Chromium's certificate store, so it is pinned to `45.8.2` (the fix landed in 44.9.1, and 44.11.2 also dropped the revoked RSA intermediates). The pin stays exact, so a new Electron version is a deliberate bump of it, not `npm audit fix` nor a routine minor update.
- **Docs tooling**, never shipped: `vite` (the critical one, GHSA on the network-exposed dev server, and the `launch-editor` and `server.fs` advisories) and `esbuild` through `vitepress` 1.x, which bundles its own Vite 5 (`node_modules/vitepress/node_modules/vite`: the project's own Vite is 8.4.4 and is clean). The advisories only concern the dev server, `npm run docs:dev`, and the published site is static; no fix until VitePress 2 leaves pre-release. `minimatch` through `typedoc` and its `typedoc-plugin-markdown`/`typedoc-vitepress-theme` plugins (`npm audit` proposes downgrading them across majors, to TypeDoc 0.23: not an option), which only read the project's own sources and Markdown.
- **Packaging tooling**, never shipped: `tar` (high) through `node-gyp` 12, itself used by `@electron/rebuild` (`@electron-forge/core-utils`) to download headers and rebuild native modules: the fix is `tar` 8, which `node-gyp` 12 (`tar@^7.5`) doesn't accept yet, and the tool is only fed Node's and Electron's own archives.

`npm audit fix` of 2026-12-19 moved `tar`, `undici`, `zod`, `semver`, `minimatch` and `glob` (the ones that sit in other packages' ranges) to patched versions in the lockfile, and the Vite 8 and ESLint findings went away with the minor updates (`vite` 8.4.4, `eslint` 10.17.0). The `seroval` bump of 2026-11-25 (GHSA-f86p-h4j2-7qgj and GHSA-9wx9-5pv9-3349) holds.

Upgrading `jsdom` to 31 (tests only) moved its `undici` to 8 and removed the `parse5` finding it carried.

Re-read `npm audit` after each dependency bump: a new finding that is not in this list, or one on a package the renderer or the decoder process really loads, is a real one.

Upgrading Electron Forge to 8 removed the `extract-zip` findings (`@electron/packager` 20 no longer depends on it) and made the former `tar`/`tmp` `overrides` unnecessary.

Majors deliberately left behind:

- `@tensorflow/tfjs` stays on `~4.11.0` (4.22 exists), the range `upscaler` itself requires.
- TypeScript 7 and `@types/node` 26: not needed by any fix, to be done as their own change (`@types/node` follows the Node version of Electron's runtime, 24).
