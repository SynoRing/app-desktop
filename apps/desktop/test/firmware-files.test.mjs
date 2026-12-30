import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { firmwareFiles } from '../firmware-files.mjs';

const image = randomBytes(40_000);
const sha256 = createHash('sha256').update(image).digest('hex');
let served = { manifest: null, image, notes: null };
let server;
let base;
let dir;

before(async () => {
  server = createServer((request, response) => {
    if (request.url === '/latest/manifest.json' && served.manifest) response.end(JSON.stringify(served.manifest));
    else if (request.url === '/dl/v0.2.0/ring.bin') response.end(served.image);
    else if (request.url === '/notes/v0.2.0' && served.notes) response.end(JSON.stringify({ body: served.notes }));
    else response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'synoring-firmware-'));
  served = { manifest: { schema: 1, tag: 'v0.2.0', version: '0.2.0' }, image, notes: '- Faster touch' };
});

const files = () => firmwareFiles({ dir, manifestUrl: `${base}/latest/manifest.json`, downloadBase: `${base}/dl/`, notesUrl: (tag) => `${base}/notes/${tag}` });
const file = (change = {}) => ({ file: 'ring.bin', url: `${base}/dl/v0.2.0/ring.bin`, size: image.length, sha256, ...change });

test('reads the manifest and the notes of the newest release', async () => {
  assert.deepEqual(await files().check(), { ok: true, manifest: served.manifest, notes: '- Faster touch' });
});

test('says there is no release when the manifest is not there', async () => {
  served.manifest = null;
  assert.deepEqual(await files().check(), { ok: true, manifest: null, notes: null });
});

test('still offers the release when its notes cannot be read', async () => {
  served.notes = null;
  assert.deepEqual(await files().check(), { ok: true, manifest: served.manifest, notes: null });
});

test('reports a list that cannot be reached', async () => {
  const answer = await firmwareFiles({ dir, manifestUrl: 'http://127.0.0.1:9/manifest.json' }).check();
  assert.equal(answer.ok, false);
  assert.equal(typeof answer.detail, 'string');
});

test('fetches a file, checks it and keeps it', async () => {
  const store = files();
  const seen = [];
  assert.equal(await store.has(file()), false);
  assert.deepEqual(await store.download(file(), (received, size) => seen.push([received, size])), { ok: true });
  assert.deepEqual(seen.at(-1), [image.length, image.length]);
  assert.equal(await store.has(file()), true);
  assert.deepEqual(Buffer.from(await store.read(file())), image);
  assert.deepEqual(await store.kept(), [{ name: 'ring.bin', size: image.length }]);
});

test('refuses and removes a file that is not what the release describes', async () => {
  const store = files();
  assert.deepEqual(await store.download(file({ sha256: 'a'.repeat(64) })), { ok: false, bad: true, detail: 'The file is not the one the release describes.' });
  assert.deepEqual(await store.kept(), []);
  served.image = Buffer.concat([image, Buffer.from('more')]);
  assert.equal((await store.download(file())).bad, true);
  assert.deepEqual(await store.kept(), []);
});

test('does not trust a kept file that was changed afterwards', async () => {
  const store = files();
  await store.download(file());
  await writeFile(path.join(dir, 'ring.bin'), Buffer.alloc(image.length));
  assert.equal(await store.read(file()), null);
  assert.deepEqual(await store.kept(), []);
});

test('only fetches from the release downloads, under a plain file name', async () => {
  const store = files();
  for (const bad of [{ url: 'http://127.0.0.1:9/elsewhere/ring.bin' }, { file: '../ring.bin' }, { file: 'ring.exe' }, { size: 900_000_000 }, { sha256: 'xyz' }]) {
    assert.deepEqual(await store.download(file(bad)), { ok: false, bad: false, detail: 'Not a firmware file of this app\'s releases.' });
    assert.equal(await store.read(file(bad)), null);
  }
});

test('removes older firmware once a newer file is in place', async () => {
  const store = files();
  await writeFile(path.join(dir, 'old.bin'), 'old');
  await store.download(file());
  assert.deepEqual(await store.kept(), [{ name: 'ring.bin', size: image.length }]);
  await rm(dir, { recursive: true, force: true });
});
