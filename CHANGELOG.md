# Changelog

## 0.3.2

- Recover from stalled Remote-SSH initialization after sleep. Follow resolver
  progress in the current window and retry when SSH is reachable.
- Recheck after wake and focus, keep retrying after a failed reload, and
  cancel a reload if the remote responds during the host probe.
- Show separate filesystem and SSH wait states.

## 0.3.1

**Fixed: a `.code-workspace` window whose first connection failed was never
reloaded.** In such a window VS Code runs no eager activation: `onStartupFinished`
never fires, and unlike a folder window it does not restart the local extension
host after the failure, which is how a folder window gets a second chance. So this
extension never started, and "Could not establish connection" stayed up until
someone clicked Reload. Measured over the retained logs: after a failed first
connection, folder windows activated in 12 of 12 cases, workspace windows in 0 of 14.

It now also activates on `onResolveRemoteAuthority:ssh-remote`, the one event that
window does fire, and reads the host from the workspace file when the folders are
not listed yet.

**Removed the four-observation wait for a window that has not connected yet.** The
0.3.0 entry below rests on a premise that is wrong: a first connection still
resolving does not refuse `workspace.fs`. The `vscode-remote` provider joins every
call on the resolve, so the call waits, times out as inconclusive, and the state is
held, however long the resolve takes. Measured on a window activated this way: its
first check at 10s read `no answer either way, holding state`. A refusal comes only
once the resolve has failed, and then there is nothing to wait for.

## 0.3.0

**Fixed: a window was reloaded a second time, one second after it came back.**
This extension runs in the local extension host, which is up about a second
after a window opens, while resolving the remote authority takes around nine.
Until it lands, `workspace.fs` refuses exactly as a dead channel does — so the
first observation of a perfectly healthy window read as "this one never
connected", and a window that never connected was reloaded at once. Every
recovery therefore cost two reloads, the second landing on a window that was a
second into rebuilding itself.

Measured on this machine: six of the eight reloads over two days were this,
each one to the second — `Watching <host>` at `21:21:37`, `host reachable,
reloading` at `21:21:38`.

A window with nothing connected still skips the reconnect grace, which is meant
for windows VS Code is retrying, but now waits four observations first: longer
than a connection that succeeds, shorter than VS Code's own ~32s verdict.

**`remoteAutoReload.reloadWhenDirty` now defaults to `true`.** Unsaved editors no
longer turn a recovery into a question. VS Code's backup tracker backs up every
modified working copy when the shutdown reason is `RELOAD` — unconditionally,
whatever `files.hotExit` is set to, as long as it is not `off` — and restores
them once the window comes back. The prompt was guarding against a loss that does
not happen, at the price of an outage that sat there until someone answered it.

Set it back to `false` to keep being asked. Do that if you run with
`"files.hotExit": "off"`, which is the one configuration where those backups are
not taken.

## 0.2.0

**Removed `remoteAutoReload.enabled`.** VS Code already ships per-extension
disable, and **Pause Watching This Window** covers a single window, so there were
three switches for one job. If you had it set to `false`, that key now does
nothing and windows are watched again — disable the extension, or pause the
window, instead.

**Removed the `RemoteAutoReload: Reload Window Now` command.** It was a second
name for VS Code's own **Developer: Reload Window**. A keybinding pointing at
`remoteAutoReload.reloadNow` will no longer resolve; point it at
`workbench.action.reloadWindow`.

## 0.1.0

First release.
