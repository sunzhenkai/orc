import { useState } from 'react';
import {
  POLICY_AXES,
  TASK_PRESETS,
  TASK_STATE_MAIN,
  TASK_STATE_SIDE,
  type TaskPresetInfo,
} from '../data/orcData';

export default function StateMachineSection() {
  const [activeId, setActiveId] = useState<TaskPresetInfo['id']>('shape');
  const activePreset = TASK_PRESETS.find((item) => item.id === activeId) ?? TASK_PRESETS[0];

  return (
    <section id="engine" className="section" aria-labelledby="engine-title">
      <div className="container">
        <div className="section-head">
          <p className="eyebrow">Task Engine · 状态机与动态策略</p>
          <h2 id="engine-title" className="section-title">
            统一 12 态任务机与 5 大启动预设
          </h2>
          <p className="section-desc">
            告别死板的重型模板。每个任务共享同一套经过校验的 12 状态生命周期，由三条正交策略轴动态驱动；中途可按一手证据随时升级或降级，不丢上下文、Todo 与断点快照。
          </p>
        </div>

        <div className="sm-panel">
          {/* 12 状态可视化流转带 */}
          <div className="sm-track-wrap">
            <div className="sm-track-label">
              <span>
                当前预览预设：<strong style={{ color: 'var(--accent-strong)' }}>{activePreset.cmd}（{activePreset.title}）</strong>
              </span>
              <span>琥珀高亮 = 典型流转路径 · 青色边框 = 写门禁只读卡点</span>
            </div>

            <div className="sm-nodes-scroll" tabIndex={0} aria-label="任务主干状态流转图">
              <div className="sm-nodes">
                {TASK_STATE_MAIN.map((node, idx) => {
                  const isGated = activePreset.gatedStates?.includes(node.id) ?? false;
                  const isActive = activePreset.activeStates.includes(node.id);
                  const cls = isGated
                    ? 'sm-node is-gated'
                    : isActive
                      ? 'sm-node is-active'
                      : 'sm-node';
                  return (
                    <div key={node.id} style={{ display: 'contents' }}>
                      <div className={cls}>
                        <span className="sm-node-en">{node.label}</span>
                        <span className="sm-node-zh">{node.zh}</span>
                      </div>
                      {idx < TASK_STATE_MAIN.length - 1 && (
                        <span className="sm-arrow" aria-hidden="true">
                          →
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="sm-side-row">
              <span className="sm-side-caption">旁路控制态：</span>
              {TASK_STATE_SIDE.map((node) => (
                <span key={node.id} className="sm-side-chip">
                  {node.label} · {node.zh}
                </span>
              ))}
            </div>
          </div>

          {/* 5 大启动预设交互选择器 */}
          <div className="preset-layout">
            <div className="preset-tabs" role="tablist" aria-label="五大任务启动预设">
              {TASK_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  role="tab"
                  aria-selected={preset.id === activePreset.id}
                  className={preset.id === activePreset.id ? 'preset-tab is-active' : 'preset-tab'}
                  onClick={() => setActiveId(preset.id)}
                >
                  <span className="preset-tab-left">
                    <span className="preset-cmd">{preset.cmd}</span>
                    <span className="preset-title">{preset.title}</span>
                  </span>
                  <span className="preset-tier">{preset.tier}</span>
                </button>
              ))}
            </div>

            <div className="preset-detail-card" role="tabpanel" aria-label={`${activePreset.cmd} 预设详情`}>
              <div className="preset-detail-top">
                <h3 className="preset-detail-heading">
                  <span className="preset-cmd">{activePreset.cmd}</span>
                  <span>{activePreset.title}</span>
                </h3>
                <span
                  className={
                    activePreset.phaseGate === 'none'
                      ? 'deck-pill pill-ok'
                      : 'deck-pill pill-info'
                  }
                >
                  {activePreset.phaseGateZh}
                </span>
              </div>

              <p className="preset-detail-summary">{activePreset.summary}</p>

              <div className="preset-axes-grid">
                <div className="preset-axis-box">
                  <div className="preset-axis-k">planMode · 规划</div>
                  <div className="preset-axis-v">{activePreset.planMode}</div>
                </div>
                <div className="preset-axis-box">
                  <div className="preset-axis-k">executionMode · 拓扑</div>
                  <div className="preset-axis-v">{activePreset.executionMode}</div>
                </div>
                <div className="preset-axis-box">
                  <div className="preset-axis-k">verificationMode · 验收</div>
                  <div className="preset-axis-v">{activePreset.verificationMode}</div>
                </div>
              </div>

              <div className="preset-example" aria-label="示例命令">
                <span style={{ color: 'var(--accent)', marginRight: 8 }}>❯</span>
                <code>{activePreset.example}</code>
              </div>
            </div>
          </div>

          {/* 三正交策略轴总览 */}
          <div className="axes-summary-grid">
            {POLICY_AXES.map((axis) => (
              <div key={axis.name} className="axis-summary-item">
                <div className="axis-summary-head">
                  <span className="axis-summary-name">{axis.name}</span>
                  <span className="axis-summary-zh">{axis.zh}</span>
                </div>
                <div className="axis-summary-vals">
                  {axis.values.map((val) => (
                    <span key={val} className="axis-val-chip">
                      {val}
                    </span>
                  ))}
                </div>
                <p className="axis-summary-desc">{axis.desc}</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
