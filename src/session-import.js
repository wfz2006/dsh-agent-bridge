import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { saveSessionTrace } from './session-trace.js'
import { saveConversationSeed } from './conversation-store.js'
import { nativeTranscriptEvents } from './native-transcript.js'

export function nativeSessionServices(ctx) {
  const sessions = ctx.get?.('sessions')
  const persistence = ctx.get?.('sessionPersistence')
  const workspaces = ctx.get?.('workspaceRegistry')
  const projectionCache = ctx.get?.('sessionProjectionCache')
  const sessionData = ctx.get?.('sessionData')
  const agents = ctx.get?.('agents')
  if (!persistence?.create || !workspaces?.create) return undefined
  const modern = Boolean(sessionData?.create && agents?.createFromData)
  if (!modern && !sessions?.prepare) return undefined
  return { sessions, persistence, workspaces, projectionCache, sessionData, agents,
    attachments: ctx.get?.('attachments') }
}

function normalizePath(value) {
  const normalized = path.normalize(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function nativeSessionEvents(messages, title, now = Date.now()) {
  const events = []
  let time = messages.find(message => message.time)?.time || now
  const add = (type, data, surfaceOp) => {
    events.push({ seq: events.length, time, type, data, ...(surfaceOp ? { surfaceOp } : {}) })
  }
  const message = (role, content, source) => ({ id: randomUUID(), role, content, source })
  let turn = 0
  let step = 0
  let replied = false
  let endReason
  const finish = () => {
    add('step/end', { turn, step })
    add('turn/end', { turn, reason: { kind: endReason ?? (replied ? 'completed' : 'interrupted') } })
  }
  for (const entry of messages) {
    const content = [{ type: 'text', text: entry.text }]
    if (entry.role === 'user') {
      if (turn) finish()
      time = Math.max(time, entry.time || 0)
      turn++
      step = 1
      replied = false
      endReason = entry.endReason
      add('turn/start', { turn })
      add('step/start', { turn, step })
      if (turn === 1) {
        // The current DSH system prompt replaces the empty first surface node on resume.
        add('system/message', { turn, step, message: message('system', [], { kind: 'system-prompt' }) }, 'append')
      }
      add('user/message', message('user', content, { kind: 'user' }), 'append')
      continue
    }
    if (replied) {
      add('step/end', { turn, step })
      step++
    }
    time = Math.max(time, entry.time || 0)
    if (replied) {
      add('step/start', { turn, step })
    }
    add('assistant/message', {
      turn, step, stream: [],
      message: message('assistant', content, { kind: 'model', provider: 'agent-bridge-import', model: 'imported' }),
    }, 'append')
    replied = true
  }
  finish()
  add('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
  return events
}

async function storeSeed(services, record, cwd, markHostWrite) {
  const { sessions, persistence } = services
  let seed = record.seed
  if (!seed) {
    if (record.history?.attachments && (services.attachments?.saveImage || services.attachments?.saveFile)) markHostWrite()
    const { events, nativeTimeline } = record.id && record.config && record.history
      ? await nativeTranscriptEvents(record, services.attachments)
      : { events: nativeSessionEvents(record.messages, record.title) }
    const prepared = sessions.prepare(record.sessionId, { seed: events, meta: { cwd, createdAt: events[0].time } })
    if (prepared.header.version !== 4) {
      throw Object.assign(new Error('当前 DSH 的会话格式暂不支持历史迁入。'), { status: 409 })
    }
    seed = { header: prepared.header, events, ...(nativeTimeline ? { nativeTimeline } : {}) }
    if (record.id && record.config) seed = await saveConversationSeed(record.config, record.id, seed)
  }
  const { header, events } = seed
  // A failed lookup or create can hide a partial log. From here on, retry the same ID.
  markHostWrite()
  const existing = await persistence.stat?.(record.sessionId)
  const handle = existing ? await persistence.open(record.sessionId, 'write') : await persistence.create(header)
  try {
    let offset = 0
    if (existing) {
      const loaded = (await handle.read(0, events.length + 1)).events
      if (handle.header.id !== header.id || handle.header.version !== header.version
        || handle.header.cwd !== header.cwd || loaded.length > events.length
        || !loaded.every((entry, index) => isDeepStrictEqual(JSON.parse(JSON.stringify(entry)), events[index]))) {
        throw Object.assign(new Error('目标会话的已有内容与迁入凭据不一致。'), { status: 409 })
      }
      offset = loaded.length
    }
    if (offset < events.length) await handle.append(events.slice(offset))
    await handle.flush()
    return seed
  } finally {
    await handle.close()
  }
}

async function buildSeed(services, record, cwd) {
  if (record.history?.attachments && (services.attachments?.saveImage || services.attachments?.saveFile)) {
    services.markHostWrite?.()
  }
  const { events, nativeTimeline } = record.id && record.config && record.history
    ? await nativeTranscriptEvents(record, services.attachments)
    : { events: nativeSessionEvents(record.messages, record.title) }
  const header = {
    version: 4, id: record.sessionId, createdAt: events[0].time, cwd, isSeeded: false,
  }
  let seed = { header, events, ...(nativeTimeline ? { nativeTimeline } : {}) }
  if (record.id && record.config) seed = await saveConversationSeed(record.config, record.id, seed)
  return seed
}

function isPrefixOfEvents(loaded, events, count) {
  if (loaded.length < count) return false
  for (let index = 0; index < count; index++) {
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify(loaded[index])), JSON.parse(JSON.stringify(events[index])))) {
      return false
    }
  }
  return true
}

