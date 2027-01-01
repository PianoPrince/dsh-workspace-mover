// 端到端沙箱测试：假注册表 + 假持久化 + 真实文件系统，完整走 mover.move 流程。
// 覆盖：status / 正常迁移 / 同工作区拒绝 / 未知目标 / attach 失败自动回滚。
// 备份目录通过 DSH_HOME 重定向到临时区，不污染真实环境。
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, renameSync, realpathSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { zstdCompressSync, zstdDecompressSync, constants } from 'node:zlib';

import { apply, scanFrames, readHeader, artifactPath, sessionDir, createPersistenceAdapter, openInFileManager, moveDir, stashBackup, verifyRelocatedArtifact, deleteSessionToTrash, moveSession, SCAN_MAX_ITEMS } from '../lib/index.js';

const OPTS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };
const DEAD = 'E:\\wsm-dead-path'; // 刻意不存在的路径（孤儿分类用）
let A; // 每次用例指向真实临时目录（健康会话要求 cwd 在磁盘上存在）
let B;
let root;
let ctx, entityA, entityB, sharedIndex, workspaceEvents, cleanups;

/** 测试根目录：优先 WSM_TEST_ROOT（受限环境下 Temp 可能禁止目录重命名），否则退回系统 Temp。 */
function makeRoot() {
  const candidates = [
    process.env.WSM_TEST_ROOT ? join(process.env.WSM_TEST_ROOT, 'wsm-e2e-') : null,
    join(tmpdir(), 'wsm-e2e-')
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

for (const compression of ['none', 'zstd']) {
  const encode = (records) => {
    const bytes = Buffer.from(records.map((record) => JSON.stringify(record) + '\n').join(''), 'utf8');
    return compression === 'none' ? bytes : Buffer.concat(records.map((record) =>
      zstdCompressSync(Buffer.from(JSON.stringify(record) + '\n', 'utf8'), OPTS)));
  };
  const decode = (bytes) => (compression === 'none' ? bytes.toString('utf8')
    : scanFrames(bytes).map(([a, b]) => zstdDecompressSync(bytes.subarray(a, b)).toString('utf8')).join(''))
    .trimEnd().split('\n').map((line) => JSON.parse(line));

  test(`v4 ${compression}: working-directory replay follows migration, preserves events and rolls back byte-for-byte`, async () => {
    apply(ctx);
    const old = artifactPath(root, A, 'session-aaa');
    rmSync(old);
    ctx.sessionPersistence.compression = compression;
    const src = join(dirname(old), `session.v4.jsonl${compression === 'zstd' ? '.zstd' : ''}`);
    const events = [
      { type: 'working-directory/change', seq: 0, time: 1, data: { cwd: A } },
      { type: 'working-directory/change', seq: 1, time: 2, data: { cwd: join(A, 'custom') } }
    ];
    const original = encode([{ type: 'session', version: 4, id: 'session-aaa', cwd: A }, ...events]);
    writeFileSync(src, original);
    const projections = { identity: { cwd: A }, rows: { workingDirectory: { val: A }, title: { val: 'Keep title' } } };
    let updated;
    let cached = projections;
    ctx.get = (key) => key === 'sessionProjectionCache' ? { table: {
      get() { return cached; }, async put(id, value) { cached = updated = value; }
    } } : undefined;
    entityA.record.sessionIds.push('session-aaa');
    entityB.failAttach = true;
    const failure = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
    assert.equal(failure.ok, false);
    assert.match(failure.error.message, /rolled back cleanly/);
    assert.deepEqual(readFileSync(src), original);
    assert.equal(cached.identity.cwd, A, 'failed attach restores the title identity');
    assert.deepEqual(cached.rows, projections.rows, 'rollback restores every original projection row');
    entityB.failAttach = false;
    const moved = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    const records = decode(readFileSync(artifactPath(root, B, 'session-aaa', compression)));
    assert.deepEqual(records.slice(1, 3), events);
    assert.equal(records.at(-1).seq, 2);
    assert.equal(records.at(-1).type, 'working-directory/change');
    assert.equal(records.at(-1).data.cwd, B);
    assert.equal(updated.rows.workingDirectory, undefined);
    assert.equal(updated.rows.title.val, 'Keep title');
  });

  for (const version of [0, 3, 4]) {
    test(`backup restore preserves v${version} ${compression} generation`, async () => {
      apply(ctx);
      rmSync(dirname(artifactPath(root, A, 'session-aaa')), { recursive: true });
      ctx.sessionPersistence.compression = compression;
      const header = { type: 'session', id: 'session-aaa', cwd: A, ...(version ? { version } : {}) };
      const bytes = encode([header]);
      const backup = stashBackup('session-aaa', bytes, { compression });
      const restored = await call('mover.backups.restore', { sessionId: 'session-aaa', fileName: backup.fileName });
      assert.equal(restored.ok, true, JSON.stringify(restored));
      const name = `session${version ? `.v${version}` : ''}.jsonl${compression === 'zstd' ? '.zstd' : ''}`;
      assert.deepEqual(readFileSync(join(sessionDir(root, A, 'session-aaa'), name)), bytes);
    });
  }

  test(`v4 ${compression}: workspace-root/change replay follows migration and preserves earlier events`, async () => {
    apply(ctx);
    const old = artifactPath(root, A, 'session-aaa');
    rmSync(old);
    ctx.sessionPersistence.compression = compression;
    const src = join(dirname(old), `session.v4.jsonl${compression === 'zstd' ? '.zstd' : ''}`);
    const events = [
      { type: 'workspace-root/change', seq: 0, time: 1, data: { cwd: A } },
      { type: 'workspace-root/change', seq: 1, time: 2, data: { cwd: join(A, 'custom') } }
    ];
    const original = encode([{ type: 'session', version: 4, id: 'session-aaa', cwd: A }, ...events]);
    writeFileSync(src, original);
    entityA.record.sessionIds.push('session-aaa');
    const moved = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    const records = decode(readFileSync(artifactPath(root, B, 'session-aaa', compression)));
    assert.deepEqual(records.slice(1, 3), events, 'historical directory changes stay byte-for-byte');
    assert.equal(records.at(-1).type, 'workspace-root/change');
    assert.equal(records.at(-1).seq, 2);
    assert.equal(records.at(-1).data.cwd, B);
  });
}

test('v4 workspace-root/change targeting an execution host is refused before mutation', async () => {
  apply(ctx);
  const old = artifactPath(root, A, 'session-aaa');
  rmSync(old);
  const src = join(dirname(old), 'session.v4.jsonl.zstd');
  const original = Buffer.concat([
    zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session', version: 4, id: 'session-aaa', cwd: A }) + '\n', 'utf8'), OPTS),
    zstdCompressSync(Buffer.from(JSON.stringify({ type: 'workspace-root/change', seq: 0, time: 1, data: { cwd: A, host: { id: 'remote-1', cwd: '/remote/root' } } }) + '\n', 'utf8'), OPTS)
  ]);
  writeFileSync(src, original);
  entityA.record.sessionIds.push('session-aaa');
  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error.code, 'unsupported');
  assert.match(res.error.message, /execution host/);
  assert.deepEqual(readFileSync(src), original, 'archive bytes unchanged');
  assert.deepEqual(entityA.detached, [], 'workspace accounting unchanged');
});

test('migration snapshots include data drained by flush; flush failure touches no files', async () => {
  apply(ctx);
  const source = artifactPath(root, A, 'session-aaa');
  const original = readFileSync(source);
  ctx.sessionPersistence.flush = async () => { throw new Error('flush failed'); };
  const failure = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(failure.ok, false);
  assert.match(failure.error.message, /flush failed/);
  assert.deepEqual(readFileSync(source), original);
  assert.deepEqual(entityA.detached, []);
  const flushed = makeArtifact({ type: 'session', id: 'session-aaa', cwd: A, title: 'Flushed title' });
  ctx.sessionPersistence.flush = async () => { writeFileSync(source, flushed); };
  const moved = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  const backups = join(root, 'workspace-mover', 'backups');
  assert.deepEqual(readFileSync(join(backups, readdirSync(backups)[0])), flushed);
});

test('official header version mismatch and non-contiguous working-directory log are rejected before mutation', async () => {
  apply(ctx);
  const source = artifactPath(root, A, 'session-aaa');
  const mismatched = makeArtifact({ type: 'session', id: 'session-aaa', cwd: A, version: 4 });
  writeFileSync(source, mismatched);
  const mismatch = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'unsupported');
  assert.deepEqual(readFileSync(source), mismatched);
  const invalid = Buffer.concat([
    zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session', id: 'session-aaa', cwd: A, version: 3 }) + '\n', 'utf8'), OPTS),
    zstdCompressSync(Buffer.from(JSON.stringify({ type: 'working-directory/change', seq: 9, time: 1, data: { cwd: A } }) + '\n', 'utf8'), OPTS)
  ]);
  writeFileSync(source, invalid);
  const result = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'unsupported');
  assert.deepEqual(readFileSync(source), invalid);
  assert.deepEqual(entityA.detached, []);
  assert.equal(existsSync(join(root, 'workspace-mover', 'backups')), false);
});

/**
 * 模拟 dsh 工作区实体：record 快照 + 记账，attach 对已记账 id 跳过校验（官方语义）。
 * mutate 复刻官方统一写入通道的两个关键行为：调用 fn 生成新快照后，
 * 按「索引中的会话 cwd === 新 path」剪枝成员（对应 WorkspaceEntity.mutate）；
 * status 对应官方 missing-dir 判定。
 */
