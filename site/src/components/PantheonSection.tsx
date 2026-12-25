import { SPECIALIST_ROLES } from '../data/orcData';

export default function PantheonSection() {
  return (
    <section id="pantheon" className="section" aria-labelledby="pantheon-title">
      <div className="container">
        <div className="section-head">
          <p className="eyebrow">Specialist Pantheon · 六角色专家编队</p>
          <h2 id="pantheon-title" className="section-title">
            六角色专家编队与 @council 多模型合议
          </h2>
          <p className="section-desc">
            不必把所有工作都压给单一模型。通过 $role 或 orc role 为六个常驻角色持久化绑定任意 native / pi / ACP 引擎与模型组合；在对话或编排中直接 @角色 即刻调用。
          </p>
        </div>

        <div className="role-grid">
          {SPECIALIST_ROLES.map((role) => (
            <article key={role.id} className="role-card">
              <div className="role-card-top">
                <span className="role-handle">{role.handle}</span>
                <span
                  className={
                    role.access === '只读分析'
                      ? 'deck-pill pill-info'
                      : 'deck-pill pill-amber'
                  }
                >
                  {role.access}
                </span>
              </div>
              <h3 className="role-title">{role.nameZh}</h3>
              <p className="role-desc">{role.summary}</p>
              <div className="role-binding" title={`示例绑定：${role.sampleBinding}`}>
                {role.sampleBinding}
              </div>
            </article>
          ))}
        </div>

        <div className="council-banner">
          <div>
            <p className="eyebrow" style={{ marginBottom: 8 }}>
              Multi-Model Consensus · 多模型合议
            </p>
            <h3 className="council-title">遇到架构分歧时，一键召开 @council 合议庭</h3>
            <p className="council-desc">
              一条 <code>@council &lt;问题&gt;</code> 同时并发征询多个模型席位（可为每个席位设定关注视角，如务实交付、长期架构或安全边界），最后由主席模型汇总分歧并给出单一清晰裁决。
            </p>
          </div>

          <div className="council-flow" aria-label="Council 合议流程示意">
            <div className="council-seat-row">
              <span>席位 alpha · 工程务实视角</span>
              <span className="deck-pill pill-info">并行只读</span>
            </div>
            <div className="council-seat-row">
              <span>席位 beta · 架构演进视角</span>
              <span className="deck-pill pill-info">并行只读</span>
            </div>
            <div className="council-seat-row is-master">
              <span>主席 Master · 综合分歧输出最终共识</span>
              <span className="deck-pill pill-amber">统一裁决</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
