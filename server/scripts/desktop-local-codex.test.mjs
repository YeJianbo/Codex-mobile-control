import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Local Codex sidecar (desktopLocalTransport) attachment handling: a fake
// CodexClientPort records the app-server RPC surface; uploads live in a
// temp CODEX_MOBILE_CONTROL_HOME using the gateway's own layout
// (uploads/<uuid>.png, uploads/files/<uuid>/{content,meta.json}). No model
// traffic. Run after `npm run build` (dist), or under tsx against src.

const mod = await import('../dist/codex/desktopLocalTransport.js')
  .catch(() => import('../src/codex/desktopLocalTransport.ts'));
const { DesktopLocalCodexTransport } = mod;

const IMAGE_ID = '11111111-2222-4333-8444-555555555555.png';
const FILE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const THREAD_ID = 'codex-thread-1';

function fakeClient() {
  const requests = [];
  const listeners = new Map();
  let turnSeq = 0;
  const client = {
    requests,
    async start() {},
    async startFromUser() {},
    async restart() {},
    async stop() {},
    notify() {},
    async respond() {},
    async respondError() {},
    status() { return {}; },
    connectionState() { return { initialized: true }; },
    compatibilityStats() { return {}; },
    desktopApprovalStatus() { return {}; },
    on(event, cb) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(cb);
      return client;
    },
    emit(event, ...args) {
      for (const cb of listeners.get(event) ?? []) cb(...args);
    },
    async request(method, params) {
      requests.push({ method, params });
      if (method === 'thread/start') return { thread: { id: THREAD_ID, cwd: params.cwd, status: 'idle' } };
      if (method === 'thread/resume' || method === 'thread/read') {
        return { thread: { id: params.threadId, cwd: 'F:\\work', status: 'idle' }, initialTurnsPage: { data: [] } };
      }
      if (method === 'turn/start') return { turn: { id: `turn-${++turnSeq}`, status: 'inProgress' } };
      if (method === 'turn/steer') return {};
      return {};
    },
  };
  return client;
}