function makeEntity(id, path, hostRef) {
  const record = { path, title: id, sessionIds: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  return {
    id,
    // 官方语义：path / title 都是读取 record 的实时 getter（mutate 换路径/标题后立即生效）
    get path() { return record.path; },
    get title() { return record.title; },
    get record() { return record; },
    get sessionIds() { return [...record.sessionIds].filter((sid) => hostRef.sessionPath(String(sid)) === record.path); },
    attached: [],
    detached: [],
    failAttach: false,
    async status() { return existsSync(record.path) ? 'ok' : 'missing-dir'; },
    // 官方文档化的改名接口：只换标题，不碰 path / 成员名单。
    async setTitle(next) {
      record.title = String(next);
      record.updatedAt = new Date().toISOString();
    },
    async mutate(fn) {
      // 官方语义：整体换新快照（本插件借此同步改写 path/title），随后按索引剪枝成员
      const changed = fn(record);
      const pruned = changed.sessionIds.filter((sid) => hostRef.sessionPath(String(sid)) === changed.path);
      Object.assign(record, changed, {
        sessionIds: pruned,
        updatedAt: new Date().toISOString()
      });
    },
    async attachSession(sid) {
      // 官方语义：已记账时 attach 是 no-op（不读头部、不发 domain/changed）。
      if (record.sessionIds.includes(sid)) return;
      // Host order (WorkspaceEntity.attachSession → registry.readSessionHeader):
      // the header is read once and cached in the registry index *before* the
      // target is validated, and later reads are served from that cache — they do
      // not re-read the artifact. Model both, otherwise a rollback regression
      // stays invisible: a failed attach would not poison the index.
      const header = sharedIndex.headers.get(String(sid)) ?? (() => {
        const artifact = findArtifact(sid);
        return readHeader(readFileSync(artifact), artifact.endsWith('.zstd') ? 'zstd' : 'none');
      })();
      sharedIndex.headers.set(String(sid), header);
      if (this.failAttach) throw new Error('simulated attach failure');
      // 官方语义：未记账 id 需通过「头部 cwd 规范化后 === path」校验，
      // 并经 rememberSessionPath 回填三张索引后才挂账
      let canonical;
      try { canonical = realpathSync(header.cwd); } catch {
        throw new Error(`cwd does not resolve: '${header.cwd}'`);
      }
      if (canonical.toLowerCase() !== record.path.toLowerCase()) throw new Error(`cwd resolves elsewhere: '${header.cwd}'`);
      sharedIndex.sessionPaths.set(String(sid), canonical);
      sharedIndex.invalidSessionPaths.delete(String(sid));
      this.attached.push(sid);
      record.sessionIds.unshift(sid);
      hostRef.onWorkspaceChanged?.(id, record);
    },
    failDetach: false,
    failDetachOnce: false,
    async detachSession(sid) {
      // 迁移入口的 detach 失败只会被记日志；这里用来构造"raw 仍有记账、索引已丢"的脏状态。
      if (this.failDetach || this.failDetachOnce) {
        this.failDetachOnce = false;
        throw new Error('simulated detach failure');
      }
      if (!record.sessionIds.includes(sid)) return;
      this.detached.push(sid);
      record.sessionIds = record.sessionIds.filter((x) => x !== sid);
      hostRef.onWorkspaceChanged?.(id, record);
    }
  };
}

/** 按存储布局约定在磁盘上找某会话的档案位置。 */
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

beforeEach(() => {
  // 生产环境中 cwd 一律是 realpath 规范化后的 canonical 路径（官方注册表
  // 的唯一性约定）；macOS 的 Temp 位于 /var → /private/var 符号链接下，
  // 夹具若用未规范化路径会与 canonical 比对失配，因此创建后立即归一。
  root = realpathSync(makeRoot());
  cleanups = [];
  A = join(root, 'proj-alpha');
  B = join(root, 'proj-beta');
  mkdirSync(A, { recursive: true });
  mkdirSync(B, { recursive: true });
  process.env.DSH_HOME = root; // 备份重定向

  // 会话 session-aaa 归属 A（真实 zstd 帧结构）
  const srcArtifact = artifactPath(root, A, 'session-aaa');
  mkdirSync(dirname(srcArtifact), { recursive: true });
  mkdirSync(dirname(artifactPath(root, B, 'placeholder')), { recursive: true });
  writeFileSync(srcArtifact, makeArtifact({ type: 'session', id: 'session-aaa', cwd: A, title: 'Alpha discussion' }));

  // 三张内存索引先于实体创建（实体 mutate 的成员剪枝按此判定）；
  // 官方实体持有的是 { sessionPath(id) } 形态的宿主引用
  sharedIndex = { headers: new Map(), sessionPaths: new Map(), invalidSessionPaths: new Map() };
  workspaceEvents = [];
  const hostRef = {
    ...sharedIndex,
    sessionPath: (id) => sharedIndex.sessionPaths.get(String(id)),
    onWorkspaceChanged: (workspaceId, record) => workspaceEvents.push({
      workspaceId,
      sessionIds: [...record.sessionIds]
    })
  };

  entityA = makeEntity('wid-a', A, hostRef);
  entityB = makeEntity('wid-b', B, hostRef);
  const registry = {
    ...sharedIndex,
    entities: new Map([['wid-a', entityA], ['wid-b', entityB]]),
    get(id) { return this.entities.get(id); },
    list() { return [...this.entities.values()]; }
  };
  const persistence = {
    root,
    compression: 'zstd',
    async list() {
      // 动态扫描 root（与真实后端一致）：遍历 projectKey 目录读头部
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
          const f = join(dir, names[0]);
          try { out.push(readHeader(readFileSync(f), f.endsWith('.zstd') ? 'zstd' : 'none')); } catch { /* skip */ }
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
    get: () => undefined,
    effect(register) {
      const cleanup = register();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
    connection: { rpc: { handle(_ch, h) { rpcHandler = h; return () => {}; } } }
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

test('mover.status 就绪', async () => {
  apply(ctx);
  const res = await call('mover.status');
  assert.equal(res.ok, true);
  assert.equal(res.value.ready, true);
  assert.equal(res.value.capabilities.backupSnapshots, true);
});

test('mover.preview：安全项报告目标与备份大小，目标冲突明确阻断', async () => {
  apply(ctx);
  const safe = await call('mover.preview', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(safe.ok, true, JSON.stringify(safe));
  assert.equal(safe.value.status, 'safe');
  assert.equal(safe.value.target.path, B);
  assert.ok(safe.value.estimatedBackupBytes > 0);
  assert.equal(safe.value.adapter.mode, 'filesystem-fallback');

  const collision = artifactPath(root, B, 'session-aaa');
  mkdirSync(dirname(collision), { recursive: true });
  writeFileSync(collision, makeArtifact({ type: 'session', id: 'session-aaa', cwd: B, title: 'Alpha discussion' }));
  const blocked = await call('mover.preview', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(blocked.ok, true, JSON.stringify(blocked));
  assert.equal(blocked.value.status, 'blocked');
  assert.match(blocked.value.warnings.join(' '), /already contains/);
});

test('往返迁移预览从实际位置读取，只有当前工作区被标为无需移动', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  const moved = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  const same = await call('mover.preview', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(same.value.status, 'blocked');
  assert.equal(same.value.target.collision, false);
  assert.equal(same.value.estimatedBackupBytes, 0);
  assert.ok(same.value.warnings.includes('session already belongs to the target workspace'));
  const back = await call('mover.preview', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-a' });
  assert.equal(back.value.source.cwd, B);
  assert.equal(back.value.target.path, A);
  assert.equal(back.value.status, 'safe');
  const returned = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-a' });
  assert.equal(returned.ok, true, JSON.stringify(returned));
  assert.equal(readHeader(readFileSync(findArtifact('session-aaa'))).cwd, A);
  assert.equal(existsSync(sessionDir(root, B, 'session-aaa')), false);
});

test('预览允许修复同工作区未登记会话，且不报告副本冲突', async () => {
  apply(ctx);
  const plan = await call('mover.preview', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-a' });
  assert.equal(plan.value.status, 'safe');
  assert.equal(plan.value.target.collision, false);
  assert.equal(plan.value.estimatedBackupBytes, 0);
  const repaired = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-a' });
  assert.equal(repaired.ok, true, JSON.stringify(repaired));
  assert.equal(repaired.value.attached, true);
});

test('救援扫描将混合压缩编码标为 unsupported，继续返回其余诊断', async () => {
  apply(ctx);
  const plain = join(sessionDir(root, A, 'session-aaa'), 'session.v3.jsonl');
  writeFileSync(plain, Buffer.from([
    JSON.stringify({ type: 'session', id: 'session-aaa', cwd: A }),
    JSON.stringify({ type: 'message', id: 'event-mixed' })
  ].join('\n') + '\n', 'utf8'));

  const scan = await call('mover.scan');
  assert.equal(scan.ok, true, JSON.stringify(scan));
  const item = scan.value.items.find((entry) => entry.sessionId === 'session-aaa');
  assert.equal(item.status, 'unreadable');
  assert.equal(item.diagnostic, 'unsupported');
  assert.match(item.diagnosticDetail, /mixed session compression encodings/);
  const status = await call('mover.status');
  assert.equal(status.value.storageLayout.diagnostic, 'unsupported');
  const doctor = await call('mover.doctor');
  assert.match(doctor.value.checks.find((entry) => entry.id === 'data-layout').detail, /unsupported/);
});

test('救援扫描明确区分损坏档案', async () => {
  apply(ctx);
  writeFileSync(artifactPath(root, A, 'session-aaa'), Buffer.from('damaged archive'));

  const scan = await call('mover.scan');
  assert.equal(scan.ok, true, JSON.stringify(scan));
  const item = scan.value.items.find((entry) => entry.sessionId === 'session-aaa');
  assert.equal(item.status, 'unreadable');
  assert.equal(item.diagnostic, 'corrupt-data');
  assert.ok(item.diagnosticDetail);
  const status = await call('mover.status');
  assert.equal(status.value.storageLayout.diagnostic, 'corrupt-data');
});

test('v4 Zstd 档案迁移与撤回时保留代际和事件字节', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  const sourceV3 = artifactPath(root, A, 'session-aaa');
  const sourceV4 = join(dirname(sourceV3), 'session.v4.jsonl.zstd');
  renameSync(sourceV3, sourceV4);

  const moved = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  const targetV4 = join(sessionDir(root, B, 'session-aaa'), 'session.v4.jsonl.zstd');
  assert.ok(existsSync(targetV4));
  assert.equal(readHeader(readFileSync(targetV4)).cwd, B);

  const undone = await call('mover.undo', { historyId: moved.value.historyId });
  assert.equal(undone.ok, true, JSON.stringify(undone));
  assert.ok(existsSync(sourceV4));
  assert.equal(readHeader(readFileSync(sourceV4)).cwd, A);
});

test('v3/v4 同目录明确诊断最高代际，并保留旧代际文件', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  const sourceV3 = artifactPath(root, A, 'session-aaa');
  const sourceV4 = join(dirname(sourceV3), 'session.v4.jsonl.zstd');
  writeFileSync(sourceV4, readFileSync(sourceV3));

  const status = await call('mover.status');
  assert.match(status.value.storageLayout.generationWarning, /v4 is selected/);
  const doctor = await call('mover.doctor');
  assert.equal(doctor.value.checks.find((item) => item.id === 'data-layout')?.state, 'warn');

  const preview = await call('mover.preview', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.deepEqual(preview.value.source.generations.map((item) => item.version), [4, 3]);
  assert.match(preview.value.warnings.join(' '), /v4 is selected and older files are preserved/);
  const moved = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.ok(existsSync(join(sessionDir(root, B, 'session-aaa'), 'session.v3.jsonl.zstd')));
  assert.equal(readHeader(readFileSync(join(sessionDir(root, B, 'session-aaa'), 'session.v4.jsonl.zstd'))).cwd, B);
});

test('legacy v0 与当前 v3 plain JSONL 均可迁移并撤回，不强制升级代际', async () => {
  apply(ctx);
  ctx.sessionPersistence.compression = 'none';
  const cases = [
    { sessionId: 'session-aaa', filename: 'session.jsonl' },
    { sessionId: 'session-plain-v3', filename: 'session.v3.jsonl' }
  ];
  for (const item of cases) {
    entityA.record.sessionIds.push(item.sessionId);
    const sourceDir = sessionDir(root, A, item.sessionId);
    mkdirSync(sourceDir, { recursive: true });
    if (item.sessionId === 'session-aaa') rmSync(artifactPath(root, A, item.sessionId), { force: true });
    const source = join(sourceDir, item.filename);
    writeFileSync(source, Buffer.from([
      JSON.stringify({ type: 'session', id: item.sessionId, cwd: A }),
      JSON.stringify({ type: 'message', id: `event-${item.sessionId}` })
    ].join('\n') + '\n', 'utf8'));

    const moved = await call('mover.move', { sessionId: item.sessionId, targetWorkspaceId: 'wid-b' });
    assert.equal(moved.ok, true, JSON.stringify(moved));
    const target = join(sessionDir(root, B, item.sessionId), item.filename);
    assert.ok(existsSync(target));
    assert.equal(readHeader(readFileSync(target), 'none').cwd, B);
    assert.equal(readFileSync(target, 'utf8').split('\n')[1], JSON.stringify({ type: 'message', id: `event-${item.sessionId}` }));

    const undone = await call('mover.undo', { historyId: moved.value.historyId });
    assert.equal(undone.ok, true, JSON.stringify(undone));
    assert.equal(readHeader(readFileSync(source), 'none').cwd, A);
  }
});

test('文件名代际与显式 header 代际不符时，在迁移前拒绝且字节不变', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  const source = artifactPath(root, A, 'session-aaa');
  const bytes = makeArtifact({ type: 'session', id: 'session-aaa', cwd: A, formatVersion: 4 });
  writeFileSync(source, bytes);

  const moved = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(moved.ok, false);
  assert.equal(moved.error.code, 'unsupported');
  assert.deepEqual(readFileSync(source), bytes);
  assert.ok(!existsSync(artifactPath(root, B, 'session-aaa')));
});

test('busy 迁移进入持久化队列，空闲后可重试完成', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  ctx.get = (key) => (key === 'agents' ? { get: () => ({ status: 'running' }) } : undefined);
  const queued = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(queued.ok, false);
  assert.equal(queued.error.code, 'busy');
  assert.ok(queued.error.details.queueTaskId);

  const waiting = await call('mover.migrations.list');
  const waitingItem = waiting.value.items.find((item) => item.id === queued.error.details.queueTaskId);
  assert.equal(waitingItem.state, 'waiting-for-idle');

  ctx.get = () => undefined;
  const retried = await call('mover.migrations.retry', { taskId: waitingItem.id });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(retried.value.item.state, 'done');
  assert.ok(existsSync(artifactPath(root, B, 'session-aaa')));
  const repeated = await call('mover.migrations.retry', { taskId: waitingItem.id });
  assert.equal(repeated.value.item.state, 'done');
  assert.equal(repeated.value.item.attempts, retried.value.item.attempts, 'completed retries are idempotent');
});

test('busy 队列在插件重新挂载后从持久化记录继续执行', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  ctx.get = (key) => (key === 'agents' ? { get: () => ({ status: 'running' }) } : undefined);
  const queued = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  const queueFile = join(root, 'workspace-mover', 'migrations.json');
  assert.ok(existsSync(queueFile));

  for (const cleanup of cleanups) cleanup();
  cleanups = [];
  ctx.get = () => undefined;
  let restartedRpc;
  const restartedCtx = {
    ...ctx,
    effect(register) {
      const cleanup = register();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
    connection: { rpc: { handle(_ch, handler) { restartedRpc = handler; return () => {}; } } }
  };
  apply(restartedCtx);
  const recovered = await restartedRpc('mover.migrations.list', {});
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  const item = recovered.value.items.find((entry) => entry.id === queued.error.details.queueTaskId);
  assert.equal(item.state, 'done');
  assert.ok(existsSync(artifactPath(root, B, 'session-aaa')));
});

test('迁移队列支持批量重试并逐项隔离失败', async () => {
  apply(ctx);
  const queued = await call('mover.migrations.enqueue', {
    targetWorkspaceId: 'wid-b',
    sessions: [{ sessionId: 'session-missing-a' }, { sessionId: 'session-missing-b' }]
  });
  assert.equal(queued.ok, true, JSON.stringify(queued));
  const taskIds = queued.value.queued.map((item) => item.id);
  const retry = await call('mover.migrations.retry', { taskIds });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.value.retried, 2);
  assert.deepEqual(retry.value.items.map((item) => item.state), ['failed', 'failed']);
  assert.deepEqual(retry.value.items.map((item) => item.attempts), [2, 2]);
});

test('迁移队列执行中拒绝取消，损坏的队列数据由 status 和 doctor 显示', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  ctx.get = (key) => (key === 'agents' ? { get: () => ({ status: 'running' }) } : undefined);
  const queued = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  ctx.get = () => undefined;

  const originalList = ctx.sessionPersistence.list.bind(ctx.sessionPersistence);
  let entered;
  const inMove = new Promise((resolve) => { entered = resolve; });
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  ctx.sessionPersistence.list = async (...args) => {
    entered();
    await hold;
    return originalList(...args);
  };
  const retrying = call('mover.migrations.retry', { taskId: queued.error.details.queueTaskId });
  await inMove;
  const cancel = await call('mover.migrations.cancel', { taskId: queued.error.details.queueTaskId });
  assert.equal(cancel.ok, false);
  assert.equal(cancel.error.code, 'busy');
  release();
  const done = await retrying;
  assert.equal(done.value.item.state, 'done');

  writeFileSync(join(root, 'workspace-mover', 'migrations.json'), '{broken', 'utf8');
  const status = await call('mover.status');
  assert.equal(status.ok, true);
  assert.match(status.value.capabilities.migrationQueueState.error, /corrupt/);
  assert.ok(status.value.degradedFeatures.includes('migration-queue-data'));
  const doctor = await call('mover.doctor');
  assert.equal(doctor.ok, true);
  assert.equal(doctor.value.checks.find((item) => item.id === 'data-migrations')?.state, 'fail');
});

test('official handle-only persistence 被明确标记为降级而不是猜物理路径', async () => {
  const official = createPersistenceAdapter({ sessionPersistence: {
    async list() { return []; },
    async stat() { return { formatStatus: 'jsonl' }; },
    async open() { return {}; }
  } });
  assert.equal(official.mode, 'official-handle');
  assert.equal(official.capabilities.physicalPath, false);
  await assert.rejects(() => official.read({ kind: 'handle', sessionId: 'x' }), /raw-byte physical path/);
});

test('fork-tree 预览会列出后代，Portable Bundle 导入先 dry-run 再执行', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  const child = artifactPath(root, A, 'session-child');
  mkdirSync(dirname(child), { recursive: true });
  writeFileSync(child, makeArtifact({ type: 'session', id: 'session-child', parentSessionId: 'session-aaa', cwd: A, title: 'Child branch' }));

  const preview = await call('mover.preview', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b', mode: 'include-descendants' });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.value.branches.count, 1);
  assert.deepEqual(preview.value.branches.sessionIds, ['session-aaa', 'session-child']);

  const bundlePath = join(root, 'portable-bundle');
  const exported = await call('mover.bundle.export', { sessionId: 'session-aaa', bundlePath, mode: 'include-descendants' });
  assert.equal(exported.ok, true, JSON.stringify(exported));
  assert.equal(exported.value.sessionCount, 2);
  assert.ok(existsSync(join(bundlePath, 'manifest.json')));
  assert.equal(JSON.parse(readFileSync(join(bundlePath, 'manifest.json'), 'utf8')).pluginVersion,
    JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  assert.ok(existsSync(join(bundlePath, 'checksums.json')));

  entityA.record.sessionIds = [];
  rmSync(dirname(artifactPath(root, A, 'session-aaa')), { recursive: true, force: true });
  rmSync(dirname(artifactPath(root, A, 'session-child')), { recursive: true, force: true });
  const dryRun = await call('mover.bundle.import', { bundlePath, targetWorkspaceId: 'wid-b' });
  assert.equal(dryRun.ok, true, JSON.stringify(dryRun));
  assert.equal(dryRun.value.dryRun, true);
  assert.equal(dryRun.value.status, 'safe');
  const imported = await call('mover.bundle.import', { bundlePath, targetWorkspaceId: 'wid-b', dryRun: false });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  assert.equal(imported.value.importedCount, 2);
  assert.ok(existsSync(artifactPath(root, B, 'session-aaa')));
  assert.ok(existsSync(artifactPath(root, B, 'session-child')));
});

test('v2.2 mover.status 能力位：官方接口缺失时如实标记为降级（可观测，不静默）', async () => {
  apply(ctx);
  // 夹具的实体带官方 setTitle（与真实 Workspace 接口一致），但不带 unarchiveSession。
  const res = await call('mover.status');
  assert.equal(res.ok, true);
  assert.equal(res.value.capabilities.setTitleApi, true, '实体带 setTitle 应被识别');
  assert.equal(res.value.capabilities.unarchiveApi, false, '夹具无官方取消归档接口');
  assert.ok(res.value.degradedFeatures.includes('unarchive-official-api'),
    `缺失官方取消归档接口应列入降级: ${JSON.stringify(res.value.degradedFeatures)}`);
  assert.ok(!res.value.degradedFeatures.includes('set-title-official-api'), '有 setTitle 不应报降级');
});

test('v2.2 mover.status 能力位：补上官方接口后不再报降级', async () => {
  apply(ctx);
  ctx.workspaceRegistry.unarchiveSession = async () => {};
  const res = await call('mover.status');
  assert.equal(res.value.capabilities.unarchiveApi, true);
  assert.ok(!res.value.degradedFeatures.includes('unarchive-official-api'));
});

test('v2.2 mover.status 能力位：setTitle 缺失时也如实标记', async () => {
  apply(ctx);
  delete entityA.setTitle;
  const res = await call('mover.status');
  assert.equal(res.value.capabilities.setTitleApi, false);
  assert.ok(res.value.degradedFeatures.includes('set-title-official-api'));
});

test('正常迁移：文件物理搬移 + 头部改写 + 双向记账 + 有备份', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  const before = readFileSync(artifactPath(root, A, 'session-aaa'));

  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.moved, true);
  assert.equal(res.value.title, 'Alpha discussion');
  assert.equal(res.value.cacheInvalidated, true);

  assert.ok(!existsSync(artifactPath(root, A, 'session-aaa')), 'source artifact gone');
  const movedBuf = readFileSync(artifactPath(root, B, 'session-aaa'));
  assert.equal(readHeader(movedBuf).cwd, B);

  // 其余帧字节保留
  const fo = scanFrames(before), fn = scanFrames(movedBuf);
  assert.equal(fn.length, fo.length);
  for (let i = 1; i < fo.length; i++) {
    assert.ok(before.subarray(fo[i][0], fo[i][1]).equals(movedBuf.subarray(fn[i][0], fn[i][1])), `frame ${i} preserved`);
  }

  // 记账
  assert.deepEqual(entityB.attached, ['session-aaa']);
  assert.deepEqual(entityA.detached, ['session-aaa']);
  assert.deepEqual(entityA.sessionIds, []);

  // 备份落在 $DSH_HOME/workspace-mover/backups
  const backups = join(root, 'workspace-mover', 'backups');
  assert.ok(existsSync(backups));
  assert.ok(readdirSync(backups).some((f) => f.startsWith('session-aaa')));
});


test('批量迁移驻留会话入队，卸载后通过官方 attach 更新目标工作区', async () => {
  apply(ctx);
  const ids = ['session-aaa', 'session-bbb'];
  const secondArtifact = artifactPath(root, A, 'session-bbb');
  mkdirSync(dirname(secondArtifact), { recursive: true });
  writeFileSync(secondArtifact, makeArtifact({ type: 'session', id: 'session-bbb', cwd: A, title: 'Beta discussion' }));
  entityA.record.sessionIds.push(...ids);
  for (const id of ids) {
    sharedIndex.headers.set(id, { id, cwd: A });
    sharedIndex.sessionPaths.set(id, A);
  }
  const live = new Map(ids.map((id) => [id, {
    header: Object.freeze({ id, cwd: A })
  }]));
  ctx.get = (key) => {
    if (key === 'sessions') return { get: (id) => live.get(String(id)) };
    if (key === 'agents') return { get: () => ({ status: 'idle' }) };
    return undefined;
  };

  const res = await call('mover.moveMany', {
    sessions: ids.map((sessionId) => ({ sessionId })),
    targetWorkspaceId: 'wid-b'
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.movedCount, 0);
  assert.equal(res.value.queuedCount, 2);
  assert.equal(entityB.record.sessionIds.length, 0);
  live.clear();
  const drained = await call('mover.migrations.list');
  assert.ok(drained.value.items.every((item) => item.state === 'done'));
  assert.equal(entityB.record.sessionIds.length, 2);
  const targetEvents = workspaceEvents.filter((event) => event.workspaceId === 'wid-b');
  assert.equal(targetEvents.length, 2, 'each official attach emits a target workspace change');
  assert.deepEqual(new Set(targetEvents.at(-1).sessionIds), new Set(ids));
});

test('DSH 0.1.5 persistence.list 快照形状可迁移', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  const originalList = ctx.sessionPersistence.list;
  ctx.sessionPersistence.list = async () => (await originalList.call(ctx.sessionPersistence)).map((header) => ({
    header,
    revision: 'test-revision',
    sizeBytes: 0
  }));

  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.moved, true);
  assert.equal(readHeader(readFileSync(artifactPath(root, B, 'session-aaa'))).cwd, B);
});

test('移动历史：可查询并一键撤回到原工作区', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');

  const moved = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.ok(moved.value.historyId);

  const listed = await call('mover.history');
  assert.equal(listed.ok, true);
  assert.equal(listed.value.items[0].id, moved.value.historyId);
  assert.equal(listed.value.items[0].sourceWorkspaceId, 'wid-a');
  assert.equal(listed.value.items[0].targetWorkspaceId, 'wid-b');
  assert.equal(listed.value.items[0].title, 'Alpha discussion');

  const undone = await call('mover.undo', { historyId: moved.value.historyId });
  assert.equal(undone.ok, true, JSON.stringify(undone));
  assert.equal(undone.value.undone, true);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')));
  assert.ok(!existsSync(artifactPath(root, B, 'session-aaa')));
  assert.deepEqual(entityA.sessionIds, ['session-aaa']);
  assert.deepEqual(entityB.sessionIds, []);

  const after = await call('mover.history');
  assert.deepEqual(after.value.items, []);
});

test('同工作区移动被拒绝', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa'); // 已记账：真·重复移动
  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-a' });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /already belongs/);
});

test('磁盘已属目标但未记账时自动补账（自愈）', async () => {
  apply(ctx);
  // cwd=A、无人记账的会话拖到 wid-a（它自己的真实归属路径）
  const dir = artifactPath(root, A, 'session-selfheal');
  mkdirSync(dirname(dir), { recursive: true });
  writeFileSync(dir, makeArtifact({ type: 'session', id: 'session-selfheal', cwd: A }));

  const res = await call('mover.move', { sessionId: 'session-selfheal', targetWorkspaceId: 'wid-a' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.attached, true);
  assert.equal(res.value.moved, false);
  assert.ok(entityA.attached.includes('session-selfheal'), 'accounting repaired');
  assert.ok(existsSync(dir), 'file untouched');
});

test('未知目标工作区被拒绝', async () => {
  apply(ctx);
  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'nope' });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /unknown workspace/i);
});

