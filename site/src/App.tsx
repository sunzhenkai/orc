import { useEffect, useState } from 'react';
import MissionDeckDemo from './components/MissionDeckDemo';
import StateMachineSection from './components/StateMachineSection';
import PantheonSection from './components/PantheonSection';
import QuickstartSection, { Reference } from './components/QuickstartSection';
import { SITE_META, siteData, type Translate } from './data/orcData';

function initialEnglish() {
  try {
    const saved = localStorage.getItem('orc.language');
    if (saved) return saved === 'en';
  } catch {
    /* Storage is optional in private browsing. */
  }
  return !navigator.language.startsWith('zh');
}

export default function App() {
  const [english, setEnglish] = useState(initialEnglish);
  const t: Translate = (zh, en) => (english ? en : zh);
  const data = siteData(t);
  const start = t('快速上手', 'Quickstart');
  const nav = [
    ['quickstart', start],
    ['features', t('功能', 'Features')],
    ['engine', t('任务引擎', 'Engine')],
    ['pantheon', t('专家角色', 'Roles')],
    ['reference', t('速查', 'Reference')],
  ];
  const title = t(
    '司枢 · orc — 终端多 Agent 编排工具',
    'orc — Multi-agent orchestration in your terminal',
  );
  const intro = t(
    '让多个编码 Agent 分工协作。在同一个终端里分派任务、查看进度，决定何时允许写入。',
    'Delegate work to coding agents, follow their progress and approve changes from one terminal.',
  );

  useEffect(() => {
    document.documentElement.lang = english ? 'en' : 'zh-CN';
    document.title = title;
    document.querySelector('meta[name="description"]')?.setAttribute('content', intro);
  }, [english, title, intro]);

  function switchLanguage() {
    setEnglish(!english);
    try {
      localStorage.setItem('orc.language', english ? 'zh' : 'en');
    } catch {
      /* Keep the selection for this page. */
    }
  }

  return (
    <>
      <a href="#main-content" className="skip">
        {t('跳至正文', 'Skip to content')}
      </a>
      <header>
        <div className="wrap row">
          <a className="brand" href="#top">
            <img src="/favicon.svg" alt="" width="34" height="34" />
            orc{!english && <small>司枢</small>}
          </a>
          <nav>
            {nav.map(([id, label]) => (
              <a key={id} href={'#' + id}>
                {label}
              </a>
            ))}
          </nav>
          <div className="actions">
            <button className="language" onClick={switchLanguage} lang={english ? 'zh-CN' : 'en'}>
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="10" />
                <ellipse cx="12" cy="12" rx="4" ry="10" />
                <path d="M2 12h20" />
              </svg>
              {english ? '中文' : 'English'}
            </button>
            <a href={SITE_META.repoUrl}>GitHub ↗</a>
          </div>
        </div>
      </header>
      <main id="main-content">
        <section id="top">
          <div className="wrap hero">
            <div>
              <div className="kicker">
                <i /> {t('终端工具', 'Terminal CLI')} · MITNC-1.1
              </div>
              <h1>
                {t('一个终端，', 'One terminal.')}
                <br />
                <em>{t('调度多个 Agent', 'Many agents.')}</em>
              </h1>
              <p className="lead">{intro}</p>
              <div className="actions">
                <a className="cta" href="#quickstart">
                  {t('快速安装与配置', 'Install & configure')} <span>↓</span>
                </a>
                <a href="#engine">{t('探索任务引擎', 'Explore the engine')} →</a>
              </div>
            </div>
            <MissionDeckDemo t={t} />
          </div>
        </section>
        <QuickstartSection t={t} />
        <section id="features">
          <div className="wrap">
            <div className="kicker">02 / {t('核心功能', 'Features')}</div>
            <h2>{t('从一次对话到并行执行', 'From chat to parallel tasks')}</h2>
            <div className="grid">
              {data.CORE_FEATURES.map((f) => (
                <article key={f.code}>
                  <small>{f.tag}</small>
                  <h3>{f.title}</h3>
                  <p>{f.summary}</p>
                </article>
              ))}
            </div>
          </div>
        </section>
        <StateMachineSection t={t} data={data} />
        <PantheonSection t={t} data={data} />
        <Reference t={t} data={data} />
      </main>
      <footer className="wrap row">
        <a href="#top">↑ orc {SITE_META.version}</a>
        <a href={SITE_META.harnixUrl}>harnix ↗</a>
        <a href={SITE_META.repoUrl}>GitHub ↗</a>
      </footer>
    </>
  );
}
