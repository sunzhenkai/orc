import type { SectionProps } from '../data/orcData';

export default function PantheonSection({ t, data }: SectionProps) {
  return (
    <section id="pantheon">
      <div className="wrap">
        <div className="kicker">04 / {t('专家角色', 'Specialists')}</div>
        <h2>{t('六个角色，各有分工', 'Six specialist roles')}</h2>
        <p>
          {t(
            '用 orc role 为每个角色指定模型。下面是绑定示例。',
            'Use orc role to assign models. Example bindings are shown below.',
          )}
        </p>
        <div className="grid">
          {data.SPECIALIST_ROLES.map((role) => (
            <article key={role.id}>
              <small>{role.access}</small>
              <h3>
                {role.handle} · {role.name}
              </h3>
              <p>{role.summary}</p>
              <code>{role.sampleBinding}</code>
            </article>
          ))}
        </div>
        <a href="#quickstart">{t('试试合议', 'Try a council')} ↑</a>
      </div>
    </section>
  );
}
