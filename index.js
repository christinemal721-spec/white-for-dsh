import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url))
const LIB_DIR = path.join(PACKAGE_DIR, 'lib')
const ROUTE = '/white-for-dsh'

const DEFAULTS = {
  provider: '',
  baseURL: '',
  apiKeyEnv: '',
  defaultModel: '',
}

const MIME = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export const inject = ['webServer']

function sendJson(res, status, value) {
  if (res.writableEnded) {
    return
  }
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}

function sendError(res, status, message) {
  sendJson(res, status, { error: { type: 'white-for-dsh', message } })
}

function readJsonBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(text ? JSON.parse(text) : {})
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

async function resolveApiKey(ctx, reference) {
  const credentials = ctx.get('credentials')
  if (credentials) {
    try {
      const hit = await credentials.resolve(reference)
      if (hit && typeof hit.value === 'string' && hit.value) {
        return hit.value
      }
    } catch {
      // 凭据服务没有这个引用时继续看进程环境
    }
  }
  const value = process.env[reference]
  return typeof value === 'string' && value ? value : undefined
}

/** DSH 的当前默认模型选择；这是新版本的主路径，不再固定百炼。 */
function getDefaultSelection(ctx, settings) {
  try {
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
    if (
      selection &&
      typeof selection.provider === 'string' &&
      selection.provider &&
      typeof selection.model === 'string' &&
      selection.model
    ) {
      return {
        provider: selection.provider,
        model: selection.model,
        ...(typeof selection.reasoningEffort === 'string' && selection.reasoningEffort
          ? { reasoningEffort: selection.reasoningEffort }
          : {}),
      }
    }
  } catch {
    // 没有代理或默认模型服务时退回插件自己的缺省值
  }
  return { provider: settings.provider, model: settings.defaultModel }
}

/** 只有默认 provider 就是插件配置的百炼端点且凭据可解析时，才继续走旧 raw 透传。 */
async function resolvesRawBridge(ctx, settings, selection) {
  if (
    !selection?.provider ||
    selection.provider !== settings.provider ||
    !settings.baseURL ||
    !settings.apiKeyEnv
  ) {
    return false
  }
  return Boolean(await resolveApiKey(ctx, settings.apiKeyEnv))
}

function normalizeModelList(value) {
  const list = Array.isArray(value)
    ? value
    : value && typeof value === 'object'
      ? Array.isArray(value.data)
        ? value.data
        : Array.isArray(value.models)
          ? value.models
          : []
      : []
  const ids = list.flatMap((item) => {
    if (typeof item === 'string') {
      return item ? [item] : []
    }
    if (item && typeof item === 'object') {
      if (typeof item.id === 'string' && item.id) {
        return [item.id]
      }
      if (typeof item.name === 'string' && item.name) {
        return [item.name]
      }
    }
    return []
  })
  return [...new Set(ids)]
}