async function readStoredEvents(persistence, sessionId, header) {
  const handle = await persistence.open(sessionId, 'read')
  try {
    if (handle.header?.id !== header.id
      || (handle.header?.cwd && normalizePath(handle.header.cwd) !== normalizePath(header.cwd))) {
      throw Object.assign(new Error('目标会话的已有内容与迁入凭据不一致。'), { status: 409 })
    }
    const read = await handle.read(0, undefined)
    return read.events
  } finally {
    await handle.close()
  }
}

async function storeModernSeed(services, record, cwd, markHostWrite) {
  const { sessionData, agents, persistence } = services
  const seed = record.seed ?? await buildSeed({ ...services, markHostWrite }, record, cwd)
  const { header, events } = seed
  // A failed lookup or create can hide a partial log. From here on, retry the same ID.
  markHostWrite()
  const existing = await persistence.stat?.(record.sessionId)
  if (!existing) {
    if (services.sessions?.get?.(record.sessionId)) {
      throw Object.assign(new Error('目标会话已在 DSH 中打开，请稍后重试。'), { status: 409 })
    }
    const data = await sessionData.create(header, { seed: events })
    const handle = await agents.createFromData(data, { mode: 'create' })
    await handle.dispose()
  } else {
    const loaded = await readStoredEvents(persistence, record.sessionId, header)
    let prefix = 0
    while (prefix < Math.min(loaded.length, events.length)
      && isDeepStrictEqual(JSON.parse(JSON.stringify(loaded[prefix])), JSON.parse(JSON.stringify(events[prefix])))) {
      prefix++
    }
    if (prefix < Math.min(loaded.length, events.length)) {
      throw Object.assign(new Error('目标会话的已有内容与迁入凭据不一致。'), { status: 409 })
    }
    if (!loaded.some(event => event.type === 'session/end-seed')) {
      if (loaded.length < events.length) {
        const writer = await persistence.open(record.sessionId, 'write')
        try {
          await writer.append(events.slice(loaded.length))
          await writer.flush()
        } finally {
          await writer.close()
        }
      }
      const data = await sessionData.open(record.sessionId, { mode: 'write' })
      const handle = await agents.createFromData(data, { mode: 'restore' })
      await handle.dispose()
    }
  }
  const verified = await readStoredEvents(persistence, record.sessionId, header)
  if (!isPrefixOfEvents(verified, events, events.length)) {
    throw Object.assign(new Error('目标会话的已有内容与迁入凭据不一致。'), { status: 409 })
  }
  return seed
}

export async function saveNativeSession(services, record, cwd) {
  let unwritten = !record.stored && !record.traceStored
  try {
    return await writeNativeSession(services, record, cwd, () => { unwritten = false })
  } catch (error) {
    if (!unwritten) throw error
    throw Object.assign(new Error(error.message, { cause: error }), { status: error.status, nativeSessionUnwritten: true })
  }
}

async function writeNativeSession(services, record, cwd, markHostWrite) {
  const { workspaces, projectionCache } = services
  const workspace = await workspaces.create(cwd)
  const attached = workspace.sessionIds.includes(record.sessionId)
  if (attached) markHostWrite()
  if (normalizePath(workspace.path) !== normalizePath(cwd)) {
    throw Object.assign(new Error('原工作目录已变化，请刷新项目。'), { status: 409 })
  }
  if (!attached && !record.stored) {
    record.stored = services.sessionData && services.agents?.createFromData
      ? await storeModernSeed(services, record, cwd, markHostWrite)
      : await storeSeed(services, record, cwd, markHostWrite)
  }
  record.nativeTimeline = record.stored?.nativeTimeline ?? record.seed?.nativeTimeline
  // Save the reviewed source snapshot before attaching the new DSH session.
  const hasTrace = Array.isArray(record.trace) && record.trace.length > 0
  if (!record.traceStored && record.config && (hasTrace || record.sourceStats)) {
    try {
      const sourceStats = record.sourceStats && record.nativeTimeline
        ? { ...record.sourceStats, importedMessages: record.nativeTimeline.nativeMessages }
        : record.sourceStats
      const saved = await saveSessionTrace(record.config, record.sessionId, record.trace, sourceStats)
      record.traceStored = saved.saved === true
    } catch {
      throw Object.assign(
        new Error('会话历史已写入，但来源记录暂时无法保存。可重试。'),
        { status: 503 },
      )
    }
  }
  if (!workspace.sessionIds.includes(record.sessionId)) {
    projectionCache?.coldSnapshot?.(record.stored.header, 0, record.stored.events)
    await workspace.attachSession(record.sessionId)
  }
  return { sessionId: record.sessionId }
}
