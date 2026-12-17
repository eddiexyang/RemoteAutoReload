/**
 * Turning VS Code and the shell into the three questions the policy asks.
 *
 * Kept apart from `supervisor.ts` so the policy stays testable without a window,
 * and apart from `extension.ts` so the wiring stays readable.
 */

import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { sshTargetFromAuthority, type SshTarget } from './authority';
import { buildProbe } from './probecommand';
import { healthFromError } from './health';
import type { Health } from './supervisor';

/** The SSH target of a Remote-SSH window — or undefined if this is not one. */
export function sshTarget(): SshTarget | undefined {
	if (vscode.env.remoteName !== 'ssh-remote') {
		return undefined;
	}
	// There is no public API for the remote authority, but a remote window's
	// folders carry it: `vscode-remote://ssh-remote+<host>/path`. Taken from the
	// first REMOTE folder, since a multi-root window may list a local one first.
	return sshTargetFromAuthority(remoteFolder()?.authority);
}

/**
 * The window's first remote folder, which is both the probe target and the host.
 *
 * Falls back to a remote `.code-workspace` file: this extension also activates
 * as the resolve starts, and a workspace whose file lives on the remote may not
 * have listed its folders yet. The file's URI carries the same authority.
 */
export function remoteFolder(): vscode.Uri | undefined {
	const folder = vscode.workspace.workspaceFolders?.find(f => f.uri.scheme === 'vscode-remote')?.uri;
	const file = vscode.workspace.workspaceFile;
	return folder ?? (file?.scheme === 'vscode-remote' ? file : undefined);
}

/** VS Code cannot cancel stat. Keep one outstanding request and collect late
 * replies, even when a dozen checks have elapsed during a stuck resolve. */
export class Channel {
	private pending: { reply?: Health; wake?: (result: Health) => void } | undefined;

	/** A new resolver has its own channel. A late reply from the old one
	 * must neither validate nor block the new connection. */
	reset(): void {
		this.pending = undefined;
	}

	async check(timeoutMs: number): Promise<Health> {
		const target = remoteFolder();
		if (!target) return 'unknown';
		if (!this.pending) {
			const request: NonNullable<Channel['pending']> = {};
			const done = (reply: Health) => {
				request.reply = reply;
				request.wake?.(reply);
			};
			Promise.resolve(vscode.workspace.fs.stat(target)).then(
				() => done('healthy'),
				(err: unknown) => done(healthFromError(err instanceof vscode.FileSystemError ? err.code : undefined)),
			);
			this.pending = request;
		}

		const request = this.pending;
		let timer: NodeJS.Timeout | undefined;
		try {
			const result = request.reply ?? await new Promise<Health>(resolve => {
				request.wake = resolve;
				timer = setTimeout(() => resolve('timeout'), timeoutMs);
			});
			if (result !== 'timeout') this.pending = undefined;
			return result;
		} finally {
			delete request.wake;
			clearTimeout(timer);
		}
	}
}

/** Runs a command, resolving to its success rather than throwing on failure. */
function succeeds(file: string, args: string[], timeoutMs: number): Promise<boolean> {
	// execFile routes a failed spawn to the callback too, so a non-zero exit, a
	// timeout, and a missing binary all arrive the same way: as "no".
	return new Promise(resolve => {
		execFile(file, args, { timeout: timeoutMs, killSignal: 'SIGKILL' }, err => resolve(!err));
	});
}

/**
 * Whether the SSH host answers right now.
 *
 * Asked before reloading because VS Code turns a failed first resolve into a
 * fatal error with no retry, so a reload into an unreachable host converts a
 * window that would have recovered into one that cannot.
 */
export function checkHostReachable(target: SshTarget, timeoutMs: number, override: string): Promise<boolean> {
	const { file, args } = buildProbe(target, override, process.platform);
	return succeeds(file, args, timeoutMs);
}

/** Whether any editor holds unsaved changes, including ones not currently visible. */
export function isDirty(): boolean {
	return (
		vscode.workspace.textDocuments.some(d => d.isDirty) ||
		vscode.window.tabGroups.all.some(group => group.tabs.some(tab => tab.isDirty))
	);
}
