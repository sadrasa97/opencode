export * as ProviderConfig from "./provider.js"

import { ConfigProvider } from "@opencode/schema/config/provider"
import { Flock } from "@opencode/util/flock"
import { Global } from "@opencode/util/global"
import { Context, Effect, Layer, Schema } from "effect"
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser"
import path from "path"
import { randomUUID } from "crypto"
import { rename } from "fs/promises"

/** Only these two names are loaded by Core's config discovery (`packages/core/src/config/discovery.ts`). */
const names = ["opencode.json", "opencode.jsonc"] as const
const schemaURL = "https://opencode.ai/config.json"
const packageName = "@opencode/ai/providers/openai-compatible"
const requestTimeout = 15_000

/** Provider IDs that ship with OpenCode. Overwriting one needs an explicit choice in the UI. */
export const builtin = new Set([
  "opencode",
  "opencode-go",
  "openai",
  "anthropic",
  "google",
  "google-vertex",
  "github-copilot",
  "claude-agent",
  "amazon-bedrock",
  "azure",
  "openrouter",
  "mistral",
  "xai",
  "openai-compatible",
  "litellm",
  "kong",
  "portkey",
  "bifrost",
  "ollama",
  "vllm",
  "lmstudio",
  "rahyar",
])

export interface ModelInput {
  readonly id: string
  readonly name?: string
  readonly modelID?: string
  readonly context?: number
  readonly output?: number
}

export interface AddInput {
  readonly id: string
  readonly name: string
  readonly baseURL: string
  readonly models: ReadonlyArray<ModelInput>
  /** Replace the provider's existing models instead of merging by model ID. */
  readonly replaceModels?: boolean
  /** Allow replacing a built-in provider entry. */
  readonly allowBuiltin?: boolean
}

export interface Summary {
  readonly id: string
  readonly name?: string
  readonly baseURL?: string
  readonly models: ReadonlyArray<string>
}

export interface DiscoveredModel {
  readonly id: string
  readonly name?: string
}

export interface TestResult {
  readonly ok: boolean
  readonly message: string
}

export class InputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ProviderConfigInputError"
  }
}

/** Validate a provider ID before it becomes a config key, a credential namespace, or a model prefix. */
export function validateProviderID(id: string): string | undefined {
  if (!id || id.length > 64) return "Provider ID must be between 1 and 64 characters"
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id)) {
    return "Use letters, numbers, dots, dashes and underscores, starting with a letter or number"
  }
  if (id.includes("..")) return "Provider ID cannot contain consecutive dots"
  return undefined
}

/** Validate and normalize an OpenAI-compatible base URL. The API key is never part of this value. */
export function validateBaseURL(input: string): string | undefined {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return "Enter a full URL, such as https://api.example.com/v1"
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "Base URL must use http or https"
  if (url.username || url.password) return "Base URL must not contain credentials"
  if (url.hash) return "Base URL must not contain a fragment"
  return undefined
}

export function normalizeBaseURL(input: string): string {
  return input.replace(/\/+$/, "")
}

/** A safe, stable env var name for users who prefer an environment credential to the credential store. */
export function envName(id: string): string {
  return `OPENCODE_${id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`
}

/** Build a config entry with no secret. Credentials live in the global credential store. */
export function buildProviderEntry(input: AddInput): Record<string, unknown> {
  const models: Record<string, unknown> = {}
  for (const model of input.models) {
    const id = model.id.trim()
    if (!id) continue
    const entry: Record<string, unknown> = { name: model.name?.trim() || id }
    if (model.modelID && model.modelID !== id) entry.modelID = model.modelID
    const limit: Record<string, number> = {}
    if (model.context !== undefined) limit.context = model.context
    if (model.output !== undefined) limit.output = model.output
    if (Object.keys(limit).length > 0) entry.limit = limit
    models[id] = entry
  }
  return {
    name: input.name.trim(),
    env: [envName(input.id)],
    package: packageName,
    settings: { baseURL: normalizeBaseURL(input.baseURL) },
    models,
  }
}