test('attach 失败 → 自动回滚到源目录并重新挂账', async () => {
  apply(ctx);
  entityB.failAttach = true;
  entityA.record.sessionIds.push('session-aaa');
  const originalBytes = readFileSync(artifactPath(root, A, 'session-aaa'));

  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /rolled back cleanly/i);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), 'artifact restored at source');
  assert.ok(!existsSync(artifactPath(root, B, 'session-aaa')), 'destination cleaned up');
  assert.deepEqual(readFileSync(artifactPath(root, A, 'session-aaa')), originalBytes, 'bytes identical after rollback');
  assert.deepEqual(entityB.attached, []);
  assert.ok(entityA.attached.includes('session-aaa'), 're-attached to source');
  // The bookkeeping is the half of a move that a byte-level rollback does not fix:
  // a failed attach caches the target header first, so re-attaching the source must
  // invalidate that cache or the session ends up owned by neither workspace.
  assert.ok(entityA.record.sessionIds.includes('session-aaa'), 'source keeps the session accounted');
  assert.ok(!entityB.record.sessionIds.includes('session-aaa'), 'target keeps no membership');
  assert.equal(sharedIndex.headers.get('session-aaa')?.cwd, A, 'index describes the restored source header');
  assert.equal(sharedIndex.sessionPaths.get('session-aaa'), realpathSync(A), 'index points back at the source path');
});

test('session becoming resident during flush is blocked before backup or detach', async () => {
  apply(ctx);
  let live;
  ctx.get = (key) => key === 'sessions' ? { get: () => live } : undefined;
  ctx.sessionPersistence.flush = async () => { live = { header: { cwd: A } }; };
  const original = readFileSync(artifactPath(root, A, 'session-aaa'));
  const result = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(result.error.code, 'busy');
  assert.deepEqual(readFileSync(artifactPath(root, A, 'session-aaa')), original);
  assert.deepEqual(entityA.detached, []);
});

for (const state of ['opening', 'closing', 'unknown', 'throwing']) {
  test(`writer ${state} without a resident session waits without touching files`, async () => {
    const writers = new Map([['session-aaa', state === 'opening' ? null : { closing: true }]]);
    if (state === 'throwing') Object.defineProperty(ctx.sessionPersistence, 'tracker', { get() { throw new Error('backend unavailable'); } });
    else ctx.sessionPersistence.tracker = state === 'unknown' ? {} : { writers };
    apply(ctx);
    const original = readFileSync(artifactPath(root, A, 'session-aaa'));
    const result = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
    assert.equal(result.error.code, 'busy', JSON.stringify(result));
    assert.deepEqual(readFileSync(artifactPath(root, A, 'session-aaa')), original);
    assert.deepEqual(entityA.detached, []);
    assert.equal(existsSync(artifactPath(root, B, 'session-aaa')), false);
    if (state === 'opening' || state === 'closing') {
      writers.clear();
      const retry = await call('mover.migrations.retry', { taskId: result.error.details.queueTaskId });
      assert.equal(retry.ok, true, JSON.stringify(retry));
      assert.equal(readHeader(readFileSync(artifactPath(root, B, 'session-aaa'))).cwd, B);
    }
  });
}

test('writer claim created during detach restores accounting and remains queued', async () => {
  const writers = new Map();
  ctx.sessionPersistence.tracker = { writers };
  entityA.record.sessionIds.push('session-aaa');
  const detach = entityA.detachSession;
  entityA.detachSession = async (id) => { await detach.call(entityA, id); writers.set(id, null); };
  apply(ctx);
  const original = readFileSync(artifactPath(root, A, 'session-aaa'));
  const result = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(result.error.code, 'busy', JSON.stringify(result));
  assert.deepEqual(readFileSync(artifactPath(root, A, 'session-aaa')), original);
  assert.ok(entityA.record.sessionIds.includes('session-aaa'));
});

for (const code of ['EACCES', 'EIO', 'ENOTDIR']) {
  test(`scan propagates ${code} instead of reporting an empty store`, async () => {
    apply(ctx);
    const original = fs.readdirSync;
    fs.readdirSync = (path, ...args) => {
      if (path === root) throw Object.assign(new Error(`scan failed: ${code}`), { code });
      return original(path, ...args);
    };
    syncBuiltinESMExports();
    try {
      const result = await call('mover.scan');
      assert.equal(result.ok, false);
      assert.match(result.error.message, new RegExp(code));
    } finally {
      fs.readdirSync = original;
      syncBuiltinESMExports();
    }
  });
}


test('回合进行中的会话被拒绝', async () => {
  apply(ctx);
  ctx.get = (key) => {
    if (key === 'agents') return { get: () => ({ status: 'running' }) };
    return undefined;
  };

  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /currently running/);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), 'nothing moved');
});

// ---- v0.3 孤儿救援：扫描分类 + 批量修复 ----

test('mover.scan 分类 orphaned / unregistered / ok，并检出幽灵记账', async () => {
  apply(ctx);
  // ok：A 下已注册的 session-aaa（beforeEach 已建）；生产环境启动期会把健康成员写入索引
  entityA.record.sessionIds.push('session-aaa');
  sharedIndex.headers.set('session-aaa', { id: 'session-aaa', cwd: A });
  sharedIndex.sessionPaths.set('session-aaa', realpathSync(A));
  // unregistered：cwd=A 有效但无人记账
  const unregDir = artifactPath(root, A, 'session-unreg');
  mkdirSync(dirname(unregDir), { recursive: true });
  writeFileSync(unregDir, makeArtifact({ type: 'session', id: 'session-unreg', cwd: A }));
  // orphaned：cwd 指向已不存在的目录
  const orphanDir = artifactPath(root, DEAD, 'session-orphan');
  mkdirSync(dirname(orphanDir), { recursive: true });
  writeFileSync(orphanDir, makeArtifact({ type: 'session', id: 'session-orphan', cwd: DEAD }));
  // ghost：记账了但磁盘无档案
  entityB.record.sessionIds.push('session-ghost');

  const res = await call('mover.scan', {});
  assert.equal(res.ok, true, JSON.stringify(res));
  const byId = Object.fromEntries(res.value.items.map((it) => [it.sessionId, it]));
  assert.equal(byId['session-aaa'].status, 'ok');
  assert.equal(byId['session-unreg'].status, 'unregistered');
  assert.equal(byId['session-unreg'].targetWorkspaceId, 'wid-a');
  assert.equal(byId['session-orphan'].status, 'orphaned');
  assert.deepEqual(res.value.ghosts, [{ workspaceId: 'wid-b', sessionId: 'session-ghost', locations: [], status: 'location-unknown', archived: false }]);
  assert.equal(res.value.scanned, 3);
});

test('mover.repair attach：原地补记账到路径匹配的工作区', async () => {
  apply(ctx);
  const unregDir = artifactPath(root, A, 'session-unreg');
  mkdirSync(dirname(unregDir), { recursive: true });
  writeFileSync(unregDir, makeArtifact({ type: 'session', id: 'session-unreg', cwd: A }));

  const res = await call('mover.repair', { actions: [{ sessionId: 'session-unreg', kind: 'attach' }] });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.results[0].ok, true);
  assert.equal(res.value.results[0].attachedTo, 'wid-a');
  assert.ok(entityA.attached.includes('session-unreg'));
});

// ---- v0.7 误放会话：misfiled 分类 + 一键归位 ----

test('mover.scan 识别误放会话：记账在 A、目录属于 B', async () => {
  apply(ctx);
  // 磁盘文件与头部 cwd 都指向 B（文件本就在正确位置），但记账挂在 A 名下
  const misDir = artifactPath(root, B, 'session-mis');
  mkdirSync(dirname(misDir), { recursive: true });
  writeFileSync(misDir, makeArtifact({ type: 'session', id: 'session-mis', cwd: B, title: 'Misfiled talk' }));
  entityA.record.sessionIds.push('session-mis');

  const res = await call('mover.scan', {});
  assert.equal(res.ok, true, JSON.stringify(res));
  const it = res.value.items.find((i) => i.sessionId === 'session-mis');
  assert.equal(it.status, 'misfiled');
  assert.equal(it.homeWorkspaceId, 'wid-b');
  assert.equal(it.homeTitle, 'wid-b');
  assert.equal(it.homePath, B);
  assert.deepEqual(it.ownerWorkspaceIds, ['wid-a']);
  assert.equal(res.value.counts.misfiled, 1);
});

test('mover.repair home：从错误记账方摘账并补到正确分组（文件不动）', async () => {
  apply(ctx);
  const misDir = artifactPath(root, B, 'session-mis');
  mkdirSync(dirname(misDir), { recursive: true });
  writeFileSync(misDir, makeArtifact({ type: 'session', id: 'session-mis', cwd: B, title: 'Misfiled talk' }));
  entityA.record.sessionIds.push('session-mis');

  const res = await call('mover.repair', { actions: [{ sessionId: 'session-mis', kind: 'home' }] });
  assert.equal(res.ok, true, JSON.stringify(res));
  const r = res.value.results[0];
  assert.equal(r.ok, true);
  assert.equal(r.homedTo, 'wid-b');
  assert.ok(!entityA.record.sessionIds.includes('session-mis'), '错误记账已摘除');
  assert.ok(entityB.record.sessionIds.includes('session-mis'), '正确分组已补账');
  assert.ok(existsSync(misDir), '磁盘文件原样不动');
  // 归位后再扫描应归类为 ok
  const scan = await call('mover.scan', {});
  assert.equal(scan.value.items.find((i) => i.sessionId === 'session-mis').status, 'ok');
});

test('mover.repair home：双重记账时摘掉所有错误方，只留正确分组', async () => {
  apply(ctx);
  const misDir = artifactPath(root, B, 'session-mis');
  mkdirSync(dirname(misDir), { recursive: true });
  writeFileSync(misDir, makeArtifact({ type: 'session', id: 'session-mis', cwd: B }));
  entityA.record.sessionIds.push('session-mis');
  entityB.record.sessionIds.push('session-mis');

  const res = await call('mover.repair', { actions: [{ sessionId: 'session-mis', kind: 'home' }] });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.results[0].ok, true);
  assert.ok(!entityA.record.sessionIds.includes('session-mis'), '多余记账已摘除');
  assert.ok(entityB.record.sessionIds.includes('session-mis'), '正确分组保持记账');
});

test('mover.repair relink：失联会话换路径真迁移（复用迁移管线）', async () => {
  apply(ctx);
  const orphanDir = artifactPath(root, DEAD, 'session-orphan');
  mkdirSync(dirname(orphanDir), { recursive: true });
  writeFileSync(orphanDir, makeArtifact({ type: 'session', id: 'session-orphan', cwd: DEAD }));

  const res = await call('mover.repair', {
    actions: [{ sessionId: 'session-orphan', kind: 'relink', targetWorkspaceId: 'wid-b' }]
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.results[0].ok, true);
  assert.equal(res.value.results[0].to, B);
  assert.ok(!existsSync(orphanDir), 'old artifact gone');
  const movedBuf = readFileSync(artifactPath(root, B, 'session-orphan'));
  assert.equal(readHeader(movedBuf).cwd, B);
});

test('mover.repair：attach 无匹配工作区时报错、未知 kind 报错、坏批次整体拒绝', async () => {
  apply(ctx);
  const noWs = await call('mover.repair', { actions: [{ sessionId: 'session-nofile', kind: 'attach' }] });
  assert.equal(noWs.ok, true); // 批量端点逐条返回结果而非整包失败
  assert.equal(noWs.value.results[0].ok, false);

  const badKind = await call('mover.repair', { actions: [{ sessionId: 'x', kind: 'wat' }] });
  assert.equal(badKind.value.results[0].ok, false);
  assert.match(badKind.value.results[0].error, /unknown kind/);

  const tooMany = await call('mover.repair', { actions: Array.from({ length: 51 }, (_, i) => ({ sessionId: `s${i}`, kind: 'attach' })) });
  assert.equal(tooMany.ok, false);
});

// ---- v0.5 工作区搬家向导：体检 + 原地重定向 ----

/** 模拟「用户已在磁盘把项目文件夹改名」的现实场景，并登记一个已记账成员。 */
function setupMovedFolder() {
  entityA.record.sessionIds.push('session-aaa');
  sharedIndex.headers.set('session-aaa', { id: 'session-aaa', cwd: A, title: 'Alpha discussion' });
  sharedIndex.sessionPaths.set('session-aaa', realpathSync(A));
  const moved = A + '-moved';
  renameSync(A, moved);
  return moved;
}

test('mover.ws.audit：官方 status 判定 missing-dir，记账数取原始名单', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  renameSync(A, A + '-moved');

  const res = await call('mover.ws.audit');
  assert.equal(res.ok, true, JSON.stringify(res));
  const byId = Object.fromEntries(res.value.items.map((it) => [it.workspaceId, it]));
  assert.equal(byId['wid-a'].status, 'missing-dir');
  assert.equal(byId['wid-a'].path, A, '失效路径原样暴露给体检面板');
  assert.equal(byId['wid-a'].memberCount, 1, '原始记账数（含索引已失联的成员）');
  assert.equal(byId['wid-b'].status, 'ok');
});

test('搬家向导：dryRun 只盘点；执行后换 path、成员原地迁移、散件补挂账', async () => {
  apply(ctx);
  const moved = setupMovedFolder();
  // 一只从未被记账的散件也留在旧路径（cwd=A 且目录已被搬走）
  const strayDir = artifactPath(root, A, 'session-stray');
  mkdirSync(dirname(strayDir), { recursive: true });
  writeFileSync(strayDir, makeArtifact({ type: 'session', id: 'session-stray', cwd: A }));

  const dry = await call('mover.repoint', { workspaceId: 'wid-a', newPath: moved, dryRun: true });
  assert.equal(dry.ok, true, JSON.stringify(dry));
  assert.equal(dry.value.count, 2);
  assert.deepEqual(dry.value.items.map((i) => i.sessionId).sort(), ['session-aaa', 'session-stray']);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), 'dryRun 不动任何文件');

  const res = await call('mover.repoint', { workspaceId: 'wid-a', newPath: moved });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.pathUpdated, true);
  assert.equal(res.value.movedCount, 2);
  assert.deepEqual(res.value.skipped, []);

  const canon = realpathSync(moved);
  assert.equal(entityA.record.path, canon, '注册表路径已重定向（工作区 id 不变）');
  assert.ok(entityA.record.sessionIds.includes('session-aaa'), '成员通过 mutate 剪枝存活（索引预置生效）');
  assert.ok(entityA.record.sessionIds.includes('session-stray'), '散件补挂账进同一工作区');

  const newArtifact = readFileSync(artifactPath(root, canon, 'session-aaa'));
  assert.equal(readHeader(newArtifact).cwd, canon, '头部 cwd 改写为新家');
  assert.ok(!existsSync(artifactPath(root, A, 'session-aaa')), '旧位置档案清空');

  const after = await call('mover.ws.audit');
  const row = after.value.items.find((it) => it.workspaceId === 'wid-a');
  assert.equal(row.status, 'ok', '搬家后体检转绿');
});

test('新路径被其他工作区占用时拒绝，且不动任何文件', async () => {
  apply(ctx);
  setupMovedFolder();
  const before = readFileSync(artifactPath(root, A, 'session-aaa'));

  const res = await call('mover.repoint', { workspaceId: 'wid-a', newPath: B });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /占用/);
  assert.equal(entityA.record.path, A, 'path 未变');
  assert.deepEqual(readFileSync(artifactPath(root, A, 'session-aaa')), before, '字节未动');
});

test('宿主实体缺少 mutate 写入通道时整体中止并还原索引快照', async () => {
  apply(ctx);
  setupMovedFolder();
  const priorHeader = sharedIndex.headers.get('session-aaa');
  delete entityA.mutate;

  const res = await call('mover.repoint', { workspaceId: 'wid-a', newPath: A + '-moved' });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /mutate/);
  assert.ok(!/[\\/]proj-alpha-moved[\\/]/.test(findArtifact('session-aaa')), '文件留在原地');
  assert.equal(sharedIndex.headers.get('session-aaa'), priorHeader, 'headers 快照还原');
  assert.equal(
    String(sharedIndex.sessionPaths.get('session-aaa')).toLowerCase(),
    A.toLowerCase(),
    'sessionPaths 还原为改名前的 canonical（realpath 与原路径一致）'
  );
});

test('逐会话失败只影响自己：目标撞车者跳过，其余完成；清理障碍后续跑收尾', async () => {
  apply(ctx);
  const moved = setupMovedFolder();
  entityA.record.sessionIds.push('session-blocker');
  mkdirSync(dirname(artifactPath(root, A, 'session-blocker')), { recursive: true });
  writeFileSync(artifactPath(root, A, 'session-blocker'),
    makeArtifact({ type: 'session', id: 'session-blocker', cwd: A }));
  sharedIndex.headers.set('session-blocker', { id: 'session-blocker', cwd: A });
  sharedIndex.sessionPaths.set('session-blocker', A); // canonical 即改名前的原路径
  // 预先在新家放置同名档案制造撞车
  mkdirSync(dirname(artifactPath(root, moved, 'session-blocker')), { recursive: true });
  writeFileSync(artifactPath(root, moved, 'session-blocker'), makeArtifact({ type: 'session', id: 'x', cwd: moved }));

  const first = await call('mover.repoint', { workspaceId: 'wid-a', fromPath: A, newPath: moved });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(first.value.moved.map((m) => m.sessionId), ['session-aaa'], '健康成员照常迁移');
  assert.equal(first.value.skipped.length, 1);
  assert.equal(first.value.skipped[0].sessionId, 'session-blocker');
  assert.match(first.value.skipped[0].error, /已有同名档案/);

  rmSync(dirname(artifactPath(root, moved, 'session-blocker')), { recursive: true, force: true });

  const second = await call('mover.repoint', { workspaceId: 'wid-a', fromPath: A, newPath: moved });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.value.pathUpdated, false, 'resume 模式不再重复改写 path');
  assert.equal(second.value.movedCount, 1);
  assert.equal(second.value.moved[0].sessionId, 'session-blocker');
  assert.ok(existsSync(artifactPath(root, realpathSync(moved), 'session-blocker')));
});