async function listModelIds(ctx, provider, settings, raw) {
  const llm = ctx.get('llm')
  if (llm && typeof llm.listModels === 'function' && provider) {
    try {
      const models = await llm.listModels(provider)
      const ids = normalizeModelList(models)
      if (ids.length > 0) {
        return ids
      }
    } catch {
      // 只有 raw 模式才允许退回百炼上游；其他 provider 失败就是失败，不能偷偷显示百炼模型
    }
  }
  if (!raw) {
    return []
  }
  const apiKey = await resolveApiKey(ctx, settings.apiKeyEnv)
  if (!apiKey) {
    return []
  }
  const baseURL = settings.baseURL.replace(/\/+$/, '')
  const response = await fetch(`${baseURL}/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(30000),
  })
  if (!response.ok) {
    throw new Error(`上游 /models 返回 ${response.status}`)
  }
  return normalizeModelList(await response.json())
}

const isMediaModel = (id) => /(?:image|video|audio|tts|asr)/i.test(id)

/** DSH's reasoning metadata (efforts / default) for the model rows consumed by the embed UI. */
async function readDshReasoning(ctx, provider, ids) {
  const llm = ctx.get('llm')
  if (!llm || typeof llm.resolveModelInfo !== 'function') {
    return {}
  }
  const entries = await Promise.all(
    ids.map(async (id) => {
      try {
        const info = await llm.resolveModelInfo(provider, id)
        const reasoning = info?.reasoning
        if (!reasoning || !Array.isArray(reasoning.efforts) || reasoning.efforts.length === 0) {
          return null
        }
        return [
          id,
          {
            efforts: reasoning.efforts
              .map((effort) => effort?.id)
              .filter((effort) => typeof effort === 'string'),
            ...(typeof reasoning.defaultEffort === 'string' && reasoning.defaultEffort
              ? { defaultEffort: reasoning.defaultEffort }
              : {}),
          },
        ]
      } catch {
        return null
      }
    })
  )
  return Object.fromEntries(entries.filter(Boolean))
}

async function handleModels(res, ctx, settings) {
  try {
    const selection = getDefaultSelection(ctx, settings)
    const raw = await resolvesRawBridge(ctx, settings, selection)
    const ids = (await listModelIds(ctx, selection.provider, settings, raw)).filter(
      (id) => !isMediaModel(id)
    )
    if (ids.length === 0) {
      sendError(res, 502, `没有从 DSH provider ${selection.provider || '(未知)'} 取到可用的聊天模型`)
      return
    }
    const reasoning = raw ? {} : await readDshReasoning(ctx, selection.provider, ids)
    sendJson(res, 200, {
      object: 'list',
      data: ids.map((id) => ({
        id,
        object: 'model',
        owned_by: 'white-for-dsh',
        ...(reasoning[id] ? { reasoning: reasoning[id] } : {}),
      })),
    })
  } catch (error) {
    sendError(res, 502, error instanceof Error ? error.message : String(error))
  }
}

async function handleConfig(res, ctx, settings) {
  try {
    const selection = getDefaultSelection(ctx, settings)
    const raw = await resolvesRawBridge(ctx, settings, selection)
    sendJson(res, 200, {
      provider: selection.provider,
      defaultModel: selection.model,
      raw,
      thinkingMode: raw ? 'enable_thinking' : 'dsh',
    })
  } catch (error) {
    sendError(res, 500, error instanceof Error ? error.message : String(error))
  }
}

async function handleHealth(res, ctx, settings) {
  try {
    const selection = getDefaultSelection(ctx, settings)
    const raw = await resolvesRawBridge(ctx, settings, selection)
    sendJson(res, 200, {
      ok: true,
      provider: selection.provider,
      defaultModel: selection.model,
      raw,
      thinkingMode: raw ? 'enable_thinking' : 'dsh',
      baseURL: raw ? settings.baseURL : undefined,
      credentialReference: raw ? settings.apiKeyEnv : undefined,
    })
  } catch (error) {
    sendError(res, 500, error instanceof Error ? error.message : String(error))
  }
}

function openAiContentToText(content) {
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    return ''
  }
  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

function decodeImageDataUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('data:')) {
    return null
  }
  const comma = value.indexOf(',')
  if (comma < 0) {
    return null
  }
  const header = value.slice(5, comma)
  const parts = header.split(';')
  if (!parts.some((part) => part.toLowerCase() === 'base64')) {
    return null
  }
  let mediaType = (parts[0] ?? '').toLowerCase()
  if (mediaType === 'image/jpg') {
    mediaType = 'image/jpeg'
  }
  if (!ALLOWED_IMAGE_TYPES.has(mediaType)) {
    return null
  }
  const data = Buffer.from(value.slice(comma + 1).replace(/\s+/g, ''), 'base64')
  if (data.length === 0) {
    return null
  }
  return { mediaType, data }
}

/** 把 OpenAI 的 text/image_url 内容变成 DSH 的 ContentBlock[]；图片落到 DSH 附件服务。 */
async function openAiContentToBlocks(content, ctx, attachments) {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : []
  }
  if (!Array.isArray(content)) {
    return []
  }
  const blocks = []
  for (const part of content) {
    if (!part || typeof part !== 'object') {
      continue
    }
    if (part.type === 'text') {
      if (typeof part.text === 'string' && part.text) {
        blocks.push({ type: 'text', text: part.text })
      }
      continue
    }
    if (part.type === 'image_url') {
      const url =
        typeof part.image_url === 'string' ? part.image_url : part.image_url?.url
      const image = decodeImageDataUrl(url)
      if (!image) {
        blocks.push({ type: 'text', text: '[图片未转发：只支持 data URL 图片]' })
        continue
      }
      if (!attachments || typeof attachments.saveImages !== 'function') {
        throw new Error('DSH 附件服务不可用，无法转发图片')
      }
      try {
        const [ref] = await attachments.saveImages([
          { data: image.data, mediaType: image.mediaType, name: 'white-for-dsh-image' },
        ])
        blocks.push({ type: 'image', attachment: ref })
      } catch (error) {
        throw new Error(
          `图片附件处理失败：${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
  }
  return blocks
}

/**
 * Map the frontend's binary enable_thinking to a concrete DSH reasoningEffort.
 * `undefined` leaves the model's own default untouched; `true` prefers the DSH
 * selection (unless it was off) then the model's default enabled effort; `false`
 * only disables reasoning when this model advertises an `off` effort.
 */
async function dshReasoningEffort(ctx, selection, model, enableThinking) {
  const selected = selection?.reasoningEffort
  if (enableThinking !== true && enableThinking !== false) {
    return selected
  }
  const llm = ctx.get('llm')
  let reasoning
  if (llm && typeof llm.resolveModelInfo === 'function') {
    try {
      reasoning = (await llm.resolveModelInfo(selection.provider, model))?.reasoning
    } catch {
      // 取不到能力时退回 DSH 默认，不因能力查询失败而阻断聊天。
    }
  }
  const efforts = Array.isArray(reasoning?.efforts)
    ? reasoning.efforts.map((effort) => effort?.id).filter((id) => typeof id === 'string')
    : []
  if (enableThinking === false) {
    return efforts.includes('off') ? 'off' : selected
  }
  if (selected && selected !== 'off' && (efforts.length === 0 || efforts.includes(selected))) {
    return selected
  }
  const preferred = reasoning?.defaultEffort
  if (
    typeof preferred === 'string' &&
    preferred !== 'off' &&
    (efforts.length === 0 || efforts.includes(preferred))
  ) {
    return preferred
  }
  return efforts.find((id) => id !== 'off') ?? selected
}

/** DS-WHITE 的 OpenAI 请求 -> DSH 的 GenerateOptions 形状。 */
async function prepareDshRequest(ctx, body, selection) {
  const provider = selection?.provider
  if (!provider) {
    throw new Error('DSH 没有默认 provider')
  }
  const model = body.model
  const attachments = ctx.get('attachments')
  const messages = []
  const systemParts = []
  for (const message of body.messages) {
    if (!message || typeof message !== 'object') {
      continue
    }
    if (message.role === 'system') {
      systemParts.push(openAiContentToText(message.content))
      continue
    }
    if (message.role === 'user') {
      const blocks = await openAiContentToBlocks(message.content, ctx, attachments)
      if (blocks.length > 0) {
        messages.push({ role: 'user', content: blocks })
      }
      continue
    }
    if (message.role === 'assistant') {
      const blocks = await openAiContentToBlocks(message.content, ctx, attachments)
      if (blocks.length > 0) {
        messages.push({
          role: 'assistant',
          id: randomUUID(),
          source: { kind: 'model', provider, model },
          content: blocks,
        })
      }
      continue
    }
    // DS-WHITE 的 OpenAI custom 源只有 system/user/assistant 三种角色。
  }
  if (messages.length === 0) {
    throw new Error('没有可发送给 DSH 的消息')
  }
  const system = systemParts.filter((text) => text.trim()).join('\n\n') || undefined
  const reasoningEffort = await dshReasoningEffort(ctx, selection, model, body.enable_thinking)
  return {
    provider,
    model,
    messages,
    ...(system ? { system } : {}),
    ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
  }
}

function mapDshUsage(usage) {
  if (!usage) {
    return undefined
  }
  const cached = usage.cacheReadTokens ?? 0
  const prompt = (usage.inputTokens ?? 0) + cached + (usage.cacheWriteTokens ?? 0)
  return {
    prompt_tokens: prompt,
    completion_tokens: usage.outputTokens ?? 0,
    total_tokens: usage.totalTokens ?? prompt + (usage.outputTokens ?? 0),
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: usage.reasoningTokens ?? 0 },
  }
}

