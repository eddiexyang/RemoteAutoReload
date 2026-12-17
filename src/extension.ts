/**
 * Wiring: the policy in `supervisor.ts`, the probes in `probes.ts`, and the
 * window they act on.
 *
 * The one rule this file exists to keep: activation must never throw. The
 * original extension gave up here when its startup lookup failed, which is
 * exactly the disconnected state it was installed to fix, so it was reliably
 * absent whenever it was needed.
 */

import * as vscode from 'vscode';
import { INITIAL, applyCommand, tick, type Command, type Config, type State } from './supervisor';
import { Channel, remoteFolder, checkHostReachable, isDirty, sshTarget } from './probes';
import { Loop, nextDelay, resumed } from './loop';
import { SessionLog, Watchdog } from './session';
import { isVisible, statusFor } from './statusbar';
import { removedSettingWarning } from './migration';
import type { SshTarget } from './authority';

const SECTION = 'remoteAutoReload';

function settings() {
	const c = vscode.workspace.getConfiguration(SECTION);
	return {
		pollIntervalMs: c.get<number>('pollIntervalMs', 5000),
		healthTimeoutMs: c.get<number>('healthTimeoutMs', 10_000),
		hostProbeTimeoutMs: c.get<number>('hostProbeTimeoutMs', 8000),
		hostProbeCommand: c.get<string>('hostProbeCommand', ''),
		policy: {
			graceTicks: c.get<number>('graceTicks', 12),
			reloadWhenDirty: c.get<boolean>('reloadWhenDirty', true),
			promptBeforeReload: c.get<boolean>('promptBeforeReload', false),
		} satisfies Config,
	};
}

class Watcher {
	private state: State = INITIAL;
	private lastNote: string | undefined;
	private disposed = false;
	private readonly loop: Loop;
	private readonly channel = new Channel();
	private readonly session: SessionLog;
	private readonly watchdog: Watchdog;
	private readonly retryKey: string;
	private started = 0;
	private revision = 0;
	private wakeTimer: NodeJS.Timeout | undefined;
	private reloadStarted = 0;

	constructor(
		private readonly target: SshTarget,
		private readonly log: vscode.LogOutputChannel,
		private readonly status: vscode.StatusBarItem,
		private readonly context: vscode.ExtensionContext,
	) {
		const authority = remoteFolder()!.authority;
		this.session = new SessionLog(context.logUri.fsPath, authority);
		this.retryKey = 'retries:' + authority;
		this.watchdog = new Watchdog(Date.now(), context.workspaceState.get<number>(this.retryKey, 0));
		this.loop = new Loop({
			run: () => this.run(),
			delayMs: () => nextDelay(this.state.kind === 'healthy' || this.state.kind === 'idle',
				settings().pollIntervalMs, Date.now() - this.started),
			// An unexpected failure is reported and the loop carries on. Going
			// quiet here would look exactly like a healthy window.
			onError: err => this.log.error(`Check failed: ${String(err)}`),
			setTimeout: (fn, ms) => setTimeout(fn, ms),
			clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
		});
	}

	start(): void {
		this.log.info(`Watching ${this.target.label}`);
		this.render();
		this.loop.start();
		let previous = Date.now();
		this.wakeTimer = setInterval(() => {
			const now = Date.now();
			if (resumed(previous, now)) {
				this.log.info('Timer gap, checking connection after resume');
				void this.checkNow();
			}
			previous = now;
		}, 1000);
		this.context.subscriptions.push(vscode.window.onDidChangeWindowState(e => {
			if (e.focused) void this.checkNow();
		}));
	}

	dispose(): void {
		this.disposed = true;
		clearInterval(this.wakeTimer);
		this.loop.stop();
	}

	/** Applies a user command and reports the resulting state. */
	command(command: Command): void {
		this.revision++;
		this.reloadStarted = 0;
		this.state = applyCommand(this.state, command);
		this.log.info(`${command} -> ${this.state.kind}`);
		if (command === 'resume') void this.checkNow();
		this.render();
	}

	/** Runs one tick now, out of band, joining one already under way. */
	checkNow(): Promise<void> {
		return this.loop.runNow();
	}

