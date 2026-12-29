// The seam between the protocol and a platform's Bluetooth stack.
// Mirrors ringsdk/ringsdk/transport/base.py:22-56. Implementations live with the
// app shell (Web Bluetooth, Capacitor); core only ships the simulated one.

export type NotifyChannel = 'imu' | 'status' | 'event' | 'touch';
export type ReadChannel = 'info' | 'status';

export interface Packet {
  channel: NotifyChannel;
  data: Uint8Array;
  /** Host monotonic clock at arrival, milliseconds. */
  arrivalMs: number;
}

export interface Transport {
  /** Platform identifier of the device, empty until known. */
  readonly address: string;

  /** Open the link and discover the ring service. Rejects with RingNotFound when no ring answers. */
  connect(): Promise<void>;

  /** Close the link. Safe to call when already closed. */
  disconnect(): Promise<void>;

  read(channel: ReadChannel): Promise<Uint8Array>;

  /** Write to the command characteristic and wait for the link-layer response. */
  write(data: Uint8Array): Promise<void>;

  /** Enable notifications. A second call for the same channel is a no-op. */
  subscribe(channel: NotifyChannel): Promise<void>;

  unsubscribe(channel: NotifyChannel): Promise<void>;

  /** Set by the session. Called for every notification. */
  onPacket: ((packet: Packet) => void) | null;

  /** Set by the session. Called once each time an open link goes down. */
  onDisconnect: (() => void) | null;
}