/** Merge a new entry into an existing one without dropping models or unrelated provider settings. */
export function mergeProviderEntry(
  existing: Record<string, unknown> | undefined,
  next: Record<string, unknown>,
  replaceModels: boolean,
): Record<string, unknown> {
  const base = existing ?? {}
  const existingModels = isRecord(base.models) ? base.models : {}
  const nextModels = isRecord(next.models) ? next.models : {}
  return {
    ...base,
    ...next,
    settings: { ...(isRecord(base.settings) ? base.settings : {}), ...(isRecord(next.settings) ? next.settings : {}) },
    models: replaceModels ? { ...nextModels } : { ...existingModels, ...nextModels },
  }
}

/** Return a summary that never contains a credential. */
export function summarize(id: string, entry: unknown): Summary {
  if (!isRecord(entry)) return { id, models: [] }
  const settings = isRecord(entry.settings) ? entry.settings : {}
  const models = isRecord(entry.models) ? Object.keys(entry.models) : []
  return {
    id,
    name: typeof entry.name === "string" ? entry.name : undefined,
    baseURL: typeof settings.baseURL === "string" ? settings.baseURL : undefined,
    models,
  }
}

export function redact(value: string): string {
  if (value.length <= 4) return "****"
  return `${value.slice(0, 2)}…${value.slice(-2)}`
}

/** Parse an OpenAI-style `/v1/models` response, ignoring malformed and duplicate entries. */
export function parseModelList(body: unknown): DiscoveredModel[] {
  const listed = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Array(Schema.Unknown) }))(body)
  if (listed._tag === "None") throw new InputError("The provider returned an unexpected model list")
  const model = Schema.decodeUnknownOption(
    Schema.Struct({ id: Schema.NonEmptyString, name: Schema.optional(Schema.String) }),
  )
  const found = new Map<string, DiscoveredModel>()
  for (const raw of listed.value.data) {
    const decoded = model(raw)
    if (decoded._tag === "None") continue
    if (!found.has(decoded.value.id)) found.set(decoded.value.id, decoded.value)
  }
  return [...found.values()]
}

export interface Interface {
  readonly path: string
  readonly list: () => Promise<Summary[]>
  readonly add: (input: AddInput) => Promise<Summary>
  readonly remove: (id: string) => Promise<void>
  readonly discover: (baseURL: string, key?: string) => Promise<DiscoveredModel[]>
  readonly test: (baseURL: string, key: string, modelID: string) => Promise<TestResult>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/cli/config/ProviderConfig") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const global = yield* Global.Service
    const service = create(path.join(global.config, "opencode.jsonc"), path.join(global.state, "locks"))
    return Service.of(service)
  }),
)

