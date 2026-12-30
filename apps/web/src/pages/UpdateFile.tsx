import { useRef, useState, type DragEvent } from 'react';
import { compareFirmwareVersions, readFirmwareImage, type FirmwareImage } from '@synolabs/ringsdk/firmware';
import { checksFor, install, installing, useInstall } from '../firmware/install';
import { href } from '../route';
import { useRing } from '../store';
import { InstallProgress, stepOf, Steps } from '../ui/InstallProgress';
import { Slots } from './Update';
import { t } from '../i18n';

const STEPS = [t('选择文件'), t('传输到戒指'), t('戒指重启'), t('核对新固件')];
type Picked = { name: string; data: Uint8Array; image: FirmwareImage | null };

/** The image's header, or null when the bytes are not a whole MCUboot image. */
function headerOf(data: Uint8Array): FirmwareImage | null {
  try {
    return readFirmwareImage(data);
  } catch {
    return null;
  }
}

/**
 * Firmware from a file the person has: for a build that is not released, with no network, or to go back to an
 * older version. The file is read here; the transfer is the same as for a firmware from the release list.
 */
export function UpdateFile() {
  const state = useRing();
  const run = useInstall();
  const ring = state.rings.find((saved) => saved.serial === (state.active ?? state.selected));
  const [picked, setPicked] = useState<Picked | null>(null);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const running = ring !== undefined && run.serial === ring.serial && run.source === 'file' && run.phase !== 'idle';
  // An update from the release list is under way; this page does not start a second one.
  const taken = installing(run) && !running;
  const checks = ring ? checksFor(ring, state) : [];

  const take = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    const data = new Uint8Array(await file.arrayBuffer());
    setPicked({ name: file.name, data, image: headerOf(data) });
  };
  const drop = (event: DragEvent): void => {
    event.preventDefault();
    setOver(false);
    void take(event.dataTransfer.files[0]);
  };
  const clear = (): void => {
    setPicked(null);
    if (input.current) input.current.value = '';
  };
  const start = (): void => {
    if (ring && picked?.image) void install(ring.serial, picked.data, picked.image.version, 'file');
  };
  const older = ring && picked?.image ? compareFirmwareVersions(picked.image.version, ring.fwVersion) : 0;

  return (
    <main className="page">
      <div className="update">
        <div>
          <a className="back" href={href('update')}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
            {t('固件更新')}
          </a>
          <h1>{t('从文件安装固件')}</h1>
          <p className="note">{ring ? t('{name} · {model} · 当前固件 {fwVersion}', { name: ring.name, model: ring.model, fwVersion: ring.fwVersion }) : t('还没有连接过戒指')}</p>
        </div>

        <Steps titles={STEPS} at={running ? stepOf(run.phase) : picked?.image ? 1 : 0} />

        <div className="cols">
          {running ? (
            <section className="fw-card">
              <InstallProgress onRetry={start} onDone={clear} />
            </section>
          ) : (
            <section
              className={`drop${over ? ' over' : ''}${picked ? ' has' : ''}`}
              onDragOver={(event) => { event.preventDefault(); setOver(true); }}
              onDragLeave={() => setOver(false)}
              onDrop={drop}
            >
              <input ref={input} type="file" accept=".bin" hidden onChange={(event) => void take(event.target.files?.[0])} />
              {!picked && (
                <>
                  <h2>{t('选择固件文件')}</h2>
                  <p className="note">{t('选择一个已签名的 .bin 文件，也可以把文件拖到这里。应用会先读出文件里的版本号。')}</p>
                  <div className="buttons"><button className="pill solid" onClick={() => input.current?.click()}>{t('选择文件')}</button></div>
                </>
              )}
              {picked && (
                <>
                  <h2>{picked.name}</h2>
                  {picked.image ? (
                    <p className="note">{t('版本 {version} · {size} KB{a}', { version: picked.image.version, size: Math.round(picked.image.size / 1024), a: ring ? t(' · 戒指现在是 {fwVersion}', { fwVersion: ring.fwVersion }) : '' })}</p>
                  ) : (
                    <p className="note bad" role="alert">{t('这不是一个完好的戒指固件文件：它不是 MCUboot 镜像，或者内容和它自带的校验对不上。')}</p>
                  )}
                  {picked.image && older < 0 && !ring?.early && <p className="note">{t('这个版本比戒指上的旧。装回旧版本后，应用会再提示更新。')}</p>}
                  {picked.image && ring && (
                    <ul className="fw-checks">
                      {checks.map((check) => <li key={check.text} className={check.ok ? 'ok' : 'no'}>{check.text}</li>)}
                    </ul>
                  )}
                  {taken && <p className="note" role="status">{t('另一次固件更新正在进行，完成后再从文件安装。')}</p>}
                  <div className="buttons">
                    <button className="pill solid" disabled={!picked.image || !ring || taken || checks.some((check) => !check.ok)} onClick={start}>{t('开始安装')}</button>
                    <button className="pill ghost" onClick={clear}>{t('换一个文件')}</button>
                  </div>
                </>
              )}
            </section>
          )}

          <aside>
            <h2>{t('戒指里的固件')}</h2>
            <Slots ring={ring} />
            <p className="note">{t('戒指只接受签过名的固件。文件里的版本不会和发布页核对，请确认它是给这一款戒指的。')}</p>
          </aside>
        </div>
      </div>
    </main>
  );
}