function mapDshFinishReason(kind) {
  switch (kind) {
    case 'max-tokens':
      return 'length'
    case 'tool-calls':
      return 'tool_calls'
    default:
      return 'stop'
  }
}

/** 调 DSH 的 streaming LLM，并转成 DS-WHITE 的 OpenAI SSE 协议。 */
async function streamDsh(prepared, ctx, signal, write) {
  const llm = ctx.get('llm')
  if (!llm || typeof llm.stream !== 'function') {
    throw new Error('DSH llm 服务不可用')
  }
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const emit = (delta, finishReason = null, usage = undefined) => {
    const chunk = {
      id,
      object: 'chat.completion.chunk',
      created,
      model: prepared.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }
    if (usage) {
      chunk.usage = mapDshUsage(usage)
    }
    write(`data: ${JSON.stringify(chunk)}\n\n`)
  }
  emit({ role: 'assistant' })

  let usage
  for await (const chunk of llm.stream({ ...prepared, signal })) {
    if (signal.aborted) {
      return
    }
    switch (chunk.type) {
      case 'text-delta':
        if (chunk.text) {
          emit({ content: chunk.text })
        }
        break
      case 'reasoning-delta':
        if (chunk.text) {
          emit({ reasoning_content: chunk.text })
        }
        break
      case 'usage':
        usage = chunk.usage
        break
      case 'finish': {
        const reason = chunk.reason
        if (reason?.kind === 'error' || reason?.kind === 'aborted') {
          if (!signal.aborted) {
            write(
              `data: ${JSON.stringify({
                error: {
                  message:
                    reason?.failure?.message ||
                    (reason?.kind === 'aborted' ? '请求已中止' : 'DSH LLM 请求失败'),
                },
              })}\n\n`
            )
          }
          return
        }
        emit({}, mapDshFinishReason(reason?.kind), usage)
        write('data: [DONE]\n\n')
        return
      }
      default:
        // block-start / block-end / tool-call-delta 不进入纯聊天内容。
        break
    }
  }

  if (!signal.aborted) {
    emit({}, 'stop', usage)
    write('data: [DONE]\n\n')
  }
}

