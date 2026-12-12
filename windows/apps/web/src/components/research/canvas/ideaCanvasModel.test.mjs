import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CARD_HEIGHT,
  CARD_WIDTH,
  applyBoardDrop,
  computeAlignment,
  computeDropHint,
  deriveIdeaFlowGraph,
  layoutRegionGrid,
  memberNodeId,
  packLayout,
  parseMemberNodeId,
  regionHeightForRows,
  regionWidthForColumns,
  seedDefaultBoard,
} from './ideaCanvasModel.ts';

const SAMPLE_IDEAS = [
  {
    id: 'idea-1',
    question: 'Q1: Sparse-view CBCT artifact suppression',
    observation: 'FDK streaking at 60 views',
    hypothesis: 'Dual-domain consistency reduces domain shift',
    method: 'Geometry-conditioned prior',
    experiment: 'PSNR/SSIM on AAPM',
    status: 'Idea',
    evidence: [],
    createdAt: '2026-12-10T10:00:00Z',
    updatedAt: '2026-12-11T10:00:00Z',
  },
  {
    id: 'idea-2',
    question: 'Q2: Metal artifact robustness',
    observation: 'Metal shadows distort attenuation',
    hypothesis: 'Mask-aware sinogram inpainting',
    method: 'Two-stage UNet',
    experiment: 'Clinic phantom RMSE',
    status: 'Planned',
    evidence: [],
    createdAt: '2026-12-10T09:00:00Z',
    updatedAt: '2026-12-10T09:00:00Z',
  },
];

test('memberNodeId round-trips cleanly without separator collisions', () => {
  const id = memberNodeId('reg-custom-1', 'idea-abc-123');
  assert.deepEqual(parseMemberNodeId(id), {
    regionId: 'reg-custom-1',
    ideaId: 'idea-abc-123',
  });
  assert.equal(parseMemberNodeId('reg-custom-1'), null);
});

test('layoutRegionGrid computes snapped column widths and member positions', () => {
  const w2 = regionWidthForColumns(2);
  const grid = layoutRegionGrid(3, w2, 2);
  assert.equal(grid.columns, 2);
  assert.equal(grid.positions.length, 3);
  assert.ok(grid.positions[1].x > grid.positions[0].x);
  assert.ok(grid.positions[2].y > grid.positions[0].y);
  assert.equal(regionHeightForRows(2) > CARD_HEIGHT * 2, true);
});

test('computeAlignment snaps edges to neighbors and yields guide line spans', () => {
  const result = computeAlignment(
    { x: 103, y: 202, width: CARD_WIDTH, height: CARD_HEIGHT },
    [{ x: 100, y: 40, width: CARD_WIDTH, height: CARD_HEIGHT }],
    8,
    24,
  );
  assert.equal(result.dx, -3);
  assert.equal(result.guides.length, 1);
  assert.equal(result.guides[0].axis, 'x');
  assert.equal(result.guides[0].at, 100);
});

test('computeDropHint distinguishes custom region absorb vs card merge preview', () => {
  const mergeHint = computeDropHint(
    { kind: 'pin', nodeId: 'pin-a', ideaId: 'idea-1' },
    { x: 310, y: 210 },
    [],
    [{ nodeId: 'pin-b', ideaId: 'idea-2', x: 300, y: 200, width: CARD_WIDTH, height: CARD_HEIGHT }],
  );
  assert.equal(mergeHint.type, 'merge');

  const regionHint = computeDropHint(
    { kind: 'pin', nodeId: 'pin-a', ideaId: 'idea-1' },
    { x: 120, y: 120 },
    [{ nodeId: 'reg-c', kind: 'custom_region', x: 0, y: 0, width: 600, height: 400 }],
    [],
  );
  assert.equal(regionHint.type, 'region');
});

test('deriveIdeaFlowGraph builds status region members, unpinned list, and packLayout moves overlaps', () => {
  const board = seedDefaultBoard(SAMPLE_IDEAS);
  const looseNote = {
    id: 'note-overlap',
    kind: 'note',
    x: 48,
    y: 48,
    width: 220,
    height: 140,
    content: 'Check ablations',
  };
  const graph = deriveIdeaFlowGraph({
    boardNodes: [...board.nodes, looseNote],
    boardEdges: [],
    ideas: SAMPLE_IDEAS,
    documents: [],
    expandedRegions: new Set(),
    detailCards: new Set(),
    selectedIds: new Set(),
    overlay: new Map(),
    sizeOverlay: new Map(),
    frozenMembers: null,
  });

  // Two status regions + 2 member cards + 1 note = 5 ReactFlow nodes
  assert.equal(graph.nodes.length, 5);
  assert.equal(graph.unpinnedIdeas.length, 0);

  const moves = packLayout([...board.nodes, looseNote], graph.renderedSizes);
  assert.ok(moves.some((m) => m.id === 'note-overlap'));
});