/** Create the service against explicit paths, so tests never touch a user's real config directory. */
export function create(file: string, lockDir: string): Interface {
  const directory = path.dirname(file)
  const read = async () => {
    const handle = Bun.file(file)
    if (!(await handle.exists())) return undefined
    return handle.text()
  }
  const resolveFile = async () => {
    for (const name of names.toReversed()) {
      const candidate = path.join(directory, name)
      if (await Bun.file(candidate).exists()) return candidate
    }
    return file
  }
  const update = async (edit: (text: string, providers: Record<string, unknown>) => string) => {
    const target = await resolveFile()
    const lock = await Flock.acquire(target, { dir: lockDir })
    const temp = `${target}.custom-${randomUUID()}.tmp`
    try {
      const raw = (await Bun.file(target).text().catch(() => undefined)) ?? `{\n  "$schema": "${schemaURL}"\n}\n`
      const errors: ParseError[] = []
      const parsed = parse(raw, errors, { allowTrailingComma: true })
      if (errors.length > 0 || !isRecord(parsed)) throw new InputError("Configuration is not valid JSONC")
      const providers = isRecord(parsed.providers) ? parsed.providers : {}
      const updated = edit(raw, providers)
      const check: ParseError[] = []
      const result = parse(updated, check, { allowTrailingComma: true })
      if (check.length > 0 || !isRecord(result)) throw new InputError("Provider update produced invalid JSONC")
      await Bun.write(temp, updated.endsWith("\n") ? updated : `${updated}\n`, { mode: 0o600 })
      await rename(temp, target)
      // Server config discovery watches the global directory and reloads on this write.
    } finally {
      await lock.release().catch(() => undefined)
      await Bun.file(temp).delete().catch(() => undefined)
    }
  }
  const replace = (text: string, jsonPath: string[], value: unknown) =>
    applyEdits(text, modify(text, jsonPath, value, { formattingOptions: { tabSize: 2, insertSpaces: true } }))

  return {
    get path() {
      return file
    },
    async list() {
      const raw = await read()
      if (!raw) return []
      const parsed = parse(raw, [], { allowTrailingComma: true })
      if (!isRecord(parsed) || !isRecord(parsed.providers)) return []
      return Object.entries(parsed.providers).map(([id, entry]) => summarize(id, entry))
    },
    async add(input) {
      const id = input.id.trim()
      const invalidID = validateProviderID(id)
      if (invalidID) throw new InputError(invalidID)
      if (builtin.has(id) && !input.allowBuiltin) throw new InputError(`${id} is a built-in provider`)
      const invalidURL = validateBaseURL(input.baseURL)
      if (invalidURL) throw new InputError(invalidURL)
      if (!input.name.trim()) throw new InputError("Provider name is required")
      if (input.models.length === 0) throw new InputError("Add at least one model")
      for (const model of input.models) {
        if (!model.id.trim()) throw new InputError("Model IDs cannot be empty")
        if (model.context !== undefined && (!Number.isInteger(model.context) || model.context < 1))
          throw new InputError(`Invalid context limit for ${model.id}`)
        if (model.output !== undefined && (!Number.isInteger(model.output) || model.output < 1))
          throw new InputError(`Invalid output limit for ${model.id}`)
      }
      const next = buildProviderEntry(input)
      // Validate the new entry against the real config schema before touching the file.
      Schema.decodeUnknownSync(ConfigProvider.Info)(next)
      await update((text, providers) => {
        const merged = mergeProviderEntry(isRecord(providers[id]) ? (providers[id] as Record<string, unknown>) : undefined, next, input.replaceModels ?? false)
        return replace(text, ["providers", id], merged)
      })
      return summarize(id, next)
    },
    async remove(id) {
      const invalidID = validateProviderID(id)
      if (invalidID) throw new InputError(invalidID)
      await update((text) => replace(text, ["providers", id], undefined))
    },
    async discover(baseURL, key) {
      const invalidURL = validateBaseURL(baseURL)
      if (invalidURL) throw new InputError(invalidURL)
      const headers: Record<string, string> = { accept: "application/json", "user-agent": "opencode-custom-provider" }
      if (key) headers.authorization = `Bearer ${key}`
      let response: Response
      try {
        response = await fetch(`${normalizeBaseURL(baseURL)}/models`, {
          headers,
          signal: AbortSignal.timeout(requestTimeout),
        })
      } catch {
        throw new InputError("Could not reach the provider. Check the base URL and try again.")
      }
      if (response.status === 401 || response.status === 403)
        throw new InputError("The provider rejected the API key")
      if (!response.ok) throw new InputError(`Model discovery failed with HTTP ${response.status}`)
      const body = await response.json().catch(() => undefined)
      return parseModelList(body)
    },
    async test(baseURL, key, modelID) {
      const invalidURL = validateBaseURL(baseURL)
      if (invalidURL) return { ok: false, message: invalidURL }
      if (!modelID.trim()) return { ok: false, message: "Select or enter a model ID" }
      const headers: Record<string, string> = {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": "opencode-custom-provider",
      }
      if (key) headers.authorization = `Bearer ${key}`
      let response: Response
      try {
        response = await fetch(`${normalizeBaseURL(baseURL)}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: modelID,
            messages: [{ role: "user", content: "Reply with exactly: ok" }],
            max_tokens: 3,
            temperature: 0,
          }),
          signal: AbortSignal.timeout(requestTimeout),
        })
      } catch {
        return { ok: false, message: "Connection timed out or the provider is unreachable" }
      }
      if (response.status === 401 || response.status === 403) return { ok: false, message: "The API key was rejected" }
      if (response.status === 404) return { ok: false, message: "Model not found at this endpoint" }
      if (response.status === 400) return { ok: false, message: "The provider rejected the chat request" }
      if (!response.ok) return { ok: false, message: `Provider returned HTTP ${response.status}` }
      const body = await response.json().catch(() => undefined)
      const choices = Schema.decodeUnknownOption(Schema.Struct({ choices: Schema.Array(Schema.Unknown) }))(body)
      if (choices._tag === "None" || choices.value.choices.length === 0)
        return { ok: false, message: "The provider returned an unsupported response" }
      return { ok: true, message: "Connection succeeded" }
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
