import { useState } from 'react';
import MissionDeckDemo from './components/MissionDeckDemo';
import StateMachineSection from './components/StateMachineSection';
import PantheonSection from './components/PantheonSection';
import QuickstartSection from './components/QuickstartSection';
import { CORE_FEATURES, SITE_META } from './data/orcData';

export default function App() {
  const [heroCopied, setHeroCopied] = useState(false);

  const handleCopyInstall = async () => {
    try {
      await navigator.clipboard.writeText(SITE_META.installCmd);
      setHeroCopied(true);
      window.setTimeout(() => setHeroCopied(false), 1800);
    } catch {
      setHeroCopied(false);
    }
  };

  return (
    <>
      <a href="#main-content" className="skip-link">
        跳至正文内容
      </a>

      <header className="site-header">
        <div className="container header-inner">
          <a href="#top" className="brand-link" aria-label="司枢 orc 首页">
            <img
              src="/favicon.svg"
              alt=""
              width={28}
              height={28}
              className="brand-mark"
              aria-hidden="true"
            />
            <span className="brand-text">
              <span className="brand-zh">{SITE_META.brandZh}</span>
              <span className="brand-en">{SITE_META.brandEn}</span>
              <span className="brand-ver">{SITE_META.version}</span>
            </span>
          </a>

          <nav className="header-nav" aria-label="主导航">
            <a href="#features" className="header-nav-link">
              核心能力
            </a>
            <a href="#engine" className="header-nav-link">
              任务引擎
            </a>
            <a href="#pantheon" className="header-nav-link">
              专家编队
            </a>
            <a href="#quickstart" className="header-nav-link">
              快速上手
            </a>
          </nav>

          <div className="header-actions">
            <a
              href={SITE_META.repoUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-sm"
            >
              GitHub ↗
            </a>
            <a href="#quickstart" className="btn btn-primary btn-sm">
              立即安装
            </a>
          </div>
        </div>
      </header>

      <main id="main-content">
        {/* 首屏 Hero + 交互式 Mission Deck TUI 控制台 */}
        <section id="top" className="hero-section" aria-label="司枢产品总览">
          <div className="container hero-grid">
            <div className="hero-copy">
              <div className="hero-badge">
                <span className="hero-badge-dot" aria-hidden="true" />
                <span>开源 · MIT · 基于 harnix 驱动</span>
              </div>

              <h1 className="hero-title">
                终端里的多域多 Agent{' '}
                <span className="hero-title-accent">任务编排工作台</span>
              </h1>

              <p className="hero-lead">
                司枢（orc）把自由对话与结构化工程编排收进同一终端。用一套 12 态任务机、非阻塞后台并发、六角色专家编队与异构 ACP 编码 Agent，稳定驱动跨仓开发与复杂交付。
              </p>

              <div className="hero-install-bar" role="group" aria-label="一键安装命令">
                <span className="hero-install-prefix" aria-hidden="true">
                  $
                </span>
                <code className="hero-install-code">{SITE_META.installCmd}</code>
                <button
                  type="button"
                  className={heroCopied ? 'hero-copy-btn is-copied' : 'hero-copy-btn'}
                  onClick={handleCopyInstall}
                >
                  {heroCopied ? '已复制 ✓' : '复制'}
                </button>
              </div>

              <div className="hero-actions">
                <a href="#quickstart" className="btn btn-primary">
                  快速上手 ↓
                </a>
                <a
                  href={SITE_META.repoUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn"
                >
                  查看源码仓库 ↗
                </a>
              </div>

              <ul className="hero-facts" aria-label="核心规格摘要">
                <li>
                  <strong>Node.js &gt;= 22.5</strong>（内置 node:sqlite）
                </li>
                <li>
                  <strong>6 角色编队</strong> + @council 合议
                </li>
                <li>
                  <strong>全量 --json</strong> 脚本化 CLI
                </li>
              </ul>
            </div>

            <MissionDeckDemo />
          </div>
        </section>

        {/* 核心能力 6 宫格 */}
        <section id="features" className="section" aria-labelledby="features-title">
          <div className="container">
            <div className="section-head">
              <p className="eyebrow">Architecture · 为什么是司枢</p>
              <h2 id="features-title" className="section-title">
                面向真实工程节奏设计的终端中枢
              </h2>
              <p className="section-desc">
                既能在日常终端里随手发问，也能在面对多步骤、跨模块任务时拉起完整的状态机、权限闸门与多 Agent 协作流水线。
              </p>
            </div>

            <div className="feature-grid">
              {CORE_FEATURES.map((item) => (
                <article key={item.code} className="feature-card">
                  <div className="feature-head">
                    <span className="feature-code">{item.code}</span>
                    <span className="feature-tag">{item.tag}</span>
                  </div>
                  <h3 className="feature-title">{item.title}</h3>
                  <p className="feature-summary">{item.summary}</p>
                  <p className="feature-detail">{item.detail}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* 12 态任务机 & 5 大启动预设 */}
        <StateMachineSection />

        {/* 六角色专家编队 & @council 多模型合议 */}
        <PantheonSection />

        {/* 三步快速上手 & 命令速查 */}
        <QuickstartSection />
      </main>

      <footer className="site-footer">
        <div className="container footer-inner">
          <div className="footer-left">
            <span className="footer-brand">
              {SITE_META.brandZh} · {SITE_META.brandEn}
            </span>
            <span className="footer-meta">
              开源多域多 Agent 任务编排工作台 · MIT License · Solo Studio 见独出品
            </span>
          </div>

          <nav className="footer-links" aria-label="页脚链接">
            <a href={SITE_META.repoUrl} target="_blank" rel="noopener noreferrer">
              GitHub 源码 ↗
            </a>
            <a href={SITE_META.harnixUrl} target="_blank" rel="noopener noreferrer">
              harnix 引擎 ↗
            </a>
            <a href="#quickstart">安装与速查</a>
          </nav>
        </div>
      </footer>
    </>
  );
}