test('deriveIdeaFlowGraph respects sizeOverlay on fixed-column regions and deduplicates custom_region members', () => {
  const w3 = regionWidthForColumns(3);
  const graph = deriveIdeaFlowGraph({
    boardNodes: [
      {
        id: 'reg-status-idea',
        kind: 'status_region',
        status: 'Idea',
        gridColumns: 2,
        x: 40,
        y: 40,
        width: regionWidthForColumns(2),
        height: regionHeightForRows(2),
      },
      {
        id: 'reg-custom-dup',
        kind: 'custom_region',
        memberIds: ['idea-1', 'idea-1', 'idea-2'],
        gridColumns: 2,
        x: 600,
        y: 40,
        width: regionWidthForColumns(2),
        height: regionHeightForRows(2),
      },
    ],
    boardEdges: [],
    ideas: SAMPLE_IDEAS,
    documents: [],
    expandedRegions: new Set(),
    detailCards: new Set(),
    selectedIds: new Set(),
    overlay: new Map(),
    sizeOverlay: new Map([['reg-status-idea', { width: w3, height: 320 }]]),
    frozenMembers: null,
  });

  const statusReg = graph.nodes.find((n) => n.id === 'reg-status-idea');
  assert.equal(statusReg?.width, w3);

  const customMembers = graph.nodes.filter((n) => n.parentId === 'reg-custom-dup');
  assert.equal(customMembers.length, 2);
});

test('computeDropHint lets loose pins merge above status_region and returns status hint on status_region drop', () => {
  const statusRegion = {
    nodeId: 'reg-status-planned',
    kind: 'status_region',
    status: 'Planned',
    x: 0,
    y: 0,
    width: 600,
    height: 400,
  };
  const pinAbove = {
    nodeId: 'pin-b',
    ideaId: 'idea-2',
    x: 100,
    y: 100,
    width: CARD_WIDTH,
    height: CARD_HEIGHT,
  };

  const mergeHint = computeDropHint(
    { kind: 'pin', nodeId: 'pin-a', ideaId: 'idea-1' },
    { x: 110, y: 110 },
    [statusRegion],
    [pinAbove],
  );
  assert.equal(mergeHint.type, 'merge');

  const statusHint = computeDropHint(
    { kind: 'pin', nodeId: 'pin-a', ideaId: 'idea-1' },
    { x: 350, y: 200 },
    [statusRegion],
    [pinAbove],
  );
  assert.deepEqual(statusHint, {
    type: 'status',
    regionId: 'reg-status-planned',
    status: 'Planned',
  });
});

test('applyBoardDrop removes member from source custom_region when moving to another region or merging', () => {
  const initialNodes = [
    {
      id: 'reg-a',
      kind: 'custom_region',
      memberIds: ['idea-1'],
      x: 0,
      y: 0,
      width: 400,
      height: 300,
    },
    {
      id: 'reg-b',
      kind: 'custom_region',
      memberIds: [],
      x: 500,
      y: 0,
      width: 400,
      height: 300,
    },
    {
      id: 'pin-2',
      kind: 'idea',
      ideaId: 'idea-2',
      x: 200,
      y: 400,
      width: CARD_WIDTH,
      height: CARD_HEIGHT,
    },
  ];
  const initialEdges = [{ id: 'e-1', source: 'pin-2', target: 'reg-a' }];

  const movedRegion = applyBoardDrop(initialNodes, initialEdges, new Map(), {
    source: { kind: 'member', regionId: 'reg-a', ideaId: 'idea-1' },
    hint: { type: 'region', regionId: 'reg-b' },
  });
  assert.deepEqual(movedRegion.nodes.find((n) => n.id === 'reg-a')?.memberIds, []);
  assert.deepEqual(movedRegion.nodes.find((n) => n.id === 'reg-b')?.memberIds, ['idea-1']);

  const merged = applyBoardDrop(initialNodes, initialEdges, new Map(), {
    source: { kind: 'member', regionId: 'reg-a', ideaId: 'idea-1' },
    hint: {
      type: 'merge',
      targetNodeId: 'pin-2',
      targetIdeaId: 'idea-2',
      rect: { x: 180, y: 360, width: 500, height: 200 },
    },
  });
  assert.deepEqual(merged.nodes.find((n) => n.id === 'reg-a')?.memberIds, []);
  assert.equal(merged.nodes.some((n) => n.id === 'pin-2'), false);
  assert.equal(merged.edges.length, 0);
  const newRegion = merged.nodes.find((n) => n.id !== 'reg-a' && n.id !== 'reg-b');
  assert.deepEqual(newRegion?.memberIds, ['idea-2', 'idea-1']);
});
