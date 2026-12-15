import { useMemo } from 'react';
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { LabBranch, LabProject, LabRun } from '@cbct/shared';
import { formatBranchStatus } from './types';

interface HypothesisCanvasViewProps {
  project: LabProject;
  branches: LabBranch[];
  runs: LabRun[];
  selectedBranchId: string | null;
  onSelectBranch: (branchId: string) => void;
  onOpenIdeaCanvas?: (boardId?: string) => void;
}

interface BranchNodeData extends Record<string, unknown> {
  label: string;
  subtitle: string;
  statusLabel: string;
  tone: 'good' | 'warn' | 'bad' | 'info' | 'neutral';
  meta: string;
  metricBadge?: string;
  selected?: boolean;
  isRoot?: boolean;
}

function LabBranchNode({ data }: NodeProps<Node<BranchNodeData>>) {
  return (
    <div
      className={`ar-flow-node tone-${data.tone} ${data.selected ? 'is-selected' : ''} ${data.isRoot ? 'is-root' : ''}`}
    >
      {!data.isRoot && <Handle type="target" position={Position.Left} className="ar-flow-handle" />}
      <div className="ar-flow-node-top">
        <span className="ar-flow-node-name">{data.label}</span>
        <span className={`ar-pill is-${data.tone}`}>{data.statusLabel}</span>
      </div>
      <div className="ar-flow-node-title">{data.subtitle}</div>
      <div className="ar-flow-node-foot">
        <span>{data.meta}</span>
        {data.metricBadge && <strong className="ar-flow-metric">{data.metricBadge}</strong>}
      </div>
      <Handle type="source" position={Position.Right} className="ar-flow-handle" />
    </div>
  );
}

const nodeTypes = { labBranch: LabBranchNode };

export function HypothesisCanvasView({
  project,
  branches,
  runs,
  selectedBranchId,
  onSelectBranch,
  onOpenIdeaCanvas,
}: HypothesisCanvasViewProps) {
  const { nodes, edges } = useMemo(() => {
    const outNodes: Node<BranchNodeData>[] = [
      {
        id: 'main',
        type: 'labBranch',
        position: { x: 24, y: Math.max(40, (branches.length * 130) / 2 - 48) },
        data: {
          label: 'main · 基线锚点',
          subtitle: project.title,
          statusLabel: '冻结区锁定',
          tone: 'info',
          meta: `${project.frozenPaths?.length ?? 0} 个冻结路径`,
          isRoot: true,
        },
      },
    ];

    const outEdges: Edge[] = [];
    branches.forEach((branch, index) => {
      const st = formatBranchStatus(branch.status);
      const branchRuns = runs.filter((r) => r.branchId === branch.id);
      const latestRun = branchRuns[branchRuns.length - 1];
      const higherIsBetter = latestRun?.higherIsBetter !== false;
      const gain = latestRun ? (higherIsBetter ? latestRun.delta : -latestRun.delta) : 0;
      const metricBadge = latestRun
        ? `${latestRun.primaryMetricName} ${latestRun.primaryMetricVal.toFixed(3)} (${higherIsBetter ? '↑' : '↓'} 增益 ${gain >= 0 ? '+' : ''}${gain.toFixed(3)})`
        : undefined;

      outNodes.push({
        id: branch.id,
        type: 'labBranch',
        position: { x: 340, y: 24 + index * 144 },
        data: {
          label: branch.name,
          subtitle: branch.title || branch.proposal?.title || branch.name,
          statusLabel: st.label,
          tone: st.tone,
          meta: `对抗 ${branch.debateRounds} 轮 · 自愈 ${branch.healRounds} 次`,
          metricBadge,
          selected: branch.id === selectedBranchId,
        },
      });

      const sourceId = branch.parentBranchId && branches.some((b) => b.id === branch.parentBranchId)
        ? branch.parentBranchId
        : 'main';

      outEdges.push({
        id: `e-${sourceId}-${branch.id}`,
        source: sourceId,
        target: branch.id,
        animated: branch.status === 'proxy_run' || branch.status === 'full_run' || branch.status === 'debating',
        style: {
          stroke: branch.status === 'winner'
            ? 'var(--color-good)'
            : branch.status === 'vetoed'
              ? 'var(--color-bad)'
              : 'var(--color-line-strong)',
          strokeWidth: branch.status === 'winner' ? 2.2 : 1.5,
        },
      });
    });

    return { nodes: outNodes, edges: outEdges };
  }, [branches, project.frozenPaths, project.title, runs, selectedBranchId]);

  return (
    <div className="ar-drawer-panel ar-canvas-panel">
      <div className="ar-panel-toolbar">
        <div className="ar-panel-toolbar-left">
          <strong>实验分支演进树</strong>
          <span className="ar-muted">点击分支节点可切换代码与账本聚焦</span>
        </div>
        {onOpenIdeaCanvas && project.canvasBoardId && (
          <button
            type="button"
            className="ar-btn ar-btn-ghost ar-btn-sm"
            onClick={() => onOpenIdeaCanvas(project.canvasBoardId)}
          >
            在想法画布中打开
          </button>
        )}
      </div>

      {branches.length === 0 ? (
        <div className="ar-empty-box">
          方案架构（Architect）尚未提交分支提案，立项与文献侦察完成后将自动展开分支树。
        </div>
      ) : (
        <div className="ar-flow-container">
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            fitView
            fitViewOptions={{ padding: 0.2 }}
            onNodeClick={(_evt, node) => {
              if (node.id !== 'main') onSelectBranch(node.id);
            }}
            nodesDraggable={false}
            nodesConnectable={false}
            proOptions={{ hideAttribution: true }}
          >
            <Background gap={18} size={1} color="var(--color-line)" />
            <Controls showInteractive={false} />
          </ReactFlow>
        </div>
      )}
    </div>
  );
}
