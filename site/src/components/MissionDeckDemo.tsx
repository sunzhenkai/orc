import { useState } from 'react';
import type { Translate } from '../data/orcData';

export default function MissionDeckDemo({ t }: { t: Translate }) {
  const [mode, setMode] = useState(0);
  const [selected, setSelected] = useState(0);
  const tasks = [
    [
      t('为登录接口添加限流', 'Rate-limit the login endpoint'),
      t('定位登录入口', 'Trace the login route'),
      t('实现 Redis 限流', 'Add Redis limits'),
      t('审核并发测试', 'Review concurrency tests'),
    ],
    [
      t('整理命令行帮助', 'Improve CLI help'),
      t('列出命令', 'List commands'),
      t('补充使用示例', 'Add examples'),
      t('检查输出', 'Check output'),
    ],
    [
      t('修复数据库写入冲突', 'Fix concurrent writes'),
      t('复现超时', 'Reproduce timeout'),
      t('增加重试', 'Add retries'),
      t('验证事务', 'Verify transactions'),
    ],
  ];
  const task = tasks[selected];
  const council = [
    ['alpha', t('先实现单机限流，降低维护成本。', 'Start with local counters to reduce upkeep.')],
    ['beta', t('多实例需要共享计数器。', 'Replicas need a shared counter.')],
    ['master', t('生产用 Redis，测试用内存。', 'Use Redis in production and memory in tests.')],
  ];
  const statuses = [t('完成', 'Done'), t('执行中', 'Running'), t('等待', 'Queued')];
  return (
    <div className="deck">
      <div className="chrome">
        <b aria-hidden="true">● ● ●</b> orc — Mission Deck <small>{t('交互演示', 'Demo')}</small>
      </div>
      <div className="modes">
        {['WorkSession', 'Board', '@council'].map((label, i) => (
          <button key={label} aria-pressed={mode === i} onClick={() => setMode(i)}>
            {label}
          </button>
        ))}
      </div>
      <div className="terminal">
        <div className="prompt">
          <em>❯ {['$epic', '$session list', '@council'][mode]}</em>{' '}
          {mode === 0
            ? task[0]
            : mode === 2
              ? t('限流计数放在哪里？', 'Where to store rate limits?')
              : ''}
        </div>
        {mode === 0 &&
          task.slice(1).map((step, i) => (
            <div className={'step s' + i} key={step}>
              <b aria-hidden="true">{['✓', '◉', '○'][i]}</b>
              <div>
                <code>@{['explorer', 'fixer', 'reviewer'][i]}</code>
                {step}
              </div>
              <small>{statuses[i]}</small>
            </div>
          ))}
        {mode === 1 &&
          tasks.map(([name], i) => (
            <button
              className="task"
              key={name}
              onClick={() => {
                setSelected(i);
                setMode(0);
              }}
            >
              <em>S-{38 - i}</em> {name} ↗
            </button>
          ))}
        {mode === 2 &&
          council.map(([role, text]) => (
            <div className="opinion" key={role}>
              <em>{role}</em> {text}
            </div>
          ))}
      </div>
      <div className="status">
        <i />{' '}
        {mode === 0
          ? 'S-' + (38 - selected) + ' · ' + statuses[1]
          : mode === 1
            ? t('选择工作会话查看进度', 'Select a session to inspect')
            : t('合议完成', 'Consensus reached')}
        <span>~/work/orc</span>
      </div>
    </div>
  );
}
