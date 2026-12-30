import { DEFAULT_IMU_CONFIG } from '@synolabs/ringsdk';
import { useEffect, useState } from 'react';
import { recentMarks, startRecording, stopRecording, toggleMark, useDev, watchTouch } from '../dev';
import { csvName, listRecordings, loadRecording, removeRecording, toCsv, type RecordingMeta } from '../recordings';
import { describe, notify, useRing } from '../store';
import { download } from '../ui/download';
import { GYRO_STEPS, MotionChart } from '../ui/MotionChart';
import { Offline } from '../ui/Offline';
import { QvarPanel } from '../ui/QvarPanel';
import { TouchPanel } from '../ui/TouchPanel';
import { t } from '../i18n';

const RATES = [120, 240, 480];
const two = (n: number): string => String(Math.floor(n)).padStart(2, '0');
const length = (seconds: number): string => `${two(seconds / 60)}:${two(seconds % 60)}`;
const when = (at: number): string => {
  const d = new Date(at);
  return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

/** Whether a key press belongs to something the person is typing into. */
function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLTextAreaElement || target.isContentEditable) return true;
  return target instanceof HTMLInputElement && !target.readOnly && !target.disabled;
}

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

  // The touch strip is shown for as long as this page is open; motion arrives while a recording runs.
  useEffect(() => {
    if (!online) return;
    void watchTouch(true);
    return () => void watchTouch(false);
  }, [online]);

  // Space starts a marked stretch and ends it again. It must not also press whichever button has the focus,
  // which is how Space would otherwise stop the recording.
  useEffect(() => {
    if (!recording) return;
    const down = (event: KeyboardEvent): void => {
      if (event.code !== 'Space' || event.ctrlKey || event.metaKey || event.altKey || typing(event.target)) return;
      event.preventDefault();
      if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) document.activeElement.blur();
      if (!event.repeat) toggleMark();
    };
    const up = (event: KeyboardEvent): void => {
      if (event.code === 'Space' && !typing(event.target)) event.preventDefault();
    };
    window.addEventListener('keydown', down, true);
    window.addEventListener('keyup', up, true);
    return () => {
      window.removeEventListener('keydown', down, true);
      window.removeEventListener('keyup', up, true);
    };
  }, [recording]);

  const toggle = async (): Promise<void> => {
    if (!recording) {
      await startRecording(label, odrHz);
      return;
    }
    const saved = await stopRecording();
    if (saved) notify(t('已保存「{label}」：{samples} 个样本{a}', { label: saved.label, samples: saved.samples.toLocaleString('en-US'), a: saved.marks?.length ? t('，{length} 段标记', { length: saved.marks.length }) : '' }), true);
    else notify(t('没有收到数据，这次录制没有保存。'));
  };
  const exportCsv = async (row: RecordingMeta): Promise<void> => {
    try {
      const data = await loadRecording(row.id);
      if (!data) throw new Error(t('这条录制的数据不在了。'));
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
          <h1>{t('录制')}</h1>
          <p>{t('用“录制”模式采集，每个数据包 12 个样本。录制保存在这台电脑上，不会上传。')}</p>
        </div>

        {!online && !recording && <Offline what={t('连接后才能录制。')} />}

        <section className={recording ? 'panel recorder on' : 'panel recorder'}>
          <div className="now">
            <div className="state"><i /><span role="status">{dev.switching ? t('正在切换…') : recording ? t('正在录制') : t('就绪')}</span></div>
            <div className="clock">{length(elapsed / 1000)}.{Math.floor((elapsed % 1000) / 100)}</div>
            <div className="facts">
              <span>{t('样本 {count}', { count: (recording ? dev.samples : 0).toLocaleString('en-US') })}</span>
              <span>{t('丢包 {count}', { count: recording ? dev.lostPackets : 0 })}</span>
              <span>{odrHz} Hz · ±{DEFAULT_IMU_CONFIG.accelFsG} g · ±{DEFAULT_IMU_CONFIG.gyroFsDps} °/s</span>
            </div>
          </div>
          <div className="setup">
            <div className="field">
              <label htmlFor="rec-label">{t('标签')}</label>
              <input id="rec-label" type="text" value={label} placeholder={t('例如：画圈-右手')} readOnly={recording} onChange={(event) => setLabel(event.target.value)} />
            </div>
            <div className="choices" role="group" aria-label={t('采样率')}>
              {rates.map((rate) => (
                <button key={rate} className="choice" aria-pressed={odrHz === rate} disabled={!online || recording} onClick={() => setOdrHz(rate)}>{rate} Hz</button>
              ))}
            </div>
            <button className={recording ? 'pill ghost big' : 'pill solid big'} aria-busy={dev.switching} disabled={!online && !recording} onClick={() => void toggle()}>
              {recording ? t('停止并保存') : t('开始录制')}
            </button>
          </div>
        </section>

        {(online || recording) && (
          <>
            <div className={dev.markOpen ? 'marker open' : 'marker'}>
              <span role="status">
                <i />
                {!recording ? t('开始录制后，可以给一段数据打标记') : dev.markOpen ? t('标记 #{marks} 进行中', { marks: dev.marks }) : dev.marks ? t('已标记 {marks} 段', { marks: dev.marks }) : t('还没有标记')}
              </span>
              <small>{t('按')} <kbd>{t('空格')}</kbd> {dev.markOpen ? t('结束这一段（mark_end）') : t('开始一段（mark_start）')}</small>
              <button className="pill ghost" disabled={!recording} onClick={() => toggleMark()}>{dev.markOpen ? t('结束标记') : t('开始标记')}</button>
            </div>
            <MotionChart title={t('角速度（°/s）')} offset={3} digits={1} steps={GYRO_STEPS} odrHz={odrHz} bands={recentMarks} />
            <QvarPanel odrHz={odrHz} bands={recentMarks} />
            <TouchPanel />
          </>
        )}

        <section className="saved">
          <h2>{t('已保存的录制')}</h2>
          {rows.length === 0 ? (
            <p className="note">{t('还没有录制。')}</p>
          ) : (
            <div className="scroll">
              <table className="rec">
                <thead>
                  <tr>
                    <th scope="col">{t('标签')}</th><th scope="col">{t('开始时间')}</th><th scope="col">{t('时长')}</th><th scope="col">{t('样本数')}</th><th scope="col">{t('丢包')}</th><th scope="col">{t('标记')}</th><th scope="col">{t('导出')}</th>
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
                      <td className={row.marks?.length ? '' : 'quiet'}>{row.marks?.length ?? 0}</td>
                      <td>
                        <button className="textlink ink" aria-label={t('把“{label}”导出为 CSV', { label: row.label })} onClick={() => void exportCsv(row)}>CSV</button>
                        <button className="textlink" aria-label={t('删除“{label}”', { label: row.label })} onClick={() => void remove(row)}>{t('删除')}</button>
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
