const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const storageModule = (() => {
  const filename = path.join(__dirname, '..', 'apps', 'web', 'src', 'lib', 'storage.ts');
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const sandbox = { exports: {} };
  vm.runInNewContext(source, sandbox, { filename });
  return sandbox.exports;
})();

function compileTSX(relative) {
  const filename = path.join(__dirname, '..', relative);
  return ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
}

function mountHook(relative, exported, api, args) {
  let cursor = 0;
  let effects = [];
  const slots = [];
  const react = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useRef(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
    useCallback(fn, deps) {
      const i = cursor++;
      const prev = slots[i];
      if (prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, n) => Object.is(d, prev.deps[n]))) return prev.fn;
      slots[i] = { fn, deps };
      return fn;
    },
    useMemo(fn, deps) {
      const i = cursor++;
      const prev = slots[i];
      if (prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, n) => Object.is(d, prev.deps[n]))) return prev.val;
      const val = fn();
      slots[i] = { val, deps };
      return val;
    },
    useEffect(effect, deps) {
      const i = cursor++;
      const prev = slots[i];
      if (prev && deps && prev.deps && deps.length === prev.deps.length && deps.every((d, n) => Object.is(d, prev.deps[n]))) return;
      effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: effect() }; });
    },
    useId() {
      const i = cursor++;
      if (!(i in slots)) slots[i] = `:r${i}:`;
      return slots[i];
    },
  };
  const filename = path.join(__dirname, '..', relative);
  const sandbox = {
    exports: {},
    window: { setTimeout, clearTimeout, setInterval, clearInterval, addEventListener() {}, removeEventListener() {} },
    document: { documentElement: { dataset: {} } },
    crypto: require('node:crypto'),
    AbortController,
    URLSearchParams,
    localStorage: (() => {
      const m = new Map();
      return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
    })(),
    require(name) {
      if (name === 'react') return react;
      if (name === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: 'fragment' };
      if (name.endsWith('/api/client')) return { api };
      if (name.endsWith('/lib/storage')) return storageModule;
      if (name === './WorkspaceIcon') return { WorkspaceIcon: ({ name: iconName }) => ({ type: 'icon', props: { name: iconName } }) };
      throw new Error(`Unexpected dependency: ${name}`);
    },
  };
  vm.runInNewContext(compileTSX(relative), sandbox, { filename });
  const render = () => {
    cursor = 0;
    effects = [];
    const cur = sandbox.exports[exported](...args);
    for (const eff of effects) eff();
    return cur;
  };
  return {
    render,
    async settle() {
      for (let i = 0; i < 4; i++) {
        await new Promise(setImmediate);
        render();
      }
      return render();
    },
    unmount() {
      for (const s of slots) s?.cleanup?.();
    },
  };
}

function loadComponent(relative) {
  const filename = path.join(__dirname, '..', relative);
  const sandbox = {
    exports: {},
    require(name) {
      if (name === 'react/jsx-runtime') {
        return {
          jsx: (type, props) => ({ type, props }),
          jsxs: (type, props) => ({ type, props }),
          Fragment: 'fragment',
        };
      }
      if (name === './WorkspaceIcon') {
        return { WorkspaceIcon: ({ name: iconName }) => ({ type: 'icon', props: { name: iconName } }) };
      }
      throw new Error(`Unexpected dependency: ${name}`);
    },
  };
  vm.runInNewContext(compileTSX(relative), sandbox, { filename });
  return sandbox.exports;
}

function collectNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, out);
    return out;
  }
  out.push(node);
  if (node.props && node.props.children !== undefined) {
    collectNodes(node.props.children, out);
  }
  return out;
}

function collectText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join('');
  if (typeof node === 'object' && node.props) return collectText(node.props.children);
  return '';
}

