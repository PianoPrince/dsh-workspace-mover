// DSH 0.4 workspace layout regression: workspace directories live in the
// default environment instead of `entity.path`, and there is no public
// `entity.mutate` path channel. These fixtures deliberately omit both so the
// old implementation fails with `reading 'length'` before any archive moves.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, renameSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { zstdCompressSync, constants } from 'node:zlib';

import { apply, artifactPath, readHeader, sessionDir } from '../lib/index.js';

const OPTS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };

let root, A, B, extra;
let ctx, registry, environments, envRecords, registered, cleanups, envUpdates;

function makeRoot() {
  const candidates = [
    process.env.WSM_TEST_ROOT ? join(process.env.WSM_TEST_ROOT, 'wsm-env-') : null,
    join(tmpdir(), 'wsm-env-')
  ].filter(Boolean);
  let lastErr;
  for (const base of candidates) {
    try { return mkdtempSync(base); } catch (err) { lastErr = err; }
  }
  throw lastErr;
}

function makeArtifact(header) {
  const head = zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n', 'utf8'), OPTS);
  const ev = zstdCompressSync(Buffer.from(JSON.stringify({ seq: 1 }) + '\n', 'utf8'), OPTS);
  return Buffer.concat([head, ev]);
}

function findArtifact(sessionId) {
  for (const proj of readdirSync(root)) {
    if (!(proj.startsWith('--') && proj.endsWith('--'))) continue;
    const dir = join(root, proj, sessionId);
    if (!existsSync(dir)) continue;
    const names = readdirSync(dir)
      .filter((name) => /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/.test(name))
      .sort((a, b) => {
        const va = Number(/^session\.v([1-9][0-9]*)\.jsonl/.exec(a)?.[1] ?? 0);
        const vb = Number(/^session\.v([1-9][0-9]*)\.jsonl/.exec(b)?.[1] ?? 0);
        return vb - va;
      });
    if (names.length) return join(dir, names[0]);
  }
  throw new Error(`artifact for ${sessionId} not found`);
}

