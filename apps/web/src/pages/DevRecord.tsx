import { DEFAULT_IMU_CONFIG } from '@synoring/core';
import { useEffect, useState } from 'react';
import { startRecording, stopRecording, useDev } from '../dev';
import { csvName, listRecordings, loadRecording, removeRecording, toCsv, type RecordingMeta } from '../recordings';
import { describe, notify, useRing } from '../store';
import { download } from '../ui/download';
import { Offline } from '../ui/Offline';

const RATES = [120, 240, 480];
const two = (n: number): string => String(Math.floor(n)).padStart(2, '0');
const length = (seconds: number): string => `${two(seconds / 60)}:${two(seconds % 60)}`;
const when = (at: number): string => {
  const d = new Date(at);
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

/** Developer page: capture the motion stream to a recording kept on this computer. */
export function DevRecord() {
  const ring = useRing();
  const dev = useDev();
  const [label, setLabel] = useState('');
  const [odrHz, setOdrHz] = useState(240);
  const [rows, setRows] = useState<RecordingMeta[]>([]);
  const [elapsed, setElapsed] = useState(0);
  const online = ring.link === 'online';
  const recording = dev.recordingSince !== null;
  const offered = ring.info?.capabilities.odrHz ?? [];
  const rates = offered.length ? RATES.filter((rate) => offered.includes(rate)) : RATES;

  const refresh = (): void => void listRecordings().then(setRows, (error) => notify(describe(error)));
  // The list also changes when a recording ends by itself, because the ring went away.
  useEffect(refresh, [dev.recordingSince]);
  useEffect(() => {
    if (dev.recordingSince === null) {
      setElapsed(0);
      return;
    }
    const since = dev.recordingSince;
    const timer = setInterval(() => setElapsed(Date.now() - since), 100);
    return () => clearInterval(timer);
  }, [dev.recordingSince]);

  const toggle = async (): Promise<void> => {
    if (!recording) {
      await startRecording(label, odrHz);
      return;
    }
    const saved = await stopRecording();
    if (saved) notify(`已保存「${saved.label}」：${saved.samples.toLocaleString('en-US')} 个样本`, true);
    else notify('没有收到数据，这次录制没有保存。');
  };
  const exportCsv = async (row: RecordingMeta): Promise<void> => {
    try {
      const data = await loadRecording(row.id);
      if (!data) throw new Error('这条录制的数据不在了。');
      download(csvName(row), toCsv(row, data), 'text/csv');
    } catch (error) {
      notify(describe(error));
    }
  };
  const remove = async (row: RecordingMeta): Promise<void> => {
    await removeRecording(row.id).catch((error) => notify(describe(error)));
    refresh();
  };

  return (
    <main className="page">
      <div className="dev record">
        <div className="intro">
          <h1>录制</h1>
          <p>用“录制”模式采集，每个数据包 12 个样本。录制保存在这台电脑上，不会上传。</p>
        </div>

        {!online && !recording && <Offline what="连接后才能录制。" />}

        <section className={recording ? 'panel recorder on' : 'panel recorder'}>
          <div className="now">
            <div className="state"><i /><span role="status">{dev.switching ? '正在切换…' : recording ? '正在录制' : '就绪'}</span></div>
            <div className="clock">{length(elapsed / 1000)}.{Math.floor((elapsed % 1000) / 100)}</div>
            <div className="facts">
              <span>样本 {(recording ? dev.samples : 0).toLocaleString('en-US')}</span>
              <span>丢包 {recording ? dev.lostPackets : 0}</span>
              <span>{odrHz} Hz · ±{DEFAULT_IMU_CONFIG.accelFsG} g · ±{DEFAULT_IMU_CONFIG.gyroFsDps} °/s</span>
            </div>
          </div>
          <div className="setup">
            <div className="field">
              <label htmlFor="rec-label">标签</label>
              <input id="rec-label" type="text" value={label} placeholder="例如：画圈-右手" readOnly={recording} onChange={(event) => setLabel(event.target.value)} />
            </div>
            <div className="choices" role="group" aria-label="采样率">
              {rates.map((rate) => (
                <button key={rate} className="choice" aria-pressed={odrHz === rate} disabled={!online || recording} onClick={() => setOdrHz(rate)}>{rate} Hz</button>
              ))}
            </div>
            <button className={recording ? 'pill ghost big' : 'pill solid big'} aria-busy={dev.switching} disabled={!online && !recording} onClick={() => void toggle()}>
              {recording ? '停止并保存' : '开始录制'}
            </button>
          </div>
        </section>

        <section className="saved">
          <h2>已保存的录制</h2>
          {rows.length === 0 ? (
            <p className="note">还没有录制。</p>
          ) : (
            <div className="scroll">
              <table className="rec">
                <thead>
                  <tr>
                    <th scope="col">标签</th><th scope="col">开始时间</th><th scope="col">时长</th><th scope="col">样本数</th><th scope="col">丢包</th><th scope="col">导出</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id}>
                      <th scope="row">{row.label}</th>
                      <td className="quiet">{when(row.startedAt)}</td>
                      <td>{length(row.durationMs / 1000)}</td>
                      <td>{row.samples.toLocaleString('en-US')}</td>
                      <td className={row.lostPackets ? 'bad' : 'quiet'}>{row.lostPackets}</td>
                      <td>
                        <button className="textlink ink" aria-label={`把“${row.label}”导出为 CSV`} onClick={() => void exportCsv(row)}>CSV</button>
                        <button className="textlink" aria-label={`删除“${row.label}”`} onClick={() => void remove(row)}>删除</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
