import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { apply as hostApply } from '../src/index.js'
import { nativeSessionServices, saveNativeSession } from '../src/session-import.js'

function mockResponse() {
  const res = {
    status: 0,
    headers: {},
    chunks: [],
    once() {},
    off() {},
    setHeader(key, value) { this.headers[key.toLowerCase()] = value },
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers) },
    write(chunk) { this.chunks.push(Buffer.from(chunk)); return true },
    end(chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)); this.ended = true },
    get body() { return Buffer.concat(this.chunks).toString('utf8') },
  }
  return res
}

function loopbackRequest(path = '/agent-bridge/panel', headers = {}) {
  return { method: 'GET', url: path, headers, socket: { remoteAddress: '127.0.0.1' } }
}

test('host routes trust the Peer passed by current WebServer without calling legacy connection.admit', async () => {
  const routes = new Map()
  const cleanups = []
  hostApply({
    effect: (register) => { const dispose = register(); if (typeof dispose === 'function') cleanups.push(dispose) },
    webServer: { register: route => routes.set(route.path, route.handler) },
    connection: {
      admit() { throw new Error('cannot get property "connection.authentication" without inject') },
    },
    get: () => undefined,
  })
  try {
    const handler = routes.get('/agent-bridge/panel')
    const ok = mockResponse()
    await handler(loopbackRequest(), ok, { principal: { kind: 'owner' } })
    assert.equal(ok.status, 200)
    assert.match(ok.body, /<!doctype html>/i)

    for (const peer of [{ principal: { kind: 'share-link' } }, {}, null]) {
      const denied = mockResponse()
      await handler(loopbackRequest(), denied, peer)
      assert.equal(denied.status, 403)
    }

    const remote = mockResponse()
    await handler({ ...loopbackRequest(), socket: { remoteAddress: '10.0.0.2' } }, remote, { principal: { kind: 'owner' } })
    assert.equal(remote.status, 403)
  } finally {
    for (const dispose of cleanups.reverse()) dispose()
  }
})

test('host routes fall back to legacy connection.admit when WebServer does not pass a Peer', async () => {
  const routes = new Map()
  const cleanups = []
  hostApply({
    effect: (register) => { const dispose = register(); if (typeof dispose === 'function') cleanups.push(dispose) },
    webServer: { register: route => routes.set(route.path, route.handler) },
    connection: {
      admit: req => req.headers.cookie === 'ok' ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 },
    },
    get: () => undefined,
  })
  try {
    const handler = routes.get('/agent-bridge/panel')
    const ok = mockResponse()
    await handler(loopbackRequest('/agent-bridge/panel', { cookie: 'ok' }), ok)
    assert.equal(ok.status, 200)
    const denied = mockResponse()
    await handler(loopbackRequest(), denied)
    assert.equal(denied.status, 403)
  } finally {
    for (const dispose of cleanups.reverse()) dispose()
  }
})

const clientSource = await readFile(new URL('../src/client.js', import.meta.url), 'utf8')
const origin = 'http://127.0.0.1:8300'
const panelUrl = `${origin}/agent-bridge/panel`

function mountClient({ desktopFiles, legacySession, fetchImpl }) {
  const replies = []
  let onMessage
  let renderPanel
  let plugin
  let desktopAvailable = Boolean(desktopFiles)
  const frame = { location: { href: panelUrl }, postMessage: message => replies.push(structuredClone(message)) }
  const window = {
    origin,
    __ModuleLoader__: { load: ({ factory }) => { plugin = factory(name => name === 'react-dom'
      ? { createPortal: node => node }
      : {
        createElement() {},
        useEffect: effect => effect(),
        useRef: () => ({ current: { contentWindow: frame } }),
        useState: init => [typeof init === 'function' ? init() : init, () => {}],
        useCallback: fn => fn,
      }) } },
    addEventListener: (_type, listener) => { onMessage = listener },
  }
  runInNewContext(clientSource, { window, document: { baseURI: `${origin}/` }, URL, AbortController, AbortSignal, fetch: fetchImpl })
  const ctx = {
    effect: effect => effect(),
    locale: { register() {}, bind: () => value => value },
    slots: {
      inject: (_slot, register) => register(),
      register: (props, render) => { if (props.name === 'main') renderPanel = render },
    },
    sessions: { list: { getSnapshot: () => ({ phase: 'ready', ids: [], byId: {} }) } },
    remote: { session: legacySession },
    inject(deps, callback) {
      if (deps.includes('remote.desktopFiles') && desktopAvailable) {
        callback({ remote: { desktopFiles }, effect: effect => effect() })
      }
    },
  }
  plugin.apply(ctx)
  renderPanel()
  return async (data = {}) => {
    replies.length = 0
    await onMessage({
      origin, source: frame,
      data: {
        type: 'dsh-agent-bridge:open-path', requestId: 'req-open',
        projectId: '1'.repeat(24), referenceId: '01234567-0123-0123-0123-012345678901',
        bridgeNonce: '2'.repeat(64), ...data,
      },
    })
    return replies[0]
  }
}

