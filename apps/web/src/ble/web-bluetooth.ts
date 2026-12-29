// The ring's GATT service over Web Bluetooth: Chrome and Edge on desktop and Android, and the Electron shell.
// Mirrors ringsdk/ringsdk/transport/ble.py.
import {
  PROTO_VERSION,
  RING_NAME_PREFIX,
  RING_UUIDS,
  RingDisconnected,
  RingNotFound,
  RingProtocolMismatch,
  type NotifyChannel,
  type Packet,
  type ReadChannel,
  type Transport,
} from '@synoring/core';

export function bluetoothAvailable(): boolean {
  return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
}

/**
 * Ask the platform for a ring. A browser opens its own device chooser; the desktop shell answers from the list
 * the connect page shows. Browsers only allow this from a click or key press.
 */
export async function requestRing(): Promise<BluetoothDevice> {
  try {
    return await navigator.bluetooth.requestDevice({
      // A renamed ring no longer has the RingV1 name; it is still found by the service UUID in its scan
      // response (ringv1/src/ble_service.c, start_adv).
      filters: [{ services: [RING_UUIDS.service] }, { namePrefix: RING_NAME_PREFIX }],
      optionalServices: [RING_UUIDS.service],
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') throw new RingNotFound('没有选中戒指。');
    throw error;
  }
}

/** A ring this origin was already allowed to use, without asking again. Null where the platform cannot say. */
export async function rememberedRing(deviceId: string): Promise<BluetoothDevice | null> {
  if (!bluetoothAvailable() || typeof navigator.bluetooth.getDevices !== 'function') return null;
  const devices = await navigator.bluetooth.getDevices();
  return devices.find((device) => device.id === deviceId) ?? null;
}

const NOTIFY: Record<NotifyChannel, string> = {
  imu: RING_UUIDS.imu,
  status: RING_UUIDS.status,
  event: RING_UUIDS.event,
  touch: RING_UUIDS.touch,
};
const READ: Record<ReadChannel, string> = { info: RING_UUIDS.info, status: RING_UUIDS.status };

export class WebBluetoothTransport implements Transport {
  onPacket: ((packet: Packet) => void) | null = null;
  onDisconnect: (() => void) | null = null;

  private readonly chars = new Map<string, BluetoothRemoteGATTCharacteristic>();
  private readonly listeners = new Map<NotifyChannel, (event: Event) => void>();
  private up = false;

  /** `handle` is what to remember the device by; the desktop shell knows devices by another id than the page does. */
  constructor(
    readonly device: BluetoothDevice,
    private readonly handle: string = device.id,
  ) {
    device.addEventListener('gattserverdisconnected', () => this.lost());
  }

  get address(): string {
    return this.handle;
  }

  async connect(): Promise<void> {
    const gatt = this.device.gatt;
    if (!gatt) throw new RingNotFound('这个设备不提供蓝牙服务。');
    let service: BluetoothRemoteGATTService;
    try {
      const server = await gatt.connect();
      service = await server.getPrimaryService(RING_UUIDS.service);
    } catch {
      throw new RingNotFound(`连接不上戒指（${this.device.name ?? this.device.id}）。靠近一点，或先触摸唤醒它。`);
    }
    this.chars.clear();
    this.listeners.clear();
    for (const char of await service.getCharacteristics()) this.chars.set(char.uuid.toLowerCase(), char);
    // Protocol v1 firmware has no info characteristic (ringsdk/ringsdk/transport/ble.py:70-72).
    if (!this.chars.has(RING_UUIDS.info)) {
      gatt.disconnect();
      throw new RingProtocolMismatch(PROTO_VERSION, 1);
    }
    this.up = true;
  }

  async disconnect(): Promise<void> {
    // Clearing `up` first keeps our own hang-up from being reported as a lost link.
    this.up = false;
    for (const [channel, listener] of this.listeners) this.chars.get(NOTIFY[channel])?.removeEventListener('characteristicvaluechanged', listener);
    this.listeners.clear();
    this.chars.clear();
    this.device.gatt?.disconnect();
  }

  async read(channel: ReadChannel): Promise<Uint8Array> {
    return bytes(await this.char(READ[channel]).readValue());
  }

  async write(data: Uint8Array): Promise<void> {
    await this.char(RING_UUIDS.command).writeValueWithResponse(data as Uint8Array<ArrayBuffer>);
  }

  async subscribe(channel: NotifyChannel): Promise<void> {
    if (this.listeners.has(channel)) return;
    const char = this.char(NOTIFY[channel]);
    const listener = (): void => {
      if (char.value) this.onPacket?.({ channel, data: bytes(char.value), arrivalMs: performance.now() });
    };
    this.listeners.set(channel, listener);
    char.addEventListener('characteristicvaluechanged', listener);
    await char.startNotifications();
  }

  async unsubscribe(channel: NotifyChannel): Promise<void> {
    const listener = this.listeners.get(channel);
    if (!listener) return;
    this.listeners.delete(channel);
    const char = this.char(NOTIFY[channel]);
    char.removeEventListener('characteristicvaluechanged', listener);
    await char.stopNotifications();
  }

  private char(uuid: string): BluetoothRemoteGATTCharacteristic {
    const char = this.up ? this.chars.get(uuid) : undefined;
    if (!char) throw new RingDisconnected('戒指没有连接。');
    return char;
  }

  private lost(): void {
    if (!this.up) return;
    this.up = false;
    this.listeners.clear();
    this.chars.clear();
    this.onDisconnect?.();
  }
}

// The platform reuses the buffer behind a characteristic's value, so each packet gets its own copy.
function bytes(view: DataView): Uint8Array {
  return new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
}
