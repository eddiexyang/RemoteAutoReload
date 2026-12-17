import { open, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export type Signal = 'failed' | 'progress' | 'silent';

/** Only trust resolver blocks for this exact authority in this extension host. */
export class Resolver {
	private matching = false;
	private partial = '';
	private localId = '';

	constructor(private readonly authority: string) {}

	push(chunk: string): Signal {
		const lines = (this.partial + chunk).split(/\r?\n/);
		this.partial = lines.pop()!.slice(-8192);
		let signal: Signal = 'silent';
		for (const line of lines) {
			const text = /^\[\d\d:\d\d:\d\d\.\d+\] (.*)$/.exec(line)?.[1];
			if (!text) continue;
			const resolver = /^SSH Resolver called for "([^"]+)"/.exec(text);
			if (resolver) {
				this.matching = resolver[1] === this.authority;
				this.localId = '';
				if (this.matching) signal = 'progress';
				continue;
			}
			if (!this.matching) continue;
			const local = /^> local-server-(\d+)> (.*)/.exec(text);
			if (local && /Running ssh connection command|Spawned ssh/.test(local[2])) {
				this.localId = local[1];
				signal = 'progress';
			}
			if (local && this.localId && local[1] !== this.localId) continue;
			if (text.startsWith('Resolver error:') || (this.localId && text.startsWith('Local server exit:')) ||
				text.startsWith(`Exec server for ${this.authority} closed`) ||
				local?.[2].startsWith('Timed out')) {
				signal = 'failed';
			} else if (/^(Remote server is listening|Tunneled port |Resolved "|Starting forwarding server|Exec server for .* created and cached|\[server\] (Found running server|Installing|Starting|Downloading|Unpacking)|> (Downloading|Installing|Unpacking|Starting VS Code|.*%))/.test(text)) {
				signal = 'progress';
			}
		}
		return signal;
	}
}

/** The local output channel lives beside context.logUri. Never follow another
 * window, an older extension host, or a symlink to an unrelated log. */
export class SessionLog {
	private file: string | undefined;
	private offset = 0;
	private resolver: Resolver;
	private readonly since = Date.now() - process.uptime() * 1000;

	constructor(private readonly logDir: string, private readonly authority: string) {
		this.resolver = new Resolver(authority);
	}

	private async locate(): Promise<string | undefined> {
		const root = dirname(this.logDir);
		const dirs = (await readdir(root, { withFileTypes: true }))
			.filter(d => d.isDirectory() && /^output_logging_\d{8}T\d{6}$/.test(d.name))
			.map(d => d.name).sort().reverse();
		for (const name of dirs.slice(0, 2)) {
			const dir = join(root, name);
			const entry = (await readdir(dir, { withFileTypes: true }))
				.find(f => f.isFile() && /^\d+-Remote - SSH\.log$/.test(f.name));
			if (!entry) continue;
			const file = join(dir, entry.name);
			if ((await stat(file)).birthtimeMs >= this.since) return file;
		}
		return undefined;
	}

	async read(): Promise<Signal> {
		try {
			this.file ??= await this.locate();
			if (!this.file) return 'silent';
			const file = await open(this.file, 'r');
			try {
				const { size } = await file.stat();
				if (size < this.offset) {
					this.offset = 0;
					this.resolver = new Resolver(this.authority);
				}
				let signal: Signal = 'silent';
				while (this.offset < size) {
					const buffer = Buffer.alloc(Math.min(size - this.offset, 65536));
					const { bytesRead } = await file.read(buffer, 0, buffer.length, this.offset);
					if (!bytesRead) break;
					this.offset += bytesRead;
					const next = this.resolver.push(buffer.toString('utf8', 0, bytesRead));
					if (next !== 'silent') signal = next;
				}
				return signal;
			} finally {
				await file.close();
			}
		} catch {
			this.file = undefined;
			this.offset = 0;
			this.resolver = new Resolver(this.authority);
			return 'silent';
		}
	}
}

/** Track silence across polls. Progress restarts the timer, routine log noise
 * does not. A new resolver supersedes a previous failure. */
export class Watchdog {
	private failed = false;
	private since: number;
	private connected = false;

	constructor(now: number, public retries = 0) {
		this.since = now;
	}

	observe(signal: Signal, now: number): void {
		if (signal === 'silent') return;
		this.failed = signal === 'failed';
		this.since = now;
	}

	recovered(now: number): void {
		this.since = now;
		this.failed = false;
		this.connected = true;
		this.retries = 0;
	}

	status(now: number) {
		const limit = this.connected ? 45_000 : Math.min(360_000, 10_000 * 2 ** this.retries);
		return { failed: this.failed, remaining: Math.max(0, this.since + limit - now) };
	}
}
