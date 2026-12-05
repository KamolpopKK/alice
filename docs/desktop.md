# Alice Desktop

Alice Desktop is a native window, built with Tauri 2, around the same React interface as the Web dashboard.
It is a **remote client only**. It needs a reachable Alice Server. It has no local database, Node runtime,
embedded server, sidecar or offline queue, and closing it has no effect on the server or on agents.

## How it is built

```
React UI (WebView)  ──invoke──▶  Rust core (src-tauri)  ──HTTPS──▶  Alice Server /client/v1
                    ◀─events───                          ◀──SSE────
```

- **Rust core.** Owns profiles, the OS credential store, every network request and the live event stream.
  It sends requests only to the active profile's server, and only under `/client/v1`.
- **WebView.** Calls a fixed list of commands:
  - profiles: `profiles_list`, `profile_add`, `profile_use`, `profile_remove`, `profile_test`;
  - sign-in: `auth_status`, `auth_login_start`, `auth_login_cancel`, `auth_logout`;
  - data and links: `api_request`, `events_subscribe`, `events_unsubscribe`, `open_external`, `deeplink_take`;
  - Task Pad capture: `capture_take`, `shortcuts_get`, `shortcuts_set`, `shortcuts_reset`;
  - unsaved documents: `editor_dirty_set`, `editor_leave_reply` (main window only);
  - spec checkout on this Mac: `checkout_bind`, `checkout_unbind`, `checkout_status`, `checkout_commit_preview`,
    `checkout_commit`, `checkout_publish_preview`, `checkout_publish`;
  - `app_info`.

  None of these return a credential. `api_request` refuses device and refresh endpoints, path tricks, and any
  request tagged with a profile that is no longer active.
- **Capabilities** (`src-tauri/capabilities/default.json`). Allow only those commands plus listening to
  events. The WebView gets no shell, filesystem, HTTP, dialog or opener access.
- **Unsaved documents.** The core keeps only a flag saying whether a document has unsaved changes, never
  its content. Closing the main window or quitting while it is set is held; the core sends
  `alice://editor-leave-requested` and the UI answers with `editor_leave_reply`. Stay drops the held
  action, Discard runs it once; unknown or repeated replies are refused. Installing an update asks first.
- **CSP.** Scripts and assets come only from the bundle. The WebView's only connection is the IPC channel.
  Remote images over `https:` are allowed for Markdown.

## Server profiles

The first screen asks for a profile name and a server URL. Profiles live in the app's config directory
(`profiles.json`) and hold only the name, the server origin and the display name of the signed-in person.

- HTTPS is required. `http://` is accepted only for `localhost`, `127.0.0.1` and `[::1]`, or when you tick
  **Allow unencrypted HTTP (development servers only)**. An insecure profile shows a warning in the profile
  bar for as long as it is active.
- **Test** reports the server name and version, TLS state and Client API compatibility.
- **Switch server** changes the active profile. The UI drops every cached view of the previous server
  before it shows anything from the new one.
- **Remove** revokes the profile's session on the server, then deletes the profile and its credential.

## Signing in

**Sign in with browser** opens your default browser at the server's `/device` page and shows a code such as
`BCDF-GHJK`. You approve it there, signing in to the web dashboard first if needed. Alice Desktop never sees
your password.

| Credential | Where it lives |
|---|---|
| Refresh credential | macOS Keychain through the system `security` tool, service `alice-desktop-keychain`; Windows Credential Manager or Linux Secret Service through the Rust `keyring` crate, service `alice-desktop` |
| Access credential | Rust process memory only |

On macOS the app is self-signed and has no Apple Team ID. An item the app wrote itself would be tied to
that exact build, so macOS would ask for Keychain access again after every update. Items written through
`/usr/bin/security` stay readable across updates with no prompt, as for Local workspaces. Alice 0.2.13 and
earlier stored sign-ins under `alice-desktop`; the first launch of a newer version moves each one, which
may ask for Keychain access one last time.

**Sign out** revokes that profile's session and deletes the stored credential. When a session is revoked
elsewhere, for example from **Devices** or **Admin** in the web dashboard, the next request fails and the
app returns to the sign-in screen.

## Application states

| State | What you see |
|---|---|
| No profile | The server list and the form to add a server |
| Login required | The sign-in screen for the active profile |
| Unreachable | "Cannot reach the server". Nothing stale is shown. |
| Incompatible | "Update Alice Desktop" or "This server is too old", with both protocol ranges |
| Ready | The normal Alice interface under a bar showing the profile, server and person |
| Disconnected | The interface stays visible under a "Disconnected from the server" banner. Writes are refused, not queued. |

