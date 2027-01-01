import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, renameSync, rmSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as mover from '../lib/index.js';
import { installLifecycle, lifecycleFor, withReleasedSession } from '../lib/lifecycle.js';

test('live lifecycle: explicit stop, request exclusion, failure recovery and unload', async () => {
	const entries = new Map();
	let teardown;
	const agents = {
		get: (id) => entries.get(id),
		async resume({ resumeSessionId: id }) {
			const agent = { id, status: 'running', session: { header: {} }, send() { return 'sent'; } };
			entries.set(id, agent);
			return { agent, async dispose() { await teardown?.(); entries.delete(id); } };
		}
	};
	let off;
	const ctx = { agents, get: (key) => key === 'agents' ? agents : null };
	installLifecycle(ctx, { agents, effect(fn) { off = fn(); } });
	const { agent } = await agents.resume({ resumeSessionId: 'a' });
	await assert.rejects(withReleasedSession(ctx, 'a', false, () => assert.fail()), { code: 'stop-required' });
	assert.equal(agent.send(), 'sent');
	teardown = async () => {
		assert.throws(() => agent.send(), { code: 'migration-in-progress' });
		await assert.rejects(agents.resume({ resumeSessionId: 'a' }), { code: 'migration-in-progress' });
	};
	await assert.rejects(withReleasedSession(ctx, 'a', true, () => { throw new Error('disk failure'); }), /disk failure/);
	assert.equal(lifecycleFor(ctx, 'a'), null);
	assert.throws(() => agent.send(), { code: 'migration-in-progress' });
	const next = await agents.resume({ resumeSessionId: 'a' });
	assert.equal(next.agent.send(), 'sent');
	off();
	assert.equal(lifecycleFor(ctx, 'a'), null);
});

test('delete lifecycle: no reload on success, restore after failure only when archive survives', async () => {
	const entries = new Map();
	let reloads = 0;
	let teardown;
	const agents = {
		get: (id) => entries.get(id),
		async resume({ resumeSessionId: id }) {
			const agent = { id, status: 'idle', session: { header: {} }, send() {} };
			entries.set(id, agent);
			return { agent, async dispose() { entries.delete(id); } };
		}
	};
	const ctx = { get: (key) => key === 'agents' ? agents : key === 'sessionController' ? {
		async resolveAgent(id) { reloads++; return agents.resume({ resumeSessionId: id }); }
	} : null };
	installLifecycle(ctx, { agents, effect(fn) { teardown = fn(); } });
	try {
		await agents.resume({ resumeSessionId: 'delete' });
		await withReleasedSession(ctx, 'delete', false, () => 'deleted', { reloadOnSuccess: false });
		assert.equal(entries.has('delete'), false);
		assert.equal(reloads, 0, 'never recreate the deleted conversation');
		await agents.resume({ resumeSessionId: 'rollback' });
		await assert.rejects(withReleasedSession(ctx, 'rollback', false, () => { throw new Error('rollback complete'); },
			{ reloadOnSuccess: false, canReload: () => true }), /rollback complete/);
		assert.equal(reloads, 1);
		assert.ok(entries.has('rollback'));
		await assert.rejects(withReleasedSession(ctx, 'rollback', false, () => { throw new Error('archive unavailable'); },
			{ reloadOnSuccess: false, canReload: () => false }), /archive unavailable/);
		assert.equal(reloads, 1, 'failed physical rollback must not create a blank session');
	} finally { teardown(); }
});

