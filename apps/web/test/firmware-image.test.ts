import { describe, expect, it } from 'vitest';
import { readFirmwareImage } from '../src/firmware-image';

function image(major: number, minor: number, revision: number, build: number): Uint8Array {
  const data = new Uint8Array(64);
  const view = new DataView(data.buffer);
  view.setUint32(0, 0x96f3b83d, true);
  view.setUint8(20, major);
  view.setUint8(21, minor);
  view.setUint16(22, revision, true);
  view.setUint32(24, build, true);
  return data;
}

describe('readFirmwareImage', () => {
  it('reads the version out of an MCUboot header', () => {
    expect(readFirmwareImage(image(2, 2, 8, 17))).toEqual({ version: '2.2.8', build: 17, bytes: 64 });
  });
  it('rejects a file without the MCUboot magic number', () => {
    expect(readFirmwareImage(new Uint8Array(64))).toBeNull();
  });
  it('rejects a file too short to hold a header', () => {
    expect(readFirmwareImage(image(1, 0, 0, 0).subarray(0, 16))).toBeNull();
  });
});
