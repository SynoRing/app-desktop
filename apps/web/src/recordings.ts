// IMU recordings kept on this computer, in the browser's own database. Nothing is uploaded.
/** A stretch of a recording that the person marked while it ran, on the ring's clock like the samples. */
export interface RecordingMark {
  /** Counts from 1 in the order the stretches were started. */
  id: number;
  /** Microseconds since the ring booted. The stretch covers samples from `startUs` up to, not including, `endUs`. */
  startUs: number;
  endUs: number;
}

export interface RecordingMeta {
  id: string;
  label: string;
  /** Wall-clock time the recording started, milliseconds since 1970. */
  startedAt: number;
  durationMs: number;
  odrHz: number;
  accelFsG: number;
  gyroFsDps: number;
  samples: number;
  /** Packets that never arrived, counted from gaps in the packet sequence numbers. */
  lostPackets: number;
  /** In order. Recordings made before marks existed have none. */
  marks?: RecordingMark[];
  /** The recording carries the Qvar electrode's potential. */
  qvar?: boolean;
  ringName: string;
  serial: string;
}

export interface RecordingData {
  /** Device time of each sample, microseconds since the ring booted. */
  tDevUs: Float64Array;
  /** Six values per sample: acceleration x, y, z in g, then rotation x, y, z in degrees per second. */
  values: Float32Array;
  /** One Qvar reading per sample, millivolts, as the ring sent it; absent on rings without the electrode. */
  qvarMv?: Float32Array;
}

const DB = 'synoring';
const META = 'recordings';
const DATA = 'recording-data';
// Where there is no database (tests, a locked-down browser) recordings last for the session only.
const memory = new Map<string, { meta: RecordingMeta; data: RecordingData }>();

function database(): Promise<IDBDatabase> | null {
  if (typeof indexedDB === 'undefined') return null;
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(META, { keyPath: 'id' });
      request.result.createObjectStore(DATA);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function finished(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function saveRecording(meta: RecordingMeta, data: RecordingData): Promise<void> {
  const db = await database();
  if (!db) {
    memory.set(meta.id, { meta, data });
    return;
  }
  const transaction = db.transaction([META, DATA], 'readwrite');
  transaction.objectStore(META).put(meta);
  transaction.objectStore(DATA).put(data, meta.id);
  await finished(transaction);
  db.close();
}

/** Newest first. */
export async function listRecordings(): Promise<RecordingMeta[]> {
  const db = await database();
  const all = db ? await done(db.transaction(META).objectStore(META).getAll() as IDBRequest<RecordingMeta[]>) : [...memory.values()].map((entry) => entry.meta);
  db?.close();
  return all.sort((a, b) => b.startedAt - a.startedAt);
}

export async function loadRecording(id: string): Promise<RecordingData | null> {
  const db = await database();
  if (!db) return memory.get(id)?.data ?? null;
  const data = await done(db.transaction(DATA).objectStore(DATA).get(id) as IDBRequest<RecordingData | undefined>);
  db.close();
  return data ?? null;
}

export async function removeRecording(id: string): Promise<void> {
  const db = await database();
  if (!db) {
    memory.delete(id);
    return;
  }
  const transaction = db.transaction([META, DATA], 'readwrite');
  transaction.objectStore(META).delete(id);
  transaction.objectStore(DATA).delete(id);
  await finished(transaction);
  db.close();
}

const MOTION = 't_dev_us,accel_x_g,accel_y_g,accel_z_g,gyro_x_dps,gyro_y_dps,gyro_z_dps';

/**
 * One row per sample; the first lines, starting with #, say what was recorded and how. The last column is the
 * number of the marked stretch the sample lies in, 0 outside any; the stretches themselves are listed in the
 * first lines under the names the SDK's recorder uses for them (ringsdk/examples/data-dumper/server/app.py:1562).
 * A recording with Qvar has one more column before it, `qvar_mv`, the SDK's name for the value
 * (ringsdk/ringsdk/recording/reader.py:168).
 */
export function toCsv(meta: RecordingMeta, data: RecordingData): string {
  const marks = meta.marks ?? [];
  const qvar = data.qvarMv && data.qvarMv.length === data.tDevUs.length ? data.qvarMv : null;
  const lines = [
    `# label: ${meta.label.replace(/[\r\n]+/g, ' ')}`,
    `# ring: ${meta.ringName} (${meta.serial})`,
    `# started: ${new Date(meta.startedAt).toISOString()}`,
    `# rate_hz: ${meta.odrHz}, accel_range_g: ${meta.accelFsG}, gyro_range_dps: ${meta.gyroFsDps}, lost_packets: ${meta.lostPackets}`,
    ...(qvar ? ['# qvar_mv: Qvar electrode potential in mV, unfiltered, 78 LSB/mV'] : []),
    ...marks.map((mark) => `# mark ${mark.id}: mark_start_us=${mark.startUs}, mark_end_us=${mark.endUs}`),
    `${MOTION}${qvar ? ',qvar_mv' : ''},mark_id`,
  ];
  let next = 0;
  for (let i = 0; i < data.tDevUs.length; i += 1) {
    const at = data.tDevUs[i] ?? 0;
    const row = [String(at)];
    // Accelerations to a tenth of the finest step the sensor reports (61 µg), rotations likewise (4 mdps).
    for (let k = 0; k < 6; k += 1) row.push((data.values[i * 6 + k] ?? 0).toFixed(k < 3 ? 5 : 3));
    // One count is 0.013 mV.
    if (qvar) row.push((qvar[i] ?? 0).toFixed(3));
    while (next < marks.length && at >= marks[next]!.endUs) next += 1;
    const mark = marks[next];
    row.push(String(mark && at >= mark.startUs ? mark.id : 0));
    lines.push(row.join(','));
  }
  return lines.join('\n') + '\n';
}

/** A file name that is safe on every system: the label and the start time. */
export function csvName(meta: RecordingMeta): string {
  const at = new Date(meta.startedAt);
  const two = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`;
  return `${meta.label.replace(/[\\/:*?"<>|\s]+/g, '_') || 'recording'}-${stamp}.csv`;
}