## Live updates and connectivity

The Rust core opens `/client/v1/events` with the access credential and passes each `ready`, `invalidate`,
`reset` and `unauthorized` event to the UI. The UI then refetches the affected views from the server. These
views come from the same query cache as the Web dashboard, so changes made by agents (MCP), by the CLI or
by other browsers appear without a reload.

- **Reconnect.** After a dropped connection the core retries with backoff (1 s, doubling, at most 30 s) and
  resumes from the last position with `Last-Event-ID`, so nothing in between is missed. If the server can
  no longer replay from that position, it sends `reset` and the UI refetches everything on screen.
- **Disconnected.** A banner says the view may be out of date. Save and submit buttons are dimmed. Any write
  attempted while disconnected fails at once with "nothing was saved". It is never queued. Text in open
  forms stays in memory, so you can retry once the banner disappears.
- **Revoked or expired.** The stream receives `unauthorized`. The core tries one refresh. If that fails, the
  core forgets the credential and the UI returns to the sign-in screen.

Links to other sites, such as document sources and links inside Markdown, open in your default browser
through the native opener. Only `http` and `https` links without embedded credentials are allowed.

## Deep links

Alice Desktop registers the `alice://` scheme. On macOS this is `CFBundleURLTypes` in the app bundle. On
Windows and Linux the installer registers it, and the app also registers it at runtime. The only supported
form is:

```
alice://open/<task|project|document>/<id>?profile=<profile name>
```

- **No server, no credentials.** A link names a profile on *this* computer, a resource kind and an opaque id.
  Links with any other parameter, a port, user info, a fragment, a different action, a malformed id or an id
  of another kind are rejected and nothing is opened. The grammar lives in `src/shared/deeplink.ts` (CLI,
  UI) and `src-tauri/src/deeplink.rs` (native). Both are tested against the same vectors in
  `tests/fixtures/deeplinks.json`.
- **Never another profile.** If the named profile does not exist, the app says so and stays where it is. It
  never falls back to the active profile.
- **Switch, then sign in, then navigate.** For a known profile, the app makes it active, clears cached data
  from the previous profile, and checks reachability, compatibility and sign-in. Only then does it open the
  resource. If sign-in is needed, the link waits until you have signed in. The pending link is handed over
  only while its own profile is active.
- **Cold and warm start.** A link that launches the app is read at startup. A link that arrives while the app
  is running goes to the existing window, which is brought to the front. On Windows and Linux a second
  instance forwards the link to the first and exits.

`alice open task tsk_…` in the CLI produces these links when Alice Desktop is installed. Otherwise it opens
the same resource in the browser. See [CLI](cli.md).

## Task Pad capture shortcuts

Alice Desktop registers two **global** shortcuts so you can capture from any application. Each press
brings the Alice window forward and opens the shared Task Pads UI:

| Action | macOS default | Windows and Linux default |
|---|---|---|
| Open the last pad and focus a new task line | Option+Space | Ctrl+Alt+Space |
| Create a new pad named with the date and time, focus its first task line | Option+Shift+Space | Ctrl+Alt+Shift+Space |

Windows and many Linux desktops use Alt+Space for the window menu, so those platforms default to Ctrl+Alt.

- **Change or turn off:** Task Pads → ⋯ (More pad options) → **Capture shortcuts…**. Press the
  combination in a field (or type it, for example `Ctrl+Alt+P`), then **Save shortcuts**. Clear
  *Use global capture shortcuts on this computer* to unregister both. **Restore defaults** brings back
  the platform defaults. The choice is stored in `shortcuts.json` in the Desktop configuration
  directory, survives restarts, and belongs to this computer (not to a server profile).
- **Rules:** every shortcut needs Ctrl, Alt/Option or Cmd/Super (a bare or Shift-only key would take
  ordinary typing away from every app), and the two shortcuts must differ. Alice never registers
  combinations the system or screen readers own (for example Cmd+Space, Ctrl+Space, Alt+Tab, Alt+Space on
  Windows/Linux, VoiceOver, Narrator and Orca keys); such a choice is saved but shown as *reserved*.
- **Conflicts:** if another application already holds a combination, the dialog shows *could not be
  registered* next to it. Pick another combination and save; nothing else changes.
