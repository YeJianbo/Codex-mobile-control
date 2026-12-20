// 本地工作流运行 → ZCode 因果图 + 运行态的最小适配（纯 JS，无 vendor 导入，可单测）。
// 阶段 = 执行波次（相邻同 parallelGroup 为一批），每批一站，站内每步一枚药丸。
// 并行连线来自后端 dependencies（上一波全部 → 下一波全部），消息来自 handoffs。

function visibleNodes(nodes) {
  // 隐藏节点保留：hidden 或 visible=false 的不进图、不进阶段。
  return (nodes || []).filter((n) => n && n.nodeId && n.hidden !== true && n.visible !== false);
}

function waves(nodes) {
  const out = [];
  for (const node of nodes) {
    const group = node.parallelGroup || '';
    const prev = out[out.length - 1];
    const prevGroup = prev ? prev[0].parallelGroup || '' : '';
    if (group && prev && prevGroup === group) prev.push(node);
    else out.push([node]);
  }
  return out;
}

function stepStatus(status) {
  switch (status) {
    case 'running':
    case 'waiting_approval':
    case 'starting':
      return 'running';
    case 'completed':
    case 'done':
    case 'settled':
      return 'done';
    case 'failed':
    case 'errored':
    case 'error':
    case 'interrupted':
      return 'failed';
    default:
      return 'pending';
  }
}

function nodePhase(status) {
  const s = stepStatus(status);
  if (s === 'running') return {phase: status === 'waiting_approval' ? 'waiting' : 'executing'};
  if (s === 'done') return {phase: 'settled', outcome: 'ok'};
  if (s === 'failed') return {phase: 'settled', outcome: 'failed'};
  if (status === 'stopped' || status === 'skipped' || status === 'cancelled') {
    return {phase: 'settled', outcome: 'cancelled'};
  }
  return {phase: 'queued'};
}

function runStatus(status) {
  if (status === 'running' || status === 'waiting_approval') return 'running';
  if (status === 'completed' || status === 'done' || status === 'settled') return 'completed';
  if (status === 'failed' || status === 'errored' || status === 'error') return 'errored';
  if (status === 'stopped' || status === 'cancelled') return 'stopped';
  return 'pending';
}

function actorStatus(status) {
  const s = stepStatus(status);
  if (s === 'running') return 'running';
  if (s === 'pending') return 'waiting';
  return 'completed';
}

function phaseNameOf(wave, index) {
  if (wave.length === 1) return wave[0].title || `阶段 ${index + 1}`;
  const titles = wave.map((n) => n.title || n.nodeId).join('、');
  return titles.length > 24 ? titles.slice(0, 23) + '…' : titles;
}

export function buildLocalGraph(view) {
  const nodes = visibleNodes(view.nodes || []);
  const batches = waves(nodes);
  const phases = batches.map((wave, i) => ({id: `wave-${i + 1}`, name: phaseNameOf(wave, i)}));
  const phaseOf = new Map();
  batches.forEach((wave, i) => wave.forEach((n) => phaseOf.set(n.nodeId, phases[i].id)));
  const lanes = nodes.map((n) => ({id: n.nodeId, ...(n.title ? {name: n.title} : {})}));
  const steps = nodes.map((n) => ({
    id: n.nodeId, kind: 'ask', label: n.title || n.nodeId,
    lane: n.nodeId, phase: phaseOf.get(n.nodeId),
  }));
  const participants = nodes.map((n) => ({
    id: `p-${n.nodeId}`, phase: phaseOf.get(n.nodeId), lane: n.nodeId, steps: [n.nodeId],
  }));
  const partOf = new Map(nodes.map((n) => [n.nodeId, `p-${n.nodeId}`]));
  const handoffs = (view.messages || [])
    .filter((m) => m && partOf.has(m.from) && partOf.has(m.to))
    .map((m) => ({from: partOf.get(m.from), to: partOf.get(m.to)}));
  const phaseEdges = phases.slice(1).map((p, i) => ({from: phases[i].id, to: p.id}));
  return {steps, lanes, participants, handoffs, phases, phaseEdges};
}

export function buildLocalRun(view) {
  const nodes = visibleNodes(view.nodes || []);
  const batches = waves(nodes);
  const phaseNames = batches.map((wave, i) => phaseNameOf(wave, i));
  const phaseNameOfNode = new Map();
  batches.forEach((wave, i) => wave.forEach((n) => phaseNameOfNode.set(n.nodeId, phaseNames[i])));
  const actors = nodes.map((n) => ({
    siteId: n.nodeId, ordinal: 1,
    ...(n.title ? {name: n.title} : {}),
    ...(n.threadId ? {sessionId: n.threadId} : {}),
    status: actorStatus(n.status),
    ...(phaseNameOfNode.get(n.nodeId) ? {phaseName: phaseNameOfNode.get(n.nodeId)} : {}),
    ...(n.model ? {model: n.model} : {}),
  }));
  const runNodes = nodes.map((n) => {
    const {phase, outcome} = nodePhase(n.status);
    return {
      siteId: n.nodeId, ordinal: 1, kind: 'ask', phase,
      ...(outcome ? {outcome} : {}),
      actorSiteId: n.nodeId, actorOrdinal: 1,
      ...(phaseNameOfNode.get(n.nodeId) ? {phaseName: phaseNameOfNode.get(n.nodeId)} : {}),
      ...(n.instruction ? {instructionsHead: String(n.instruction).slice(0, 240)} : {}),
    };
  });
  return {
    runId: view.id || 'run',
    status: runStatus(view.status),
    usage: {spentTokens: 0, nodesUsed: nodes.length},
    actors, nodes: runNodes,
    ...(phaseNames.length ? {phaseNames} : {}),
  };
}