async function handleDshChat(body, req, res, ctx, selection) {
  let prepared
  try {
    prepared = await prepareDshRequest(ctx, body, selection)
  } catch (error) {
    sendError(res, 400, error instanceof Error ? error.message : String(error))
    return
  }

  const controller = new AbortController()
  const abort = () => {
    if (!controller.signal.aborted) {
      controller.abort()
    }
  }
  req.on('aborted', abort)
  const onClose = () => {
    if (!res.writableEnded) {
      abort()
    }
  }
  res.on('close', onClose)

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  })
  res.flushHeaders?.()

  try {
    await streamDsh(prepared, ctx, controller.signal, (text) => {
      if (!res.writableEnded) {
        res.write(text)
      }
    })
  } catch (error) {
    if (!controller.signal.aborted && !res.writableEnded) {
      res.write(
        `data: ${JSON.stringify({
          error: { message: error instanceof Error ? error.message : String(error) },
        })}\n\n`
      )
      res.end()
    }
  } finally {
    req.off('aborted', abort)
    res.off('close', onClose)
    if (!res.writableEnded) {
      res.end()
    }
  }
}

async function handleRawChat(body, req, res, ctx, settings) {
  const apiKey = await resolveApiKey(ctx, settings.apiKeyEnv)
  if (!apiKey) {
    sendError(
      res,
      500,
      `找不到凭据 ${settings.apiKeyEnv}；在 Models 设置里保存它，或修改插件配置里的 apiKeyEnv`
    )
    return
  }

  // 保持用户选中的 model 和其他 OpenAI 字段原样；只强制走流式。
  body.stream = true
  const baseURL = settings.baseURL.replace(/\/+$/, '')
  const controller = new AbortController()
  const abort = () => {
    if (!controller.signal.aborted) {
      controller.abort()
    }
  }
  req.on('aborted', abort)
  const onClose = () => {
    if (!res.writableEnded) {
      abort()
    }
  }
  res.on('close', onClose)

  let upstream
  try {
    upstream = await fetch(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
  } catch (error) {
    if (!controller.signal.aborted) {
      sendError(
        res,
        502,
        `无法连接上游服务：${error instanceof Error ? error.message : String(error)}`
      )
    }
    return
  } finally {
    req.off('aborted', abort)
    res.off('close', onClose)
  }

  if (!upstream.ok) {
    const raw = await upstream.text().catch(() => '')
    let message = raw || upstream.statusText || `上游返回 ${upstream.status}`
    try {
      const parsed = JSON.parse(raw)
      message = parsed?.message || parsed?.error?.message || message
    } catch {
      // 保留原文
    }
    sendError(res, upstream.status, message)
    return
  }
  if (!upstream.body) {
    sendError(res, 502, '上游没有返回内容')
    return
  }

  res.writeHead(200, {
    'Content-Type': upstream.headers.get('content-type') ?? 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  })
  res.flushHeaders?.()

  const reader = upstream.body.getReader()
  const onResponseClose = () => {
    if (!res.writableEnded) {
      abort()
      reader.cancel().catch(() => {})
    }
  }
  res.on('close', onResponseClose)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      if (!res.write(Buffer.from(value))) {
        await new Promise((resolve) => res.once('drain', resolve))
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      res.destroy(error instanceof Error ? error : undefined)
    }
  } finally {
    res.off('close', onResponseClose)
    if (!res.writableEnded) {
      res.end()
    }
  }
}

