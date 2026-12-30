// Ring firmware on this computer: reading the release list, fetching an update image, and keeping it.
// Nothing here knows Electron, so it runs under plain Node for its tests (test/firmware-files.test.mjs).
//
// The page says which file it wants (name, address, length, checksum, taken from the release's manifest). It is
// only believed as far as this: the address has to lie under the release downloads this app was built for, the
// name has to be a plain file name, and what arrives has to have the stated length and SHA-256.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

/** Where the ring firmware is released. */
export const FIRMWARE_REPO = 'SynoRing/ring-firmware';
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_NOTES_CHARS = 20_000;
// Matches the page's limit (apps/web/src/firmware/manifest.ts, MAX_IMAGE_BYTES).
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.bin$/;
const HASH = /^[0-9a-f]{64}$/;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const reason = (error) => String(error?.cause?.message ?? error?.message ?? error).split('\n')[0].slice(0, 200);

/**
 * @param {object} options
 * @param {string} options.dir Where the files are kept.
 * @param {typeof fetch} [options.fetch]
 * @param {string} [options.manifestUrl] The newest release's manifest.
 * @param {string} [options.downloadBase] Every file's address has to begin with this.
 * @param {(tag: string) => string | null} [options.notesUrl] Where a release's notes are read, or null for none.
 */
export function firmwareFiles({
  dir,
  fetch: get = fetch,
  manifestUrl = `https://github.com/${FIRMWARE_REPO}/releases/latest/download/manifest.json`,
  downloadBase = `https://github.com/${FIRMWARE_REPO}/releases/download/`,
  notesUrl = (tag) => `https://api.github.com/repos/${FIRMWARE_REPO}/releases/tags/${encodeURIComponent(tag)}`,
}) {
  /** The file as the page describes it, or null when the description is not one this will act on. */
  const wanted = (file) => {
    const ok =
      file && typeof file.file === 'string' && FILE.test(file.file) &&
      typeof file.url === 'string' && file.url.startsWith(downloadBase) &&
      typeof file.sha256 === 'string' && HASH.test(file.sha256) &&
      Number.isInteger(file.size) && file.size > 0 && file.size <= MAX_IMAGE_BYTES;
    return ok ? { file: file.file, url: file.url, size: file.size, sha256: file.sha256, at: path.join(dir, file.file) } : null;
  };

  /** The file's bytes when it is here and is what the release describes; otherwise null, and it is removed. */
  async function read(file) {
    const one = wanted(file);
    if (!one) return null;
    let data;
    try {
      data = await readFile(one.at);
    } catch {
      return null;
    }
    if (data.length === one.size && sha256(data) === one.sha256) return data;
    await rm(one.at, { force: true });
    return null;
  }

  async function text(url, limit, headers) {
    const response = await get(url, { redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS), headers });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.text();
    if (body.length > limit) throw new Error('The answer is longer than a release list should be.');
    return body;
  }

  return {
    /**
     * The newest release's manifest as it was published, and the release's notes. `manifest` is null when
     * nothing is released yet. The page checks what is in it.
     */
    async check() {
      try {
        const body = await text(manifestUrl, MAX_MANIFEST_BYTES);
        if (body === null) return { ok: true, manifest: null, notes: null };
        const manifest = JSON.parse(body);
        let notes = null;
        const from = typeof manifest?.tag === 'string' && /^[\w.-]+$/.test(manifest.tag) ? notesUrl(manifest.tag) : null;
        if (from) {
          try {
            // The notes are an extra: without them the update is still offered, with a link to the release page.
            const release = JSON.parse((await text(from, 4 * MAX_NOTES_CHARS, { accept: 'application/vnd.github+json' })) ?? '{}');
            if (typeof release.body === 'string') notes = release.body.slice(0, MAX_NOTES_CHARS);
          } catch {
            notes = null;
          }
        }
        return { ok: true, manifest, notes };
      } catch (error) {
        return { ok: false, detail: reason(error) };
      }
    },

    async has(file) {
      return (await read(file)) !== null;
    },

    read,

    /**
     * Fetch the file, check it, and keep it. Older firmware files are removed once it is in place.
     * @param {(received: number, size: number) => void} [progress]
     */
    async download(file, progress) {
      const one = wanted(file);
      if (!one) return { ok: false, bad: false, detail: 'Not a firmware file of this app\'s releases.' };
      if (await read(file)) return { ok: true };
      const part = `${one.at}.part`;
      try {
        await mkdir(dir, { recursive: true });
        const response = await get(one.url, { redirect: 'follow', signal: AbortSignal.timeout(10 * TIMEOUT_MS) });
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
        const hash = createHash('sha256');
        const out = createWriteStream(part);
        let received = 0;
        try {
          for await (const chunk of response.body) {
            received += chunk.length;
            // Longer than stated is not the file the release describes; there is no need to take the rest.
            if (received > one.size) break;
            hash.update(chunk);
            if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
            progress?.(received, one.size);
          }
        } finally {
          await new Promise((resolve) => out.end(resolve));
        }
        if (received !== one.size || hash.digest('hex') !== one.sha256) {
          await rm(part, { force: true });
          return { ok: false, bad: true, detail: 'The file is not the one the release describes.' };
        }
        await rename(part, one.at);
        for (const name of await readdir(dir)) {
          if (name !== one.file) await rm(path.join(dir, name), { force: true, recursive: true });
        }
        return { ok: true };
      } catch (error) {
        await rm(part, { force: true });
        return { ok: false, bad: false, detail: reason(error) };
      }
    },

    /** For tests: what is kept. */
    async kept() {
      try {
        const names = await readdir(dir);
        return Promise.all(names.map(async (name) => ({ name, size: (await stat(path.join(dir, name))).size })));
      } catch {
        return [];
      }
    },
  };
}
