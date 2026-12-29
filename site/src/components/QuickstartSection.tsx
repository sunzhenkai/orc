import { useRef, useState } from 'react';
import { getAgentPrompts, type AgentPromptScenarioId } from '../data/agentPrompts';
import { SITE_META, type SectionProps, type Translate } from '../data/orcData';

async function copyTextWithFallback(text: string, fallbackEl?: HTMLElement | null): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  // HTTP LAN previews lack async Clipboard API; prefer an off-screen textarea so
  // the full text is always copied even when a preview box is scrolled or collapsed.
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-9999px';
  ta.style.left = '-9999px';
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } finally {
    document.body.removeChild(ta);
  }
  if (ok) return;

  if (fallbackEl) {
    const selection = window.getSelection();
    if (selection) {
      selection.selectAllChildren(fallbackEl);
      if (document.execCommand('copy')) {
        selection.removeAllRanges();
        return;
      }
    }
  }
  throw new Error('Clipboard unavailable');
}

function Command({ text, t }: { text: string; t: Translate }) {
  const [result, setResult] = useState<'ok' | 'error'>();
  const code = useRef<HTMLElement>(null);

  async function copy() {
    try {
      await copyTextWithFallback(text, code.current);
      setResult('ok');
    } catch {
      setResult('error');
    }
    window.setTimeout(() => setResult(undefined), 2200);
  }

  return (
    <div className="command">
      <code ref={code}>{text}</code>
      <button type="button" onClick={copy} aria-live="polite">
        {result === 'ok'
          ? t('已复制', 'Copied')
          : result === 'error'
            ? t('请手动复制', 'Copy manually')
            : t('复制', 'Copy')}
      </button>
    </div>
  );
}