for (const header of [
	{ parentSession: 'parent', isSeeded: true },
	{ parentSession: 'parent', isSeeded: true, delegationDepth: 0 },
	{ parentSession: 'parent' },
	{ parentSession: 'parent', origin: 'subagent' },
	{ delegationDepth: 1 },
	{ parentSession: 'parent', isSeeded: true, origin: 'subagent', delegationDepth: 2 }
]) {
	for (const deleting of [false, true]) {
		test(`lineage guard: ${JSON.stringify(header)} (${deleting ? 'delete' : 'move'})`, async () => {
			const entries = new Map();
			let disposals = 0, operations = 0, reloads = 0, teardown;
			const agents = {
				get: (id) => entries.get(id),
				async resume({ resumeSessionId: id }) {
					const agent = { id, status: 'idle', session: { header }, send() {} };
					entries.set(id, agent);
					return { agent, async dispose() { disposals++; entries.delete(id); } };
				}
			};
			const ctx = { get: (key) => key === 'agents' ? agents : key === 'sessionController' ? {
				async resolveAgent(id) { reloads++; return agents.resume({ resumeSessionId: id }); }
			} : null };
			installLifecycle(ctx, { agents, effect(fn) { teardown = fn(); } });
			try {
				const original = await agents.resume({ resumeSessionId: 'child' });
				const run = () => withReleasedSession(ctx, 'child', false, () => { operations++; return 'done'; },
					{ reloadOnSuccess: !deleting });
				if (header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) {
					await assert.rejects(run(), /Live subagent migration is unsupported/);
					assert.deepEqual([disposals, operations, reloads], [0, 0, 0]);
					assert.equal(agents.get('child'), original.agent);
					assert.equal(lifecycleFor(ctx, 'child').handle, original);
				} else {
					assert.equal(await run(), 'done');
					assert.deepEqual([disposals, operations, reloads], [1, 1, deleting ? 0 : 1]);
					assert.equal(entries.has('child'), !deleting);
				}
			} finally { teardown(); }
		});
	}
}

const modules = process.env.DSH_TEST_NODE_MODULES;
const load = (name) => import(pathToFileURL(join(resolve(modules), '@deepseek-ai', name, 'lib/index.js')).href);

test('installed LocaleRuntime: bind follows locale changes and disposers unregister dictionaries',
	{ skip: !modules }, () => {
	const file = join(resolve(modules), '@deepseek-ai/dsh-client-locale/lib/client.js');
	let exported;
	runInNewContext(readFileSync(file, 'utf8'), {
		window: { __ModuleLoader__: { load({ factory }) { exported = factory(() => ({})); } } },
		navigator: { language: 'zh-CN', languages: ['zh-CN'] }, console
	});
	const locale = new exported.LocaleRuntime({ emit() {} }, undefined, { languages: ['en'], preference: 'en' });
	const stop = locale.register('test-mover', { en: { title: 'Move {n}' }, zh: { title: '移动 {n}' } });
	const t = locale.bind('test-mover');
	assert.equal(t('title', { n: 2 }), 'Move 2');
	let changed = 0;
	const unsubscribe = locale.subscribe(() => changed++);
	locale.setLocale('zh');
	assert.equal(t('title', { n: 2 }), '移动 2');
	assert.equal(changed, 1);
	unsubscribe(); stop();
	assert.equal(t('title'), 'title');
});

test('installed client Controller: a Provider reference keeps the removed generation alive until released',
	{ skip: !modules, timeout: 10000 }, async () => {
	const cordis = await load('cordis');
	// Execute installed client logic, exposing the otherwise bundle-local class
	// only inside this test. Renderer stores/transport are inert fixtures; actual
	// Controller retention, scope retirement and Session flags are unmodified.
	const file = join(resolve(modules), '@deepseek-ai/dsh-api-session-controller/lib/client.js');
	// The client bundle is minified in newer runtimes, so the export statement
	// may or may not carry spaces around `=`. Match either shape and fail loudly
	// when the anchor disappears, instead of silently injecting into nothing.
	const raw = readFileSync(file, 'utf8');
	const source = raw.replace(/exports\.apply\s*=\s*apply;/,
		(match) => `exports.__ClientSessions = ClientSessions; ${match}`);
	assert.notEqual(source, raw, 'client bundle must still export `apply`; update the injection anchor');
	let exports;
	const store = {
		notifySubscribers(listeners) { for (const listener of [...listeners]) listener(); },
		createSnapshotStore(initial) {
			let value = initial;
			const listeners = new Set();
			return { getSnapshot: () => value,
				subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
				set(next) { value = next; store.notifySubscribers(listeners); } };
		}
	};
	runInNewContext(source, { window: { __ModuleLoader__: { load({ factory }) {
		exports = factory((name) => {
			if (name === '@deepseek-ai/cordis') return cordis;
			if (name === '@deepseek-ai/dsh-client-store') return store;
			if (name === '@deepseek-ai/dsh-api-gateway/client') return { RemoteJournalStream: class {} };
			throw new Error(`Unexpected client dependency: ${name}`);
		});
	} } }, console, AbortController, AbortSignal, queueMicrotask, setTimeout, clearTimeout });
	const root = new cordis.Context();
	try {
		let listed = [];
		let listCalls = 0;
		const client = new exports.__ClientSessions(root, { session: {
			async list() { listCalls++; return { ok: true, value: { items: listed } }; }
		} });
		const id = 'session-retained-view';
		const summary = { sessionId: id, blank: false, running: false, agentAvailable: true, updatedAt: 1 };
		client.handleSessionAdded(summary);
		const main = client.retainAgentScope(id);
		const provider = client.retainAgentScope(id);
		const previous = main.binding;
		client.handleSessionRemoved(id);
		client.handleSessionAdded(summary);
		if (previous.session.getSnapshot().removed) {
			main.release();
			const premature = client.retainAgentScope(id);
			assert.equal(premature.binding, previous, 'immediate reopen reuses the removed instance');
			premature.release();
			await new Promise((resolve) => {
				const stop = client.retainInfo(id).subscribe(() => {
					if (client.binding(id) !== previous) { stop(); resolve(); }
				});
				setTimeout(() => provider.release(), 0);
			});
			const fresh = client.retainAgentScope(id);
			assert.notEqual(fresh.binding, previous);
			assert.equal(fresh.binding.session.getSnapshot().removed, false);
			fresh.release();
		} else {
			// New controllers revive the existing view on session-added.
			assert.equal(client.binding(id), previous);
			assert.equal(previous.session.getSnapshot().removed, false);
			main.release();
			provider.release();
		}
		client.handleSessionRemoved(id);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(client.list.getSnapshot().ids.includes(id), false);
		listed = [summary];
		await client.refresh();
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(listCalls, 1);
		assert.equal(client.list.getSnapshot().ids.includes(id), true,
			'public refresh restores cold archive metadata without an Agent-created event or restart');
	} finally {
		await root.fiber.dispose();
	}
});

