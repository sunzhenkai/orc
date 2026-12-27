import { useRef, useState } from 'react';
import { SITE_META, type SectionProps, type Translate } from '../data/orcData';

function Command({ text, t }: { text: string; t: Translate }) {
  const [result, setResult] = useState<'ok' | 'error'>();
  const code = useRef<HTMLElement>(null);
  async function copy() {
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(text);
      } else if (!window.isSecureContext && code.current) {
        // LAN previews over HTTP lack the async Clipboard API.
        const selection = window.getSelection();
        if (!selection) throw new Error('Selection unavailable');
        selection.selectAllChildren(code.current);
        if (!document.execCommand('copy')) throw new Error('Copy unavailable');
        selection.removeAllRanges();
      } else {
        throw new Error('Clipboard unavailable');
      }
      setResult('ok');
    } catch {
      setResult('error');
    }
    window.setTimeout(() => setResult(undefined), 2200);
  }
  return (
    <div className="command">
      <code ref={code}>{text}</code>
      <button onClick={copy} aria-live="polite">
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
  const [local, setLocal] = useState(true);
  const agent = local ? 'acp:codex' : 'native:openai@gpt-4o';
  const question = t(
    '本地待办工具应选 SQLite 还是 JSON 文件？',
    'SQLite or JSON files for a local todo app?',
  );
  return (
    <section id="quickstart">
      <div className="wrap guide">
        <div>
          <div className="kicker">01 / {t('快速上手', 'Quickstart')}</div>
          <h2>{t('发起第一次合议', 'Run your first council')}</h2>
          <p>
            {t(
              '让两个 Agent 独立回答同一个问题，再由主席汇总建议。',
              'Ask two agents the same question and let a chair combine their answers.',
            )}
          </p>
          <small>Linux / macOS · Node.js ≥ 22.13 · pnpm ≥ 10</small>
        </div>
        <ol>
          <li>
            <h3>{t('安装 orc', 'Install orc')}</h3>
            <Command t={t} text={SITE_META.installCmd} />
            <p>
              {t(
                '确保 ~/.local/bin 在 PATH 中，运行 orc --help 查看命令列表。',
                'Include ~/.local/bin in PATH. Run orc --help to see the command list.',
              )}
            </p>
          </li>
          <li>
            <h3>{t('选择一种接入方式', 'Choose a connection')}</h3>
            <div className="modes">
              {[t('本机 Codex', 'Local Codex'), 'OpenAI API'].map((name, i) => (
                <button key={i} aria-pressed={local === (i === 0)} onClick={() => setLocal(i === 0)}>
                  {name}
                </button>
              ))}
            </div>
            <p>
              {local
                ? t(
                    '先安装并登录 Codex，再运行下方命令。若未发现 codex，请改用 OpenAI API。',
                    'Install and sign in to Codex first. If discovery does not list codex, switch to OpenAI API.',
                  )
                : t(
                    '先在环境变量 OPENAI_API_KEY 中设置有 gpt-4o 权限的密钥。调用会产生费用。',
                    'Set OPENAI_API_KEY with access to gpt-4o in your environment. API charges apply.',
                  )}
            </p>
            <Command
              key={agent}
              t={t}
              text={
                local
                  ? 'orc agent discover --sync'
                  : 'orc provider add openai --kind openai-compatible --base-url https://api.openai.com/v1 --model gpt-4o --api-key-env OPENAI_API_KEY'
              }
            />
          </li>
          <li>
            <h3>{t('在终端里提问', 'Ask in your terminal')}</h3>
            <p>
              {t(
                '临时指定两个席位与主席，共用同一个模型。不会覆盖已有的合议配置。',
                'Use the same model for two seats and a chair without changing saved council settings.',
              )}
            </p>
            <Command
              key={agent + question}
              t={t}
              text={`orc council "${question}" --master ${agent} --seats ${agent},${agent}`}
            />
            <p>
              {t(
                '看到 alpha 和 beta 均为 completed，随后出现汇总建议，即为成功。输入 orc 可进入交互界面。',
                'Look for completed on both alpha and beta, followed by a synthesis. Run orc for interactive mode.',
              )}
            </p>
          </li>
        </ol>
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
            <button key={item.id} aria-pressed={i === index} onClick={() => setIndex(i)}>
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
