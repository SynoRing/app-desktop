import { useRef, useState, type DragEvent } from 'react';
import { readFirmwareImage, type FirmwareImage } from '../firmware-image';
import { href } from '../route';
import { useRing } from '../store';
import { t } from '../i18n';

const STEPS = [t('选择文件'), t('传输到戒指'), t('戒指重启'), t('确认新固件')];
type Picked = { name: string; image: FirmwareImage } | { name: string; image: null };

/**
 * Firmware update from a file. This version checks the file and stops there: sending it to the ring
 * (MCUboot over SMP, ringsdk/ringsdk/ota.py) is not ported to the app yet.
 */
export function Update() {
  const state = useRing();
  const ring = state.rings.find((saved) => saved.serial === (state.active ?? state.selected));
  const [picked, setPicked] = useState<Picked | null>(null);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const take = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    setPicked({ name: file.name, image: readFirmwareImage(new Uint8Array(await file.arrayBuffer())) });
  };
  const drop = (event: DragEvent): void => {
    event.preventDefault();
    setOver(false);
    void take(event.dataTransfer.files[0]);
  };

  return (
    <main className="page">
      <div className="update">
        <div>
          <a className="back" href={href('rings')}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
            {t('我的戒指')}
          </a>
          <h1>{t('固件升级')}</h1>
          <p className="note">{ring ? t('{name} · {model} · 当前固件 {fwVersion}', { name: ring.name, model: ring.model, fwVersion: ring.fwVersion }) : t('还没有连接过戒指')}</p>
        </div>

        <ol className="steps" aria-label={t('升级步骤')}>
          {STEPS.map((title, i) => (
            <li key={title} className={i === 0 && picked?.image ? 'done reached' : i === 0 ? 'reached' : ''}>
              <div className="rail" aria-hidden="true"><i /><b /></div>
              <strong>{title}</strong>
            </li>
          ))}
        </ol>

        <div className="cols">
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
                  <p className="note">{t('版本 {version} · {Math} KB{a}', { version: picked.image.version, Math: Math.round(picked.image.bytes / 1024), a: ring ? t(' · 戒指现在是 {fwVersion}', { fwVersion: ring.fwVersion }) : '' })}</p>
                ) : (
                  <p className="note bad" role="alert">{t('这不是戒指的固件文件：文件开头没有 MCUboot 镜像标记。')}</p>
                )}
                <p className="note" role="status">{t('这一版应用只检查文件，还不能把固件传到戒指上。传输功能接入之前，请继续用电脑上的 ringsdk 命令行升级。')}</p>
                <div className="buttons">
                  <button className="pill solid" disabled>{t('开始升级')}</button>
                  <button className="pill ghost" onClick={() => { setPicked(null); if (input.current) input.current.value = ''; }}>{t('换一个文件')}</button>
                </div>
              </>
            )}
          </section>

          <aside>
            <h2>{t('戒指里的固件')}</h2>
            <div className="slot">
              <div><b>{ring?.fwVersion ?? '—'}</b><span className="note ok">{t('运行中')}</span></div>
              <span className="note">{ring ? t('硬件 {hwRevision}', { hwRevision: ring.hwRevision }) : t('连接戒指后显示')}</span>
            </div>
            <p className="note">{t('升级时请让戒指留在电脑旁边。新固件启动后要再确认一次；没有确认的话，戒指下次重启会回到原来的版本。')}</p>
          </aside>
        </div>
      </div>
    </main>
  );
}
