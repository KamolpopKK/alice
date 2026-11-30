# Working on Alice

## Prepare and run

Run commands from the repository root.

- Use Node 24 as the development baseline. package.json declares Node >=22;
  CI uses Node 24. ESLint 10 requires Node 22.13+ on the Node 22 line;
  use Node 24 for the full development toolchain.
- Use npm ci for reproducible installation from package-lock.json.
- Run ALICE_DATA_DIR=.alice-dev npm run dev for an isolated development
  database, API on port 8080 and Vite on port 5173.
- ALICE_PUBLIC_URL controls the public origin; the development script defaults
  it to http://localhost:5173.
- ALICE_HOST and ALICE_PORT configure the API listener. ALICE_DEV_API changes
  the Vite proxy target when using a different API address.
- Use synthetic data for verification. Never read or print secret values.
- Rust and the platform's Tauri prerequisites are needed for desktop work.

## Verify changes

Run focused tests while developing. For shared application changes, run:

    npm run lint
    npm run typecheck
    npm test
    npm run build

Choose additional suites for the affected behavior:

- Browser: npm run test:e2e, after building.
- UI components: npm run storybook:build, then npm run test:ui.
- Desktop: npm run test:desktop.
- Scale-sensitive behavior: npm run test:scale.

Browser tests need Chromium. Some existing tests need FFmpeg.
Reuse existing fixtures and tests/helpers/tmp.ts for temporary directories.

A focused runtime check for the task lifecycle is:

    npm run build
    npx playwright test tests/e2e/tasks.spec.ts -g 'member creates a task'

This checks task creation, editing, attributed activity, completion,
archive and restore on desktop Chromium and mobile emulation. The fixture
starts an isolated real server and temporary SQLite database. It does not
verify persistence across a server restart.

Report commands, working directory, passed/failed/unrun results and relevant
artifact paths. Failure traces are retained under test-results/.
Stop only services started by your verification run.

## Existing limits

ESLint checks JavaScript/TypeScript and React Hooks; TypeScript checks types.
No formatter is configured. Preserve existing code style. CI configuration
does not prove that hosting-side required merge checks are enabled.
