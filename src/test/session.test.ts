import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Resolver, Watchdog } from '../session';

const host = 'ssh-remote+debian';
const start = `SSH Resolver called for "${host}", attempt 1`;
const lines = (...messages: string[]) => messages.map(m => `[19:30:07.557] ${m}\n`).join('');

test('the suspended Debian resolve exits despite having found its server', () => {
	const r = new Resolver(host);
	assert.equal(r.push(lines(start, '> local-server-1> Spawned ssh, pid=71765',
		'[server] Found running server (pid=42859)')), 'progress');
	assert.equal(r.push(lines('> local-server-1> Timed out')), 'failed');
	assert.equal(r.push(lines('Local server exit: 0')), 'failed');
	assert.equal(r.push(lines(`Exec server for ${host} closed (gracefully)`)), 'failed');
	assert.equal(r.push(''), 'silent');
});

test('ignore foreign authorities, stale local server exits, noise and incomplete lines', () => {
	const r = new Resolver(host);
	assert.equal(r.push(lines(start.replace('debian', 'other'), 'Resolver error: Error')), 'silent');
	assert.equal(r.push(lines(start, 'Local server exit: 0')), 'progress');
	assert.equal(r.push(lines('> local-server-2> Spawned ssh, pid=42')), 'progress');
	assert.equal(r.push(lines('> local-server-1> Timed out', 'Log Level: 2')), 'silent');
	const failure = lines('Resolver error: Error');
	assert.equal(r.push(failure.slice(0, 18)), 'silent');
	assert.equal(r.push(failure.slice(18)), 'failed');
	assert.equal(r.push(lines(start, 'Remote server is listening on port 42363')), 'progress');
});

test('progress can sustain a slow resolve indefinitely, silence cannot', () => {
	const w = new Watchdog(0);
	for (let t = 0; t <= 320_000; t += 8000) {
		assert.ok(w.status(t).remaining > 0);
		w.observe('progress', t);
	}
	w.observe('silent', 329_000);
	assert.equal(w.status(330_000).remaining, 0);
});

test('success clears escalation and failure bypasses even the longest startup allowance', () => {
	for (const [attempt, seconds] of [10, 20, 40, 80, 160, 320, 360, 360].entries()) {
		const w = new Watchdog(0, attempt);
		assert.equal(w.status(0).remaining, seconds * 1000);
		w.observe('failed', 100);
		assert.equal(w.status(101).failed, true);
		w.observe('progress', 200);
		assert.equal(w.status(201).failed, false);
		w.recovered(300);
		assert.equal(w.retries, 0);
		assert.equal(w.status(38_300).remaining, 7000);
	}
});
