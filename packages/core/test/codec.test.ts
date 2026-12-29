// The TypeScript codec against bytes and decoded values produced by the Python
// SDK (scripts/gen-fixtures.py). Any difference here is a wire incompatibility.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { PROTO_VERSION, decodeEvent, decodeImu, decodeInfo, decodeStatus, decodeTouch, encodeCommand } from '../src/codec';
import type { CommandBody, ImuConfig } from '../src/types';

interface Case<E> {
  label: string;
  hex: string;
  expected: E;
}
interface Golden {
  source: { schemaSha256: string };
  commands: { label: string; reqId: number; body: CommandBody; hex: string }[];
  info: Case<unknown>[];
  status: Case<unknown>[];
  imu: (Case<unknown> & { config: ImuConfig; forceBoundary: boolean })[];
  touch: Case<unknown>[];
  events: Case<unknown>[];
}

const read = (relative: string): Buffer => readFileSync(new URL(relative, import.meta.url));
const golden = JSON.parse(read('./fixtures/golden.json').toString('utf8')) as Golden;
const bytes = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex, 'hex'));
const hex = (data: Uint8Array): string => Buffer.from(data).toString('hex');

describe('schema provenance', () => {
  const meta = JSON.parse(read('../../../proto/meta.json').toString('utf8')) as {
    protoVersion: number;
    schemaSha256: string;
  };
  const actual = createHash('sha256').update(read('../../../proto/ringv1.proto')).digest('hex');

  it('vendored schema matches its recorded hash', () => {
    expect(actual).toBe(meta.schemaSha256);
  });
  it('fixtures were generated from the same schema', () => {
    expect(golden.source.schemaSha256).toBe(actual);
  });
  it('generated code carries the recorded protocol version', () => {
    expect(PROTO_VERSION).toBe(meta.protoVersion);
  });
});

describe('commands encode to the same bytes as the Python SDK', () => {
  it.each(golden.commands)('$label', (c) => {
    expect(hex(encodeCommand(c.reqId, c.body))).toBe(c.hex);
  });
});

describe('device info decodes like the Python SDK', () => {
  it.each(golden.info)('$label', (c) => {
    expect(decodeInfo(bytes(c.hex), 'AA:BB')).toEqual(c.expected);
  });
});

describe('device status decodes like the Python SDK', () => {
  it.each(golden.status)('$label', (c) => {
    expect(decodeStatus(bytes(c.hex))).toEqual(c.expected);
  });
});

describe('IMU batches decode like the Python SDK', () => {
  it.each(golden.imu)('$label', (c) => {
    const { arrivalMs, ...batch } = decodeImu(bytes(c.hex), c.config, 12.5, c.forceBoundary);
    expect(batch).toEqual(c.expected);
    expect(arrivalMs).toBe(12.5);
  });

  it('refuses a full-scale setting it has no scale for', () => {
    const c = golden.imu[0]!;
    expect(() => decodeImu(bytes(c.hex), { ...c.config, accelFsG: 3 }, 0)).toThrow(/No scale/);
  });
});

describe('touch frames decode like the Python SDK', () => {
  it.each(golden.touch)('$label', (c) => {
    const { arrivalMs, ...frame } = decodeTouch(bytes(c.hex), 12.5);
    expect(frame).toEqual(c.expected);
    expect(arrivalMs).toBe(12.5);
  });
});

describe('events decode like the Python SDK', () => {
  it.each(golden.events)('$label', (c) => {
    expect(decodeEvent(bytes(c.hex))).toEqual(c.expected);
  });

  it('an empty event is reported as unknown, not an error', () => {
    expect(decodeEvent(new Uint8Array())).toEqual({ kind: 'unknown' });
  });
});