- **Signed out or incompatible server:** a press while the sign-in or update screen is showing is kept.
  After you sign in (or switch to a compatible profile), the pad opens once. Several presses while
  waiting still produce a single new pad.
- **In the browser:** while the Alice tab (or window) is active, Alt+Shift+P opens the last pad and
  Alt+Shift+N creates a new one. They are not global and can be turned off in the same dialog.

The shortcuts are registered by the Rust core with `tauri-plugin-global-shortcut`; the WebView gets no
global-shortcut permission. New native commands: `capture_take`, `shortcuts_get`, `shortcuts_set` and
`shortcuts_reset` (declared in `build.rs` and allowed in `capabilities/default.json`). The capture intent
is emitted as `alice://capture` and handed to the UI once through `capture_take`.

For packaging smoke tests, `ALICE_DESKTOP_CAPTURE=new-pad` (or `open-last`) queues one capture intent at
start-up without synthesizing OS key presses.

## Updates

**Settings → Advanced → Updates** has **Check for updates**. The same button sits at the bottom of the
Switch workspace screen. Only Alice Desktop shows it; the web app is updated with its server.

- The result is shown next to the button: up to date, a newer version, a newer version your server does
  not support yet, or updates not configured in this build. **Check again** repeats the check.
- **Install and restart** appears only for a newer release that the server supports. Updates are signed
  and checked by the native updater; see [desktop-release.md](desktop-release.md) for the rules.
- If a document has unsaved changes, installing asks first, because the app restarts.

## Spec checkout on this Mac

A project's Spec tab on Desktop has **Checkout on this Mac**: bind your local clone of the spec repository
by its full path and Alice shows where your work stands. The core reads it with fixed Git commands (no
shell, no terminal prompts; ssh runs in batch mode). It never commits, pushes, fetches or changes the folder.

| Stage | Means |
|---|---|
| Not committed | Files differ from HEAD (listed with their kind and whether they are staged) |
| Committed, not pushed | HEAD has commits the remote branch lacks, or the branch is not on the remote |
| Pushed, no merge request | The remote branch is at HEAD and GitLab has no open merge request from it |
| Merge request open | As above, with the open merge requests from the branch (links to GitLab) |
| Can't confirm yet | The remote or GitLab could not be checked, or the remote has commits not fetched here |

- **What stays on the Mac.** The binding lives in `checkouts.json` in the app's config directory, per
  workspace and project. The folder, file names and diffs are never sent to the server.
- **What the server sees.** Only the branch name, and only when the branch may exist on GitLab:
  `GET /projects/:id/spec/branch?branch=…` returns GitLab's head commit and open merge requests from that
  branch, read with the project's read-only credential ([Client API](client-api.md#checkout-status)).
- **Checking the remote.** `git ls-remote` with this Mac's own Git credentials comes first. When it cannot
  reach the remote, GitLab's answer through Alice is used only if the checkout's remote is the project's
  spec repository. A checkout of another repository is refused. Nothing is guessed from branch names.

### Commit only the files you confirm

**Review and commit…** lists the files that differ from HEAD with their diffs (staged or not, new,
deleted, renamed). Pick the files, write a commit message (required) and confirm.

- **Checked again before writing.** The branch, HEAD and the content of every picked file must still be
  what you reviewed (a `git hash-object` fingerprint per file). If anything changed, nothing is committed
  and the review reloads so you confirm again.
- **Only what you picked.** The commit uses `git commit --only` with the picked paths: changes staged for
  other files stay staged and out of the commit, and unpicked files stay as they were. The repository's
  hooks and your Git identity and signing settings apply as usual; a rejected commit changes nothing.
- **Never pushed.** Committing does not push, fetch or open a merge request. Files with merge conflicts are
  listed but cannot be picked.

### Publish for review

**Publish for review…** appears when the branch has commits the remote lacks. It shows the remote, the
source and target branches and **every commit the push adds**, then asks you to confirm.

- **A new merge request needs a title and a description.** The push asks GitLab to open it as a Draft with
  push options (`merge_request.create`, `merge_request.draft`, `merge_request.target`, `merge_request.title`,
  `merge_request.description`). It uses your own Git credentials on this Mac; Alice adds no GitLab token.
  Line breaks in the description are sent as `<br>`, because push options are single lines.
- **An existing merge request is reused.** When GitLab (through Alice, read-only) already shows an open
  merge request from the branch, the push only updates the branch; its title and description stay as they
  are. If Alice cannot check, nothing is pushed.
