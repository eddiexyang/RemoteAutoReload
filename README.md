# RemoteAutoReload

Reloads a Remote-SSH window once its host is reachable again, so you stop
clicking **Retry** after every VPN drop, sleep, and network change.

It presses that button for you, and nothing else: a healthy window shows no
status item and no notifications.

## Setup

1. Install the extension **locally** (not on the remote).
2. Add this to your user `settings.json`:

   ```jsonc
   "window.dialogStyle": "custom"
   ```

That is the whole setup. Your `~/.ssh/config` needs no changes — the extension
runs plain `ssh`, so whatever `Host`, `Port`, `ProxyJump` and `IdentityFile` you
already use for Remote-SSH apply unchanged.

<details>
<summary>Why <code>window.dialogStyle</code> matters</summary>

When a connection fails, Remote-SSH raises **"Could not establish connection …"**
as a modal. At VS Code's default of `native` that modal is an operating-system
window, so reloading reconnects *underneath* it and the error stays on screen:
fixed, but you still have a dialog to dismiss.

Set to `custom` the dialog belongs to the window, and the reload takes it away
with the failure it described. The extension logs a warning if you leave it
native.
</details>

## Requirements

- VS Code 1.75+
- `ssh` on your `PATH` (macOS, Linux, and Windows 10+ all ship it)
- An SSH key that works without a passphrase prompt — the reachability probe runs
  with `BatchMode=yes` and cannot answer one. Keep the key in your agent
  (`ssh-add`), or set `hostProbeCommand` to something that works unattended.

## Settings

All machine-scoped: a workspace you open cannot change them.

| Setting | Default | |
|---|---|---|
| `pollIntervalMs` | `5000` | Polling interval while healthy. |
| `graceTicks` | `12` | Grace checks for a previously connected window returning filesystem refusals without an explicit SSH failure. |
| `healthTimeoutMs` | `10000` | Maximum sample wait in ms, capped at 1000 ms while watching for progress. A pending request is reused. |
| `hostProbeTimeoutMs` | `8000` | Cap on the host probe. |
| `reloadWhenDirty` | `true` | Reload even with unsaved editors — VS Code backs them up before a reload and restores them after. Set to `false` to be asked first, which is the right call if `files.hotExit` is `off`. |
| `promptBeforeReload` | `false` | Always ask, even with nothing unsaved. |
| `hostProbeCommand` | `""` | Replaces the default probe. `${host}` and `${port}` are substituted and shell-quoted. Empty means `ssh -o BatchMode=yes -o ConnectTimeout=5 <host> true`. |

Prefix each with `remoteAutoReload.`, e.g. `"remoteAutoReload.graceTicks": 20`.

## Commands

Under **RemoteAutoReload** in the command palette: **Show Log**, **Check
Connection Now**, **Pause / Resume Watching This Window**.

To reload by hand, use VS Code's own **Developer: Reload Window**.

## What you will see

Nothing, while things work.

During an outage the status bar distinguishes waiting for the filesystem,
waiting for SSH, and reloading. Select it for the log.

## How it decides

1. Check the window's own remote filesystem. A reply clears the retry history.
   Focus changes and a timer gap after sleep trigger an immediate check.
2. Read new lines from this window's current Remote-SSH output log locally.
   Match the exact authority. A resolver error or server exit bypasses the
   grace period. A new resolve or a startup milestone resets the silence timer.
   Log format changes or missing logs leave the filesystem fallback active.
3. Allow 10 seconds of startup silence, doubling on successive reloads up to
   360 seconds so a slow setup can finish. Explicit failures always bypass this
   allowance. After a successful connection, allow 45 seconds of silence for
   a busy filesystem. Explicit filesystem refusals use the grace setting.
4. Probe SSH before a reload. During recovery, checks start every two seconds
   or when the previous check finishes, whichever is later. Probes never overlap.
   A failed SSH check keeps the window open. A reply from the filesystem or
   new connection progress during the SSH probe cancels a stale reload.
5. Respect pause, confirmation and unsaved editor preferences. If a reload
   fails, keep checking without a retry limit. The retry count is stored per
   workspace and authority. No log content is stored.

stead.

## Troubleshooting

Check the log first: **RemoteAutoReload: Show Log**. It opens with
`Watching <host>`; anything else says why not.

| Symptom | |
|---|---|
| `Not a Remote-SSH window` in a remote window | The extension is installed on the remote. It must run locally. |
| `no remote folder open` | Nothing to probe. Open your folder. |
| No log lines at all | It never activated — check it is enabled. |
| Reconnected, but the dialog is still there | `window.dialogStyle` is still `native`. See [Setup](#setup). |
| `SSH unreachable` but ssh works for you | The probe cannot answer a passphrase prompt. Add the key to your agent, or set `hostProbeCommand`. |
| Reloads into the same error | The probe proves sshd answers, not that the VS Code server will start. Kill it on the remote (`pkill -f vscode-server`) and let it reinstall. |
| Waits too long or too little | Check the status tooltip for the current wait reason and the log for Remote-SSH progress. |

## Relationship to Remreload

A rewrite of [viveksjain/remreload](https://github.com/viveksjain/remreload)
(MIT, © 2021 Vivek Jain), which is where the idea comes from. Two things changed:

**Detection.** Remreload finds the `ssh -D` tunnel by matching `lsof` and `pgrep`
output and watches whether that pid lives. With several windows on one host the
match can land on another window's tunnel, and if the lookup fails at startup —
which is exactly what a disconnected window does — it stops for the life of the
window. Here the window's own channel is round-tripped instead: per-window by
construction, no pid.

**When a reload is warranted.** Remreload reloads as soon as a connectivity
command succeeds, by default `ping google.com`. This one waits out a grace
period and probes the actual host first, and can be told to ask before touching a
window with unsaved work — asking at most once.

## Development

```sh
npm install
npm test      # compiles, then runs node:test — no VS Code needed
```

Everything with a decision in it is a module with no VS Code import, so it is
tested directly: `supervisor.ts` (the reload policy, a pure state machine),
`authority.ts` (reading the host out of a remote authority, including the
encoded form), `health.ts` (what a filesystem error says about the connection),
`probecommand.ts` (the probe command line and its quoting), `loop.ts` (one tick
at a time), `statusbar.ts` (the wording). `probes.ts` answers the policy's
questions using VS Code and `ssh`; `extension.ts` is wiring.

To turn it off, disable the extension the usual way, or **Pause Watching This
Window** for just one window.

## License

MIT. See [LICENSE](LICENSE), which carries both copyright notices.