test('useChat streams live tool_output, applies session Always Allow scope, passes regenerate, and cleans up evicted deleted sessions', async () => {
  const approveCalls = [];
  const deletedSessions = [];
  const seenRequests = [];
  const api = {
    setStatus: async () => {},
    harnessApprove: async (body) => {
      approveCalls.push(body);
      return { ok: true, approvalId: body.approvalId, approved: body.approved, scope: body.scope, alwaysAllow: { file_write: true } };
    },
    harnessUndo: async () => ({ undone: true, path: 'main.tex', summary: 'undo', remaining: 0 }),
    deleteHarnessSession: async (sessionId) => {
      deletedSessions.push(sessionId);
      return { deleted: true, sessionId };
    },
  };

  let pendingApproveGate = null;
  const transport = async (req, emit) => {
    seenRequests.push(req);
    if (req.regenerate) {
      emit({ meta: { sessionId: req.sessionId, provider: 'openai', model: 'gpt-5', included: 0, total: 0, scope: 'workspace' } });
      emit({ done: true, text: 'regenerated cleanly', sessionId: req.sessionId });
      return;
    }
    emit({ meta: { sessionId: req.sessionId, provider: 'openai', model: 'gpt-5', included: 0, total: 0, scope: 'workspace' } });
    emit({ tool_call: { id: 'tc-cmd', step: 1, toolName: 'run_command', inputPreview: 'npm test' } });
    emit({ tool_output: { id: 'tc-cmd', toolName: 'run_command', output: 'PASS suite 1\n' } });
    emit({
      approval_request: {
        id: 'apr-1',
        toolCallId: 'tc-edit',
        toolName: 'edit_file',
        category: 'file_write',
        kind: 'edit',
        sessionId: req.sessionId,
        workspaceRoot: '/ws',
        path: 'main.tex',
        summary: 'Update main.tex',
        diff: '- old\n+ new',
      },
    });
    await new Promise((resolve) => { pendingApproveGate = resolve; });
    emit({ tool_result: { id: 'tc-cmd', toolName: 'run_command', status: 'completed', outputPreview: 'PASS suite 1\nexit 0' } });
    emit({ done: true, text: 'all done', sessionId: req.sessionId, alwaysAllow: { file_write: true }, undoAvailable: 1, mutated: true });
  };

  const hook = mountHook('apps/web/src/hooks/useChat.ts', 'useChat', api, ['paper-harness-ui', transport, false]);
  hook.render();
  await hook.settle();

  const initialSessionId = hook.render().activeHarnessSessionId;
  assert.match(initialSessionId, /^hs-/);

  const sendPromise = hook.render().send('run checks and edit', '', false, [], 'ask');
  await new Promise(setImmediate);
  const mid = hook.render();
  const aiMid = mid.turns.find((t) => t.role === 'ai');
  assert.equal(aiMid.toolCalls.length, 1);
  assert.equal(aiMid.toolCalls[0].inputPreview, 'npm test');
  assert.equal(aiMid.toolCalls[0].outputPreview, 'PASS suite 1\n');
  assert.equal(aiMid.toolCalls[0].status, 'running');
  assert.equal(aiMid.pendingApproval.id, 'apr-1');

  await hook.render().resolveApproval(aiMid.id, true, 'session');
  assert.equal(approveCalls.length, 1);
  assert.equal(approveCalls[0].scope, 'session');
  assert.equal(hook.render().activeAlwaysAllow.file_write, true);
  assert.equal(hook.render().turns.find((t) => t.id === aiMid.id).pendingApproval, null);

  pendingApproveGate();
  await sendPromise;
  await hook.settle();

  // Regenerate forwards regenerate: true while keeping sessionId
  await hook.render().send('run checks and edit', '', true, [], 'ask');
  await hook.settle();
  assert.equal(seenRequests.length, 2);
  assert.equal(seenRequests[1].regenerate, true);
  assert.equal(seenRequests[1].sessionId, initialSessionId);

  // Deleting conversation A then conversation B evicts deleted A's backend session
  const convAId = hook.render().active;
  hook.render().newConversation();
  const convBId = hook.render().active;
  hook.render().deleteConversation(convAId);
  await hook.settle();
  assert.equal(deletedSessions.length, 0);
  hook.render().deleteConversation(convBId);
  await hook.settle();
  assert.deepEqual(deletedSessions, [initialSessionId]);

  hook.unmount();
});