- **Checked again, never forced.** The branch, HEAD and the remote branch must still be what you reviewed,
  and the checkout must be the project's spec repository. The push is a plain fast-forward push of the
  reviewed commit: no force, no upstream change, and it never merges. If the remote has commits you don't
  have, pull them first.
- **Push went through, merge request did not.** Alice says the push succeeded and that the merge request is
  not confirmed. **Open merge request on GitLab** opens GitLab's prefilled page in your browser and **Check
  again** looks for it; neither pushes again.

## Reading documents

The focus reader, wide-table scrolling, the diagram viewer, **Expand to read** in previews and **Read
draft** behave as in the web app ([Writing documents](document-authoring.md#reading-in-a-larger-view)).
They live inside the window (no system full screen), so window resizing refits a diagram that is in Fit
mode. The manual check for Alice Desktop on macOS is [tests/manual/document-reading.md](../tests/manual/document-reading.md).

## Development

```bash
npm run desktop:dev          # Vite + Tauri dev window (needs Rust)
npm run desktop:build        # release bundles for this OS
npm run test:desktop         # Rust core tests against a real Alice Server (needs Node)
node scripts/verify-desktop-bundle.mjs src-tauri/target/release/bundle/macos/Alice.app
ALICE_DESKTOP_SMOKE=exit ./Alice.app/Contents/MacOS/alice-desktop   # prints "alice-desktop: ui-ready" and quits
ALICE_DESKTOP_SMOKE=exit ALICE_DESKTOP_OPEN_URL='alice://open/task/tsk_abcd1234?profile=x' ./Alice.app/Contents/MacOS/alice-desktop
                                                         # also prints "alice-desktop: deeplink accepted|unknown_profile|rejected"
```

The WebView runs with `freezePrototype`: `Object.prototype` is frozen before any page script, so a web
dependency that assigns `constructor`, `valueOf`, `toString`, `toJSON` or `toLocaleString` on its own objects
(`proto.toString = fn`) throws in Alice Desktop while working in an ordinary browser. The web build and the
dev server rewrite those assignments in dependencies so they define the property instead
(`scripts/frozen-prototype.ts`); this is how Mermaid's dayjs, d3 and elkjs work in Desktop. Code that sets
such a property through a computed or call-result target (`a[0].toString =`, `f().toString =`) is not
rewritten. `tests/e2e/frozen-prototype.spec.ts` runs the main screens, Board drag and Mermaid diagrams that
way; add a screen there when it brings in a new library.

Automated tests use a plaintext credential store, compiled only with the `test-credential-store` cargo
feature. The Rust integration tests use an in-memory store. Release builds always use the OS keyring.

## Local workspaces

On first launch, with no workspaces yet, Alice Desktop opens a short setup:
1. Name the workspace (`Personal` by default) and yourself.
2. Choose which tools to install: the `alice` command, Codex and Claude Code.
3. Start typing in a new Task Pad.

There is no server URL, password or sign-in. See [Local workspaces](local-workspaces.md).

Enabling Codex or Claude Code installs all four Alice skills: `alice-think` for needs, `alice-spec` for
technical design, `alice-plan` for task breakdown and `alice` for task execution. The Agents view lists
their installed versions. Templates and shared output conventions are installed with the skills;
see [the agent guide](agents.md) for choosing a skill and refreshing its files.

- **Switching.** The bar at the top shows the active workspace and whether it is **Local** or **Remote**.
  **Switch workspace** lists the Local workspaces first, then the Alice servers. From that list you can
  create, rename, change the alias of and use Local workspaces.
- **What a switch clears.** It drops cached data, the event stream, the current page and any queued capture
  shortcut before the destination workspace opens.
- **Desktop and the CLI choose separately.** Desktop's active workspace is independent of the `alice` CLI's.
- **Local activation.** The native core starts or reuses the workspace's hidden daemon through the
  installed Alice runtime. It keeps the daemon's loopback address and capability in memory only, and
  renews a presence lease every minute.
- **Remote sign-in is unchanged.** Remote workspaces still sign in through the browser.
- **Deep links.** A link with `?workspace=wsp_…` opens that Local workspace first. An unknown id opens
  nothing and never falls back to another workspace.
- **Start-up failure.** If a Local workspace cannot open, Desktop shows only a recovery screen: Try again,
  Open data folder and Switch workspace, plus restore and diagnostics once those exist. Technical details
  are collapsed under a toggle.