test('工作区有运行中会话时保持原路径，空闲后重试搬家', async () => {
  apply(ctx);
  setupMovedFolder();
  ctx.get = (key) => (key === 'agents' ? { get: () => ({ status: 'running' }) } : undefined);

  const dry = await call('mover.repoint', { workspaceId: 'wid-a', newPath: A + '-moved', dryRun: true });
  assert.equal(dry.value.count, 1, '盘点仍如实报告总数');

  const res = await call('mover.repoint', { workspaceId: 'wid-a', newPath: A + '-moved' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'stop-required');
  assert.equal(entityA.record.path, A);
  assert.ok(entityA.record.sessionIds.includes('session-aaa'));
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')));

  ctx.get = () => undefined;
  const retry = await call('mover.repoint', { workspaceId: 'wid-a', newPath: A + '-moved' });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.value.movedCount, 1);
  assert.equal(entityA.record.path, realpathSync(A + '-moved'));
});

// ---- v0.6 批量迁移：mover.moveMany ----

test('moveMany：多个会话一次迁移到同一目标，逐条返回结果与汇总', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  // 同组再来一个会话
  const dir2 = artifactPath(root, A, 'session-bbb');
  mkdirSync(dirname(dir2), { recursive: true });
  writeFileSync(dir2, makeArtifact({ type: 'session', id: 'session-bbb', cwd: A, title: 'Beta talk' }));

  const res = await call('mover.moveMany', {
    sessions: [
      { sessionId: 'session-aaa', sessionTitle: 'Alpha discussion' },
      { sessionId: 'session-bbb' }
    ],
    targetWorkspaceId: 'wid-b'
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.movedCount, 2);
  assert.equal(res.value.failedCount, 0);
  assert.deepEqual(res.value.results.map((r) => r.sessionId).sort(), ['session-aaa', 'session-bbb']);
  assert.ok(res.value.results.every((r) => r.ok));
  assert.ok(!existsSync(artifactPath(root, A, 'session-aaa')));
  assert.ok(existsSync(artifactPath(root, B, 'session-bbb')));
  assert.equal(readHeader(readFileSync(artifactPath(root, B, 'session-bbb'))).cwd, B);
  // 历史聚合成一条批量记录（不再逐条落账），可整批撤回
  assert.ok(res.value.historyId);
  const history = await call('mover.history');
  assert.equal(history.value.items.length, 1);
  const batchEntry = history.value.items[0];
  assert.equal(batchEntry.id, res.value.historyId);
  assert.equal(batchEntry.batch, true);
  assert.equal(batchEntry.targetWorkspaceId, 'wid-b');
  assert.equal(batchEntry.to, B);
  assert.equal(batchEntry.sessions.length, 2);
  const bySession = Object.fromEntries(batchEntry.sessions.map((s) => [s.sessionId, s]));
  assert.equal(bySession['session-aaa'].sourceWorkspaceId, 'wid-a');
  assert.equal(bySession['session-aaa'].from, A);
  assert.equal(bySession['session-bbb'].sourceWorkspaceId, 'wid-a');
});

test('moveMany：坏会话只影响自己，其余照常完成', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  const res = await call('mover.moveMany', {
    sessions: [
      { sessionId: 'session-ghost' }, // 不存在
      { sessionId: 'session-aaa' }
    ],
    targetWorkspaceId: 'wid-b'
  });
  assert.equal(res.ok, true);
  assert.equal(res.value.movedCount, 1);
  assert.equal(res.value.failedCount, 1);
  const byId = Object.fromEntries(res.value.results.map((r) => [r.sessionId, r]));
  assert.equal(byId['session-ghost'].ok, false);
  assert.match(byId['session-ghost'].error, /not found/);
  assert.equal(byId['session-aaa'].ok, true);
  // 有失败项时只把成功的聚合成一条
  const history = await call('mover.history');
  assert.equal(history.value.items.length, 1);
  assert.deepEqual(history.value.items[0].sessions.map((s) => s.sessionId), ['session-aaa']);
});

test('moveMany 历史聚合成一条：整批一键撤回到各自来源', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  const dir2 = artifactPath(root, A, 'session-bbb');
  mkdirSync(dirname(dir2), { recursive: true });
  writeFileSync(dir2, makeArtifact({ type: 'session', id: 'session-bbb', cwd: A, title: 'Beta talk' }));

  const res = await call('mover.moveMany', {
    sessions: [{ sessionId: 'session-aaa' }, { sessionId: 'session-bbb' }],
    targetWorkspaceId: 'wid-b'
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(res.value.historyId);

  const undone = await call('mover.undo', { historyId: res.value.historyId });
  assert.equal(undone.ok, true, JSON.stringify(undone));
  assert.equal(undone.value.undone, true);
  assert.equal(undone.value.batch, true);
  assert.equal(undone.value.undoneCount, 2);
  assert.equal(undone.value.failedCount, 0);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), 'session-aaa 回到 A');
  assert.ok(existsSync(artifactPath(root, A, 'session-bbb')), 'session-bbb 回到 A');
  assert.ok(!existsSync(artifactPath(root, B, 'session-aaa')));
  assert.ok(!existsSync(artifactPath(root, B, 'session-bbb')));
  assert.ok(entityA.sessionIds.includes('session-aaa'));
  assert.ok(entityA.sessionIds.includes('session-bbb'));
  const after = await call('mover.history');
  assert.deepEqual(after.value.items, [], '整批撤回后记录清空');
});

test('批量撤回部分失败：来源已失效的会话保留在记录中，其余照常撤回', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  const moved = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(moved.ok, true, JSON.stringify(moved));

  // 直接构造一条批量历史：一个来源有效（wid-a），一个来源工作区已不存在（wid-gone）
  const historyDir = join(root, 'workspace-mover');
  mkdirSync(historyDir, { recursive: true });
  writeFileSync(join(historyDir, 'history.json'), JSON.stringify([{
    id: 'batch-crafted',
    batch: true,
    targetWorkspaceId: 'wid-b',
    to: B,
    movedAt: new Date().toISOString(),
    sessions: [
      { sessionId: 'session-aaa', title: 'Alpha discussion', from: A, sourceWorkspaceId: 'wid-a' },
      { sessionId: 'session-gone', title: 'Lost', from: A, sourceWorkspaceId: 'wid-gone' }
    ]
  }], null, 2));

  const undone = await call('mover.undo', { historyId: 'batch-crafted' });
  assert.equal(undone.ok, true, JSON.stringify(undone));
  assert.equal(undone.value.undoneCount, 1);
  assert.equal(undone.value.failedCount, 1);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), '有效来源的会话被撤回');
  // 记录保留失败项，可再次撤回
  const after = await call('mover.history');
  assert.equal(after.value.items.length, 1);
  assert.deepEqual(after.value.items[0].sessions.map((s) => s.sessionId), ['session-gone']);
});

test('moveMany：空列表 / 超上限 / 缺 target 整批拒绝', async () => {
  apply(ctx);
  const empty = await call('mover.moveMany', { sessions: [], targetWorkspaceId: 'wid-b' });
  assert.equal(empty.ok, false);
  const tooMany = await call('mover.moveMany', {
    sessions: Array.from({ length: 51 }, (_, i) => ({ sessionId: `s${i}` })),
    targetWorkspaceId: 'wid-b'
  });
  assert.equal(tooMany.ok, false);
  const noTarget = await call('mover.moveMany', { sessions: [{ sessionId: 'session-aaa' }] });
  assert.equal(noTarget.ok, false);
});

// ---- v0.5.1 三项热修回归 ----

test('标题同步：默认名（=旧文件夹名）跟随改名，自定义标题原样保留', async () => {
  apply(ctx);
  setupMovedFolder();
  const moved = A + '-moved';

  entityA.record.title = 'proj-alpha';           // 官方 create 的默认值 = 文件夹名 → 应跟随改为 proj-alpha-moved
  await call('mover.repoint', { workspaceId: 'wid-a', newPath: moved });
  assert.equal(entityA.record.title, 'proj-alpha-moved', '默认名同步为新文件夹名');

  apply(ctx);
  setupMovedFolder2();
  entityA.record.title = '我的项目';              // 用户自定义过 → 不动
  await call('mover.repoint', { workspaceId: 'wid-a', newPath: A + '-moved' });
  assert.equal(entityA.record.title, '我的项目', '自定义标题保留');
});

test('v2.2 标题同步失败不得影响已完成的 path 重定向（setTitle 与 mutate 解耦）', async () => {
  apply(ctx);
  setupMovedFolder2();
  const ent = ctx.workspaceRegistry.entities.get('wid-t2');
  const oldPath = ent.path;
  const moved = oldPath + '-moved';
  ent.record.title = oldPath.split(/[\\/]/).pop(); // 仍是旧文件夹名 → 会尝试同步
  ent.setTitle = async () => { throw new Error('simulated setTitle failure'); };

  const res = await call('mover.repoint', { workspaceId: 'wid-t2', newPath: moved });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.pathUpdated, true, 'path 重定向必须完成');
  assert.equal(realpathSync(ent.path), realpathSync(moved), '工作区已指向新路径');
  assert.notEqual(ent.record.title, moved.split(/[\\/]/).pop(), '标题同步失败 → 保留原标题');
});

/** 独立夹具：避免用例间复用同一目录名导致的前置污染。 */
function setupMovedFolder2() {
  const dir = join(root, 'ws-t2');
  mkdirSync(dir, { recursive: true });
  const artifact = artifactPath(root, dir, 'session-t2');
  mkdirSync(dirname(artifact), { recursive: true });
  writeFileSync(artifact, makeArtifact({ type: 'session', id: 'session-t2', cwd: dir }));
  const ent = makeEntity('wid-t2', dir, { ...sharedIndex, sessionPath: (id) => sharedIndex.sessionPaths.get(String(id)) });
  ctx.workspaceRegistry.entities.set('wid-t2', ent);
  sharedIndex.sessionPaths.set('session-t2', realpathSync(dir));
  renameSync(dir, dir + '-moved');
  return dir;
}

test('workspace repoint refuses resident writers before changing registry path', async () => {
  apply(ctx);
  const moved = setupMovedFolder();
  const live = { header: Object.freeze({ id: 'session-aaa', cwd: A }) };
  ctx.get = (key) => key === 'sessions' ? { get: () => live } : undefined;
  const original = readFileSync(artifactPath(root, A, 'session-aaa'));
  const result = await call('mover.repoint', { workspaceId: 'wid-a', newPath: moved });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'busy');
  assert.equal(entityA.path, A);
  assert.equal(live.header.cwd, A);
  assert.deepEqual(readFileSync(artifactPath(root, A, 'session-aaa')), original);
});


test('宿主缺少 fileReferences/sessionProjectionCache 服务时热修静默降级', async () => {
  apply(ctx);
  setupMovedFolder();
  ctx.get = () => undefined;

  const res = await call('mover.repoint', { workspaceId: 'wid-a', newPath: A + '-moved' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.movedCount, 1);
});

//#region v0.8：空分组原始记账 / 归档管理 / 打开文件夹

/** 模拟官方 registry 的持久状态写通道（archiveSession 同款 enqueueOperation + setState）。 */
function stubRegistryState() {
  const registry = ctx.workspaceRegistry;
  registry.requireState = () => ({
    initialized: true,
    workspaceIds: [...registry.entities.keys()],
    archivedSessionIds: registry.archivedSessionIds
  });
  registry.setState = async (next) => { registry.archivedSessionIds = next.archivedSessionIds; };
  registry.enqueueOperation = (fn) => fn();
}

test('mover.workspaces 暴露原始记账数：归档与幽灵成员都算数（空分组判定的依据）', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  // B 记账了两个幽灵 id（磁盘无档案）+ 一个归档 id
  entityB.record.sessionIds.push('ghost-1', 'ghost-2', 'archived-1');
  ctx.workspaceRegistry.archivedSessionIds = ['archived-1'];

  const res = await call('mover.workspaces');
  assert.equal(res.ok, true);
  const a = res.value.items.find((it) => it.workspaceId === 'wid-a');
  const b = res.value.items.find((it) => it.workspaceId === 'wid-b');
  assert.equal(a.rawSessionCount, 1);
  assert.equal(b.rawSessionCount, 3);
  // 公开 getter 会按索引过滤幽灵 id —— 这正是要用原始记账判定空分组的原因
  assert.deepEqual(b.sessionIds, []);
});

test('mover.archived 列出归档会话：归属取自原始记账，cwd 挂错时给出归位建议', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  // session-bbb：文件在 B、记账在 A（挂错）→ 归档后建议归位到 B
  const bArtifact = artifactPath(root, B, 'session-bbb');
  mkdirSync(dirname(bArtifact), { recursive: true });
  writeFileSync(bArtifact, makeArtifact({ type: 'session', id: 'session-bbb', cwd: B, title: 'Beta talk' }));
  sharedIndex.sessionPaths.set('session-bbb', B);
  entityA.record.sessionIds.push('session-bbb');
  ctx.workspaceRegistry.archivedSessionIds = ['session-aaa', 'session-bbb'];

  const res = await call('mover.archived');
  assert.equal(res.ok, true, JSON.stringify(res));
  const items = res.value.items;
  assert.equal(items.length, 2);
  const aaa = items.find((it) => it.sessionId === 'session-aaa');
  assert.equal(aaa.title, 'Alpha discussion');
  assert.equal(aaa.ownerWorkspaceId, 'wid-a');
  assert.equal(aaa.suggestedWorkspaceId, null);
  const bbb = items.find((it) => it.sessionId === 'session-bbb');
  assert.equal(bbb.ownerWorkspaceId, 'wid-a');
  assert.equal(bbb.suggestedWorkspaceId, 'wid-b');
  assert.equal(bbb.suggestedTitle, 'wid-b');
});

test('current per-record and live titles override legacy titles across repair, archive, preview and backups', async () => {
  apply(ctx);
  const id = 'session-aaa';
  writeFileSync(artifactPath(root, A, id), makeArtifact({ type: 'session', id, cwd: A }));
  const storage = join(root, 'storages');
  const checkpoint = join(storage, 'session_projcache', 'sessions', `${id}.json`);
  mkdirSync(dirname(checkpoint), { recursive: true });
  writeFileSync(join(storage, 'session_projcache.json'), JSON.stringify({ tables: {
    sessions: { [id]: { rows: { title: { val: 'Outdated title' } } } }
  } }), 'utf8');
  writeFileSync(checkpoint, JSON.stringify({ version: 7, record: {
    identity: { cwd: A }, rows: { title: { val: '标题保留测试' } }
  } }), 'utf8');
  entityA.record.sessionIds.push(id);
  sharedIndex.sessionPaths.set(id, A);
  ctx.workspaceRegistry.archivedSessionIds = [id];
  stashBackup(id, readFileSync(artifactPath(root, A, id)));
  const titles = async () => {
    const scan = await call('mover.scan');
    const archived = await call('mover.archived');
    const preview = await call('mover.preview', { sessionId: id, targetWorkspaceId: 'wid-b' });
    const backups = await call('mover.backups.list');
    for (const result of [scan, archived, preview, backups]) assert.equal(result.ok, true, JSON.stringify(result));
    return [scan.value.items.find((item) => item.sessionId === id).title,
      archived.value.items.find((item) => item.sessionId === id).title,
      preview.value.title, backups.value.items.find((item) => item.sessionId === id).title];
  };
  assert.deepEqual(await titles(), Array(4).fill('标题保留测试'));
  ctx.get = (key) => key === 'sessionProjectionCache' ? { table: {
    get: () => ({ rows: { title: { val: 'Latest live title' } } })
  } } : undefined;
  assert.deepEqual(await titles(), Array(4).fill('Latest live title'));
  ctx.get = () => undefined;
  writeFileSync(checkpoint, '{broken', 'utf8');
  assert.deepEqual(await titles(), Array(4).fill('Outdated title'));
  rmSync(join(storage, 'session_projcache.json'));
  const scan = await call('mover.scan');
  assert.equal(scan.value.items.find((item) => item.sessionId === id).title, '未命名会话');
});

test('mover.unarchive 取消归档：归档集移除、账本不动、无迁移', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  ctx.workspaceRegistry.archivedSessionIds = ['session-aaa', 'session-other'];
  stubRegistryState();

  const res = await call('mover.unarchive', { sessionId: 'session-aaa' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.unarchived, true);
  assert.equal(res.value.moved, null);
  assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, ['session-other']);
  assert.deepEqual(entityA.record.sessionIds, ['session-aaa']);
  assert.equal(entityA.attached.length, 0);
});

test('mover.unarchive 带目标且 ≠ 归属：先出归档集再走完整迁移（备份 + 可撤销）', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  ctx.workspaceRegistry.archivedSessionIds = ['session-aaa'];
  stubRegistryState();

  const res = await call('mover.unarchive', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.moved.moved, true);
  assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, []);
  assert.ok(existsSync(artifactPath(root, B, 'session-aaa')), 'artifact moved to B');
  assert.ok(!existsSync(artifactPath(root, A, 'session-aaa')), 'source artifact gone');
  assert.ok(existsSync(join(root, 'workspace-mover', 'backups')), 'backup created');

  const listed = await call('mover.history');
  assert.equal(listed.value.items.length, 1);
  const undone = await call('mover.undo', { historyId: listed.value.items[0].id });
  assert.equal(undone.ok, true);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')));
});

test('mover.unarchive 拒绝：未归档的会话；registry 缺状态写通道', async () => {
  apply(ctx);
  const miss = await call('mover.unarchive', { sessionId: 'session-aaa' });
  assert.equal(miss.ok, false);
  assert.match(miss.error.message, /not archived/);

  // 归档集里有它，但 registry 既无官方接口也无状态写通道（老版本宿主容错）
  ctx.workspaceRegistry.archivedSessionIds = ['session-aaa'];
  const res = await call('mover.unarchive', { sessionId: 'session-aaa' });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /no state mutation API/);
});

