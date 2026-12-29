// Reads the header of an MCUboot firmware image, the format the ring's updater takes
// (ringsdk/ringsdk/ota.py:114 checks the same magic number).
const MAGIC = 0x96f3b83d;

export interface FirmwareImage {
  version: string;
  build: number;
  /** Header, firmware and trailer together: the size of the file. */
  bytes: number;
}

/** Null when the bytes are not an MCUboot image. */
export function readFirmwareImage(data: Uint8Array): FirmwareImage | null {
  if (data.byteLength < 32) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(0, true) !== MAGIC) return null;
  // struct image_header: magic, load address, header size, TLV size, image size, flags, then the version.
  const version = `${view.getUint8(20)}.${view.getUint8(21)}.${view.getUint16(22, true)}`;
  return { version, build: view.getUint32(24, true), bytes: data.byteLength };
}