test('HarnessApprovalCard renders Always Allow button and HarnessToolTraceBar renders live logs', () => {
  const { HarnessApprovalCard } = loadComponent('apps/web/src/components/HarnessApprovalCard.tsx');
  const { HarnessToolTraceBar } = loadComponent('apps/web/src/components/HarnessToolTraceBar.tsx');

  const chosenScopes = [];
  const pendingTree = HarnessApprovalCard({
    approval: {
      id: 'apr-2',
      toolCallId: 'tc-2',
      toolName: 'edit_file',
      kind: 'edit',
      workspaceRoot: '/ws',
      path: 'main.tex',
      diff: '- a\n+ b',
      status: 'pending',
    },
    onApprove: (scope) => chosenScopes.push(scope),
    onReject: () => {},
  });
  const buttons = collectNodes(pendingTree).filter((n) => n.type === 'button');
  const sessionBtn = buttons.find((b) => collectText(b).includes('本会话免确认'));
  assert.ok(sessionBtn, 'expected Always Allow button');
  sessionBtn.props.onClick();
  assert.deepEqual(chosenScopes, ['session']);

  const grantedTree = HarnessApprovalCard({
    approval: {
      id: 'apr-2',
      toolCallId: 'tc-2',
      toolName: 'edit_file',
      kind: 'edit',
      workspaceRoot: '/ws',
      path: 'main.tex',
      status: 'approved',
      grantedScope: 'session',
    },
    onApprove: () => {},
    onReject: () => {},
  });
  assert.match(collectText(grantedTree), /已授权本会话写入/);

  const traceTree = HarnessToolTraceBar({
    toolCalls: [
      { id: 't1', toolName: 'run_command', label: '执行命令…', status: 'running', inputPreview: 'npm test', outputPreview: 'running chunk' },
      { id: 't2', toolName: 'read_file', label: '读取文件完成', status: 'completed', inputPreview: 'main.tex', outputPreview: 'done text' },
    ],
  });
  const text = collectText(traceTree);
  assert.match(text, /实时日志：/);
  assert.match(text, /输出：/);
  const pres = collectNodes(traceTree).filter((n) => n.type === 'pre');
  assert.ok(pres.some((p) => p.props.className === 'harness-live-log'));
});

test('AIModelControls shows interactive reasoning effort slider for non-Codex HTTP models', async () => {
  const selects = [];
  const preferences = {
    settings: {
      provider: 'openai',
      baseURL: 'https://api.example.com/v1',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'high',
      codexFastMode: false,
      apiKeySet: true,
      translationPreparation: 'off',
      status: { configured: true, provider: 'openai', model: 'deepseek-v4.1-flash', detail: 'ok' },
    },
    catalog: [],
    model: undefined,
    loading: false,
    saving: false,
    error: '',
    reload: async () => {},
    select: async (model, effort) => {
      selects.push({ model, effort });
      return true;
    },
  };
  const renderer = mountHook('apps/web/src/components/AIModelControls.tsx', 'AIModelControls', {}, [{ preferences, variant: 'composer' }]);
  const renderPicker = () => {
    const outer = renderer.render();
    return typeof outer.type === 'function' ? outer.type(outer.props) : outer;
  };
  // Note: outer mounts AIModelControls first; render ComposerModelPicker directly via trigger
  let tree = renderPicker();
  const triggerBtn = collectNodes(tree).find((n) => n.type === 'button' && n.props.className === 'composer-model-trigger');
  assert.ok(triggerBtn);
  triggerBtn.props.onClick();
  tree = renderPicker();
  const slider = collectNodes(tree).find((n) => n.type === 'input' && n.props.type === 'range');
  assert.ok(slider, 'expected range slider for non-Codex HTTP model');
  assert.equal(slider.props.max, 3); // low, medium, high, xhigh
  assert.equal(slider.props.value, 2); // high
  slider.props.onChange({ target: { value: '3' } });
  slider.props.onPointerUp();
  await new Promise(setImmediate);
  assert.deepEqual(selects, [{ model: 'deepseek-v4.1-flash', effort: 'xhigh' }]);
});