/** DSH 0.4 Workspace: no `.path`, no `.mutate`, directory read from its default environment. */
function makeWorkspace(id, envId, title) {
  const record = { title, defaultEnvironmentId: envId, sessionIds: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  return {
    id,
    record,
    get defaultEnvironmentId() { return envId; },
    get title() { return record.title; },
    get sessionIds() { return record.sessionIds.filter((sid) => registry.headers.has(String(sid))); },
    async setTitle(next) {
      record.title = String(next);
      record.updatedAt = new Date().toISOString();
    },
    async mutate(fn) {
      // DSH 0.4 still exposes this package-private channel, but it validates
      // every updated record as current; writing the legacy `path` field fails
      // after the table write has already happened. This is the exact failure
      // from repoint ("still has its version 2 record").
      Object.assign(record, fn({ ...record }));
      if ('path' in record) throw new Error(`workspace '${id}' still has its version 2 record`);
    },
    async attachSession(sessionId) {
      if (!record.sessionIds.includes(sessionId)) {
        const sid = String(sessionId);
        if (!registry.headers.has(sid)) {
          const artifact = findArtifact(sid);
          registry.headers.set(sid, readHeader(readFileSync(artifact), artifact.endsWith('.zstd') ? 'zstd' : 'none'));
        }
        record.sessionIds.unshift(sessionId);
      }
    },
    async detachSession(sessionId) {
      record.sessionIds = record.sessionIds.filter((sid) => sid !== sessionId);
    }
  };
}

/** Public EnvironmentStore contract of DSH 0.4, backed by a map. */
function makeEnvironments(records) {
  const store = {
    get(id) {
      const record = records.get(id);
      if (!record) return undefined;
      return { id, resources: record.resources.map((resource) => ({ ...resource })), createdAt: record.createdAt, updatedAt: record.updatedAt };
    },
    require(id) {
      const environment = store.get(id);
      if (!environment) {
        const err = new Error(`no environment has the id '${id}'`);
        err.code = 'ENVIRONMENT_UNKNOWN';
        throw err;
      }
      return environment;
    },
    mainDirectory(id) {
      return store.require(id).resources[0].path;
    },
    async setResources(id, resources) {
      const record = records.get(id);
      if (!record) {
        const err = new Error(`no environment has the id '${id}'`);
        err.code = 'ENVIRONMENT_UNKNOWN';
        throw err;
      }
      if (!Array.isArray(resources) || resources.length === 0) {
        const err = new Error('an environment needs at least one directory');
        err.code = 'ENVIRONMENT_RESOURCES_INVALID';
        throw err;
      }
      const seen = new Set();
      const next = [];
      for (const resource of resources) {
        if (resource?.kind !== 'dir' || typeof resource.path !== 'string') {
          const err = new Error('environment resources must name directories');
          err.code = 'ENVIRONMENT_RESOURCES_INVALID';
          throw err;
        }
        const path = realpathSync(resource.path);
        if (!statSync(path).isDirectory() || seen.has(path)) {
          const err = new Error(`invalid environment directory '${resource.path}'`);
          err.code = 'ENVIRONMENT_RESOURCES_INVALID';
          throw err;
        }
        seen.add(path);
        next.push({ kind: 'dir', path });
      }
      envUpdates.push({ id, resources: next });
      record.resources = next;
      record.updatedAt = new Date().toISOString();
      return store.get(id);
    }
  };
  return store;
}

beforeEach(() => {
  root = realpathSync(makeRoot());
  A = join(root, 'proj-alpha');
  B = join(root, 'proj-beta');
  extra = join(root, 'extra-resource');
  mkdirSync(A, { recursive: true });
  mkdirSync(B, { recursive: true });
  mkdirSync(extra, { recursive: true });
  process.env.DSH_HOME = root;
  registered = [];
  cleanups = [];
  envUpdates = [];

  const sourceArtifact = artifactPath(root, A, 'session-aaa');
  mkdirSync(dirname(sourceArtifact), { recursive: true });
  writeFileSync(sourceArtifact, makeArtifact({ type: 'session', id: 'session-aaa', cwd: A, title: 'Alpha discussion' }));

  const headerCache = new Map();
  registry = {
    headers: headerCache,
    environments: null,
    archivedSessionIds: [],
    entities: new Map(),
    get(id) { return this.entities.get(id); },
    list() { return ['wid-a', 'wid-b'].map((id) => this.entities.get(id)); }
  };
  headerCache.set('session-aaa', { type: 'session', id: 'session-aaa', cwd: A, title: 'Alpha discussion' });
  envRecords = new Map([
    ['env-a', { resources: [{ kind: 'dir', path: A }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }],
    ['env-b', { resources: [{ kind: 'dir', path: B }], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }]
  ]);
  environments = makeEnvironments(envRecords);
  registry.environments = environments;
  const entityA = makeWorkspace('wid-a', 'env-a', 'Alpha');
  const entityB = makeWorkspace('wid-b', 'env-b', 'Beta');
  entityA.record.sessionIds.push('session-aaa');
  registry.entities.set('wid-a', entityA);
  registry.entities.set('wid-b', entityB);

  const persistence = {
    root,
    compression: 'zstd',
    tracker: { writers: new Map() },
    async flush() {},
    async list() {
      const out = [];
      if (!existsSync(root)) return out;
      for (const proj of readdirSync(root)) {
        if (!(proj.startsWith('--') && proj.endsWith('--'))) continue;
        const projPath = join(root, proj);
        for (const idDir of readdirSync(projPath)) {
          const dir = join(projPath, idDir);
          const names = existsSync(dir) ? readdirSync(dir).filter((name) => /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/.test(name)) : [];
          if (!names.length) continue;
          names.sort((a, b) => {
            const va = Number(/^session\.v([1-9][0-9]*)\.jsonl/.exec(a)?.[1] ?? 0);
            const vb = Number(/^session\.v([1-9][0-9]*)\.jsonl/.exec(b)?.[1] ?? 0);
            return vb - va;
          });
          const file = join(dir, names[0]);
          try { out.push(readHeader(readFileSync(file), file.endsWith('.zstd') ? 'zstd' : 'none')); } catch { /* skip */ }
        }
      }
      return out;
    }
  };
  let rpcHandler = null;
  ctx = {
    workspaceRegistry: registry,
    sessionPersistence: persistence,
    logger: { info() {}, warn() {} },
    get: (key) => key === 'tools' ? ctx.tools : key === 'approval' ? ctx.approval : undefined,
    effect(register) {
      const cleanup = register();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
    connection: { rpc: { handle(_channel, handler) { rpcHandler = handler; return () => {}; } } },
    tools: { register(definition) { registered.push(definition); } },
    approval: { async request() { return 'allowed-once'; } }
  };
  ctx.__rpc = () => rpcHandler;
});

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  delete process.env.DSH_HOME;
  rmSync(root, { recursive: true, force: true });
});

async function call(endpoint, payload) {
  return await ctx.__rpc()(endpoint, payload ?? {});
}

function assertLosslessJson(value, path = '$') {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `${path} must be a finite number`);
    return;
  }
  assert.notEqual(value, undefined, `${path} must not be undefined`);
  assert.equal(typeof value, 'object', `${path} must be JSON data`);
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertLosslessJson(item, `${path}[${index}]`));
    return;
  }
  for (const [key, item] of Object.entries(value)) assertLosslessJson(item, `${path}.${key}`);
}