	private async run(): Promise<void> {
		if (this.disposed) {
			return;
		}

		this.started = Date.now();
		if (this.state.kind === 'idle') return;
		const revision = this.revision;
		if (this.reloadStarted && this.started - this.reloadStarted >= 10_000) {
			this.log.warn('Reload did not close this window, retrying');
			this.state = INITIAL;
			this.reloadStarted = 0;
		}
		const config = settings();
		const observe = async () => {
			const signal = await this.session.read();
			if (signal === 'failed') this.channel.reset();
			if (signal !== 'silent') this.log.info(`Remote-SSH: ${signal}`);
			this.watchdog.observe(signal, Date.now());
			return signal;
		};
		await observe();
		let answered = false;
		const outcome = await tick(
			this.state,
			{
				health: async () => {
					const result = await this.channel.check(Math.min(config.healthTimeoutMs,
						this.watchdog.status(Date.now()).failed ? 250 : 1000));
					answered = result === 'healthy';
					if (!answered) await observe();
					return result;
				},
				session: () => this.watchdog.status(Date.now()),
				hostReachable: () =>
					checkHostReachable(this.target, config.hostProbeTimeoutMs, config.hostProbeCommand),
				recoveredOrProgressing: async () => {
					answered = await this.channel.check(250) === 'healthy';
					return answered || await observe() === 'progress';
				},
				isDirty,
			},
			config.policy,
		);

		if (this.disposed || revision !== this.revision) return;
		if (answered) {
			if (this.state.kind !== 'healthy') this.log.info('Remote filesystem responded');
			if (this.watchdog.retries) void this.saveRetries(0);
			this.watchdog.recovered(Date.now());
			this.reloadStarted = 0;
			this.state = { kind: 'healthy' };
		} else {
			this.state = outcome.state;
		}
		// Log a note the first time it is said, then stay quiet while it repeats.
		// Keying on the note rather than the state kind is what makes an outage
		// visibly count up: a window stuck at "unhealthy 1/13" reads as a dead
		// watcher, which is the impression this extension least wants to give.
		if (outcome.note && outcome.note !== this.lastNote) {
			this.log.info(outcome.note);
		} else if (outcome.note) {
			this.log.debug(outcome.note);
		}
		this.lastNote = outcome.note;
		this.render();

		switch (outcome.action.kind) {
			case 'none':
				break;
			case 'reload':
				await this.reload();
				break;
			case 'prompt':
				this.ask(outcome.action.reason).catch(err => {
					this.log.error(`Prompt failed: ${String(err)}`);
					if (this.state === outcome.state) this.state = INITIAL;
				});
				break;
		}
	}

	private async saveRetries(n: number): Promise<void> {
		try {
			await this.context.workspaceState.update(this.retryKey, n || undefined);
		} catch (err) {
			this.log.warn(`Could not persist retry count: ${String(err)}`);
		}
	}

	private async reload(): Promise<void> {
		const pending = this.state;
		if (pending.kind !== 'reloadPending' || this.disposed) return;
		this.reloadStarted = Date.now();
		let timeout: NodeJS.Timeout | undefined;
		try {
			await Promise.race([
				this.saveRetries(Math.min(6, this.watchdog.retries + 1)),
				new Promise<void>(resolve => { timeout = setTimeout(resolve, 1000); }),
			]);
		} finally {
			clearTimeout(timeout);
		}
		if (this.disposed || this.state !== pending) return;
		this.log.info('Reloading window');
		// A blocked reload command must not stop monitoring indefinitely.
		void Promise.resolve(vscode.commands.executeCommand('workbench.action.reloadWindow')).catch(err => {
			this.log.error(`Reload failed: ${String(err)}`);
			if (this.state === pending) {
				this.reloadStarted = 0;
				this.state = INITIAL;
				void this.checkNow();
			}
		});
	}