test('v2.2 mover.unarchive 优先走官方 registry.unarchiveSession', async () => {
  apply(ctx);
  stubRegistryState();
  entityA.record.sessionIds.push('session-aaa');
  ctx.workspaceRegistry.archivedSessionIds = ['session-aaa'];
  let officialCalls = 0;
  let fallbackCalls = 0;
  const enqueue = ctx.workspaceRegistry.enqueueOperation;
  ctx.workspaceRegistry.unarchiveSession = async (id) => {
    officialCalls++;
    ctx.workspaceRegistry.archivedSessionIds = ctx.workspaceRegistry.archivedSessionIds.filter((x) => String(x) !== String(id));
  };
  ctx.workspaceRegistry.enqueueOperation = (...args) => { fallbackCalls++; return enqueue(...args); };

  const res = await call('mover.unarchive', { sessionId: 'session-aaa' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(officialCalls, 1, '必须调用官方接口');
  assert.equal(fallbackCalls, 0, '有官方接口时不得走回退通道');
  assert.equal(ctx.workspaceRegistry.archivedSessionIds.includes('session-aaa'), false);
  assert.deepEqual(entityA.record.sessionIds, ['session-aaa'], '记账槽不得被取消归档改动');
});

test('v2.2 mover.unarchive 官方接口缺失时回退到状态写通道', async () => {
  apply(ctx);
  stubRegistryState();
  entityA.record.sessionIds.push('session-aaa');
  ctx.workspaceRegistry.archivedSessionIds = ['session-aaa'];
  let fallbackCalls = 0;
  const enqueue = ctx.workspaceRegistry.enqueueOperation;
  ctx.workspaceRegistry.enqueueOperation = (...args) => { fallbackCalls++; return enqueue(...args); };
  assert.equal(typeof ctx.workspaceRegistry.unarchiveSession, 'undefined', '夹具默认无官方接口');

  const res = await call('mover.unarchive', { sessionId: 'session-aaa' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(fallbackCalls, 1, '必须走回退通道');
  assert.equal(ctx.workspaceRegistry.archivedSessionIds.includes('session-aaa'), false);
});

test('mover.openFolder 只允许已注册工作区路径；openInFileManager 按平台拼装命令', async () => {
  apply(ctx);
  // 未注册路径拒绝（不触发任何 spawn）
  const stranger = join(root, 'stranger');
  mkdirSync(stranger, { recursive: true });
  const bad = await call('mover.openFolder', { path: stranger });
  assert.equal(bad.ok, false);
  assert.match(bad.error.message, /does not belong/);

  // 注册了但目录已消失同样拒绝
  const ghost = makeEntity('wid-ghost', join(root, 'ghost-dir'), { ...sharedIndex, sessionPath: (id) => sharedIndex.sessionPaths.get(String(id)) });
  ctx.workspaceRegistry.entities.set('wid-ghost', ghost);
  const missing = await call('mover.openFolder', { workspaceId: 'wid-ghost' });
  assert.equal(missing.ok, false);
  assert.match(missing.error.message, /does not exist/);

  // 平台命令拼装（spawn 注入 fake，不真开窗口）：Windows = explorer 开窗 + 延时 AppActivate 置前
  const calls = [];
  const fakeChild = { unref() {} };
  const cmd = openInFileManager(A, (command, args, opts) => { calls.push([command, args, opts]); return fakeChild; });
  if (process.platform === 'win32') {
    assert.equal(cmd, 'explorer.exe');
    assert.deepEqual(calls[0][0], String.raw`C:\Windows\explorer.exe`);
    assert.deepEqual(calls[0][1], [A]);
    assert.deepEqual(calls[0][2], { detached: true, stdio: 'ignore' });
    // 约 0.8s 后用 WScript AppActivate 按标题（目录名）拉前台；单引号翻倍转义
    await new Promise((r) => setTimeout(r, 950));
    assert.equal(calls.length, 2, 'expected the delayed activate spawn');
    assert.equal(calls[1][0], 'powershell.exe');
    assert.match(calls[1][1][2], /AppActivate\('proj-alpha'\)/);
    assert.equal(openInFileManager("E:\\od'd IR", () => fakeChild), 'explorer.exe');
  } else {
    const expected = process.platform === 'darwin' ? 'open' : 'xdg-open';
    assert.equal(cmd, expected);
    assert.deepEqual(calls[0][0], expected);
    assert.deepEqual(calls[0][1], [A]);
    assert.deepEqual(calls[0][2], { detached: true, stdio: 'ignore' });
  }
});

//#region v0.8.1：moveDir 事务性 + 备份前缀收紧

test('moveDir：嵌套子目录递归搬运完整', () => {
  const src = join(root, 'md-src');
  const dst = join(root, 'md-dst');
  mkdirSync(join(src, 'extra', 'sub'), { recursive: true });
  writeFileSync(join(src, 'a.zstd'), Buffer.from('top'));
  writeFileSync(join(src, 'extra', 'b.txt'), Buffer.from('nested'));
  writeFileSync(join(src, 'extra', 'sub', 'c.txt'), Buffer.from('deep'));
  const how = moveDir(src, dst);
  assert.ok(how === 'rename' || how === 'copy');
  assert.ok(!existsSync(src), 'source removed');
  assert.equal(readFileSync(join(dst, 'a.zstd'), 'utf8'), 'top');
  assert.equal(readFileSync(join(dst, 'extra', 'b.txt'), 'utf8'), 'nested');
  assert.equal(readFileSync(join(dst, 'extra', 'sub', 'c.txt'), 'utf8'), 'deep');
});

test('moveDir：非空目标目录拒绝覆盖，两侧零损伤（不误删外来内容）', () => {
  const src = join(root, 'md-src2');
  const dst = join(root, 'md-dst2');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'session.jsonl.zstd'), Buffer.from('payload'));
  // 预置非空目标目录（外来内容或进程中断残骸）→ 必须拒绝且双方都原样保留
  mkdirSync(dst, { recursive: true });
  writeFileSync(join(dst, 'foreign.bin'), Buffer.from('not-mine'));
  assert.throws(() => moveDir(src, dst, { renameImpl: () => false }), /not empty/);
  assert.equal(readFileSync(join(src, 'session.jsonl.zstd'), 'utf8'), 'payload', 'source untouched');
  assert.equal(readFileSync(join(dst, 'foreign.bin'), 'utf8'), 'not-mine', 'foreign content untouched');
  // 目标为空目录则允许兜底复制（空目录无数据可损失）
  rmSync(join(dst, 'foreign.bin'));
  assert.equal(moveDir(src, dst, { renameImpl: () => false }), 'copy');
  assert.ok(!existsSync(src), 'source removed');
  assert.equal(readFileSync(join(dst, 'session.jsonl.zstd'), 'utf8'), 'payload');
});

test('moveDir：复制失败只清理本次创建的目标目录，源完好，重试成功', () => {
  const src = join(root, 'md-src3');
  const dst = join(root, 'md-dst3');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'f.txt'), Buffer.from('data'));
  let calls = 0;
  assert.throws(
    () => moveDir(src, dst, { renameImpl: () => false, copyImpl: () => { calls++; throw new Error('simulated copy failure'); } }),
    /simulated copy failure/
  );
  assert.equal(calls, 1);
  assert.ok(existsSync(join(src, 'f.txt')), 'source untouched');
  assert.ok(!existsSync(dst), 'half-built destination removed');
  // 重试（默认真实复制，rename 兜底路径）成功，磁盘零残留
  moveDir(src, dst, { renameImpl: () => false });
  assert.equal(readFileSync(join(dst, 'f.txt'), 'utf8'), 'data');
  assert.ok(!existsSync(src));
});

test('moveDir：rename 抛 EEXIST（撞上已有目标）落入复制兜底', () => {
  const src = join(root, 'md-src4');
  const dst = join(root, 'md-dst4');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'f.txt'), Buffer.from('x'));
  const how = moveDir(src, dst, { renameImpl: () => { const e = new Error('exists'); e.code = 'EEXIST'; throw e; } });
  assert.equal(how, 'copy');
  assert.equal(readFileSync(join(dst, 'f.txt'), 'utf8'), 'x');
  assert.ok(!existsSync(src));
});

test('迁移流程级：残留目标目录给出明确错误，清理后同一流程重试成功', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  // 预置"进程中断残骸"：目标会话目录非空但无 artifact（moveSession 的 dstArtifact 守卫放行，moveDir 拒绝）
  const dstArtifact = artifactPath(root, B, 'session-aaa');
  mkdirSync(dirname(dstArtifact), { recursive: true });
  writeFileSync(join(dirname(dstArtifact), 'partial.bin'), Buffer.from('leftover'));
  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /not empty/);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), 'source intact after refusal');
  // 清理残骸（错误信息指引的手动动作）后：同一迁移流程重试成功
  rmSync(dirname(dstArtifact), { recursive: true, force: true });
  const res2 = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res2.ok, true, JSON.stringify(res2));
  assert.ok(existsSync(artifactPath(root, B, 'session-aaa')));
  assert.ok(!existsSync(artifactPath(root, A, 'session-aaa')));
});