test('client opens files through remote.desktopFiles after host re-verification and falls back to reveal', async () => {
  const opened = []
  const checks = []
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body)
    checks.push(body.action)
    return { ok: true, json: async () => ({ path: 'D:\\Demo\\中文 文件 (1).md' }) }
  }
  const send = mountClient({
    fetchImpl,
    desktopFiles: {
      canOpen: async () => true,
      async open(request) {
        opened.push(request)
        if (!request.action) throw new Error('no associated viewer')
        return { ok: true, value: { opened: true } }
      },
    },
    legacySession: {
      openWorkspacePath() { throw new Error('legacy session opener must not run when desktopFiles exists') },
    },
  })
  const result = await send()
  assert.deepEqual(result, { type: 'dsh-agent-bridge:result', ok: true, revealed: true, requestId: 'req-open' })
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [
    { path: 'D:\\Demo\\中文 文件 (1).md' },
    { path: 'D:\\Demo\\中文 文件 (1).md', action: 'reveal' },
  ])
  assert.equal(checks.length, 2)
  assert.ok(checks.every(action => action === 'resolve-open-path'))
})

test('client keeps host scope errors for desktopFiles and falls back to legacy session opener without it', async () => {
  let desktopOpenCalled = false
  const sendScopeFail = mountClient({
    fetchImpl: async () => ({ ok: false, json: async () => ({ error: '文件不在项目范围内。' }) }),
    desktopFiles: {
      canOpen: async () => true,
      open: async () => { desktopOpenCalled = true; return { opened: true } },
    },
  })
  const scopeResult = await sendScopeFail()
  assert.equal(scopeResult.ok, false)
  assert.match(scopeResult.error, /文件不在项目范围内/)
  assert.equal(desktopOpenCalled, false)

  const refusedDesktop = mountClient({
    fetchImpl: async () => { throw new Error('must not fetch when desktop cannot open') },
    desktopFiles: {
      canOpen: async () => false,
      open: async () => { throw new Error('must not open') },
    },
  })
  const refused = await refusedDesktop()
  assert.equal(refused.ok, false)
  assert.match(refused.error, /不支持打开本机文件/)

  const legacyOpened = []
  const legacySend = mountClient({
    fetchImpl: async () => ({ ok: true, json: async () => ({ path: 'D:\\Demo\\AGENTS.md' }) }),
    legacySession: {
      canOpenWorkspacePath: async () => ({ ok: true, value: true }),
      openWorkspacePath: async ({ path }) => { legacyOpened.push(path); return { ok: true } },
    },
  })
  assert.equal((await legacySend()).ok, true)
  assert.deepEqual(legacyOpened, ['D:\\Demo\\AGENTS.md'])
})

