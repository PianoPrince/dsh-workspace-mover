// Opt-in integration checks against an extracted DSH runtime. DSH 0.4 moved
// workspace directories into default environments, so these compose the real
// storage, persistence, workspace registry, tool runtime and mover plugin.
// Skipped when DSH_TEST_NODE_MODULES is unset or the runtime is older than 0.4.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as mover from '../lib/index.js';

const modules = process.env.DSH_TEST_NODE_MODULES;
const load = (name) => import(pathToFileURL(join(resolve(modules), '@deepseek-ai', name, 'lib/index.js')).href);

const supportsEnvironments = (() => {
  if (!modules) return false;
  try {
    const pkg = JSON.parse(readFileSync(join(resolve(modules), '@deepseek-ai', 'dsh-workspace', 'package.json'), 'utf8'));
    const [major, minor] = String(pkg.version).split('.').map((part) => Number.parseInt(part, 10));
    return Number.isInteger(major) && Number.isInteger(minor) && (major > 0 || minor >= 4);
  } catch {
    return false;
  }
})();

async function compose() {
  const { Context } = await load('cordis');
  const [storage, storageJson, storageDomain, persistence, workspace, toolRuntime, toolRegistryNative] = await Promise.all([
    load('dsh-storage'),
    load('dsh-storage-json'),
    load('dsh-storage-domain'),
    load('dsh-session-persistence-jsonl'),
    load('dsh-workspace'),
    load('dsh-tools'),
    load('dsh-tool-registry-native')
  ]);
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'wsm-dsh-040-')));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const A = join(home, 'project-alpha');
  const B = join(home, 'project-beta');
  mkdirSync(A);
  mkdirSync(B);
  const root = new Context();
  let dispatch;
  let plugin;
  try {
    root.provide('connection', { rpc: { handle(_channel, handler) { dispatch = handler; return () => { dispatch = undefined; }; } } });
    root.provide('webServer', {});
    root.provide('systemPrompt', { tools() {} });
    await root.plugin(storage.default).await();
    await root.plugin(storageJson, { root: join(home, 'storages') }).await();
    await root.plugin(storageDomain, { backend: 'json' }).await();
    await root.plugin(persistence, { root: join(home, 'sessions'), compression: 'zstd' }).await();
    await root.plugin(workspace.default).await();
    await root.plugin(toolRuntime.default).await();
    await root.plugin(toolRegistryNative).await();
    const registry = root.get('workspaceRegistry');
    await registry.create(A, 'Alpha');
    await registry.create(B, 'Beta');
    plugin = root.plugin(mover);
    await plugin.await();
    await new Promise(setImmediate);
    return {
      home, A, B, root, dispatch,
      store: root.get('sessionPersistence'),
      registry,
      async dispose() {
        try { await plugin?.dispose(); } catch { /* best effort */ }
        try { await root.fiber?.dispose?.(); } catch { /* best effort */ }
        if (previousHome === undefined) delete process.env.DSH_HOME;
        else process.env.DSH_HOME = previousHome;
        try { rmSync(home, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
      }
    };
  } catch (error) {
    try { await root.fiber?.dispose?.(); } catch { /* preserve the original failure */ }
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    try { rmSync(home, { recursive: true, force: true, maxRetries: 3 }); } catch { /* preserve the original failure */ }
    throw error;
  }
}

async function createAccountedSession(env, id) {
  const writer = await env.store.create({ id, cwd: env.A, version: 4, createdAt: Date.now(), isSeeded: false, delegationDepth: 0 });
  await writer.append([{ type: 'workspace-root/change', seq: 0, time: Date.now(), data: { cwd: env.A } }]);
  await writer.close();
  const alpha = (await env.registry.list()).find((workspace) => env.registry.environments.mainDirectory(workspace.defaultEnvironmentId) === env.A);
  await alpha.attachSession(id);
  return alpha;
}

test('installed DSH 0.4: preview, move and mover_list_sessions use default environments',
  { skip: !supportsEnvironments, timeout: 60000 }, async () => {
  const env = await compose();
  try {
    assert.equal(env.registry.list().some((workspace) => 'path' in workspace), false, 'this runtime stores directories in environments');
    const alpha = await createAccountedSession(env, 'session-installed-040');
    const beta = (await env.registry.list()).find((workspace) => workspace.id !== alpha.id);
    assert.ok(beta, 'second workspace exists');

    const preview = await env.dispatch('mover.preview', { sessionId: 'session-installed-040', targetWorkspaceId: beta.id });
    assert.equal(preview.ok, true, JSON.stringify(preview));
    assert.equal(preview.value.status, 'safe');
    assert.equal(preview.value.target.path, env.B);

    const moved = await env.dispatch('mover.move', { sessionId: 'session-installed-040', targetWorkspaceId: beta.id });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal(moved.value.verified, true);
    assert.equal(moved.value.to.cwd, env.B);
    assert.equal(existsSync(mover.artifactPath(env.store.root, env.A, 'session-installed-040')), false);
    assert.equal(mover.readHeader(readFileSync(mover.artifactPath(env.store.root, env.B, 'session-installed-040')), 'zstd').cwd, env.B);
    const reader = await env.store.open('session-installed-040', 'read');
    const log = await reader.read();
    await reader.close();
    assert.equal(log.events.at(-1).type, 'workspace-root/change');
    assert.equal(log.events.at(-1).data.cwd, env.B);
    assert.deepEqual(alpha.sessionIds, []);
    assert.ok(beta.sessionIds.includes('session-installed-040'));

    const batch = await env.root.get('tools').execute({
      calls: [{ type: 'tool-call', id: 'call-1', name: 'mover_list_sessions', arguments: '{}' }],
      signal: new AbortController().signal
    });
    const result = batch.results[0]?.result;
    assert.ok(result, 'tool produced a result');
    assert.equal(result.isError, false, JSON.stringify(result));
    const listed = JSON.parse(result.content[0].text);
    assert.equal(listed.workspaces.find((workspace) => workspace.workspaceId === alpha.id).path, env.A);
    assert.equal(listed.workspaces.find((workspace) => workspace.workspaceId === beta.id).path, env.B);
    assert.equal(listed.sessions.find((session) => session.sessionId === 'session-installed-040').status, 'ok');

    const doctor = await env.dispatch('mover.doctor', {});
    assert.equal(doctor.value.checks.find((check) => check.id === 'workspaces').state, 'pass');
  } finally {
    await env.dispose();
  }
});

test('installed DSH 0.4: workspace repoint updates the environment and preserves extra resources',
  { skip: !supportsEnvironments, timeout: 60000 }, async () => {
  const env = await compose();
  try {
    const id = 'session-repoint-040';
    const alpha = await createAccountedSession(env, id);
    const extra = join(env.home, 'extra-resource');
    mkdirSync(extra);
    await env.registry.environments.setResources(alpha.defaultEnvironmentId, [
      { kind: 'dir', path: env.A },
      { kind: 'dir', path: extra }
    ]);
    const movedDir = `${env.A}-moved`;
    renameSync(env.A, movedDir);
    const expected = realpathSync(movedDir);

    const result = await env.dispatch('mover.repoint', { workspaceId: alpha.id, newPath: movedDir });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.pathUpdated, true);
    assert.equal(result.value.movedCount, 1);
    assert.equal(result.value.from, env.A);
    assert.equal(result.value.to, expected);
    assert.deepEqual(env.registry.environments.get(alpha.defaultEnvironmentId).resources, [
      { kind: 'dir', path: expected },
      { kind: 'dir', path: extra }
    ]);
    assert.equal(env.registry.environments.mainDirectory(alpha.defaultEnvironmentId), expected);
    assert.equal(existsSync(mover.artifactPath(env.store.root, env.A, id)), false);
    assert.equal(mover.readHeader(readFileSync(mover.artifactPath(env.store.root, expected, id)), 'zstd').cwd, expected);
    const reader = await env.store.open(id, 'read');
    const log = await reader.read();
    await reader.close();
    assert.equal(log.events.at(-1).type, 'workspace-root/change');
    assert.equal(log.events.at(-1).data.cwd, expected);
    assert.ok(alpha.sessionIds.includes(id));
  } finally {
    await env.dispose();
  }
});