export default function QuickstartSection({ t }: { t: Translate }) {
  const [setupMode, setSetupMode] = useState<'agent' | 'manual'>('agent');
  const [scenarioId, setScenarioId] = useState<AgentPromptScenarioId>('quickstart');
  const [expanded, setExpanded] = useState(false);
  const [promptCopyState, setPromptCopyState] = useState<'ok' | 'error'>();
  const [connectMode, setConnectMode] = useState<'acp' | 'catalog' | 'custom'>('acp');

  const prompts = getAgentPrompts(t);
  const activePrompt = prompts.find((item) => item.id === scenarioId) ?? prompts[0];
  const promptPreRef = useRef<HTMLPreElement>(null);

  const manualConnectCmd =
    connectMode === 'acp'
      ? 'orc agent discover --sync && orc agent probe acp'
      : connectMode === 'catalog'
        ? 'orc provider catalog refresh && orc provider add-catalog <catalogId>'
        : 'orc provider add openai --kind openai-compatible --base-url https://api.openai.com/v1 --model gpt-4o --api-key-env OPENAI_API_KEY';

  const sampleQuestion = t(
    '本地待办工具应选 SQLite 还是 JSON 文件？',
    'SQLite or JSON files for a local todo app?',
  );
  const sampleAgent = connectMode === 'acp' ? 'acp:codex' : 'native:openai@gpt-4o';

  async function copyPrompt() {
    try {
      await copyTextWithFallback(activePrompt.prompt, promptPreRef.current);
      setPromptCopyState('ok');
    } catch {
      setPromptCopyState('error');
    }
    window.setTimeout(() => setPromptCopyState(undefined), 2400);
  }

  return (
    <section id="quickstart">
      <div className="wrap quickstart-wrap">
        <div className="quickstart-head">
          <div>
            <div className="kicker">01 / {t('快速安装与上手', 'Install & Quickstart')}</div>
            <h2>{t('一行安装，或直接交给你的 Agent 配好', 'Install in one line, or let your Agent configure it')}</h2>
          </div>
          <p className="quickstart-sub">
            {t(
              '先用一行脚本装好 orc；接着既可以一键复制提示词交给手头的 AI 编码 Agent 代配，也可以按 3 步手动接入。',
              'Install orc with a single command, then paste a ready-made prompt into any coding agent—or follow the 3-step CLI setup manually.',
            )}
          </p>
        </div>

        {/* 顶部置顶条：一行安装命令 + 更新提示与环境要求 */}
        <div className="install-strip">
          <div className="install-strip-label">
            <span className="pill pill-accent">{t('一行安装', 'One-line install')}</span>
            <small className="install-env">
              Linux / macOS · Node.js ≥ 22.13 · pnpm ≥ 10
            </small>
          </div>
          <Command t={t} text={SITE_META.installCmd} />
          <div className="install-strip-meta">
            <span>
              {t('已安装？运行 ', 'Already installed? Run ')}
              <code>orc update</code>
              {t(' 即可一键自更新（先 ', ' to self-update (or ')}
              <code>orc update --check</code>
              {t(' 检查版本）。', ' to check first).')}
            </span>
          </div>
        </div>

        {/* 主交互区模式切换：默认选中「交给其他 Agent 配置（推荐）」 */}
        <div className="setup-switch" role="tablist" aria-label={t('配置方式', 'Setup mode')}>
          <button
            type="button"
            role="tab"
            aria-selected={setupMode === 'agent'}
            className={setupMode === 'agent' ? 'active' : undefined}
            onClick={() => setSetupMode('agent')}
          >
            <span>{t('交给其他 Agent 配置', 'Let another Agent set it up')}</span>
            <span className="pill pill-accent">{t('推荐', 'Recommended')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={setupMode === 'manual'}
            className={setupMode === 'manual' ? 'active' : undefined}
            onClick={() => setSetupMode('manual')}
          >
            <span>{t('手动命令行上手', 'Manual CLI setup')}</span>
          </button>
        </div>

        {setupMode === 'agent' ? (
          <div className="agent-setup">
            <p className="agent-compat">
              {t(
                '直接复制下方提示词粘贴给 Claude Code / Codex / OpenCode / Cursor / Antigravity / Gemini CLI 等任意 AI 编码 Agent 即可自动完成安装、接入与体检。',
                'Copy a prompt below and paste it into Claude Code, Codex, OpenCode, Cursor, Antigravity, Gemini CLI, or any coding agent to install, configure, and verify orc automatically.',
              )}
            </p>

            {/* 3 个场景切换标签 */}
            <div className="scenario-tabs" role="tablist" aria-label={t('代配场景', 'Prompt scenario')}>
              {prompts.map((item) => {
                const selected = item.id === activePrompt.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={selected ? 'scenario-tab active' : 'scenario-tab'}
                    onClick={() => {
                      setScenarioId(item.id);
                      setPromptCopyState(undefined);
                    }}
                  >
                    <span className="scenario-tab-title">{item.label}</span>
                    <span className="scenario-tab-meta">
                      {item.badge} · {item.duration}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* 高辨识度提示词卡片 */}
            <div className="prompt-card">
              <div className="prompt-card-head">
                <div className="prompt-card-info">
                  <div className="prompt-card-badges">
                    <span className="pill pill-accent">{activePrompt.badge}</span>
                    <span className="pill">{activePrompt.duration}</span>
                  </div>
                  <h3>{activePrompt.title}</h3>
                  <p>{activePrompt.summary}</p>
                </div>
                <div className="prompt-card-actions">
                  <button
                    type="button"
                    className="cta prompt-copy-btn"
                    onClick={copyPrompt}
                    aria-live="polite"
                  >
                    {promptCopyState === 'ok'
                      ? t('✓ 已复制完整提示词', '✓ Full prompt copied')
                      : promptCopyState === 'error'
                        ? t('请手动全选复制', 'Select & copy manually')
                        : t('一键复制提示词', 'Copy prompt')}
                  </button>
                  <button
                    type="button"
                    className="ghost-btn"
                    aria-expanded={expanded}
                    onClick={() => setExpanded((v) => !v)}
                  >
                    {expanded ? t('收起预览', 'Collapse') : t('展开全文', 'Expand full')}
                  </button>
                </div>
              </div>

              <div className={expanded ? 'prompt-body expanded' : 'prompt-body'}>
                <pre ref={promptPreRef} className="prompt-preview">
                  {activePrompt.prompt}
                </pre>
              </div>

              <div className="prompt-card-foot">
                <span>
                  {t(
                    '安全约定：全程走官方 CLI（不手改 ~/.orc/orc.db），凭据走 --api-key-env 或 senv，安装/删除/重置前强制先确认。',
                    'Safety built in: official CLI only (never edits ~/.orc/orc.db), credentials via --api-key-env or senv, explicit confirmation before install/delete/reset.',
                  )}
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="manual-setup">
            <ol>
              <li>
                <h3>{t('安装 orc 并确认 PATH', 'Install orc & check PATH')}</h3>
                <Command t={t} text={SITE_META.installCmd} />
                <p>
                  {t(
                    '确保 ~/.local/bin 在 PATH 中，运行 orc --version 或 orc --help 确认安装成功。',
                    'Ensure ~/.local/bin is in PATH, then run orc --version or orc --help to verify.',
                  )}
                </p>
              </li>
              <li>
                <h3>{t('接入本机 ACP 或模型供应商', 'Connect local ACP or a provider')}</h3>
                <div className="modes">
                  {(
                    [
                      ['acp', t('本机 ACP（推荐）', 'Local ACP (Recommended)')],
                      ['catalog', t('models.dev 目录', 'models.dev Catalog')],
                      ['custom', t('自定义 API', 'Custom API')],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={connectMode === id}
                      onClick={() => setConnectMode(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <p>
                  {connectMode === 'acp'
                    ? t(
                        '自动发现并同步本机已登录的 Codex / Claude Code / OpenCode 等 ACP 编码 Agent，再探测连通性。',
                        'Auto-discover and sync local signed-in ACP agents (Codex, Claude Code, OpenCode, etc.) and probe readiness.',
                      )
                    : connectMode === 'catalog'
                      ? t(
                          '刷新 models.dev 目录后一键添加常用供应商，默认通过环境变量读取密钥。',
                          'Refresh the models.dev catalog and add a provider using its standard env var for credentials.',
                        )
                      : t(
                          '通过 --api-key-env 指向环境变量中的密钥，避免明文写入命令行历史。',
                          'Point --api-key-env at your environment variable so plaintext keys stay out of shell history.',
                        )}
                </p>
                <Command key={connectMode} t={t} text={manualConnectCmd} />
              </li>
              <li>
                <h3>{t('启动交互工作台或运行合议', 'Launch the TUI or run a council')}</h3>
                <p>
                  {t(
                    '直接运行 orc 进入 Mission Deck（普通输入即派后台 WorkSession，$orc 主会话直聊），或先跑一次多模型合议验证：',
                    'Run orc to enter Mission Deck (plain input dispatches a background WorkSession; $orc chats in Main), or test a council run:',
                  )}
                </p>
                <Command
                  key={sampleAgent + sampleQuestion}
                  t={t}
                  text={`orc   # ${t('进入交互工作台，或执行下方脚本化合议：', 'launch TUI, or run scripted council:')}\norc council "${sampleQuestion}" --master ${sampleAgent} --seats ${sampleAgent},${sampleAgent}`}
                />
                <p>
                  {t(
                    '随时运行 orc doctor 检查环境与凭据状态。',
                    'Run orc doctor anytime to verify workspace and credential health.',
                  )}
                </p>
              </li>
            </ol>
          </div>
        )}
      </div>
    </section>
  );
}

export function Reference({ t, data }: SectionProps) {
  const [index, setIndex] = useState(0);
  const tab = data.REFERENCE_TABS[index];
  return (
    <section id="reference">
      <div className="wrap">
        <div className="kicker">05 / {t('速查', 'Reference')}</div>
        <h2>{t('常用操作', 'Everyday commands')}</h2>
        <div className="modes">
          {data.REFERENCE_TABS.map((item, i) => (
            <button key={item.id} type="button" aria-pressed={i === index} onClick={() => setIndex(i)}>
              {item.label}
            </button>
          ))}
        </div>
        <p>{tab.subtitle}</p>
        <dl>
          {tab.items.map((item) => (
            <div key={item.key}>
              <dt>
                <code>{item.key}</code>
              </dt>
              <dd>{item.desc}</dd>
            </div>
          ))}
        </dl>
        <div className="grid">
          {data.SECURITY_PILLARS.map((item) => (
            <article key={item.label}>
              <small>{item.value}</small>
              <h3>{item.label}</h3>
              <p>{item.desc}</p>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