test('DSH 0.4 preview resolves target directories from default environments', async () => {
  apply(ctx);
  const plan = await call('mover.preview', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(plan.value.status, 'safe');
  assert.equal(plan.value.source.cwd, A);
  assert.equal(plan.value.target.path, B);
  assert.equal(plan.value.target.collision, false);
});

test('DSH 0.4 move relocates the archive through environment-backed workspaces', async () => {
  apply(ctx);
  const result = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.to.cwd, B);
  assert.equal(result.value.verified, true);
  assert.equal(existsSync(artifactPath(root, A, 'session-aaa')), false);
  assert.equal(readHeader(readFileSync(artifactPath(root, B, 'session-aaa'))).cwd, B);
  assert.ok(registry.get('wid-b').record.sessionIds.includes('session-aaa'));
  assert.ok(!registry.get('wid-a').record.sessionIds.includes('session-aaa'));

  const history = await call('mover.history');
  assert.equal(history.ok, true, JSON.stringify(history));
  assert.equal(history.value.items[0].to, B);
});

test('DSH 0.4 mover_list_sessions returns resolved paths and lossless JSON', async () => {
  apply(ctx);
  const list = registered.find((tool) => tool.name === 'mover_list_sessions');
  assert.ok(list, 'mover_list_sessions registered');
  const value = await list.execute({}, { agent: { session: {} }, signal: undefined });
  assertLosslessJson(value);
  const alpha = value.workspaces.find((workspace) => workspace.workspaceId === 'wid-a');
  const beta = value.workspaces.find((workspace) => workspace.workspaceId === 'wid-b');
  assert.equal(alpha.path, A);
  assert.equal(beta.path, B);
  assert.equal(alpha.sessionCount, 1);
  assert.equal(value.sessions.find((session) => session.sessionId === 'session-aaa').status, 'ok');
  const rendered = list.output.render({}, value);
  assert.doesNotThrow(() => JSON.parse(rendered[0].text));
});

test('DSH 0.4 doctor reports environment-backed folders as present', async () => {
  apply(ctx);
  const result = await call('mover.doctor');
  assert.equal(result.ok, true, JSON.stringify(result));
  const workspaces = result.value.checks.find((check) => check.id === 'workspaces');
  assert.equal(workspaces.state, 'pass');
  assert.match(workspaces.detail, /2 paths all present/);
});

