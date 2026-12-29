// Copies the firmware's protocol schema into this repo and records where it came from.
// The firmware repo (../ringv1) owns ringv1.proto; ringsdk and ringsdk-cpp vendor it the same way.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const firmware = resolve(root, '..', 'ringv1');
const source = resolve(firmware, 'proto', 'ringv1.proto');
const target = resolve(root, 'proto', 'ringv1.proto');

const git = (...args) => execFileSync('git', ['-C', firmware, ...args], { encoding: 'utf8' }).trim();

mkdirSync(dirname(target), { recursive: true });
copyFileSync(source, target);

const text = readFileSync(target);
const version = /PROTO_VERSION\s*=\s*(\d+)/.exec(text.toString('utf8'));
if (!version) throw new Error('PROTO_VERSION not found in ringv1.proto');

const meta = {
  protoVersion: Number(version[1]),
  schemaSha256: createHash('sha256').update(text).digest('hex'),
  firmwareCommit: git('rev-parse', 'HEAD'),
  firmwareProtoDirty: git('status', '--porcelain', '--', 'proto') !== '',
  syncedAt: new Date().toISOString(),
};
writeFileSync(resolve(root, 'proto', 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
console.log(`proto v${meta.protoVersion} ${meta.schemaSha256} from ringv1@${meta.firmwareCommit.slice(0, 8)}`);