	/**
	 * Asks rather than reloading. Deliberately non-modal and asked once: the
	 * original re-issued a reload every tick, so the confirmation dialog it
	 * triggered could not be dismissed and accepting it discarded unsaved work.
	 */
	private async ask(reason: 'dirty' | 'configured'): Promise<void> {
		const pending = this.state;
		const detail =
			reason === 'dirty'
				? 'Reloading is the way back, but this window has unsaved changes and reloading discards them.'
				: 'Reloading will reconnect it.';
		const choice = await vscode.window.showWarningMessage(
			`RemoteAutoReload: ${this.target.label} is reachable again, but this window is still disconnected. ${detail}`,
			'Reload Window',
			'Save All and Reload',
			'Not Now',
		);

		if (this.disposed || this.state !== pending) return;

		if (choice === 'Save All and Reload') {
			if (!await vscode.workspace.saveAll()) {
				this.command('decline');
				return;
			}
		}
		if (choice === 'Reload Window' || choice === 'Save All and Reload') {
			if (this.state !== pending) return;
			const config = settings();
			if (!await checkHostReachable(this.target, config.hostProbeTimeoutMs, config.hostProbeCommand)) {
				if (this.state === pending) this.state = INITIAL;
				return;
			}
			if (this.state === pending) await this.reload();
			return;
		}

		// Dismissing counts as declining: a half-dead link recovers intermittently,
		// and a window whose owner said no must not be asked again on every blip.
		// But only while the question still stands — the connection may have come
		// back while the notification sat there, and dismissing a stale prompt
		// must not switch off a window that is working.
		if (this.state.kind === 'reloadPending') {
			this.command('decline');
		}
	}

	private render(): void {
		// Assigned field by field rather than with Object.assign: this item is the
		// only UI during an outage, and a rename that silently stopped updating it
		// would be invisible. Explicit assignment makes that a compile error.
		const { text, tooltip } = statusFor(this.state, this.target.label);
		this.status.text = text;
		this.status.tooltip = tooltip;
		isVisible(this.state) ? this.status.show() : this.status.hide();
	}
}

export function activate(context: vscode.ExtensionContext): void {
	const log = vscode.window.createOutputChannel('RemoteAutoReload', { log: true });
	context.subscriptions.push(log);

	context.subscriptions.push(
		vscode.commands.registerCommand(`${SECTION}.showLog`, () => log.show()),
	);

	const target = sshTarget();
	if (!target) {
		// Distinguished so a field report is not sent chasing the wrong thing: a
		// remote window with no remote folder has no URI to probe, which is a
		// different situation from a local window.
		log.info(
			vscode.env.remoteName === 'ssh-remote'
				? 'Remote-SSH window with no remote folder open; there is nothing to probe.'
				: `Not a Remote-SSH window (remoteName: ${vscode.env.remoteName ?? 'local'}), standing by.`,
		);
		return;
	}

	// Shown, not just logged: this is the one change that alters behaviour for
	// someone who is not looking. `inspect` still reports a removed key's value.
	void removedSettingWarning(
		vscode.workspace.getConfiguration(SECTION).inspect<boolean>('enabled')?.globalValue,
		context.globalState,
	).then(removed => {
		if (removed) {
			log.warn(removed);
			void vscode.window.showWarningMessage(removed);
		}
	});

	// The one setting this extension cannot work around. Remote-SSH raises its
	// connection error as a modal; at the default `native` that is an OS window,
	// so a reload reconnects underneath it and the error stays on screen. Said
	// once at startup, in the log rather than a notification: it should explain a
	// leftover dialog when someone goes looking, not nag on every window.
	if (vscode.workspace.getConfiguration('window').get<string>('dialogStyle') !== 'custom') {
		log.warn(
			'Set "window.dialogStyle": "custom" so a reload can clear the connection-error dialog. ' +
				'Left native, that dialog is an OS window: this extension reconnects underneath it and ' +
				'the error stays on screen.',
		);
	}

	const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
	status.command = `${SECTION}.showLog`;
	const watcher = new Watcher(target, log, status, context);
	context.subscriptions.push(status, { dispose: () => watcher.dispose() });

	context.subscriptions.push(
		vscode.commands.registerCommand(`${SECTION}.checkNow`, () => watcher.checkNow()),
		vscode.commands.registerCommand(`${SECTION}.pause`, () => watcher.command('pause')),
		vscode.commands.registerCommand(`${SECTION}.resume`, () => watcher.command('resume')),
	);

	watcher.start();
}

export function deactivate(): void {
	// Everything is registered on context.subscriptions.
}