test('DSH 0.4 workspace repoint updates the default environment and preserves extra resources', async () => {
  apply(ctx);
  envRecords.get('env-a').resources.push({ kind: 'dir', path: extra });
  const moved = `${A}-moved`;
  renameSync(A, moved);
  const expectedRoot = realpathSync(moved);

  const result = await call('mover.repoint', { workspaceId: 'wid-a', newPath: moved });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.pathUpdated, true);
  assert.equal(result.value.movedCount, 1);
  assert.equal(result.value.from, A);
  assert.equal(result.value.to, expectedRoot);

  assert.deepEqual(environments.get('env-a').resources, [
    { kind: 'dir', path: expectedRoot },
    { kind: 'dir', path: extra }
  ]);
  assert.equal('path' in registry.get('wid-a').record, false, 'repoint must not write a legacy path field');
  assert.equal(envUpdates.length, 1, 'directory change uses environments.setResources');
  assert.equal(environments.mainDirectory('env-a'), expectedRoot);
  assert.equal(readHeader(readFileSync(artifactPath(root, expectedRoot, 'session-aaa'))).cwd, expectedRoot);
  assert.equal(existsSync(artifactPath(root, A, 'session-aaa')), false);
  assert.ok(registry.get('wid-a').record.sessionIds.includes('session-aaa'));
  assert.equal(registry.headers.get('session-aaa').cwd, expectedRoot);
});

test('DSH 0.4 repoint leaves a skipped session cache at its old cwd', async () => {
  apply(ctx);
  registry.get('wid-a').record.sessionIds.push('session-zzz');
  registry.headers.set('session-zzz', { type: 'session', id: 'session-zzz', cwd: A, title: 'Zeta' });
  const sourceZzz = artifactPath(root, A, 'session-zzz');
  mkdirSync(dirname(sourceZzz), { recursive: true });
  writeFileSync(sourceZzz, makeArtifact({ type: 'session', id: 'session-zzz', cwd: A, title: 'Zeta' }));
  const moved = `${A}-moved`;
  renameSync(A, moved);
  const expectedRoot = realpathSync(moved);
  const collision = artifactPath(root, expectedRoot, 'session-zzz');
  mkdirSync(dirname(collision), { recursive: true });
  writeFileSync(collision, makeArtifact({ type: 'session', id: 'session-zzz', cwd: expectedRoot, title: 'Zeta' }));

  const result = await call('mover.repoint', { workspaceId: 'wid-a', newPath: moved });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.movedCount, 1);
  assert.deepEqual(result.value.skipped.map((item) => item.sessionId), ['session-zzz']);
  assert.equal(registry.headers.get('session-aaa').cwd, expectedRoot);
  assert.equal(registry.headers.get('session-zzz').cwd, A, 'skipped archive keeps its actual cwd in the cache');
  assert.ok(existsSync(sourceZzz), 'skipped archive stays at the old location');
  assert.ok(existsSync(collision), 'pre-existing target collision is untouched');
});

test('DSH 0.4 repoint refuses an environment without setResources before touching files', async () => {
  apply(ctx);
  const full = environments;
  registry.environments = {
    get: (id) => full.get(id),
    require: (id) => full.require(id),
    mainDirectory: (id) => full.mainDirectory(id)
  };
  const moved = `${A}-moved`;
  renameSync(A, moved);
  const before = readFileSync(artifactPath(root, A, 'session-aaa'));

  const result = await call('mover.repoint', { workspaceId: 'wid-a', newPath: moved });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'unsupported');
  assert.match(result.error.message, /setResources/);
  assert.equal(full.mainDirectory('env-a'), A);
  assert.equal(registry.headers.get('session-aaa').cwd, A);
  assert.deepEqual(readFileSync(artifactPath(root, A, 'session-aaa')), before);
  assert.equal(envUpdates.length, 0);
});