function modernHarness({ cwd, seedMutator } = {}) {
  const state = {
    creates: 0, agentCreates: [], restores: 0, attaches: 0,
    storedEvents: undefined, storedHeader: undefined,
  }
  const workspace = {
    path: cwd ?? process.cwd(), sessionIds: [],
    async attachSession(id) {
      state.attaches++
      if (state.failNextAttach) { state.failNextAttach = false; throw new Error('attach temporarily failed') }
      if (!this.sessionIds.includes(id)) this.sessionIds.push(id)
    },
  }
  const materialize = (events) => {
    state.storedEvents = events.map(e => structuredClone(e))
    // Mimic DSH AgentLoop initialization appends after createFromData.
    const base = state.storedEvents.at(-1)?.time ?? Date.now()
    state.storedEvents.push(
      { seq: state.storedEvents.length, time: base, type: 'session/end-seed', data: {} },
      { seq: state.storedEvents.length + 1, time: base, type: 'permission/preset', data: {} },
      { seq: state.storedEvents.length + 2, time: base, type: 'sandbox/mode', data: {} },
      { seq: state.storedEvents.length + 3, time: base, type: 'approval/policy', data: {} },
    )
    state.storedHeader = { ...state.storedHeader, delegationDepth: 0 }
  }
  const handle = () => ({
    header: state.storedHeader,
    async read() { return { events: structuredClone(state.storedEvents) } },
    async append(events) { state.storedEvents.push(...events.map(e => structuredClone(e))) },
    async flush() {},
    async close() {},
  })
  return {
    state,
    services: {
      sessions: { get: () => undefined },
      sessionData: {
        async create(header, { seed }) {
          state.creates++
          assert.equal(header.version, 4)
          assert.equal(header.isSeeded, false)
          state.storedHeader = structuredClone(header)
          materialize(seedMutator ? seedMutator(seed) : seed)
          return {
            header: state.storedHeader,
            snapshotEvents: () => structuredClone(seed),
            async flush() {}, async close() {},
          }
        },
        async open(id, { mode }) {
          assert.equal(id, state.storedHeader.id)
          assert.equal(mode, 'write')
          return { header: state.storedHeader, async flush() {}, async close() {} }
        },
      },
      agents: {
        async createFromData(data, { mode }) {
          state.agentCreates.push(mode)
          if (mode === 'restore') state.restores++
          return { async dispose() {} }
        },
      },
      persistence: {
        async stat(id) { return state.storedHeader?.id === id ? { header: state.storedHeader } : undefined },
        async open(id) {
          assert.equal(id, state.storedHeader.id)
          return handle()
        },
      },
      workspaces: { async create() { return workspace } },
      projectionCache: {},
    },
  }
}

test('modern sessionData import writes once, survives host init events, and resumes attachment retries', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-bridge-modern-import-'))
  try {
    const { state, services } = modernHarness({ cwd })
    const record = {
      sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', title: 'Modern',
      messages: [{ role: 'user', text: 'Question A' }, { role: 'assistant', text: 'Reply A' }],
    }
    state.failNextAttach = true
    await assert.rejects(saveNativeSession(services, record, cwd), /attach temporarily failed/)
    assert.equal(state.creates, 1)

    // Simulate a fresh process retry from the saved receipt seed (no in-memory record.stored).
    const freshRecord = { ...record, seed: record.stored }
    const result = await saveNativeSession(services, freshRecord, cwd)
    assert.deepEqual(result, { sessionId: record.sessionId })
    assert.equal(state.creates, 1)
    assert.equal(state.attaches, 2)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('nativeSessionServices prefers modern sessionData and falls back to legacy sessions.prepare', () => {
  const persistence = { create() {} }
  const workspaces = { create() {} }
  const modern = nativeSessionServices({ get: name => ({
    sessions: { prepare() {} }, sessionPersistence: persistence, workspaceRegistry: workspaces,
    sessionData: { create() {} }, agents: { createFromData() {} },
  })[name] })
  assert.ok(modern.sessionData && modern.agents)
  const legacy = nativeSessionServices({ get: name => ({
    sessions: { prepare() {} }, sessionPersistence: persistence, workspaceRegistry: workspaces,
  })[name] })
  assert.equal(legacy.sessionData, undefined)
  assert.ok(legacy.sessions)
  assert.equal(nativeSessionServices({ get: () => undefined }), undefined)
})

test('modern sessionData retry rejects a log whose imported prefix was changed', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-bridge-modern-conflict-'))
  try {
    const { state, services } = modernHarness({
      cwd,
      seedMutator: seed => seed.map((event, index) => index === 1
        ? { ...event, data: { ...event.data, content: [{ type: 'text', text: 'tampered' }] } }
        : event),
    })
    const record = {
      sessionId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', title: 'Conflict',
      messages: [{ role: 'user', text: 'Original' }, { role: 'assistant', text: 'Reply' }],
    }
    await assert.rejects(saveNativeSession(services, record, cwd), { status: 409 })
    assert.equal(state.creates, 1)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('skill activation store self-heals an existing empty database file without legacy state', async () => {
  const { SkillActivationStore } = await import('../src/skill-handoff.js')
  const root = await mkdtemp(join(tmpdir(), 'dsh-bridge-skill-store-heal-'))
  try {
    const store = new SkillActivationStore(join(root, 'store'))
    // Simulate an interrupted first open that created an empty SQLite file before any table commit.
    await mkdir(join(root, 'store'), { recursive: true })
    const { DatabaseSync } = await import('node:sqlite')
    const raw = new DatabaseSync(store.databaseFile)
    raw.close()
    const state = await store.read()
    assert.deepEqual(Object.values(state.projects || {}), [])
    const versioned = await store.readVersioned()
    assert.equal(typeof versioned.revision, 'number')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
