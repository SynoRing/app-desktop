import { useEffect, useRef, type PointerEvent } from 'react';
import type { TouchConfig } from '@synoring/core';
import { CHIP_THRESHOLD, CLIPPED, UNEVEN_BELOW, electrodeWeights } from '../calibration/analyze';
import { answerSkip, cancelCalibration, revertCalibration, startCalibration, useCalibration, type CalibrationState, type Failure, type Hint, type Step } from '../calibration/run';
import { useDev } from '../dev';
import { go } from '../route';
import { simulatedRing, useRing } from '../store';

// Wire value 3 is the lowest hardware gain, 0 the highest.
const GAIN_NAME = ['高', '较高', '较低', '低'];
const STEPS = ['静置', '滑动', '调整', '完成'];
const STEP_OF = { idle: -1, rest: 0, sweep: 1, adjust: 2, writing: 2, done: 3, failed: -1 } as const;

const HINT: Record<Exclude<Hint, null>, string> = {
  lift: '还感觉到有东西碰着触摸条，请把手指拿开。',
  none: '还没有感觉到触摸。请确认滑的是这枚戒指的触摸条，可以稍微用力一点。',
  slower: '太快了。慢一点，用一秒左右滑完。',
  partial: '没有滑到头。请从触摸条的一端一直滑到另一端。',
};

const STEP: Record<Step, string> = {
  notify: '打开触摸读数',
  profile: '切换到实时连接',
  free: '等待触摸条空闲',
  baseline: '重新取基线',
  noise: '读取空闲读数',
  sweep: '等待滑动',
  gain: '更换灵敏度',
  electrodes: '单独调整触点',
  write: '写入新设置',
};

const FAILURE: Record<Failure, string> = {
  still: '一直感觉到有东西碰着触摸条。请确认手指和别的东西都没有碰到它，再试一次。',
  untouched: '一直没有感觉到触摸。请确认戴的是这枚戒指，再试一次。',
  timeout: '等了很久也没有完成，校准已停止。',
  weak: '手指的读数和没有触摸时的读数分不开，定不出可靠的阈值。',
  silent: '戒指没有送来触摸读数。',
  disconnected: '戒指断开了连接。',
  streaming: '实时数据或录制正在进行，请先停止再校准。',
  unsupported: '这枚戒指的固件不支持调节触摸设置。',
  error: '校准没有完成。',
};

/** The strip as the ring reads it: six electrodes, the finger, and which electrodes a sweep has passed. */
function Strip({ sensors, finger, covered, show }: { sensors: number[]; finger: number | null; covered: boolean[]; show: boolean }) {
  const pressed = useRef(false);
  const demo = simulatedRing() !== null;
  // In demo mode there is no strip to touch, so the picture of it takes the mouse for a finger.
  const move = (event: PointerEvent<HTMLDivElement>): void => {
    const box = event.currentTarget.getBoundingClientRect();
    const at = (((event.clientX - box.left) / box.width) * sensors.length - 0.5) / (sensors.length - 1);
    simulatedRing()?.touchAt(Math.max(0, Math.min(1, at)));
  };
  const lift = (): void => {
    pressed.current = false;
    simulatedRing()?.touchAt(null);
  };
  return (
    <div
      className={demo ? 'cal-strip demo' : 'cal-strip'}
      aria-hidden="true"
      onPointerDown={(event) => {
        if (!demo) return;
        pressed.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        move(event);
      }}
      onPointerMove={(event) => pressed.current && move(event)}
      onPointerUp={lift}
      onPointerCancel={lift}
    >
      {sensors.map((value, i) => (
        <span key={i} className={covered[i] ? 'cell passed' : 'cell'}>
          {show && <i style={{ height: `${Math.min(100, (value / 255) * 100)}%` }} />}
        </span>
      ))}
      {show && finger !== null && <b style={{ left: `${((finger * (sensors.length - 1) + 0.5) / sensors.length) * 100}%` }} />}
    </div>
  );
}

/** "第 3 格" for one electrode, "第 5、6 格" for several; electrodes count from 1, left to right as drawn. */
function cells(marked: boolean[]): string {
  return `第 ${marked.flatMap((yes, i) => (yes ? [i + 1] : [])).join('、')} 格`;
}

/**
 * The question about electrodes that several sweeps in a row did not reach: a picture of why, then skip or retry.
 * The gaps in the picture are drawn from the readings; nobody measured them.
 */