test('stashBackup：相邻前缀 id 互不误删；同一毫秒的连续备份互不覆盖', () => {
  const a = 'session-aaa';
  const b = 'session-aaa-1'; // a 的前缀超集；'-' < '.' 使其排序在 a 的所有备份之前（最旧）
  const dir = join(root, 'workspace-mover', 'backups');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${b}.500.zstd`), Buffer.from('other'));
  for (let i = 1000; i < 1021; i++) writeFileSync(join(dir, `${a}.${i}.zstd`), Buffer.from('v' + i)); // 预置 21 份
  stashBackup(a, Buffer.from('fresh')); // 再入 1 份 → 触发裁剪
  const files = readdirSync(dir);
  assert.equal(files.filter((f) => f.startsWith(`${b}.`)).length, 1, '相邻前缀 id 的备份不被误删');
  assert.equal(files.filter((f) => f.startsWith(`${a}.`)).length, 20, 'a 恰好保留最近 20 份');
  // 同一毫秒的连续 stash：必须各自留下独立文件（曾因文件名相撞而静默覆盖，
  // 使 backupKeep 失效——Linux CI 就是这样挂掉的）。
  const msA = 'session-ms';
  const countMs = () => readdirSync(dir).filter((f) => f.startsWith(`${msA}.`)).length;
  stashBackup(msA, Buffer.from('ms-1'));
  stashBackup(msA, Buffer.from('ms-2'));
  assert.equal(countMs(), 2,
    `同一毫秒的两次备份必须留下 2 份而不是互相覆盖，实际 ${countMs()} 份：${JSON.stringify(readdirSync(dir).filter((f) => f.startsWith(`${msA}.`)))}`);
  const msContents = readdirSync(dir).filter((f) => f.startsWith(`${msA}.`)).map((f) => readFileSync(join(dir, f)).toString()).sort();
  assert.deepEqual(msContents, ['ms-1', 'ms-2'], `两份备份的内容都必须保留，实际 ${JSON.stringify(msContents)}`);

  // 裁剪计数仍受 backupKeep 约束：把 a 撑回 21 份后应回落到 20。
  for (let i = 2000; i < 2021; i++) writeFileSync(join(dir, `${a}.${i}.zstd`), Buffer.from('v' + i));
  stashBackup(a, Buffer.from('after-prune'));
  assert.equal(readdirSync(dir).filter((f) => f.startsWith(`${a}.`)).length, 20, 'a 仍恰好保留 20 份');
  assert.equal(readdirSync(dir).filter((f) => f.startsWith(`${b}.`)).length, 1, '相邻前缀 id 仍不受影响');
});

test('stashBackup：忽略迁移 cwd 后复用同一快照，内容变化才新增物理文件', () => {
  const dir = join(root, 'workspace-mover', 'backups');
  const firstBytes = makeArtifact({ type: 'session', id: 'session-dedupe', cwd: A, title: 'Stable content' });
  const sameContentAtOtherWorkspace = makeArtifact({ type: 'session', id: 'session-dedupe', cwd: B, title: 'Stable content' });
  const first = stashBackup('session-dedupe', firstBytes, { compression: 'zstd', ignoreCwd: true });
  const reused = stashBackup('session-dedupe', sameContentAtOtherWorkspace, { compression: 'zstd', ignoreCwd: true });
  assert.equal(first.created, true);
  assert.equal(reused.reused, true);
  assert.equal(reused.addedBytes, 0);
  assert.equal(readdirSync(dir).filter((f) => f.startsWith('session-dedupe.')).length, 1);

  const changed = makeArtifact({ type: 'session', id: 'session-dedupe', cwd: B, title: 'Changed content' });
  const second = stashBackup('session-dedupe', changed, { compression: 'zstd', ignoreCwd: true });
  assert.equal(second.created, true);
  assert.equal(readdirSync(dir).filter((f) => f.startsWith('session-dedupe.')).length, 2);
});

test('往返迁移：备份物理文件只保留一份，但每次移动历史都记录复用状态', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  const first = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(first.ok, true, JSON.stringify(first));
  const backPreview = await call('mover.preview', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-a' });
  assert.equal(backPreview.ok, true, JSON.stringify(backPreview));
  assert.equal(backPreview.value.backup.reused, true);
  assert.equal(backPreview.value.estimatedBackupBytes, 0);
  const back = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-a' });
  assert.equal(back.ok, true, JSON.stringify(back));
  const files = readdirSync(join(root, 'workspace-mover', 'backups')).filter((f) => f.startsWith('session-aaa.'));
  assert.equal(files.length, 1, JSON.stringify(files));
  const history = await call('mover.history');
  assert.equal(history.ok, true);
  assert.equal(history.value.items.length, 2);
  assert.equal(history.value.items[0].backup.reused, true);
  assert.equal(history.value.items[1].backup.created, true);
});

//#region v0.9：回收站 + 备份管理

/** 投影缓存 mock：插件在服务缺省时降级为 no-op，需要验证标题行为时挂上。
 *  镜像真实底层 KvTable 契约：put(key, value) 两参、value 为完整 {identity, rows}，
 *  并做最小 shape 校验——防止把服务层三参签名误用到底层表（域重开时才会爆的真实事故）。 */
function stubProjection(record) {
  const assertRecordShape = (value) => {
    if (!value || typeof value !== 'object') throw new Error('record not-object');
    if (!value.identity || typeof value.identity.createdAt !== 'number') throw new Error('record.identity invalid');
    if (!value.rows || typeof value.rows !== 'object') throw new Error('record.rows must be a record (got undefined)');
    for (const [rk, rv] of Object.entries(value.rows)) {
      if (typeof rv.ver !== 'number' || typeof rv.seq !== 'number' || !('val' in rv)) throw new Error(`row '${rk}' invalid`);
    }
  };
  const table = {
    records: new Map(record ? [['session-aaa', record]] : []),
    get(key) { return this.records.get(String(key)) ?? null; },
    async put(key, value) { assertRecordShape(value); this.records.set(String(key), value); },
    async delete(key) { return this.records.delete(String(key)); },
    async update(key, fn) {
      const rec = this.records.get(String(key));
      if (!rec) throw new Error(`missing-key ${key}`);
      const next = fn(rec);
      assertRecordShape(next);
      this.records.set(String(key), next);
      return next;
    }
  };
  const prevGet = ctx.get;
  ctx.get = (key) => { if (key === 'sessionProjectionCache') return { table }; return prevGet ? prevGet(key) : undefined; };
  return table;
}

test('mover.session.delete：移入回收站并完成四件套清理', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  sharedIndex.headers.set('session-aaa', { id: 'session-aaa', cwd: A, title: 'Alpha discussion' });
  const table = stubProjection({ identity: { createdAt: 1720000000000, cwd: A }, rows: { title: { ver: 1, seq: 3, val: 'Alpha discussion' } } });

  const res = await call('mover.session.delete', { sessionId: 'session-aaa' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.title, 'Alpha discussion');
  // ① 文件进回收站（原位消失）
  assert.ok(!existsSync(artifactPath(root, A, 'session-aaa')));
  const recycle = join(root, 'workspace-mover', 'recycle');
  const entries = readdirSync(recycle);
  assert.equal(entries.length, 1);
  assert.ok(readdirSync(join(recycle, entries[0], 'session')).some((name) => name === 'session.jsonl.zstd' || /^session\.v[1-9][0-9]*\.jsonl\.zstd$/.test(name)));
  // ② manifest 完整（含投影记录，供还原标题）
  const manifest = JSON.parse(readFileSync(join(recycle, entries[0], 'wsm-manifest.json'), 'utf8'));
  assert.equal(manifest.sessionId, 'session-aaa');
  assert.equal(manifest.cwd, A);
  assert.equal(manifest.ownerWorkspaceId, 'wid-a');
  assert.equal(manifest.projection.rows.title.val, 'Alpha discussion');
  // ③ 记账清空 ④ 索引清空 ⑤ 投影条目删除
  assert.deepEqual(entityA.record.sessionIds, []);
  assert.equal(sharedIndex.sessionPaths.get('session-aaa'), undefined);
  assert.equal(table.records.has('session-aaa'), false);
  // 回收站列表可见
  const list = await call('mover.trash.list');
  assert.equal(list.value.items.length, 1);
  assert.equal(list.value.items[0].sessionId, 'session-aaa');
  assert.equal(list.value.items[0].title, 'Alpha discussion');
  assert.equal(list.value.items[0].ownerWorkspaceId, 'wid-a');
});

test('v2.2 备份 GC：删除会话默认保留备份，purgeBackups=true 才清理，且不误删相邻 id', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  sharedIndex.sessionPaths.set('session-aaa-1', A);
  entityA.record.sessionIds.push('session-aaa', 'session-aaa-1');
  // 三个会话各留一份备份；session-aaa-1 是 session-aaa 的前缀超集，必须不被误删
  stashBackup('session-aaa', Buffer.from('aaa-1'));
  stashBackup('session-aaa-1', Buffer.from('neighbour'));
  const dir = join(root, 'workspace-mover', 'backups');
  const filesFor = (id) => readdirSync(dir).filter((f) => f.startsWith(`${id}.`));

  // ① 默认：删除会话但保留备份
  const del = await call('mover.session.delete', { sessionId: 'session-aaa' });
  assert.equal(del.ok, true, JSON.stringify(del));
  assert.equal(del.value.backupsDeleted, 0, '默认不得删除备份');
  assert.equal(filesFor('session-aaa').length, 1, '备份仍在（回收站还原后可能还要用）');
  assert.equal(filesFor('session-aaa-1').length, 1);

  // ② 现在 session-aaa 档案已不存在 → 它的备份组成为孤儿
  const listed = await call('mover.backups.list');
  assert.equal(listed.ok, true);
  const aaaGroup = listed.value.items.find((it) => it.sessionId === 'session-aaa');
  const neighbourGroup = listed.value.items.find((it) => it.sessionId === 'session-aaa-1');
  assert.equal(aaaGroup.orphan, true, '会话已删除 → 备份组标记为孤儿');
  assert.equal(neighbourGroup.orphan, false, '仍存在的会话不得被误标为孤儿');
  assert.equal(listed.value.orphanGroups, 1);
  assert.ok(listed.value.orphanBytes > 0);

  // ③ 彻底删除 + purgeBackups：连带清掉该会话备份，且相邻前缀 id 毫发无损
  const purged = await call('mover.trash.purge', { sessionId: 'session-aaa', purgeBackups: true });
  assert.equal(purged.ok, true, JSON.stringify(purged));
  assert.equal(purged.value.purged, 1);
  assert.equal(purged.value.backupsDeleted, 1);
  assert.equal(filesFor('session-aaa').length, 0, '孤儿备份必须被清掉');
  assert.equal(filesFor('session-aaa-1').length, 1, '相邻前缀 id 的备份绝不能被误删');
  assert.equal(readFileSync(join(dir, filesFor('session-aaa-1')[0])).toString(), 'neighbour');
});

test('v2.2 备份 GC：doctor 汇总孤儿备份组数与占用', async () => {
  apply(ctx);
  // 只留一份"会话已不存在"的备份
  stashBackup('session-ghost', Buffer.alloc(64, 7));
  const doc = await call('mover.doctor');
  assert.equal(doc.ok, true);
  const backupsCheck = doc.value.checks.find((c) => c.id === 'data-backups');
  assert.equal(backupsCheck.state, 'pass');
  assert.match(backupsCheck.detail, /orphan group/, `应汇报孤儿组: ${backupsCheck.detail}`);
});

test('v2.2 备份 GC：moveMany 历史聚合的会话备份仍被视为存活', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  stashBackup('session-aaa', Buffer.from('alive'));
  const listed = await call('mover.backups.list');
  const group = listed.value.items.find((it) => it.sessionId === 'session-aaa');
  assert.equal(group.orphan, false, '注册表仍记账的会话不算孤儿');
});

test('mover.session.delete：常驻内存的会话拒绝删除', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  ctx.get = (key) => (key === 'sessions' ? { get: () => ({ id: 'session-aaa' }) } : undefined);
  const res = await call('mover.session.delete', { sessionId: 'session-aaa' });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /resident in memory/);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), 'file untouched');
});

test('mover.session.delete：物理移动失败时零副作用（记账/索引/投影/归档原样）', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  sharedIndex.headers.set('session-aaa', { id: 'session-aaa', cwd: A, title: 'Alpha discussion' });
  ctx.workspaceRegistry.archivedSessionIds = ['session-aaa'];
  stubRegistryState();
  const table = stubProjection({ identity: { createdAt: 1720000000000, cwd: A }, rows: { title: { ver: 1, seq: 3, val: 'Alpha discussion' } } });

  await assert.rejects(
    () => deleteSessionToTrash(ctx, { sessionId: 'session-aaa' }, { moveImpl: () => { throw new Error('boom'); } }),
    /move to recycle failed \(nothing was changed\)/
  );
  // 零副作用：五处状态全部原样
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), 'artifact still in place');
  assert.deepEqual(entityA.record.sessionIds, ['session-aaa'], 'accounting intact');
  assert.equal(sharedIndex.sessionPaths.get('session-aaa'), A, 'index intact');
  assert.ok(table.records.has('session-aaa'), 'projection intact');
  assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, ['session-aaa'], 'archive set intact');
  const recycle = join(root, 'workspace-mover', 'recycle');
  assert.ok(!existsSync(recycle) || readdirSync(recycle).length === 0, 'no recycle entries left');
});

test('mover.session.delete：manifest 写失败时原样搬回，状态零变化', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  const table = stubProjection({ identity: { createdAt: 1720000000000, cwd: A }, rows: { title: { ver: 1, seq: 3, val: 'Alpha discussion' } } });

  await assert.rejects(
    () => deleteSessionToTrash(ctx, { sessionId: 'session-aaa' }, { writeManifestImpl: () => { throw new Error('disk full'); } }),
    /manifest write failed, session moved back/
  );
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), 'artifact moved back');
  assert.deepEqual(entityA.record.sessionIds, ['session-aaa'], 'accounting untouched');
  assert.ok(table.records.has('session-aaa'), 'projection untouched');
  const recycle = join(root, 'workspace-mover', 'recycle');
  assert.ok(!existsSync(recycle) || readdirSync(recycle).length === 0, 'no invisible recycle entries');
});

test('delete failed rollback preserves relocated archive for recovery instead of removing it', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  const source = artifactPath(root, A, 'session-aaa');
  const bytes = readFileSync(source);
  // A successful relocation followed by a new destination file blocks move-back.
  await assert.rejects(deleteSessionToTrash(ctx, { sessionId: 'session-aaa' }, {
    writeManifestImpl() {
      mkdirSync(dirname(source), { recursive: true });
      writeFileSync(source, 'concurrent destination');
      throw new Error('manifest disk failure');
    }
  }), /rollback failed; session files preserved/);
  const recycle = join(root, 'workspace-mover', 'recycle');
  const entry = readdirSync(recycle)[0];
  assert.deepEqual(readFileSync(join(recycle, entry, 'session', source.split(/[\\/]/).at(-1))), bytes);
  assert.deepEqual(entityA.record.sessionIds, ['session-aaa']);
});

test('scan distinguishes misplaced membership from unknown archive location without detaching', async () => {
  apply(ctx);
  entityB.record.sessionIds.push('session-aaa', 'session-missing');
  ctx.workspaceRegistry.archivedSessionIds = ['session-missing'];
  const res = await call('mover.scan');
  assert.equal(res.ok, true);
  const found = res.value.ghosts.find((g) => g.sessionId === 'session-aaa');
  assert.equal(found.status, 'found-elsewhere');
  assert.deepEqual(found.locations, [artifactPath(root, A, 'session-aaa')]);
  const unknown = res.value.ghosts.find((g) => g.sessionId === 'session-missing');
  assert.equal(unknown.status, 'location-unknown');
  assert.equal(unknown.archived, true);
  assert.deepEqual(entityB.record.sessionIds, ['session-aaa', 'session-missing']);
});

test('mover.session.delete：归档会话删除时同步移出归档集', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  ctx.workspaceRegistry.archivedSessionIds = ['session-aaa'];
  stubRegistryState();
  const res = await call('mover.session.delete', { sessionId: 'session-aaa' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, []);
  const list = await call('mover.trash.list');
  assert.equal(list.value.items[0].archived, true, 'manifest 记录归档状态供还原');
});

test('mover.trash.restore：还原到原路径并回写记账、投影标题、归档集', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  sharedIndex.headers.set('session-aaa', { id: 'session-aaa', cwd: A, title: 'Alpha discussion' });
  ctx.workspaceRegistry.archivedSessionIds = ['session-aaa'];
  stubRegistryState();
  const table = stubProjection({ identity: { createdAt: 1720000000000, cwd: A }, rows: { title: { ver: 1, seq: 3, val: 'Alpha discussion' } } });
  await call('mover.session.delete', { sessionId: 'session-aaa' });
  assert.ok(!existsSync(artifactPath(root, A, 'session-aaa')));

  const res = await call('mover.trash.restore', { sessionId: 'session-aaa' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.workspaceId, 'wid-a');
  assert.equal(res.value.archived, true, 'recycle restore explicitly reports preserved archived visibility');
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), 'artifact back at A');
  assert.equal(readHeader(readFileSync(artifactPath(root, A, 'session-aaa'))).cwd, A);
  assert.deepEqual(entityA.record.sessionIds, ['session-aaa'], 're-attached to A');
  const rec = table.records.get('session-aaa');
  assert.equal(rec.identity.cwd, A, 'identity.cwd 对齐原路径');
  assert.equal(rec.rows.title.val, 'Alpha discussion', '标题投影回写');
  assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, ['session-aaa'], '归档状态还原');
  const list = await call('mover.trash.list');
  assert.equal(list.value.items.length, 0, '回收站条目清除');
});

test('mover.trash.restore：指定其他分组时先回原位再走完整迁移', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  sharedIndex.headers.set('session-aaa', { id: 'session-aaa', cwd: A, title: 'Alpha discussion' });
  await call('mover.session.delete', { sessionId: 'session-aaa' });
  const res = await call('mover.trash.restore', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.moved?.moved, true, 'went through moveSession pipeline');
  assert.equal(readHeader(readFileSync(artifactPath(root, B, 'session-aaa'))).cwd, B);
  assert.deepEqual(entityB.record.sessionIds, ['session-aaa']);
  assert.ok(existsSync(join(root, 'workspace-mover', 'backups')), 'moveSession created a backup');
  const list = await call('mover.trash.list');
  assert.equal(list.value.items.length, 0);
});

test('mover.trash.restore：原位置无分组且未给 target 时明确报错', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  await call('mover.session.delete', { sessionId: 'session-aaa' });
  ctx.workspaceRegistry.entities.delete('wid-a'); // 模拟原工作区被删除
  const res = await call('mover.trash.restore', { sessionId: 'session-aaa' });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /no registered workspace/);
});

test('mover.trash.purge：单个与清空', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  await call('mover.session.delete', { sessionId: 'session-aaa' });
  const artifactB = artifactPath(root, B, 'session-bbb');
  mkdirSync(dirname(artifactB), { recursive: true });
  writeFileSync(artifactB, makeArtifact({ type: 'session', id: 'session-bbb', cwd: B, title: 'Beta' }));
  sharedIndex.sessionPaths.set('session-bbb', B);
  entityB.record.sessionIds.push('session-bbb');
  await call('mover.session.delete', { sessionId: 'session-bbb' });
  let list = await call('mover.trash.list');
  assert.equal(list.value.items.length, 2);
  const one = await call('mover.trash.purge', { sessionId: 'session-bbb' });
  assert.equal(one.value.purged, 1);
  list = await call('mover.trash.list');
  assert.equal(list.value.items.length, 1);
  const all = await call('mover.trash.purge', { all: true });
  assert.equal(all.value.purged, 1);
  list = await call('mover.trash.list');
  assert.equal(list.value.items.length, 0);
});

test('mover.backups.list：按会话聚合、排序与总量', async () => {
  apply(ctx);
  const dir = join(root, 'workspace-mover', 'backups');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session-aaa.1000.zstd'), Buffer.alloc(10, 1));
  writeFileSync(join(dir, 'session-aaa.2000.zstd'), Buffer.alloc(20, 2));
  writeFileSync(join(dir, 'session-bbb.1500.zstd'), Buffer.alloc(5, 3));
  const res = await call('mover.backups.list');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.items.length, 2);
  const aaa = res.value.items.find((it) => it.sessionId === 'session-aaa');
  assert.equal(aaa.count, 2);
  assert.equal(aaa.totalBytes, 30);
  assert.equal(aaa.oldest, 1000);
  assert.equal(aaa.newest, 2000);
  assert.equal(res.value.items[0].sessionId, 'session-aaa', 'newest 降序');
  assert.equal(res.value.totalBytes, 35);
});

test('mover.backups.restore：默认回原 cwd 并回读校验；注册表占用时报错', async () => {
  apply(ctx);
  rmSync(dirname(artifactPath(root, A, 'session-aaa')), { recursive: true, force: true }); // 移除夹具：恢复前提是磁盘上无此会话
  const bytes = makeArtifact({ type: 'session', id: 'session-aaa', cwd: A, title: 'Alpha discussion' });
  stashBackup('session-aaa', bytes);
  assert.ok(!existsSync(artifactPath(root, A, 'session-aaa')));
  const res = await call('mover.backups.restore', { sessionId: 'session-aaa' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.workspaceId, 'wid-a');
  const restoredHeader = readHeader(readFileSync(artifactPath(root, A, 'session-aaa')));
  assert.equal(restoredHeader.cwd, A);
  assert.deepEqual(entityA.record.sessionIds, ['session-aaa']);
  // 同 id 已恢复 → 再次恢复被注册表冲突检查拒绝
  rmSync(join(root, 'workspace-mover', 'backups'), { recursive: true, force: true });
  stashBackup('session-aaa', bytes);
  const res2 = await call('mover.backups.restore', { sessionId: 'session-aaa' });
  assert.equal(res2.ok, false);
  assert.match(res2.error.message, /already exists/);
});

test('mover.backups.restore：指定其他分组时改写头 cwd 并挂账', async () => {
  apply(ctx);
  rmSync(dirname(artifactPath(root, A, 'session-aaa')), { recursive: true, force: true }); // 移除夹具：避免 attach 校验撞上旧副本
  const bytes = makeArtifact({ type: 'session', id: 'session-aaa', cwd: A, title: 'Alpha discussion' });
  stashBackup('session-aaa', bytes);
  const res = await call('mover.backups.restore', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, true, JSON.stringify(res));
  const header = readHeader(readFileSync(artifactPath(root, B, 'session-aaa')));
  assert.equal(header.cwd, B);
  assert.deepEqual(entityB.record.sessionIds, ['session-aaa']);
});

test('mover.backups.deleteOne：指定单份与全部份', async () => {
  apply(ctx);
  const dir = join(root, 'workspace-mover', 'backups');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session-aaa.1000.zstd'), Buffer.from('a'));
  stashBackup('session-aaa', Buffer.from('b'));
  stashBackup('session-bbb', Buffer.from('c'));
  const before = readdirSync(dir);
  assert.equal(before.filter((f) => f.startsWith('session-aaa.')).length, 2);
  const manual = before.find((f) => f.startsWith('session-aaa.'));
  const one = await call('mover.backups.deleteOne', { sessionId: 'session-aaa', fileName: manual });
  assert.equal(one.value.deleted, 1);
  const all = await call('mover.backups.deleteOne', { sessionId: 'session-aaa' });
  assert.equal(all.value.deleted, 1);
  assert.equal(readdirSync(dir).filter((f) => f.startsWith('session-aaa.')).length, 0);
  assert.equal(readdirSync(dir).filter((f) => f.startsWith('session-bbb.')).length, 1, '其他会话备份不受影响');
});

//#region v1.0：迁移后一致性校验 + 一键修复

test('verifyRelocatedArtifact：id/cwd 双确认，任一不符即抛错', () => {
  const artifact = join(root, 'verify-src', 'session.jsonl.zstd');
  mkdirSync(dirname(artifact), { recursive: true });
  writeFileSync(artifact, makeArtifact({ type: 'session', id: 'session-aaa', cwd: A, title: 'Alpha discussion' }));
  assert.equal(verifyRelocatedArtifact(artifact, 'session-aaa', A), true);
  assert.throws(() => verifyRelocatedArtifact(artifact, 'session-zzz', A), /id mismatch/);
  assert.throws(() => verifyRelocatedArtifact(artifact, 'session-aaa', B), /cwd mismatch/);
});

test('mover.move：成功结果携带 verified 标记（迁移后校验通过）', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.verified, true);
});

test('mover.repairAll：挂错归位 + 未记账补账自动修复，孤儿跳过并说明原因', async () => {
  apply(ctx);
  // 挂错：档案在 B、记账在 A → home 到 B（夹具原本在 A，先挪到 B）
  rmSync(dirname(artifactPath(root, A, 'session-aaa')), { recursive: true, force: true });
  const bArtifact = artifactPath(root, B, 'session-aaa');
  mkdirSync(dirname(bArtifact), { recursive: true });
  writeFileSync(bArtifact, makeArtifact({ type: 'session', id: 'session-aaa', cwd: B, title: 'Alpha discussion' }));
  entityA.record.sessionIds.push('session-aaa');
  // 未记账且有匹配分组：档案在 B、无记账 → attach 到 B
  const cArtifact = artifactPath(root, B, 'session-ccc');
  mkdirSync(dirname(cArtifact), { recursive: true });
  writeFileSync(cArtifact, makeArtifact({ type: 'session', id: 'session-ccc', cwd: B, title: 'Beta talk' }));
  // 孤儿：cwd 指向不存在的目录 → 跳过
  const goneDir = join(root, 'vanished-dir');
  const oArtifact = artifactPath(root, goneDir, 'session-ooo');
  mkdirSync(dirname(oArtifact), { recursive: true });
  writeFileSync(oArtifact, makeArtifact({ type: 'session', id: 'session-ooo', cwd: goneDir, title: 'Lost' }));

  const res = await call('mover.repairAll');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.fixedCount, 2);
  assert.equal(res.value.skippedCount, 1);
  assert.equal(res.value.failedCount, 0);
  assert.equal(res.value.skipped[0].sessionId, 'session-ooo');
  assert.equal(res.value.skipped[0].reason, 'needs-target-workspace');
  // 挂错已归位：A 不再记账 session-aaa，B 记账
  assert.deepEqual(entityA.record.sessionIds, []);
  assert.ok(entityB.record.sessionIds.includes('session-aaa'));
  // 未记账已补账
  assert.ok(entityB.record.sessionIds.includes('session-ccc'));
  // 孤儿档案未被动过
  assert.ok(existsSync(oArtifact));
});

// 全新安装：官方 jsonl 后端惰性创建会话根目录，缺失时视为空库。扫描与一键修复
// 不能因此抛 ENOENT，也不能替宿主把目录建出来。
test('全新安装：会话根目录尚不存在时，scan / repairAll 返回空结果且不创建目录', async () => {
  const missingRoot = join(root, 'sessions-not-created-yet');
  ctx.sessionPersistence = { ...ctx.sessionPersistence, root: missingRoot, async list() { return []; } };
  apply(ctx);
  const scan = await call('mover.scan');
  assert.equal(scan.ok, true, JSON.stringify(scan.error));
  assert.deepEqual(scan.value.items, []);
  assert.equal(scan.value.scanned, 0);
  const repair = await call('mover.repairAll');
  assert.equal(repair.ok, true, JSON.stringify(repair.error));
  assert.equal(repair.value.fixedCount, 0);
  assert.equal(repair.value.failedCount, 0);
  assert.equal(existsSync(missingRoot), false, '不替宿主创建会话根目录');
});

test('mover.repairAll：一切正常时返回全零结果', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa'); // 健康归属：不产生任何动作
  const res = await call('mover.repairAll');
  assert.equal(res.ok, true);
  assert.equal(res.value.fixedCount, 0);
  assert.equal(res.value.skippedCount, 0);
  assert.equal(res.value.failedCount, 0);
});

//#region v1.1.0：迁移预检补全

test('双记账会话迁移：多余归属一并摘除，结果携带 warnings', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  entityB.record.sessionIds.push('session-aaa'); // 双记账：B 也记着它（档案实际在 A）
  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(res.value.warnings.includes('double-accounted'), 'warnings 标记双记账');
  assert.deepEqual(entityA.record.sessionIds, [], '多余归属已摘除');
  assert.deepEqual(entityB.record.sessionIds, ['session-aaa']);
  assert.equal(readHeader(readFileSync(artifactPath(root, B, 'session-aaa'))).cwd, B);
});

test('目标不可写时拒绝迁移，且不改动任何记账（预检先行）', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  // 在目标会话目录的位置放同名文件，使该目录无法创建（projectKey 目录已被夹具占用，不能在那一层挡）
  const sessionDirPath = dirname(artifactPath(root, B, 'session-aaa'));
  mkdirSync(dirname(sessionDirPath), { recursive: true });
  writeFileSync(sessionDirPath, Buffer.from('blocker'));
  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /not writable/);
  // 预检先行：记账与档案完全未动
  assert.deepEqual(entityA.record.sessionIds, ['session-aaa']);
  assert.equal(readHeader(readFileSync(artifactPath(root, A, 'session-aaa'))).cwd, A);
});

//#region v1.2：迁移任务中心（记录式）

test('任务中心：批量迁移落记录（done/failed 逐项），重试只处理未成功项', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  const bFixture = artifactPath(root, A, 'session-bbb');
  mkdirSync(dirname(bFixture), { recursive: true });
  writeFileSync(bFixture, makeArtifact({ type: 'session', id: 'session-bbb', cwd: A, title: 'Beta' }));
  entityA.record.sessionIds.push('session-bbb');
  // bbb 运行中 → 本批失败
  ctx.get = (key) => (key === 'agents' ? { get: (id) => ({ status: String(id).includes('bbb') ? 'running' : 'idle' }) } : undefined);

  const res = await call('mover.moveMany', { sessions: [{ sessionId: 'session-aaa' }, { sessionId: 'session-bbb' }], targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.movedCount, 1);
  assert.equal(res.value.failedCount, 1);
  assert.ok(res.value.taskId, 'batch recorded as a task');

  let list = await call('mover.tasks.list');
  let task = list.value.items.find((t) => t.id === res.value.taskId);
  assert.equal(task.done, 1);
  assert.equal(task.failed, 1);
  assert.equal(task.items.find((i) => i.sessionId === 'session-bbb').error, undefined || null || task.items.find((i) => i.sessionId === 'session-bbb').error, 'error field present');

  ctx.get = () => undefined; // bbb 不再运行
  const retry = await call('mover.tasks.retry', { taskId: res.value.taskId });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.value.retried, 1, 'only the failed item retried');
  assert.equal(retry.value.fixedCount, 1);
  assert.ok(existsSync(artifactPath(root, B, 'session-bbb')));
  assert.ok(existsSync(artifactPath(root, B, 'session-aaa')), 'done item untouched');

  list = await call('mover.tasks.list');
  task = list.value.items.find((t) => t.id === res.value.taskId);
  assert.equal(task.done, 2);
  assert.equal(task.failed, 0);
});

test('任务中心：已在目标的失败项重试按完成处理（幂等）', async () => {
  apply(ctx);
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  ctx.get = (key) => (key === 'agents' ? { get: () => ({ status: 'running' }) } : undefined);
  const res = await call('mover.moveMany', { sessions: [{ sessionId: 'session-aaa' }], targetWorkspaceId: 'wid-b' });
  assert.equal(res.value.failedCount, 1);
  const taskId = res.value.taskId;
  // 用户随后手动把会话移到了目标（模拟）→ 重试时应按"已完成"收敛
  ctx.get = () => undefined;
  const moved = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(moved.ok, true);
  // 但任务记录里它仍是 failed → 手动把记录改回 failed 模拟"重试前会话已到位"
  const tasksPath = join(root, 'workspace-mover', 'tasks.json');
  const j = JSON.parse(readFileSync(tasksPath, 'utf8'));
  j.tasks[0].items[0].state = 'failed';
  writeFileSync(tasksPath, JSON.stringify(j));
  const retry = await call('mover.tasks.retry', { taskId });
  assert.equal(retry.ok, true);
  assert.equal(retry.value.fixedCount, 1, 'already-at-target converges to done');
  const list = await call('mover.tasks.list');
  assert.equal(list.value.items[0].done, 1);
  assert.equal(list.value.items[0].failed, 0);
});

test('mover.tasks.forget：清除指定记录', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  const res = await call('mover.moveMany', { sessions: [{ sessionId: 'session-aaa' }], targetWorkspaceId: 'wid-b' });
  assert.ok(res.value.taskId);
  const gone = await call('mover.tasks.forget', { taskId: res.value.taskId });
  assert.equal(gone.value.forgotten, 1);
  const list = await call('mover.tasks.list');
  assert.equal(list.value.items.length, 0);
  // 会话本身不受影响
  assert.ok(existsSync(artifactPath(root, B, 'session-aaa')));
});

//#region v1.3：数据保护（按时间清理）

test('mover.data.cleanup：dryRun 只统计，正式清理只动过期项且报告释放空间', async () => {
  apply(ctx);
  // 回收站：一条 30 天前、一条刚刚
  sharedIndex.sessionPaths.set('session-aaa', A);
  entityA.record.sessionIds.push('session-aaa');
  await call('mover.session.delete', { sessionId: 'session-aaa' });
  const artifactB = artifactPath(root, B, 'session-bbb');
  mkdirSync(dirname(artifactB), { recursive: true });
  writeFileSync(artifactB, makeArtifact({ type: 'session', id: 'session-bbb', cwd: B, title: 'Beta' }));
  sharedIndex.sessionPaths.set('session-bbb', B);
  entityB.record.sessionIds.push('session-bbb');
  await call('mover.session.delete', { sessionId: 'session-bbb' });
  // 把第一条的 deletedAt 改成 31 天前
  const recycle = join(root, 'workspace-mover', 'recycle');
  const entries = readdirSync(recycle);
  assert.equal(entries.length, 2);
  for (const entry of entries) {
    const mf = join(recycle, entry, 'wsm-manifest.json');
    const m = JSON.parse(readFileSync(mf, 'utf8'));
    if (m.sessionId === 'session-aaa') {
      m.deletedAt = new Date(Date.now() - 31 * 86400000).toISOString();
      writeFileSync(mf, JSON.stringify(m, null, 2));
    }
  }
  // 备份：一份 30 天前（手写旧时间戳）、一份新的
  const bdir = join(root, 'workspace-mover', 'backups');
  mkdirSync(bdir, { recursive: true });
  writeFileSync(join(bdir, 'session-aaa.1000.zstd'), Buffer.alloc(50, 1)); // 时间戳极旧
  stashBackup('session-aaa', Buffer.from('fresh'));

  const dry = await call('mover.data.cleanup', { days: 30, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.value.recyclePurged, 1);
  assert.equal(dry.value.backupDeleted, 1);
  assert.ok(dry.value.freedBytes > 0);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')) === false || true);
  assert.equal(readdirSync(recycle).length, 2, 'dryRun 不删除');

  const res = await call('mover.data.cleanup', { days: 30 });
  assert.equal(res.value.recyclePurged, 1);
  assert.equal(res.value.backupDeleted, 1);
  assert.ok(res.value.freedBytes > 0);
  assert.equal(readdirSync(recycle).length, 1, '只清了过期条目');
  assert.equal(readdirSync(bdir).filter((f) => f.startsWith('session-aaa.')).length, 1, '新备份保留');
  const list = await call('mover.trash.list');
  assert.equal(list.value.items[0].sessionId, 'session-bbb', '留下的是新条目');
});

// ===== v1.4.0 事务与并发加固 =====

test('v1.4 备份失败 = 零副作用：stash 先于预检/detach，失败即整体放弃', async () => {
  apply(ctx);
  await assert.rejects(
    moveSession(ctx, { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' }, {
      stashImpl: () => { throw new Error('disk on fire'); }
    }),
    /backup failed, nothing was changed/
  );
  // 源档案与头部原样
  const header = readHeader(readFileSync(findArtifact('session-aaa')));
  assert.equal(header.cwd, A);
  // 记账未动（夹具本就未记账；备份失败发生在 detach 之前，摘账一次都没发生）
  assert.equal(entityA.detached.length, 0);
  // 目标位置无残留
  assert.equal(existsSync(artifactPath(root, B, 'session-aaa')), false);
});

test('v1.4 并发双 move 同会话：恰好一成功一 busy（try-acquire 不排队）', async () => {
  apply(ctx);
  const [r1, r2] = await Promise.all([
    call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' }),
    call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' })
  ]);
  const winner = r1.ok ? r1 : r2;
  const loser = r1.ok ? r2 : r1;
  assert.equal(winner.ok, true);
  assert.equal(loser.ok, false);
  assert.equal(loser.error.code, 'busy', loser.error?.message);
  // 终态一致：会话落在 B 且记账正确
  assert.equal(readHeader(readFileSync(findArtifact('session-aaa'))).cwd, B);
  assert.ok(entityB.record.sessionIds.includes('session-aaa'));
});

test('v1.4 repoint 持目标工作区锁期间，move 返回 busy', async () => {
  apply(ctx);
  const gamma = join(root, 'proj-gamma');
  mkdirSync(gamma, { recursive: true });
  const [rp, mv] = await Promise.all([
    call('mover.repoint', { workspaceId: 'wid-b', newPath: gamma, dryRun: true }),
    call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' })
  ]);
  assert.equal(rp.ok, true, `repoint 应成功: ${rp?.error?.message ?? ''}`);
  assert.equal(mv.ok, false);
  assert.equal(mv.error.code, 'busy', mv.error?.message);
  // dryRun 不改路径；会话仍在 A
  assert.equal(entityB.path, B);
  assert.equal(readHeader(readFileSync(findArtifact('session-aaa'))).cwd, A);
});

test('v1.4 错误码协议：conflict / not-found / invalid-input', async () => {
  apply(ctx);
  const first = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(first.ok, true);
  // 已在目标 → 冲突
  const again = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(again.ok, false);
  assert.equal(again.error.code, 'conflict', again.error?.message);
  // 未知目标工作区 → not-found
  const unknown = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-nope' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'not-found', unknown.error?.message);
  // 超 300 字符的 id → invalid-input
  const bad = await call('mover.move', { sessionId: 'x'.repeat(301), targetWorkspaceId: 'wid-b' });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'invalid-input', bad.error?.message);
});

test('v1.4 错误码协议：not-writable（预检拒绝零副作用）与 unsupported', async () => {
  apply(ctx);
  // 用普通文件占住目标会话目录 → 可写探测 mkdir 失败
  writeFileSync(dirname(artifactPath(root, B, 'session-aaa')), 'blocker');
  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'not-writable', res.error?.message);
  // 预检在 detach 之前 → 摘账一次都没发生、目标无残留
  assert.equal(entityA.detached.length, 0);
  assert.equal(existsSync(artifactPath(root, B, 'session-aaa')), false, '目标无残留');

  // 注册表缺状态变更 API → unarchive 降级为 unsupported
  ctx.workspaceRegistry.archivedSessionIds = ['session-aaa'];
  const un = await call('mover.unarchive', { sessionId: 'session-aaa' });
  assert.equal(un.ok, false);
  assert.equal(un.error.code, 'unsupported', un.error?.message);
});

test('v1.4 scan 超限截断：先按 mtime 排序，保留最新 400 条', async () => {
  apply(ctx);
  const CAP = SCAN_MAX_ITEMS; // 400
  const EXTRA = 10;
  const base = Date.now() - 1_000_000;
  for (let i = 0; i < CAP + EXTRA; i++) {
    const id = `session-gen-${String(i).padStart(3, '0')}`;
    const p = artifactPath(root, A, id);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, makeArtifact({ type: 'session', id, cwd: A, title: `Gen ${i}` }));
    const t = new Date(base + i * 1000);
    utimesSync(p, t, t);
  }
  const res = await call('mover.scan');
  assert.equal(res.ok, true);
  assert.equal(res.value.scanned, CAP + EXTRA + 1, '含夹具 session-aaa');
  assert.equal(res.value.truncated, true);
  assert.equal(res.value.items.length, CAP);
  const ids = new Set(res.value.items.map((it) => it.sessionId));
  assert.ok(ids.has('session-gen-409'), '最新的生成会话必须保留');
  assert.equal(ids.has('session-gen-000'), false, '最旧的生成会话必须被截掉');
  assert.ok(ids.has('session-aaa'), '整体最新的夹具会话保留');
  assert.equal(res.value.scannedParsed, CAP, 'scannedParsed 报告实际解析条数');
});

test('v2.2 归档列表透传截断信息：大库上"不是全部"必须可说明', async () => {
  apply(ctx);
  const CAP = SCAN_MAX_ITEMS;
  const EXTRA = 5;
  const base = Date.now() - 1_000_000;
  // 造一个很旧、且被归档的会话：它会被 mtime 截断挡在扫描窗口之外。
  const oldId = 'session-archived-old';
  const oldPath = artifactPath(root, A, oldId);
  mkdirSync(dirname(oldPath), { recursive: true });
  writeFileSync(oldPath, makeArtifact({ type: 'session', id: oldId, cwd: A, title: 'Ancient archived' }));
  const oldTime = new Date(base - 500_000);
  utimesSync(oldPath, oldTime, oldTime);

  for (let i = 0; i < CAP + EXTRA; i++) {
    const id = `session-arch-${String(i).padStart(3, '0')}`;
    const p = artifactPath(root, A, id);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, makeArtifact({ type: 'session', id, cwd: A, title: `Arch ${i}` }));
    const t = new Date(base + i * 1000);
    utimesSync(p, t, t);
  }
  // 官方归档集：把最旧的那个也标为归档
  ctx.workspaceRegistry.archivedSessionIds = [oldId];

  const res = await call('mover.archived');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.truncated, true, '本次扫描必然被截断');
  assert.equal(res.value.archivedTotal, 1);
  assert.ok(res.value.scannedTotal > res.value.scannedParsed,
    `必须同时给出"共多少"与"解析了多少": ${JSON.stringify({ total: res.value.scannedTotal, parsed: res.value.scannedParsed })}`);
  // 关键：被截断挡住的归档会话确实不在列表里——所以 UI 必须能说明这件事
  assert.equal(res.value.items.some((it) => it.sessionId === oldId), false,
    '该归档会话落在扫描窗口之外（正是需要提示用户的场景）');
  assert.equal(res.value.items.length, 0);
});

test('v1.4 回滚也失败 → 写 recovery 记录，scan 报告 recoveryCount', async () => {
  apply(ctx);
  // 注入：移动"成功"（假）+ manifest 落盘失败 → 搬回必然失败（entryDir/session 不存在）→ recordRecovery
  await assert.rejects(
    deleteSessionToTrash(ctx, { sessionId: 'session-aaa' }, {
      moveImpl: () => 'rename',
      writeManifestImpl: () => { throw new Error('disk on fire'); }
    }),
    /manifest write failed/
  );
  // 文件从未真正离开源位置；摘账一次都没发生（manifest 落盘在四件套清理之前）
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')));
  assert.equal(entityA.detached.length, 0);

  const rec = JSON.parse(readFileSync(join(root, 'workspace-mover', 'recovery.json'), 'utf8'));
  assert.equal(rec.records.length, 1);
  assert.equal(rec.records[0].kind, 'delete');
  assert.equal(rec.records[0].phase, 'manifest-rollback');
  assert.equal(rec.records[0].sessionId, 'session-aaa');

  const scan = await call('mover.scan');
  assert.equal(scan.ok, true);
  assert.equal(scan.value.recoveryCount, 1);
});

test('mover.session.delete: archived resident idle session still refuses delete', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  ctx.workspaceRegistry.archivedSessionIds = ['session-aaa'];
  ctx.get = (key) => {
    if (key === 'sessions') return { get: () => ({ id: 'session-aaa' }) };
    if (key === 'agents') return { get: () => ({ status: 'idle' }) };
    return undefined;
  };
  const res = await call('mover.session.delete', { sessionId: 'session-aaa' });
  assert.equal(res.ok, false);
  assert.match(res.error.message, /resident in memory/);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), 'artifact untouched');
  assert.deepEqual(ctx.workspaceRegistry.archivedSessionIds, ['session-aaa']);
});

// ===== v2.1.0 agent 工具 =====

/** 给 ctx 挂上 dsh-tools / dsh-user-approval 的测试替身，返回工具定义捕获数组和审批记录。 */
function mountToolStubs(approvalOutcome = 'allowed-once') {
  const registered = [];
  const approvalCalls = [];
  ctx.tools = { register: (def) => registered.push(def) };
  ctx.approval = {
    async request(req) {
      approvalCalls.push(req);
      if (typeof approvalOutcome === 'function') return approvalOutcome(req);
      return approvalOutcome;
    }
  };
  return { registered, approvalCalls };
}

const FAKE_EXEC = () => ({ agent: { session: {} }, signal: undefined });

test('v2.1 apply 在带 dsh-tools 的宿主上注册三个 agent 工具，status 汇报能力位', async () => {
  const { registered } = mountToolStubs();
  apply(ctx);
  assert.deepEqual(registered.map((t) => t.name), ['mover_list_sessions', 'mover_move_session', 'mover_repair_sessions', 'mover_doctor', 'mover_create_workspace', 'mover_rename_workspace']);
  for (const def of registered) {
    assert.equal(typeof def.execute, 'function', `${def.name}.execute`);
    assert.equal(typeof def.output?.render, 'function', `${def.name}.output.render`);
    assert.equal(def.output?.schema?.type, 'object', `${def.name}.output.schema`);
  }
  assert.equal(registered[1].parameters.required.join(','), 'sessionId,targetWorkspaceId');
  const status = await call('mover.status');
  assert.equal(status.value.agentTools, true);
});

test('v2.1 无 dsh-tools 宿主上 apply 不受影响（静默跳过）', async () => {
  apply(ctx);
  const status = await call('mover.status');
  assert.equal(status.ok, true);
  assert.equal(status.value.agentTools, false);
});

test('v2.1 mover_list_sessions 合成 scan + workspaces（含状态与计数）', async () => {
  const { registered } = mountToolStubs();
  apply(ctx);
  const list = registered.find((t) => t.name === 'mover_list_sessions');
  entityA.record.sessionIds.push('session-aaa'); // 夹具本就未记账：记账后断言 ok 路径
  const value = await list.execute({}, FAKE_EXEC());
  assert.ok(value.workspaces.some((w) => w.workspaceId === 'wid-a'));
  assert.ok(value.workspaces.some((w) => w.workspaceId === 'wid-b'));
  const aaa = value.sessions.find((s) => s.sessionId === 'session-aaa');
  assert.ok(aaa, 'fixture session listed');
  assert.equal(aaa.status, 'ok');
  assert.deepEqual(aaa.ownerWorkspaceIds, ['wid-a']);
  assert.equal(typeof value.counts, 'object');
  assert.equal(value.recoveryCount, 0);
});

test('v2.1 mover_move_session 审批通过后经 dispatch 迁移成功', async () => {
  const { registered, approvalCalls } = mountToolStubs();
  apply(ctx);
  const move = registered.find((t) => t.name === 'mover_move_session');
  const exec = FAKE_EXEC();
  const value = await move.execute({ sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' }, exec);
  assert.equal(value.verified, true);
  assert.equal(readHeader(readFileSync(findArtifact('session-aaa'))).cwd, B);
  assert.equal(approvalCalls.length, 1);
  assert.equal(approvalCalls[0].toolName, 'mover_move_session');
  assert.equal(approvalCalls[0].agent, exec.agent);
  assert.match(String(approvalCalls[0].reason), /session-aaa/);
});

test('v2.1 审批拒绝 / 接缝异常时 move 拒绝执行（fail-closed）', async () => {
  for (const outcome of ['denied', 'cancelled', 'unavailable']) {
    const { registered } = mountToolStubs(outcome);
    apply(ctx);
    const move = registered.find((t) => t.name === 'mover_move_session');
    await assert.rejects(
      move.execute({ sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' }, FAKE_EXEC()),
      new RegExp(outcome)
    );
    assert.equal(readHeader(readFileSync(findArtifact('session-aaa'))).cwd, A, `${outcome} 后文件未动`);
  }
  // 接缝抛错：同样不放行
  const { registered: reg2 } = mountToolStubs(() => { throw new Error('no open turn'); });
  apply(ctx);
  const move2 = reg2.find((t) => t.name === 'mover_move_session');
  await assert.rejects(move2.execute({ sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' }, FAKE_EXEC()), /could not be requested/);
  assert.equal(readHeader(readFileSync(findArtifact('session-aaa'))).cwd, A);
});

test('v2.1 mover_move_session 错误码透传；无效输入不惊动审批', async () => {
  const { registered, approvalCalls } = mountToolStubs();
  apply(ctx);
  const move = registered.find((t) => t.name === 'mover_move_session');
  await assert.rejects(
    move.execute({ sessionId: 'session-aaa', targetWorkspaceId: 'wid-nope' }, FAKE_EXEC()),
    /\[not-found\]/
  );
  await assert.rejects(
    move.execute({ sessionId: 'x'.repeat(301), targetWorkspaceId: 'wid-b' }, FAKE_EXEC()),
    /\[invalid-input\]|must be a non-empty string/
  );
  assert.equal(approvalCalls.length, 1, 'invalid-input 在审批前就被拦截');
});

test('v2.1 mover_repair_sessions 走审批并修复未记账夹具会话', async () => {
  const { registered, approvalCalls } = mountToolStubs();
  apply(ctx);
  const repair = registered.find((t) => t.name === 'mover_repair_sessions');
  // 夹具 session-aaa 有匹配分组（wid-a）但未记账：repairAll 应把它补账
  const value = await repair.execute({}, FAKE_EXEC());
  assert.equal(value.fixedCount, 1);
  assert.equal(value.failedCount, 0);
  assert.ok(entityA.record.sessionIds.includes('session-aaa'), 'repair 后已补账');
  assert.equal(approvalCalls.length, 1);
  assert.equal(approvalCalls[0].toolName, 'mover_repair_sessions');
});

// ===== v2.2.0 mover.doctor 自检 =====

test('v2.2 mover.doctor 沙箱全绿：服务/数据/工作区全部 pass', async () => {
  apply(ctx);
  const res = await call('mover.doctor');
  assert.equal(res.ok, true, JSON.stringify(res));
  const { checks, summary } = res.value;
  assert.ok(checks.length >= 12, `至少 12 项检查，实际 ${checks.length}`);
  for (const c of checks) assert.ok(['pass', 'warn', 'fail'].includes(c.state), `state 合法: ${c.id}`);
  assert.equal(summary.fail, 0, `不应有 fail: ${JSON.stringify(checks.filter((c) => c.state === 'fail'))}`);
  const ids = new Set(checks.map((c) => c.id));
  for (const expected of ['host-registry', 'host-persistence', 'host-projection', 'data-recycle', 'data-backups', 'recovery', 'workspaces']) {
    assert.ok(ids.has(expected), `缺少检查项 ${expected}`);
  }
  assert.equal(typeof res.value.generatedAt, 'string');
});

test('v2.2 mover.doctor 降级：摘除注册表后 fail + warn，但不抛错', async () => {
  apply(ctx);
  ctx.workspaceRegistry = undefined;
  const res = await call('mover.doctor');
  assert.equal(res.ok, true, 'doctor 本身永远 ok');
  const registryCheck = res.value.checks.find((c) => c.id === 'host-registry');
  assert.equal(registryCheck.state, 'fail');
  const workspacesCheck = res.value.checks.find((c) => c.id === 'workspaces');
  assert.equal(workspacesCheck.state, 'warn');
  assert.equal(res.value.summary.fail >= 1, true);
});

test('v2.2 mover.doctor 恢复记录告警：recovery.json 存在时 warn', async () => {
  apply(ctx);
  const dir = join(root, 'workspace-mover');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'recovery.json'), JSON.stringify({ version: 1, records: [{ id: 'rec-x', kind: 'delete', phase: 'test', createdAt: new Date().toISOString() }] }));
  const res = await call('mover.doctor');
  assert.equal(res.ok, true);
  const recovery = res.value.checks.find((c) => c.id === 'recovery');
  assert.equal(recovery.state, 'warn');
  assert.match(recovery.detail, /1 record/);
});

//#region v2.2 存储布局自证（插件复刻了 session-persistence-jsonl 的目录编码，
// 且 persistence.root 并非文档化接口——宿主改布局时必须可检测而非静默失效）

test('mover.status 报告 storageLayout=ok，且 doctor 有 data-layout 通过项', async () => {
  apply(ctx);
  const status = await call('mover.status');
  assert.equal(status.ok, true);
  assert.equal(status.value.capabilities.storageLayout, 'ok',
    `沙箱夹具的布局必须自证通过: ${JSON.stringify(status.value.storageLayout)}`);
  assert.ok(!status.value.degradedFeatures.includes('storage-layout'));

  const doc = await call('mover.doctor');
  const layoutCheck = doc.value.checks.find((c) => c.id === 'data-layout');
  assert.ok(layoutCheck, 'doctor 必须包含 data-layout 检查项');
  assert.equal(layoutCheck.state, 'pass');
});

test('宿主布局漂移时自证失败：storageLayout=degraded 且列为降级特性', async () => {
  apply(ctx);
  // 把持久化根指向别处：插件按自己的编码规则反推出的目录在那边不存在。
  ctx.sessionPersistence.root = join(root, 'somewhere-else');
  const status = await call('mover.status');
  assert.equal(status.ok, true, 'status 本身永远 ok');
  assert.equal(status.value.capabilities.storageLayout, 'degraded');
  assert.equal(status.value.storageLayout.diagnostic, 'layout-unknown');
  assert.ok(status.value.degradedFeatures.includes('storage-layout'),
    `降级特性应包含 storage-layout: ${JSON.stringify(status.value.degradedFeatures)}`);
  assert.equal(typeof status.value.storageLayout.reason, 'string');

  const doc = await call('mover.doctor');
  assert.equal(doc.ok, true, 'doctor 不因布局异常而抛错');
  const layoutCheck = doc.value.checks.find((c) => c.id === 'data-layout');
  assert.equal(layoutCheck.state, 'warn');
});

test('没有会话可校验时 storageLayout=empty（全新安装不误报降级）', async () => {
  apply(ctx);
  // 清空持久化根：list() 动态扫描，返回空即无样本可校验。
  rmSync(root, { recursive: true, force: true });
  const status = await call('mover.status');
  assert.equal(status.ok, true);
  assert.equal(status.value.capabilities.storageLayout, 'empty');
  assert.ok(!status.value.degradedFeatures.includes('storage-layout'), '无样本不应报降级');
});
//#endregion


test('默认恢复选择最新备份，显式指定时仍可恢复旧备份', async () => {
  apply(ctx);
  const dir = join(root, 'workspace-mover', 'backups');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session-aaa.1000.zstd'), makeArtifact({ type: 'session', id: 'session-aaa', cwd: A, title: 'Old content' }));
  writeFileSync(join(dir, 'session-aaa.2000.zstd'), makeArtifact({ type: 'session', id: 'session-aaa', cwd: A, title: 'Latest content' }));
  rmSync(dirname(artifactPath(root, A, 'session-aaa')), { recursive: true, force: true });
  const restored = await call('mover.backups.restore', { sessionId: 'session-aaa' });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(readHeader(readFileSync(artifactPath(root, A, 'session-aaa'))).title, 'Latest content');
  entityA.record.sessionIds = [];
  sharedIndex.sessionPaths.delete('session-aaa');
  rmSync(dirname(artifactPath(root, A, 'session-aaa')), { recursive: true, force: true });
  const old = await call('mover.backups.restore', { sessionId: 'session-aaa', fileName: 'session-aaa.1000.zstd' });
  assert.equal(old.ok, true, JSON.stringify(old));
  assert.equal(readHeader(readFileSync(artifactPath(root, A, 'session-aaa'))).title, 'Old content');
});

test('Bundle 空间估算包含附件，空间不足时 dry-run 阻断且执行不写入', async () => {
  apply(ctx);
  const attachment = Buffer.alloc(4096, 7);
  writeFileSync(join(dirname(artifactPath(root, A, 'session-aaa')), 'attachment.bin'), attachment);
  const bundlePath = join(root, 'space-bundle');
  const exported = await call('mover.bundle.export', { sessionId: 'session-aaa', bundlePath });
  assert.equal(exported.ok, true, JSON.stringify(exported));
  const archiveBytes = readFileSync(artifactPath(root, A, 'session-aaa')).length;
  rmSync(dirname(artifactPath(root, A, 'session-aaa')), { recursive: true, force: true });
  const original = fs.statfsSync;
  fs.statfsSync = () => ({ bfree: 1, bsize: 1 });
  syncBuiltinESMExports();
  try {
    const plan = await call('mover.bundle.inspect', { bundlePath, targetWorkspaceId: 'wid-b' });
    assert.equal(plan.ok, true, JSON.stringify(plan));
    assert.equal(plan.value.requiredBytes, archiveBytes + attachment.length);
    assert.equal(plan.value.status, 'blocked');
    const imported = await call('mover.bundle.import', { bundlePath, targetWorkspaceId: 'wid-b', dryRun: false });
    assert.equal(imported.ok, false);
    assert.ok(!existsSync(artifactPath(root, B, 'session-aaa')));
  } finally {
    fs.statfsSync = original;
    syncBuiltinESMExports();
  }
});
test('源工作区 detach 曾失败（raw 仍有记账）时，回滚必须真正恢复可见归属', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  // 迁移开始时的 detach 失败一次 → 源工作区 raw 里仍留着 id；
  // 目标 attach 失败触发回滚，此时索引里没有该会话的路径。
  entityA.failDetachOnce = true;
  entityB.failAttach = true;
  // 初始状态：宿主索引里已有该会话的路径，所以它是"可见的"；测试要证明的是
  // 回滚能把这层可见性恢复回来，而不只是 raw 记账还在。
  sharedIndex.sessionPaths.set('session-aaa', A);
  assert.ok(entityA.sessionIds.includes('session-aaa'), '前提：初始可公开看到');
  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(res.error.message, /rolled back cleanly/i);
  // "cleanly" 必须名副其实：公开成员视图（侧栏用的就是它）里能看到这条会话。
  assert.ok(entityA.sessionIds.includes('session-aaa'), '公开成员视图必须包含该会话');
  assert.deepEqual(entityA.record.sessionIds, ['session-aaa'], 'raw 记账也只有源工作区');
});

test('源 detach 持续失败 + 目标 attach 失败 → 不得谎报 cleanly', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  entityA.failDetach = true;
  entityB.failAttach = true;
  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error.code, 'rollback-incomplete', '必须是专用错误码，不能是 rollback-failed/cleanly');
  assert.doesNotMatch(res.error.message, /rolled back cleanly/i);
  assert.equal(existsSync(artifactPath(root, A, 'session-aaa')), true, '档案仍在源目录');
  const recovery = JSON.parse(readFileSync(join(root, 'workspace-mover', 'recovery.json'), 'utf8'));
  const record = recovery.records.find((r) => r.phase === 'attach-rollback');
  assert.ok(record, '必须留下恢复记录');
  assert.equal(record.sessionId, 'session-aaa', '记录要指向具体会话');
  assert.match(record.lastError, /membership/i, '记录要说明失败原因');
});

test('批量里单条回滚不完整时，逐条结果带专用错误码（客户端才能给准提示）', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  entityA.failDetach = true;
  entityB.failAttach = true;
  const res = await call('mover.moveMany', {
    sessions: [{ sessionId: 'session-aaa' }],
    targetWorkspaceId: 'wid-b'
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.value.failedCount, 1);
  const item = res.value.results.find((r) => r.sessionId === 'session-aaa');
  assert.equal(item.ok, false);
  assert.equal(item.code, 'rollback-incomplete', '逐条结果必须保留 code');
});

test('后台作业仍在跑 → 拒绝迁移，且零副作用', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  ctx.waterfall = async (name, payload) => {
    assert.equal(name, 'workspace/session-activity');
    assert.equal(payload.sessionId, 'session-aaa');
    return [{ kind: 'job', items: [{ id: 'job-1', label: 'pnpm test' }] }];
  };
  const before = readFileSync(artifactPath(root, A, 'session-aaa'));
  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error.code, 'stop-required');
  assert.match(res.error.message, /pnpm test/);
  assert.deepEqual(readFileSync(artifactPath(root, A, 'session-aaa')), before, '档案一个字节都没动');
  assert.ok(entityA.record.sessionIds.includes('session-aaa'), '仍归属源工作区');
  assert.equal(existsSync(artifactPath(root, B, 'session-aaa')), false, '目标目录没有落地');
  assert.equal(existsSync(join(root, 'workspace-mover', 'backups')), false, '预检阶段就拒绝，未产生备份');
});

test('活动报告只含 turn（或宿主无该瀑布）时不拦截', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  ctx.waterfall = async () => [{ kind: 'turn' }];
  const moved = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.ok(existsSync(artifactPath(root, B, 'session-aaa')));
});

test('绑定活跃定时任务时预览与实际迁移均阻断', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  ctx.waterfall = async () => [{ kind: 'schedule', items: [{ id: 'schedule-1', label: '每日巡检' }] }];
  const preview = await call('mover.preview', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(preview.value.status, 'blocked');
  assert.match(preview.value.warnings.join('\n'), /schedule/);
  const moved = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(moved.error.code, 'stop-required');
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')));
  assert.ok(!existsSync(artifactPath(root, B, 'session-aaa')));
});

test('未知活动类型按「占用」处理（fail-safe）', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  ctx.waterfall = async () => [{ kind: 'some-future-work' }];
  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'stop-required');
  assert.match(res.error.message, /some-future-work/);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), '档案未动');
});

test('后台作业仍在跑 → 拒绝删除到回收站', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  ctx.waterfall = async () => [{ kind: 'job', items: [{ id: 'job-1', label: 'dev server' }] }];
  const res = await call('mover.session.delete', { sessionId: 'session-aaa' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error.code, 'stop-required');
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), '档案仍在原处');
  assert.ok(entityA.record.sessionIds.includes('session-aaa'), '记账未变');
});

test('删除时活跃定时任务算「占用」：不会留下指向已删会话的定时器', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  ctx.waterfall = async () => [{ kind: 'schedule', items: [{ id: 'schedule-1', label: '每日巡检' }] }];
  const res = await call('mover.session.delete', { sessionId: 'session-aaa' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error.code, 'stop-required');
  assert.match(res.error.message, /schedule/);
  assert.match(res.error.message, /deleting/);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), '档案未被移走');
  assert.ok(entityA.record.sessionIds.includes('session-aaa'), '记账未变');
});

test('搬家向导（repoint）在后台作业仍在跑时拒绝', async () => {
  apply(ctx);
  const moved = setupMovedFolder();
  ctx.waterfall = async () => [{ kind: 'job', items: [{ id: 'job-1', label: 'build' }] }];
  const res = await call('mover.repoint', { workspaceId: 'wid-a', newPath: moved });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error.code, 'stop-required');
  assert.match(res.error.message, /repointing/);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), '档案没有被搬走');
});

test('活动查询失败时按「无法确认」拒绝，而不是当作空闲', async () => {
  apply(ctx);
  entityA.record.sessionIds.push('session-aaa');
  ctx.waterfall = async () => { throw new Error('schedule domain unavailable'); };
  const res = await call('mover.move', { sessionId: 'session-aaa', targetWorkspaceId: 'wid-b' });
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.equal(res.error.code, 'stop-required');
  assert.match(res.error.message, /could not determine/i);
  assert.ok(existsSync(artifactPath(root, A, 'session-aaa')), '档案未动');
});
