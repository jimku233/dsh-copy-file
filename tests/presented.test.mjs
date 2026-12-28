/**
 * Coordinate resolution tests. The resolver is the security boundary: every
 * browser request carries only `sessionId` + `seq` + `index`, and every refusal
 * must become the right status instead of a path.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { coordinate, PresentedError, resolveDeclaredPaths, resolvePresented } from '../lib/presented.mjs';

const LOCAL_ROOT = 'D:\\ws';

/**
 * Build a stub host context with the DSH 0.4.0 workspaceFiles surface:
 * `scopeOf(sessionId, signal)` followed by `stat(scope, { path }, signal)`.
 * @param {object} [options] - overrides.
 * @returns {object} the stub context, including recorded calls.
 */
function host({
  files = [{ path: 'report.md' }, { path: '交付 文档（终稿）.md' }, { path: 'deep/notes.txt' }],
  eventType = 'deliverables/presented',
  statThrows = false,
  unmapped = false,
  roundTripMismatch = false,
  roots = [{ host: { kind: 'local' }, rootDir: LOCAL_ROOT }],
  scopeMissing = false,
} = {}) {
  const scope = { roots };
  const calls = { scopeOf: [], stat: [] };
  return {
    calls,
    scope,
    sessionQuery: {
      readEvent: async () => ({
        // A 0.2.x header. The resolver must not depend on it: roots come from scopeOf.
        session: { cwd: 'D:\\legacy' },
        target: { type: eventType, data: { turn: 1, callId: 'call-1', files } },
      }),
    },
    workspaceFiles: {
      scopeOf: async (sessionId, signal) => {
        calls.scopeOf.push({ sessionId, signal });
        return scopeMissing ? undefined : scope;
      },
      stat: async (passedScope, location, signal) => {
        calls.stat.push({ scope: passedScope, location, signal });
        if (passedScope !== scope) throw new Error('stat must receive the scope returned by scopeOf');
        if (typeof location?.path !== 'string' || !path.isAbsolute(location.path)) {
          throw new Error('stat requires an absolute location.path');
        }
        if (statThrows) throw new Error('workspace-file/not-found');
        return { absolutePath: location.path };
      },
    },
    fs: {
      processPathFromHostPath: (value) => (unmapped ? undefined : value),
      processPath: (value) => value,
      resolve: async (value) => (roundTripMismatch ? `${value}.other` : value),
    },
  };
}

/** @param {string} query - query string without the leading `?`. */
const params = (query) => new URLSearchParams(query);

test('resolves the addressed file through the Session scope and an absolute location', async () => {
  const ctx = host();
  const target = await resolvePresented(ctx, { signal: undefined }, params('sessionId=s1&seq=5&index=1'));
  assert.equal(target.count, 3);
  assert.equal(target.index, 1);
  assert.deepEqual(target.files, [{ path: 'D:\\ws\\交付 文档（终稿）.md', name: '交付 文档（终稿）.md', index: 1 }]);
  assert.equal(ctx.calls.scopeOf.length, 1);
  assert.equal(ctx.calls.scopeOf[0].sessionId, 's1');
  assert.equal(ctx.calls.stat.length, 1);
  assert.equal(ctx.calls.stat[0].scope, ctx.scope, 'stat receives the authorized scope, not a hand-built object');
  assert.equal(ctx.calls.stat[0].location.path, 'D:\\ws\\交付 文档（终稿）.md');
  assert.equal(path.isAbsolute(ctx.calls.stat[0].location.path), true);
});

test('scope=all resolves every file of the delivery', async () => {
  const target = await resolvePresented(host(), {}, params('sessionId=s1&seq=5&index=0&scope=all'));
  assert.equal(target.files.length, 3);
  assert.deepEqual(target.files.map((file) => file.index), [0, 1, 2]);
  assert.deepEqual(target.files.map((file) => file.name), ['report.md', '交付 文档（终稿）.md', 'notes.txt']);
});

test('rejects a relative declaration when several local roots are authorized', async () => {
  const ctx = host({
    roots: [
      { host: { kind: 'local' }, rootDir: 'D:\\ws' },
      { host: { kind: 'local' }, rootDir: 'D:\\other' },
    ],
  });
  await assert.rejects(
    resolvePresented(ctx, {}, params('sessionId=s1&seq=5&index=0')),
    (error) => error instanceof PresentedError && error.status === 422 && error.code === 'unmapped-path',
  );
  assert.equal(ctx.calls.stat.length, 0, 'an ambiguous declaration is refused before touching the filesystem');
});