async function makeFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cmc-codex-local-att-'));
  const savedHome = process.env.CODEX_MOBILE_CONTROL_HOME;
  process.env.CODEX_MOBILE_CONTROL_HOME = home;
  // Gateway upload layout: image file + file lease (meta.json authoritative).
  fs.mkdirSync(path.join(home, 'uploads'), { recursive: true });
  fs.writeFileSync(path.join(home, 'uploads', IMAGE_ID), Buffer.from([137, 80, 78, 71]));
  fs.mkdirSync(path.join(home, 'uploads', 'files', FILE_ID), { recursive: true });
  fs.writeFileSync(path.join(home, 'uploads', 'files', FILE_ID, 'content'), 'hello file');
  fs.writeFileSync(
    path.join(home, 'uploads', 'files', FILE_ID, 'meta.json'),
    JSON.stringify({ id: FILE_ID, name: 'doc.pdf', mime: 'application/pdf', size: 10 }),
  );
  const client = fakeClient();
  const events = [];
  const transport = new DesktopLocalCodexTransport({
    client,
    allowWrites: true,
    onEvent: event => events.push(event),
  });
  return {
    home, client, transport, events,
    cleanup() {
      transport.dispose();
      if (savedHome === undefined) delete process.env.CODEX_MOBILE_CONTROL_HOME;
      else process.env.CODEX_MOBILE_CONTROL_HOME = savedHome;
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

const turnStarts = client => client.requests.filter(r => r.method === 'turn/start');

test('plain text send keeps the previous turn/start input shape', async () => {
  const fx = await makeFixture();
  try {
    const sent = await fx.transport.call('send', { threadId: THREAD_ID, text: '你好', requestId: 'plain-1' });
    assert.equal(sent.delivery, 'start');
    assert.deepEqual(turnStarts(fx.client)[0].params.input, [{ type: 'text', text: '你好', text_elements: [] }]);
    const echo = fx.events.find(e => e.type === 'user.message');
    assert.equal(echo.text, '你好');
    assert.equal(echo.requestId, 'plain-1');
    assert.equal(echo.images, undefined);
    assert.equal(echo.files, undefined);
  } finally { fx.cleanup(); }
});

test('send resolves image/file ids into localImage + file envelope and echoes refs by requestId', async () => {
  const fx = await makeFixture();
  try {
    const sent = await fx.transport.call('send', {
      threadId: THREAD_ID, text: '看附件', requestId: 'att-1',
      images: [{ id: IMAGE_ID, name: 'shot.png', path: 'C:\\evil\\x.png' }],
      files: [{ id: FILE_ID, name: 'doc.pdf', mime: 'application/pdf', size: 10 }],
    });
    assert.equal(sent.delivery, 'start');
    const input = turnStarts(fx.client)[0].params.input;
    assert.equal(input.length, 2);
    assert.match(input[0].text, /^# Files mentioned by the user:/);
    assert.match(input[0].text, /## doc\.pdf: .*uploads[/\\]files[/\\]aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee[/\\]content/);
    assert.match(input[0].text, /## My request:\n看附件$/);
    assert.deepEqual(input[1], { type: 'localImage', path: path.join(fx.home, 'uploads', IMAGE_ID) });
    const echo = fx.events.find(e => e.type === 'user.message');
    assert.equal(echo.requestId, 'att-1');
    assert.deepEqual(echo.images, [{ id: IMAGE_ID, name: 'shot.png' }], 'echo carries refs only, no client paths');
    assert.deepEqual(echo.files, [{ id: FILE_ID, name: 'doc.pdf', mime: 'application/pdf', size: 10 }]);
  } finally { fx.cleanup(); }
});

test('attachments-only send produces image-only input without a text element', async () => {
  const fx = await makeFixture();
  try {
    const sent = await fx.transport.call('send', {
      threadId: THREAD_ID, text: '', requestId: 'att-only-1',
      images: [{ id: IMAGE_ID, name: 'shot.png' }],
    });
    assert.equal(sent.delivery, 'start');
    assert.deepEqual(turnStarts(fx.client)[0].params.input, [{ type: 'localImage', path: path.join(fx.home, 'uploads', IMAGE_ID) }]);
  } finally { fx.cleanup(); }
});

test('invalid or missing attachment ids fail before any turn/start or thread/start', async () => {
  const fx = await makeFixture();
  try {
    await assert.rejects(
      fx.transport.call('send', { threadId: THREAD_ID, text: 'x', images: [{ id: '..\\..\\secret.png', name: 'x' }] }),
      error => error.code === 'codex-local/invalid-argument',
    );
    await assert.rejects(
      fx.transport.call('send', { threadId: THREAD_ID, text: 'x', images: [{ id: '99999999-8888-4777-8666-555555555555.png', name: 'gone.png' }] }),
      /ENOENT|没有|不存在|no such/i,
    );
    await assert.rejects(
      fx.transport.call('create', { cwd: fx.home, files: [{ id: 'not-a-file-id', name: 'x' }], requestId: 'bad-create' }),
      error => error.code === 'codex-local/invalid-argument',
    );
    // Valid-format but absent file lease also fails before thread/start.
    await assert.rejects(
      fx.transport.call('create', { cwd: fx.home, files: [{ id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', name: 'gone.pdf', mime: 'application/pdf', size: 1 }], requestId: 'gone-create' }),
      /ENOENT|没有|不存在|no such/i,
    );
    assert.equal(turnStarts(fx.client).length, 0, 'no turn submitted');
    assert.equal(fx.client.requests.some(r => r.method === 'thread/start'), false, 'no empty session created');
  } finally { fx.cleanup(); }
});

test('steer carries attachments into turn/steer and echoes them as a steer bubble', async () => {
  const fx = await makeFixture();
  try {
    await fx.transport.call('send', { threadId: THREAD_ID, text: '第一轮', requestId: 'steer-base' });
    // App-server reports the turn in progress (handleNotification tracks it).
    fx.client.emit('notification', { method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: 'turn-1', status: 'inProgress' } } });
    const guided = await fx.transport.call('send', {
      threadId: THREAD_ID, text: '补充', requestId: 'steer-att-1',
      images: [{ id: IMAGE_ID, name: 'shot.png' }],
      files: [{ id: FILE_ID, name: 'doc.pdf', mime: 'application/pdf', size: 10 }],
    });
    assert.equal(guided.delivery, 'guide');
    const steer = fx.client.requests.find(r => r.method === 'turn/steer');
    assert.ok(steer, 'turn/steer submitted');
    assert.equal(steer.params.input[0].type, 'text');
    assert.match(steer.params.input[0].text, /# Files mentioned by the user:/);
    assert.deepEqual(steer.params.input[1], { type: 'localImage', path: path.join(fx.home, 'uploads', IMAGE_ID) });
    const echo = fx.events.filter(e => e.type === 'user.message').at(-1);
    assert.equal(echo.steer, true);
    assert.equal(echo.requestId, 'steer-att-1');
    assert.deepEqual(echo.images, [{ id: IMAGE_ID, name: 'shot.png' }]);
    assert.deepEqual(echo.files, [{ id: FILE_ID, name: 'doc.pdf', mime: 'application/pdf', size: 10 }]);
    assert.equal(turnStarts(fx.client).length, 1, 'steer did not start a second turn');
  } finally { fx.cleanup(); }
});

test('create with attachments-only initial turn starts thread then turn with localImage', async () => {
  const fx = await makeFixture();
  try {
    const created = await fx.transport.call('create', {
      cwd: fx.home, requestId: 'create-att-1',
      images: [{ id: IMAGE_ID, name: 'shot.png' }],
    });
    assert.equal(created.threadId, THREAD_ID);
    assert.ok(created.turnId, 'initial turn started');
    assert.deepEqual(turnStarts(fx.client)[0].params.input, [{ type: 'localImage', path: path.join(fx.home, 'uploads', IMAGE_ID) }]);
    const echo = fx.events.find(e => e.type === 'user.message');
    assert.equal(echo.requestId, 'create-att-1');
    assert.deepEqual(echo.images, [{ id: IMAGE_ID, name: 'shot.png' }]);
  } finally { fx.cleanup(); }
});

const nativeUserCompleted = (fx, text, turnId = 'turn-native', itemId = 'msg-native-1') => {
  fx.client.emit('notification', {
    method: 'item/completed',
    params: { threadId: THREAD_ID, turnId, item: { id: itemId, type: 'userMessage', content: [{ type: 'text', text }] } },
  });
};

test('native desktop userMessage item publishes a user.message bubble (no requestId)', async () => {
  const fx = await makeFixture();
  try {
    nativeUserCompleted(fx, '报障：时间线重复', 'turn-native-9');
    const bubbles = fx.events.filter(e => e.type === 'user.message');
    assert.equal(bubbles.length, 1, 'native user message is visible live');
    assert.equal(bubbles[0].text, '报障：时间线重复');
    assert.equal(bubbles[0].turnId, 'turn-native-9');
    assert.equal(bubbles[0].requestId, undefined);
  } finally { fx.cleanup(); }
});

test('own transport send suppresses the item-sourced copy (plain and file-envelope text)', async () => {
  const fx = await makeFixture();
  try {
    await fx.transport.call('send', { threadId: THREAD_ID, text: '你好', requestId: 'own-plain-1' });
    nativeUserCompleted(fx, '你好', 'turn-1', 'msg-own-1');
    assert.equal(fx.events.filter(e => e.type === 'user.message').length, 1, 'plain own send not duplicated by its item');

    await fx.transport.call('send', {
      threadId: THREAD_ID, text: '看附件', requestId: 'own-att-1',
      files: [{ id: FILE_ID, name: 'doc.pdf', mime: 'application/pdf', size: 10 }],
    });
    const envelope = '# Files mentioned by the user:\n\n## doc.pdf: x\n\n## My request:\n看附件';
    nativeUserCompleted(fx, envelope, 'turn-2', 'msg-own-2');
    const bubbles = fx.events.filter(e => e.type === 'user.message');
    assert.equal(bubbles.length, 2, 'file-envelope own send not duplicated by its item');
    assert.equal(bubbles.at(-1).text, '看附件');
    assert.equal(bubbles.at(-1).requestId, 'own-att-1', 'surviving copy is the requestId echo');

    // A later genuine native message with different text still publishes.
    nativeUserCompleted(fx, '原生补充', 'turn-3', 'msg-native-2');
    assert.equal(fx.events.filter(e => e.type === 'user.message').length, 3, 'native message after own sends still visible');
  } finally { fx.cleanup(); }
});

test('own image send suppresses its item copy despite the <image> tag block', async () => {
  const fx = await makeFixture();
  try {
    await fx.transport.call('send', { threadId: THREAD_ID, text: '看图', requestId: 'own-img-1', images: [{ id: IMAGE_ID, name: 'shot.png' }] });
    // App-server records the localImage input as a generated <image> text
    // block beside the typed text; the item-sourced copy must still match
    // the own echo text after the tag is stripped.
    fx.client.emit('notification', {
      method: 'item/completed',
      params: { threadId: THREAD_ID, turnId: 'turn-img', item: { id: 'msg-own-img', type: 'userMessage', content: [
        { type: 'text', text: `<image name=[shot.png] path="${path.join(fx.home, 'uploads', IMAGE_ID)}"> ` },
        { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' },
        { type: 'text', text: '看图' },
      ] } },
    });
    const bubbles = fx.events.filter(e => e.type === 'user.message');
    assert.equal(bubbles.length, 1, 'image own send not duplicated by its tagged item copy');
    assert.deepEqual(bubbles[0].images, [{ id: IMAGE_ID, name: 'shot.png' }]);
    assert.equal(bubbles[0].requestId, 'own-img-1');
  } finally { fx.cleanup(); }
});

test('native desktop image message publishes clean text without the generated tag', async () => {
  const fx = await makeFixture();
  try {
    nativeUserCompleted(fx, `<image name=[shot.png] path="${path.join(fx.home, 'uploads', IMAGE_ID)}">\n桌面截图说明`, 'turn-native-img');
    const bubbles = fx.events.filter(e => e.type === 'user.message');
    assert.equal(bubbles.length, 1);
    assert.equal(bubbles[0].text, '桌面截图说明', 'generated <image> tag never surfaces as bubble text');
  } finally { fx.cleanup(); }
});

test('local history recovers gateway upload attachments into image/file refs', async () => {
  const fx = await makeFixture();
  const transport = new DesktopLocalCodexTransport({
    client: fx.client,
    allowWrites: true,
    onEvent: () => {},
    providers: {
      readEventsByCount: async () => [
        { type: 'user.message', threadId: THREAD_ID, text: '看图', eventId: 'history:t:1', createdAt: '2026-01-01T00:00:00.000Z', attachments: [{ name: 'shot.png', path: path.join(fx.home, 'uploads', IMAGE_ID) }] },
        { type: 'user.message', threadId: THREAD_ID, text: '看文件', eventId: 'history:t:2', createdAt: '2026-01-01T00:01:00.000Z', attachments: [{ name: 'doc.pdf', path: path.join(fx.home, 'uploads', 'files', FILE_ID, 'content') }] },
      ],
    },
  });
  try {
    const hist = await transport.call('history', { threadId: THREAD_ID, count: 20 });
    const users = hist.events.filter(e => e.type === 'user.message');
    assert.deepEqual(users[0].images, [{ id: IMAGE_ID, name: 'shot.png' }], 'upload image attachment recovers to an authorized image ref');
    assert.equal(users[0].attachments, undefined);
    assert.deepEqual(users[1].files, [{ id: FILE_ID, name: 'doc.pdf', mime: 'application/pdf', size: 10 }], 'upload file lease recovers to a file ref');
    assert.equal(users[1].attachments, undefined);
  } finally { transport.dispose(); fx.cleanup(); }
});
