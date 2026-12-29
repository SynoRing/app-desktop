// GATT layout of the ring service. Source: ringsdk/ringsdk/transport/base.py:6-10
// and ringv1/src/ble_service.c:18-24.
const BASE = '-5b2e-4c7d-9a6f-1e8c2d4b7a90';
const uuid = (n: number): string => `f3a100${n.toString(16).padStart(2, '0')}${BASE}`;

export const RING_UUIDS = {
  service: uuid(0),
  imu: uuid(1),
  status: uuid(2),
  command: uuid(3),
  event: uuid(4),
  touch: uuid(5),
  info: uuid(6),
} as const;

/** Advertised names start with this (ringsdk/ringsdk/transport/ble.py:34). */
export const RING_NAME_PREFIX = 'RingV1';
