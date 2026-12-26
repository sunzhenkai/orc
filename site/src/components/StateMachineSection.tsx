import { useState } from 'react';
import type { SectionProps } from '../data/orcData';

export default function StateMachineSection({ t, data }: SectionProps) {
  const [index, setIndex] = useState(3);
  const preset = data.TASK_PRESETS[index];
  return (
    <section id="engine">
      <div className="wrap">
        <div className="kicker">03 / {t('工作会话引擎', 'WorkSession engine')}</div>
        <h2>{t('7 态精简流转与启动预设', '7-state lifecycle & presets')}</h2>
        <div className="modes">
          {data.TASK_PRESETS.map((item, i) => (
            <button key={item.id} aria-pressed={index === i} onClick={() => setIndex(i)}>
              {item.cmd}
            </button>
          ))}
        </div>
        <h3>
          {preset.title} · {preset.gateLabel}
        </h3>
        <p>{preset.summary}</p>
        <code>{preset.example}</code>
        <p>
          {t(
            '高亮显示典型路径，◆ 表示写入受限。',
            'Highlighted steps show the usual path. ◆ indicates restricted writes.',
          )}
        </p>
        <div className="path">
          {data.TASK_STATE_MAIN.map((node) => (
            <div key={node.id} className={preset.activeStates.includes(node.id) ? 'active' : ''}>
              {preset.gatedStates?.includes(node.id) && '◆ '}
              {node.display}
              <small>{node.label}</small>
            </div>
          ))}
        </div>
        <p>
          {t('其他状态', 'Other states')} ·{' '}
          {data.TASK_STATE_SIDE.map((node) => node.display).join(' / ')}
        </p>
        <div className="grid">
          {data.POLICY_AXES.map((axis) => (
            <article key={axis.name}>
              <small>{axis.name}</small>
              <h3>
                {axis.display} · {preset[axis.name]}
              </h3>
              <p>{axis.desc}</p>
              <code>{axis.values.join(' / ')}</code>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