function Unreachable({ ask, canTune }: { ask: NonNullable<CalibrationState['ask']>; canTune: boolean }) {
  const top = Math.max(ask.level, ...ask.best);
  const where = cells(ask.missing);
  // The finger is drawn over the first electrode that could not be reached.
  const under = ask.missing.indexOf(true);
  return (
    <div
      className="cal-ask"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="cal-ask-title"
      aria-describedby="cal-ask-why"
      onKeyDown={(event) => event.key === 'Escape' && answerSkip(false)}
    >
      <div className="cal-ask-card">
        <h2 id="cal-ask-title">{where}一直认不到手指</h2>
        <p id="cal-ask-why">
          连着滑了几次，{where}的读数都太弱，比不过旁边一格。常见的原因是装配时这里的触点离外壳远了一些：手指隔着外壳，离触点越远，读数越弱。
        </p>
        <figure className="cal-gap">
          <div className="cal-gap-cols" aria-hidden="true">
            {ask.best.map((value, i) => (
              <div key={i} className={ask.missing[i] ? 'g-col far' : 'g-col'}>
                <span className="g-finger">{i === under && <i />}</span>
                <span className="g-shell" />
                <span className="g-gap" style={{ height: `${6 + 44 * (1 - Math.min(1, value / top))}px` }} />
                <span className="g-pad" />
                <span className="g-bar">
                  <i style={{ height: `${Math.max(2, (value / top) * 100)}%` }} />
                </span>
                <span className="g-num">{value}</span>
              </div>
            ))}
            <span className="g-level" style={{ bottom: `calc(22px + ${(ask.level / top) * 64}px)` }} />
          </div>
          <div className="cal-gap-key" aria-hidden="true">
            <span><i className="k-shell" />外壳</span>
            <span><i className="k-pad" />触点</span>
            <span><i className="k-bar" />最近几次滑动里的最强读数</span>
            <span><i className="k-level" />算作触摸的读数（{ask.level}）</span>
          </div>
          <figcaption>
            示意图：触点和外壳之间的间隙是按读数画的，不是量出来的。读数从左到右：{ask.best.join('、')}。
          </figcaption>
        </figure>
        <p>
          {canTune
            ? `跳过后，应用会试着单独调高${where}的灵敏度。调得出来就照常使用；调不出来，触摸条在这一小段不起作用，其余部分不受影响。`
            : `跳过后，触摸条在${where}这一小段不起作用，其余部分不受影响。这枚戒指的固件早于 2.2.9，不能单独调高某一格。`}
          如果刚才只是没有滑到头，请选「再试一次」。
        </p>
        <div className="cal-actions">
          <button className="pill solid" autoFocus onClick={() => answerSkip(true)}>跳过{where}，继续</button>
          <button className="pill ghost" onClick={() => answerSkip(false)}>再试一次</button>
        </div>
      </div>
    </div>
  );
}

function Numbers({ label, before, after }: { label: string; before: number | string; after: number | string }) {
  return (
    <div className="cal-row">
      <span>{label}</span>
      <span className={before === after ? 'same' : ''}>
        {before === after ? after : <>{before} <em>→</em> {after}</>}
      </span>
    </div>
  );
}