test('accepts an absolute declaration when several local roots are authorized', async () => {
  const ctx = host({
    files: [{ path: 'D:\\other\\report.md' }],
    roots: [
      { host: { kind: 'local' }, rootDir: 'D:\\ws' },
      { host: { kind: 'local' }, rootDir: 'D:\\other' },
    ],
  });
  const target = await resolvePresented(ctx, {}, params('sessionId=s1&seq=5&index=0'));
  assert.equal(target.files[0].path, 'D:\\other\\report.md');
});

test('rejects a delivery that lives only on a remote execution host', async () => {
  const ctx = host({ roots: [{ host: { kind: 'exec-host', id: 'ssh-1' }, rootDir: '/remote/ws' }] });
  await assert.rejects(
    resolvePresented(ctx, {}, params('sessionId=s1&seq=5&index=0')),
    (error) => error instanceof PresentedError && error.status === 422 && error.code === 'unmapped-path',
  );
  assert.equal(ctx.calls.stat.length, 0);
});

test('reports an unknown Session', async () => {
  await assert.rejects(
    resolvePresented(host({ scopeMissing: true }), {}, params('sessionId=s1&seq=5&index=0')),
    (error) => error.status === 404 && error.code === 'no-such-file',
  );
});

test('rejects missing coordinates', async () => {
  await assert.rejects(
    resolvePresented(host(), {}, params('seq=5&index=0')),
    (error) => error instanceof PresentedError && error.status === 400 && error.code === 'bad-coordinates',
  );
});

test('rejects an event that is not a delivery', async () => {
  await assert.rejects(
    resolvePresented(host({ eventType: 'tools/result' }), {}, params('sessionId=s1&seq=5&index=0')),
    (error) => error.status === 404 && error.code === 'not-a-delivery',
  );
});

test('rejects an out-of-range file index', async () => {
  await assert.rejects(
    resolvePresented(host(), {}, params('sessionId=s1&seq=5&index=9')),
    (error) => error.status === 404 && error.code === 'no-such-file',
  );
});

test('reports a file the session filesystem refuses', async () => {
  await assert.rejects(
    resolvePresented(host({ statThrows: true }), {}, params('sessionId=s1&seq=5&index=0')),
    (error) => error.status === 404 && error.code === 'file-unavailable',
  );
});

test('rejects a path with no host mapping', async () => {
  await assert.rejects(
    resolvePresented(host({ unmapped: true }), {}, params('sessionId=s1&seq=5&index=0')),
    (error) => error.status === 422 && error.code === 'unmapped-path',
  );
});

test('rejects a path that does not round-trip', async () => {
  await assert.rejects(
    resolvePresented(host({ roundTripMismatch: true }), {}, params('sessionId=s1&seq=5&index=0')),
    (error) => error.status === 422 && error.code === 'unmapped-path',
  );
});

test('declared paths resolve against the single local root without reading', async () => {
  const ctx = host({ roots: [{ host: { kind: 'local' }, rootDir: 'D:\\ws\\sub' }] });
  ctx.sessionQuery.readEvent = async () => ({
    target: { type: 'deliverables/presented', data: { turn: 1, callId: 'c', files: [{ path: '..\\secret.txt' }] } },
  });
  const declared = await resolveDeclaredPaths(ctx, {}, params('sessionId=s1&seq=7&index=0'));
  assert.deepEqual(declared.paths, ['D:\\ws\\secret.txt']);
  assert.ok(!declared.paths[0].includes('..'), 'no unresolved parent segments');
  assert.equal(ctx.calls.stat.length, 0, 'the text fallback never stats the file');
});

test('declared paths stay as declared when the local root is ambiguous', async () => {
  const ctx = host({
    roots: [
      { host: { kind: 'local' }, rootDir: 'D:\\ws' },
      { host: { kind: 'local' }, rootDir: 'D:\\other' },
    ],
  });
  ctx.sessionQuery.readEvent = async () => ({
    target: { type: 'deliverables/presented', data: { turn: 1, callId: 'c', files: [{ path: 'deep\\notes.txt' }] } },
  });
  const declared = await resolveDeclaredPaths(ctx, {}, params('sessionId=s1&seq=7&index=0'));
  assert.deepEqual(declared.paths, ['deep\\notes.txt'], 'no root is guessed when the declaration is ambiguous');
  assert.equal(ctx.calls.stat.length, 0);
});

test('parses only non-negative integers', () => {
  assert.equal(coordinate('12'), 12);
  assert.equal(coordinate('0'), 0);
  assert.equal(coordinate('-1'), undefined);
  assert.equal(coordinate('1.5'), undefined);
  assert.equal(coordinate('abc'), undefined);
  assert.equal(coordinate(null), undefined);
});
