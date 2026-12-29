import type { SectionProps } from '../data/orcData';

export default function PantheonSection({ t, data }: SectionProps) {
  return (
    <section id="pantheon">
      <div className="wrap">
        <div className="kicker">04 / {t('专家角色', 'Specialists')}</div>
        <h2>{t('八个角色，各有分工', 'Eight specialist roles')}</h2>
        <p>
          {t(
            '用 orc role set 为每个角色强绑定独立模型与推理强度；仅在行首输入 @role / @council 触发；执行失败最多自动重试 2 次并暂停，支持 $resume 断点续跑。',
            'Bind a dedicated model and effort level per role with orc role set. Triggered only by line-start @role / @council; failed runs retry up to 2 times then auto-pause for $resume.',
          )}
        </p>
        <div className="grid pantheon-grid">
          {data.SPECIALIST_ROLES.map((role) => (
            <article
              key={role.id}
              className={role.id === 'council' ? 'pantheon-featured' : undefined}
            >
              <div className="pantheon-head">
                <small>{role.access}</small>
                {role.id === 'council' && (
                  <span className="pill">{t('多席位合议', 'Multi-seat')}</span>
                )}
              </div>
              <h3>
                {role.handle} · {role.name}
              </h3>
              <p>{role.summary}</p>
              <code>{role.sampleBinding}</code>
            </article>
          ))}
        </div>
        <a href="#quickstart">{t('去配置角色与合议庭', 'Configure roles & council')} ↑</a>
      </div>
    </section>
  );
}