test('installed DSH AgentLoop: dispose writer, physical move, resume same session and append',
	{ skip: !modules, timeout: 30000 }, async () => {
	const { Context } = await load('cordis');
	const { default: Agents } = await load('dsh-agent');
	const legacySessions = await load('dsh-session');
	const Sessions = legacySessions.default ?? (await load('dsh-session-store')).default;
	const modern = !legacySessions.default;
	const directoryEvent = modern ? 'workspace-root/change' : 'working-directory/change';
	const { default: Projections } = await load('dsh-session-projection');
	const { default: Loop } = await load('dsh-agent-loop');
	const persistence = await load('dsh-session-persistence-jsonl');
	const home = mkdtempSync(join(tmpdir(), 'wsm-live-'));
	const prior = process.env.DSH_HOME;
	process.env.DSH_HOME = home;
	const root = new Context();
	const a = join(home, 'a'), b = join(home, 'b');
	mkdirSync(a); mkdirSync(b);
	const groups = ['a', 'b'].map((id, i) => ({ id, path: [a,b][i], record: { sessionIds: [] },
		async attachSession(id) { this.record.sessionIds.push(id); },
		async detachSession(id) { this.record.sessionIds = this.record.sessionIds.filter((x) => x !== id); } }));
	// DSH 0.2.2 refuses to start a turn without a provider/model selection;
	// the abort observer below runs before any model call, so the route is inert.
	const modelOptions = { provider: 'test-provider', model: 'test-model' };
	try {
		root.provide('workspaceRegistry', { list: () => groups, get: (id) => groups.find((x) => x.id === id) });
		let dispatch;
		root.provide('connection', { rpc: { handle(_channel, handler) { dispatch = handler; return () => {}; } } });
		root.provide('webServer', {});
		root.provide('llm', {});
		// DSH 0.2.2 resolves the tool set before `agent/pre-step`, so the loop
		// needs a real `resolve` entry point even when no tool is ever executed.
		root.provide('tools', { getAll() { return []; }, async resolve() { return { tools: [] }; } });
		root.provide('systemPrompt', { variable() {}, assemble() { return []; } });
		await root.plugin(Sessions).await();
		await root.plugin(persistence, { root: join(home, 'sessions'), compression: 'zstd' }).await();
		if (modern) await root.plugin((await load('dsh-session-data-persisted')).default).await();
		for (const plugin of [Projections, Agents]) await root.plugin(plugin).await();
		await root.plugin({ name: 'lifecycle-observer', inject: ['agents'], apply(ctx) { installLifecycle(ctx, ctx); } }).await();
		await root.plugin(Loop, { agents: [], maxParallelToolCalls: 1 }).await();
		const agents = root.get('agents');
		root.provide('sessionController', { async resolveAgent(id) {
			return { agent: agents.get(id) ?? (await agents.resume({ resumeSessionId: id, agentOptions: modelOptions })).agent };
		} });
		await root.plugin(mover).await();
		await new Promise(setImmediate);
		const id = 'session-live-test';
		const first = await agents.create({ sessionId: id, meta: { cwd: a }, agentOptions: modelOptions });
		first.agent.session.append(directoryEvent, { cwd: a });
		groups[0].record.sessionIds.push(id);
		assert.ok(lifecycleFor(root, id), 'real public lifecycle handle was captured');
		const moved = await mover.moveSessionEntry(root, { sessionId: id, targetWorkspaceId: 'b' });
		assert.equal(moved.verified, true);
		assert.equal(root.get('sessions').get(id).header.cwd, b, 'controller restores from the actual target');
		const resumed = lifecycleFor(root, id).handle;
		assert.equal(resumed.agent.session.header.cwd, b);
		resumed.agent.session.append(directoryEvent, { cwd: b });
		const attach = groups[0].attachSession;
		groups[0].attachSession = async () => { throw new Error('injected attach failure'); };
		await assert.rejects(mover.moveSessionEntry(root, { sessionId: id, targetWorkspaceId: 'a' }), /rolled back cleanly/);
		assert.equal(agents.get(id).session.header.cwd, b, 'failed move reloads the original workspace');
		groups[0].attachSession = attach;
		const recovered = lifecycleFor(root, id).handle;
		recovered.agent.session.append(directoryEvent, { cwd: b });
		await recovered.dispose();
		const read = await root.get('sessionPersistence').open(id, 'read');
		assert.equal((await read.read()).events.at(-1).data.cwd, b);
		await read.close();
		// Exercise cancellation of a real running driver without a model call.
		const active = await agents.resume({ resumeSessionId: id, agentOptions: modelOptions });
		let entered;
		const started = new Promise((resolve) => { entered = resolve; });
		const off = root.on('agent/pre-step', async ({ signal }) => {
			entered();
			await new Promise((resolve) => {
				if (signal.aborted) resolve();
				else signal.addEventListener('abort', resolve, { once: true });
			});
			return { kind: 'reject' };
		});
		active.agent.followup({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'test' }] });
		await started;
		assert.equal(active.agent.status, 'running');
		await assert.rejects(mover.moveSessionEntry(root, { sessionId: id, targetWorkspaceId: 'a' }), { code: 'stop-required' });
		const blocked = await dispatch('mover.repoint', { workspaceId: 'b', newPath: home });
		assert.equal(blocked.error.code, 'stop-required');
		assert.equal(groups[1].path, b);
		assert.equal(active.agent.status, 'running', 'refusal does not stop the task');
		const back = await mover.moveSessionEntry(root, { sessionId: id, targetWorkspaceId: 'a', stopRunning: true });
		assert.equal(back.verified, true);
		assert.equal(agents.get(id).session.header.cwd, a);
		off();
		const again = lifecycleFor(root, id).handle;
		assert.equal(again.agent.session.header.cwd, a);
		const deleted = await mover.deleteSessionToTrash(root, { sessionId: id });
		assert.equal(deleted.deleted, true);
		assert.equal(agents.get(id), undefined, 'deleted Agent is not reloaded');
		assert.equal(root.get('sessions').get(id), undefined, 'real Session writer is released');
		assert.equal(lifecycleFor(root, id), null);
		// Use the installed SessionStore's actual fork constructor, then persist
		// its header/prefix through the real AgentLoop creation lifecycle.
		const parent = await agents.create({ sessionId: 'fork-parent', meta: { cwd: a }, agentOptions: modelOptions });
		parent.agent.session.append(directoryEvent, { cwd: a });
		const sessions = root.get('sessions');
		let child;
		if (modern) {
			const data = parent.agent.session.data;
			await sessions.flush(parent.agent.session);
			const fork = await data.fork('fork-child', { at: data.snapshotEvents().at(-1).seq });
			try {
				await fork.flush();
			} finally {
				await fork.close();
			}
			child = (await agents.resume({ resumeSessionId: 'fork-child', agentOptions: modelOptions })).agent.session;
		} else {
			const forkOwner = root.plugin({ name: 'test-fork-owner', inject: ['sessions'], async apply(ctx) {
				child = ctx.get('sessions').fork(parent.agent.session, undefined, 'fork-child');
				await ctx.get('sessions').flush(child);
			} });
			await forkOwner.await();
			await forkOwner.dispose();
			await agents.create({ sessionId: child.id, meta: child.header,
				seed: child.snapshotEvents(), inheritedEventCount: child.inheritedEventCount, agentOptions: modelOptions });
		}
		groups[0].record.sessionIds.push(child.id);
		const lineage = child.header.parentSession;
		assert.ok(lineage === undefined || lineage === parent.agent.id);
		assert.equal(agents.get(child.id).session.header.parentSession, lineage);
		assert.equal(agents.get(child.id).session.header.isSeeded, true);
		assert.equal(agents.get(child.id).session.header.origin, undefined);
		const forkMove = await mover.moveSessionEntry(root, { sessionId: child.id, targetWorkspaceId: 'b' });
		assert.equal(forkMove.verified, true);
		const forked = agents.get(child.id).session;
		assert.equal(forked.header.parentSession, lineage);
		assert.equal(forked.header.isSeeded, true, 'move keeps the seeded-fork flag');
		assert.equal(forked.header.cwd, b);
		forked.append(directoryEvent, { cwd: b });
		await root.get('sessions').flush(forked);
		const undone = await dispatch('mover.undo', { historyId: forkMove.historyId });
		assert.equal(undone.ok, true, JSON.stringify(undone));
		assert.equal(undone.value.undone, true);
		assert.equal(agents.get(child.id).session.header.cwd, a);
		agents.get(child.id).session.append(directoryEvent, { cwd: a });
		await root.get('sessions').flush(agents.get(child.id).session);
		assert.equal(parent.agent.session.header.cwd, a, 'parent remains in its original workspace');
		const batch = await dispatch('mover.moveMany', { sessions: [{ sessionId: child.id }, { sessionId: parent.agent.id }], targetWorkspaceId: 'b' });
		assert.equal(batch.ok, true, JSON.stringify(batch));
		assert.equal(batch.value.failedCount, 0);
		const batchUndo = await dispatch('mover.undo', { historyId: batch.value.historyId });
		assert.equal(batchUndo.ok, true, JSON.stringify(batchUndo));
		assert.equal(batchUndo.value.undoneCount, 2);
		for (const sid of [child.id, parent.agent.id]) {
			const session = agents.get(sid).session;
			assert.equal(session.header.cwd, a);
			session.append(directoryEvent, { cwd: a });
			await root.get('sessions').flush(session);
		}
		// Repoint a renamed workspace while both the parent and fork are resident.
		const renamed = join(home, 'renamed-project');
		renameSync(a, renamed);
		if (modern) {
			const environment = { resources: [{ kind: 'dir', path: a }] };
			delete groups[0].path;
			groups[0].defaultEnvironmentId = 'env-a';
			root.get('workspaceRegistry').environments = {
				get: () => environment,
				async setResources(id, resources) {
					assert.equal(id, 'env-a');
					environment.resources = resources;
				}
			};
		} else {
			groups[0].mutate = async update => {
				groups[0].record = update(groups[0].record);
				groups[0].path = groups[0].record.path;
			};
		}
		const request = { workspaceId: 'a', fromPath: a, newPath: renamed };
		const before = agents.get(child.id);
		const preview = await dispatch('mover.repoint', { ...request, dryRun: true });
		assert.equal(preview.value.count, 2);
		assert.equal(agents.get(child.id), before);
		const repointed = await dispatch('mover.repoint', request);
		assert.equal(repointed.ok, true, JSON.stringify(repointed));
		assert.equal(repointed.value.movedCount, 2, JSON.stringify(repointed));
		for (const sid of [child.id, parent.agent.id]) {
			const session = agents.get(sid).session;
			assert.equal(session.header.cwd, renamed);
			session.append(directoryEvent, { cwd: renamed });
			await sessions.flush(session);
		}
		assert.equal((await mover.deleteSessionToTrash(root, { sessionId: child.id })).deleted, true);
		assert.equal(agents.get(child.id), undefined);
		assert.ok(agents.get(parent.agent.id), 'deleting a fork leaves its parent live');
	} finally {
		await root.fiber.dispose();
		if (prior === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prior;
		rmSync(home, { recursive: true, force: true, maxRetries: 3 });
	}
});