async function handleChat(req, res, ctx, settings) {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
  if (!contentType.includes('application/json')) {
    sendError(res, 415, '请求必须是 application/json')
    return
  }

  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    sendError(res, 400, error instanceof Error ? error.message : String(error))
    return
  }
  if (!Array.isArray(body.messages)) {
    sendError(res, 400, 'messages 必须是数组')
    return
  }
  if (typeof body.model !== 'string' || !body.model) {
    sendError(res, 400, '缺少 model')
    return
  }

  const selection = getDefaultSelection(ctx, settings)
  const raw = await resolvesRawBridge(ctx, settings, selection)
  if (raw) {
    await handleRawChat(body, req, res, ctx, settings)
    return
  }
  await handleDshChat(body, req, res, ctx, selection)
}

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendError(res, 405, 'Method not allowed')
    return
  }
  let relative
  try {
    relative = decodeURIComponent(pathname.slice(ROUTE.length + 1))
  } catch {
    sendError(res, 400, 'Malformed path')
    return
  }
  const target = path.resolve(LIB_DIR, relative)
  if (target !== LIB_DIR && !target.startsWith(LIB_DIR + path.sep)) {
    sendError(res, 404, 'Not found')
    return
  }
  let info
  try {
    info = await stat(target)
  } catch {
    sendError(res, 404, 'Not found')
    return
  }
  if (!info.isFile()) {
    sendError(res, 404, 'Not found')
    return
  }
  const type = MIME[path.extname(target).toLowerCase()] ?? 'application/octet-stream'
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': info.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  await new Promise((resolve, reject) => {
    const stream = createReadStream(target)
    stream.on('error', reject)
    stream.on('end', resolve)
    stream.pipe(res)
  })
}

async function handleRequest(req, res, ctx, settings) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const pathname = url.pathname

  if (pathname === `${ROUTE}/health` && req.method === 'GET') {
    await handleHealth(res, ctx, settings)
    return
  }
  if (pathname === `${ROUTE}/v1/config` && req.method === 'GET') {
    await handleConfig(res, ctx, settings)
    return
  }
  if (pathname === `${ROUTE}/v1/models` && req.method === 'GET') {
    await handleModels(res, ctx, settings)
    return
  }
  if (pathname === `${ROUTE}/v1/chat/completions`) {
    if (req.method !== 'POST') {
      sendError(res, 405, 'Method not allowed')
      return
    }
    await handleChat(req, res, ctx, settings)
    return
  }
  if (pathname.startsWith(`${ROUTE}/static/`) || pathname.startsWith(`${ROUTE}/icons/`)) {
    await serveStatic(req, res, pathname)
    return
  }
  sendError(res, 404, 'Not found')
}

export function apply(ctx, config) {
  const settings = { ...DEFAULTS, ...(config && typeof config === 'object' ? config : {}) }
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: ROUTE,
        handler: (req, res) => {
          handleRequest(req, res, ctx, settings).catch((error) => {
            if (!res.headersSent) {
              sendError(res, 500, error instanceof Error ? error.message : String(error))
            } else if (!res.writableEnded) {
              res.end()
            }
          })
        },
      }),
    'white-for-dsh: http bridge'
  )

}
