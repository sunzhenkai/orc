import { useState } from 'react';
import {
  INSTALL_SNIPPETS,
  REFERENCE_TABS,
  SECURITY_PILLARS,
  type ReferenceTab,
} from '../data/orcData';

export default function QuickstartSection() {
  const [snippetIdx, setSnippetIdx] = useState(0);
  const [refTabId, setRefTabId] = useState<ReferenceTab['id']>('shortcuts');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const currentSnippet = INSTALL_SNIPPETS[snippetIdx] ?? INSTALL_SNIPPETS[0];
  const currentRefTab = REFERENCE_TABS.find((t) => t.id === refTabId) ?? REFERENCE_TABS[0];

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === id ? null : prev));
      }, 1800);
    } catch {
      setCopiedId(null);
    }
  };

  return (
    <section id="quickstart" className="section" aria-labelledby="quickstart-title">
      <div className="container">
        <div className="section-head">
          <p className="eyebrow">Quickstart &amp; Reference · 起步与速查</p>
          <h2 id="quickstart-title" className="section-title">
            一行命令安装，三分钟跑通多 Agent 编排
          </h2>
          <p className="section-desc">
            只需 Node.js &gt;= 22.5.0 与 pnpm &gt;= 10，无原生 C++ 依赖。安装后即可扫描本机已有编码 Agent，或从 models.dev 目录一键接入主流模型供应商。
          </p>
        </div>

        <div className="quickstart-grid">
          {/* 左：安装与配置命令面板 */}
          <div className="code-panel">
            <div className="panel-bar">
              <div className="panel-tabs" role="tablist" aria-label="安装与起步步骤">
                {INSTALL_SNIPPETS.map((item, idx) => (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={idx === snippetIdx}
                    className={idx === snippetIdx ? 'panel-tab is-active' : 'panel-tab'}
                    onClick={() => setSnippetIdx(idx)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className={
                  copiedId === currentSnippet.id
                    ? 'hero-copy-btn is-copied'
                    : 'hero-copy-btn'
                }
                onClick={() => handleCopy(currentSnippet.id, currentSnippet.code)}
              >
                {copiedId === currentSnippet.id ? '已复制 ✓' : '复制命令'}
              </button>
            </div>

            <div className="code-body" tabIndex={0} aria-label={`${currentSnippet.label}代码块`}>
              <pre>
                <code>{currentSnippet.code}</code>
              </pre>
            </div>

            <p className="code-note">{currentSnippet.note}</p>
          </div>

          {/* 右：快捷键 / 内置命令 / CLI 速查台 */}
          <div className="ref-panel">
            <div className="panel-bar">
              <div className="panel-tabs" role="tablist" aria-label="速查分类">
                {REFERENCE_TABS.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={tab.id === currentRefTab.id}
                    className={tab.id === currentRefTab.id ? 'panel-tab is-active' : 'panel-tab'}
                    onClick={() => setRefTabId(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            <p className="ref-sub">{currentRefTab.subtitle}</p>

            <ul className="ref-list">
              {currentRefTab.items.map((item) => (
                <li key={item.key} className="ref-item">
                  <span className="ref-key">{item.key}</span>
                  <span className="ref-desc">{item.desc}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>

        {/* 安全与数据隔离三栏 */}
        <div className="security-grid" aria-label="安全与本地隔离保障">
          {SECURITY_PILLARS.map((pillar) => (
            <div key={pillar.label} className="security-card">
              <div className="security-label">{pillar.label}</div>
              <div className="security-value">{pillar.value}</div>
              <p className="security-desc">{pillar.desc}</p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