export function Calibrate() {
  const cal = useCalibration();
  const link = useRing((state) => state.link);
  const ring = useRing((state) => state.rings.find((saved) => saved.serial === state.active));
  const supported = useRing((state) => state.status?.touchConfig != null);
  const developer = useDev((state) => state.enabled);
  const streaming = useDev((state) => state.stream !== null);
  const demo = simulatedRing() !== null;
  const { phase } = cal;
  const step = STEP_OF[phase];

  // Leaving the page in the middle stops the run and puts the ring's settings back.
  useEffect(() => () => void cancelCalibration(), []);

  const leave = (): void => go('rings');
  const before: TouchConfig | null = cal.before;
  const after: TouchConfig | null = cal.after;
  const last = cal.rounds[cal.rounds.length - 1];
  // The round measured at the gain that was kept. Clipped readings say nothing about how the electrodes compare.
  const kept = after ? [...cal.rounds].reverse().find((round) => round.gain === after.sensitivity) : undefined;
  const balance = kept && kept.max < CLIPPED ? kept.weakest / Math.max(1, kept.max) : null;
  // Firmware 2.2.9 reports a gain for each electrode; older firmware has none to set.
  const canTune = before?.electrodeGainPct != null;
  const offsets = after?.electrodeSensitivityOffset ?? null;
  const gains = after?.electrodeGainPct ?? null;
  // Worth a mention: a chip setting of its own, or a gain that makes up for an electrode below UNEVEN_BELOW.
  const tuned = (offsets ?? []).map((offset, i) => offset !== 0 || (gains?.[i] ?? 100) > 100 / UNEVEN_BELOW);
  const rescued = cal.skipped.map((skipped, i) => skipped && !cal.leftOut[i]);
  const blocked = link !== 'online' ? '先连接戒指，再来校准。' : !supported ? FAILURE.unsupported : streaming ? FAILURE.streaming : null;

  return (
    <main className="cal">
      <header>
        <button className="textlink" onClick={leave}>
          {phase === 'done' || phase === 'idle' || phase === 'failed' ? '← 返回' : '✕ 取消校准'}
        </button>
        <ol className="cal-steps" aria-label="校准步骤">
          {STEPS.map((name, i) => (
            <li key={name} className={i < step ? 'done' : i === step ? 'now' : ''} aria-current={i === step ? 'step' : undefined}>
              <i />
              {name}
            </li>
          ))}
        </ol>
        <span className="note">{ring?.name ?? ''}</span>
      </header>

      <section className="cal-body" aria-live="polite">
        <Strip sensors={cal.sensors} finger={cal.finger} covered={cal.covered} show={phase !== 'idle' && phase !== 'failed'} />
        {phase === 'sweep' && <div className={cal.sweep % 2 ? 'cal-guide back' : 'cal-guide'} aria-hidden="true"><i /></div>}

        {phase === 'idle' && (
          <>
            <h1>触摸校准</h1>
            <p>像平时一样戴好戒指，跟着提示用手指在触摸条上滑几次。应用会按你的手指，自动调好灵敏度和判定触摸的阈值，大约半分钟。</p>
            <ol className="cal-plan">
              <li><b>1</b>手指离开触摸条，戒指重新记下「没有触摸」时的读数。</li>
              <li><b>2</b>从触摸条的一端滑到另一端，来回各一次。</li>
              <li><b>3</b>如果读数太强或太弱，应用会换一档灵敏度，再请你滑一次确认。</li>
              <li><b>4</b>触摸条各处读数不一样强时，应用会把偏弱的地方单独调高，让整条读起来一样。</li>
            </ol>
            {blocked && <p className="note bad">{blocked}</p>}
            <div className="cal-actions">
              <button className="pill solid big" disabled={blocked !== null} onClick={() => void startCalibration()}>开始校准</button>
            </div>
          </>
        )}

        {phase === 'rest' && (
          <>
            <h1>手指离开触摸条</h1>
            <p>{cal.round === 0 ? '戒指正在重新记下没有触摸时的读数，请保持一两秒。' : '设置变了，戒指要重新记一次没有触摸时的读数。'}</p>
          </>
        )}

        {phase === 'sweep' && (
          <>
            <h1>{cal.sweep > 0 ? '再从另一头滑回来' : cal.round === 0 ? '从一端滑到另一端' : cal.sweeps > 1 ? '再来回滑一次，确认调整后的读数' : '再滑一次，确认新的灵敏度'}</h1>
            <p>
              用平时的力度，手指贴着触摸条慢慢滑过全部六格，用一秒左右。
              {cal.sweeps > 1 && ` 第 ${Math.min(cal.sweep + 1, cal.sweeps)} 次，共 ${cal.sweeps} 次。`}
            </p>
            {demo && <p className="note">演示模式：在上面的触摸条上按住鼠标拖动，代替手指。</p>}
          </>
        )}

        {phase === 'adjust' && (
          <>
            <h1>{cal.adjusting === 'electrodes' ? '正在单独调整偏弱的触点' : cal.adjusting === 'raise' ? '正在调高灵敏度' : '正在调低灵敏度'}</h1>
            <p>
              {cal.adjusting === 'electrodes'
                ? '触摸条有的地方读数明显偏弱，只把这几格调高。'
                : cal.adjusting === 'raise'
                  ? '读数还有余量，调高一档能把手指认得更清楚。'
                  : '读数到顶了，调低才分得清手指的位置。'}
              手指请离开触摸条，调整时传感器会重新启动。
            </p>
          </>
        )}

        {phase === 'writing' && (
          <>
            <h1>正在写入新的设置</h1>
            <p>戒指会记住这组设置，写完后读回来核对。</p>
          </>
        )}

        {cal.hint && !cal.ask && (phase === 'rest' || phase === 'sweep' || phase === 'adjust') && <p className="note bad" role="status">{HINT[cal.hint]}</p>}
        {cal.ask && phase === 'sweep' && <Unreachable ask={cal.ask} canTune={canTune} />}

        {phase === 'done' && before && after && (
          <>
            <h1>校准完成</h1>
            <p>新的设置已经存进戒指。现在可以在触摸条上滑一滑，圆点就是戒指认出的手指位置。</p>
            {demo && <p className="note">演示模式：在上面的触摸条上按住鼠标拖动，代替手指。</p>}
            <div className="cal-result">
              <Numbers label="灵敏度" before={GAIN_NAME[before.sensitivity] ?? before.sensitivity} after={GAIN_NAME[after.sensitivity] ?? after.sensitivity} />
            </div>
            {developer && (
              <details className="cal-more">
                <summary>详细数值</summary>
                <div className="cal-result">
                  <Numbers label="进入阈值" before={before.enterThreshold} after={after.enterThreshold} />
                  <Numbers label="保持阈值" before={before.holdThreshold} after={after.holdThreshold} />
                  <Numbers label="噪声下限" before={before.noiseFloor} after={after.noiseFloor} />
                  {cal.rounds.map((round, i) => (
                    <div className="cal-row quiet" key={i}>
                      <span>第 {i + 1} 轮 · 灵敏度「{GAIN_NAME[round.gain]}」{round.offsets.some((offset) => offset !== 0) && ' · 触点单独设档'}</span>
                      <span>空闲 {round.noise} · 滑动最弱 {round.valley} · 最强 {round.max}</span>
                    </div>
                  ))}
                  {cal.peaks.length > 0 && (
                    <>
                      <div className="cal-row quiet">
                        <span>各格最强读数（左到右）</span>
                        <span>{cal.peaks.join(' · ')}</span>
                      </div>
                      {offsets && gains ? (
                        <>
                          <div className="cal-row quiet">
                            <span>各格芯片档位</span>
                            <span>{offsets.map((offset) => GAIN_NAME[after.sensitivity + offset]).join(' · ')}</span>
                          </div>
                          <div className="cal-row quiet">
                            <span>各格增益</span>
                            <span>{gains.map((gain) => `${gain}%`).join(' · ')}</span>
                          </div>
                          <div className="cal-row quiet">
                            <span>调整后戒指看到的读数</span>
                            <span>{cal.evened.join(' · ')}</span>
                          </div>
                        </>
                      ) : (
                        <div className="cal-row quiet">
                          <span>拉平所需的权重（固件 2.2.9 起可写入）</span>
                          <span>{electrodeWeights(cal.peaks).map((weight) => weight.toFixed(2)).join(' · ')}</span>
                        </div>
                      )}
                    </>
                  )}
                  <div className="cal-row quiet">
                    <span>基线</span>
                    <span>{cal.baseline === 'command' ? '用重新校准指令取得' : cal.baseline === 'toggle' ? '固件没有重新校准指令，切换一次灵敏度取得' : '换灵敏度时取得'}</span>
                  </div>
                </div>
                {after.enterThreshold < CHIP_THRESHOLD && (
                  <p className="note">进入阈值低于触摸芯片自己的阈值 {CHIP_THRESHOLD}，空闲时戒指要靠定时读取触摸条来发现手指，会多耗一些电。</p>
                )}
              </details>
            )}
            {tuned.some(Boolean) && (
              <p className="note">
                {cells(tuned)}读数偏弱，已经单独调高，现在和其他格读起来一样。
                {rescued.some(Boolean) && `其中${cells(rescued)}刚才认不到，调高后可以认出了。`}
              </p>
            )}
            {cal.leftOut.some(Boolean) && (
              <p className="note bad">{cells(cal.leftOut)}认不到手指，已经跳过。触摸条在这一小段不起作用，位置读数到不了这一端；其余部分正常。</p>
            )}
            {!canTune && balance !== null && balance < UNEVEN_BELOW && (
              <p className="note">触摸条各处读数不一样强：最弱的一格只有最强的 {Math.round(balance * 100)}%。阈值已经按最弱的地方来定，所以整条都能认出手指；位置会略偏向读数强的一侧。固件升级到 2.2.9 以后，可以把偏弱的格单独调高。</p>
            )}
            {cal.clipped && <p className="note bad">灵敏度已经是最低一档，读数还是到顶了，手指位置可能不够准。</p>}
            <div className="cal-actions">
              <button className="pill solid big" onClick={leave}>完成</button>
              <button className="pill ghost" onClick={() => void startCalibration()}>重新校准</button>
              <button className="textlink" onClick={() => void revertCalibration().then((ok) => ok && leave())}>恢复原来的设置</button>
            </div>
          </>
        )}

        {phase === 'failed' && cal.failure && (
          <>
            <h1>校准没有完成</h1>
            <p>{FAILURE[cal.failure]}{cal.failureText && ` ${cal.failureText}`}</p>
            {cal.failure === 'weak' && last && developer && <p className="note">空闲读数 {last.noise}，滑动时最弱 {last.valley}，最强 {last.max}。</p>}
            {cal.failureStep && <p className="note">出错的步骤：{STEP[cal.failureStep]}。{developer && cal.failureDetail}</p>}
            {cal.restored === true && <p className="note">戒指的触摸设置和校准前一样，没有改动。</p>}
            {cal.restored === false && <p className="note bad">触摸设置还没有恢复原样，下次连上这枚戒指时会自动恢复。</p>}
            <div className="cal-actions">
              <button className="pill solid big" disabled={link !== 'online' || cal.failure === 'unsupported'} onClick={() => void startCalibration()}>再试一次</button>
              <button className="pill ghost" onClick={leave}>返回</button>
            </div>
          </>
        )}
      </section>
    </main>
  );
}
