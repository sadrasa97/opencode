import { define } from "@opencode/plugin/effect/plugin"
import { Form } from "@opencode/schema/form"
import { Effect, Option, Schema, Stream } from "effect"
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
import { App } from "../../app.js"
import { Config } from "../../config.js"
import { Integration } from "../../integration.js"
import { IntegrationConnection } from "../../integration/connection.js"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { SharedCache } from "../../shared-cache.js"
import type { PluginInternal } from "../internal.js"
import { configuredAPIKey, foldProvider } from "./configured.js"
import { fingerprint, gatewayURL } from "./gateway.js"
import { ProviderRefresh } from "./refresh.js"

const providerID = Provider.ID.make("rahyar")
const integrationID = Integration.ID.make("rahyar")
const modelPackage = "@opencode/ai/providers/openai-compatible"
// Rahyar's own documentation names the key and URL variables this way.
const keyEnv = ["RAHYAR_API_KEY"]
const baseURLEnv = "RAHYAR_BASE_URL"
const defaultBaseURL = "https://rahyar.darkube.ir/v1"
// The OpenAI-compatible package appends `/chat/completions` to the provider's `baseURL`, so the URL stops before
// that segment: a URL entered with it still names the same API. The rest of the URL, `/v1` included, is kept, so
// chat requests go to `<baseURL>/chat/completions` and never double the version segment.
const chatPath = "/chat/completions"

const Count = Schema.optional(Schema.NullOr(Schema.Int))
// One entry of a model list. Rahyar answers the OpenAI shape, and compatible gateways answer Open Router's and
// LiteLLM's; every field but the ID is optional, so a model with no metadata is never discarded.
const Listed = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  owned_by: Schema.optional(Schema.NullOr(Schema.String)),
  created: Count,
  context_length: Count,
  context_window: Count,
  max_context_length: Count,
  max_model_len: Count,
  max_input_tokens: Count,
  max_output_tokens: Count,
  max_completion_tokens: Count,
  top_provider: Schema.optional(Schema.NullOr(Schema.Struct({ context_length: Count }))),
  architecture: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        input_modalities: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
        output_modalities: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
      }),
    ),
  ),
  supported_parameters: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
})
type Listed = typeof Listed.Type
const decodeListed = Schema.decodeUnknownOption(Listed)
// A bare array of IDs or `{id}` entries, for a host that answers with one.
const Bare = Schema.Array(Schema.Union([Schema.NonEmptyString, Schema.Struct({ id: Schema.NonEmptyString })]))
const List = Schema.Union([Schema.Struct({ data: Schema.Array(Schema.Unknown) }), Bare])

const baseURLField = Form.StringField.make({
  type: "string",
  key: "baseURL",
  title: "Rahyar API URL, for a proxy or self-hosted deployment",
  description: "The Rahyar API base URL",
  placeholder: defaultBaseURL,
  pattern: "^https?://\\S+$",
})

export const RahyarPlugin = define({
  id: "opencode.provider.rahyar",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Effect.serviceOption(Config.Service)
    const providers = yield* Provider.Service
    const cache = yield* SharedCache.Service
    const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
    const readConfigured = Effect.fnUntraced(function* () {
      const entries = Option.isSome(config) ? yield* config.value.entries() : []
      return {
        ...foldProvider(entries, providerID),
        // Their IDs, and the model each one names, so a model config keeps its own metadata.
        models: new Map(
          entries.flatMap((entry) =>
            entry.type === "document"
              ? Object.entries(entry.info.providers?.[providerID]?.models ?? {}).map(
                  ([id, model]) => [id, model.modelID ?? id] as const,
                )
              : [],
          ),
        ),
      }
    })
    const configured = yield* readConfigured()
    // Chat requests send the catalog provider's headers and fall back to its `settings.apiKey` without a connection.
    // Config's own plugin puts them there only after this one starts, so until then they come from config directly.
    const requestAuth = Effect.fnUntraced(function* () {
      const provider = yield* providers.get(providerID)
      return {
        headers: provider?.headers ?? configured.headers ?? {},
        apiKey:
          configured.env.map((name) => process.env[name]).find(Boolean) ??
          configuredAPIKey(provider?.settings) ??
          configuredAPIKey(configured.settings),
      }
    })

    // Registered before the first discovery, so it already sees a key from Rahyar's env variables.
    yield* ctx.integration.transform((editor) => {
      editor.update(integrationID, (integration) => {
        integration.name = "Rahyar"
      })
      editor.method.update({
        integrationID,
        method: {
          type: "key",
          label: "Rahyar API key",
          // A URL from config or the environment is used instead, so the form would only collect an ignored value.
          // Without one, the field's default is the official Rahyar API.
          form:
            gatewayURL(configured.settings?.baseURL ?? process.env[baseURLEnv], chatPath) === undefined
              ? Form.Fields.make([baseURLField])
              : undefined,
        },
      })
      editor.method.update({ integrationID, method: { type: "env", names: keyEnv } })
    })

    const discovered = yield* ProviderRefresh.start({
      integrationID,
      initial: undefined as
        | { readonly key: string; readonly baseURL: string; readonly models: readonly Discovered[] }
        | undefined,
      active: ctx.integration.connection.active(integrationID),
      reload: ctx.provider.reload(),
      load: Effect.fn("RahyarPlugin.load")(function* (current, options) {
        // The connection is the one requests use: a saved key first, then the integration's env variables, which
        // include a configured provider's `env` list.
        const connection = yield* ctx.integration.connection.active(integrationID)
        const request = yield* requestAuth()
        // Config overlays the provider's settings after this plugin, so it also wins for discovery. A saved key
        // carries the URL it was connected with as metadata; the environment comes next. Without any of them the
        // official URL stands in, but only for a connection: the default URL alone must never trigger a request.
        const saved = connection
          ? yield* ctx.integration.connection
              .resolve(connection)
              .pipe(Effect.orElseSucceed(() => undefined))
          : undefined
        const apiKey = saved?.type === "key" ? saved.key : request.apiKey
        const baseURL =
          gatewayURL(configured.settings?.baseURL, chatPath) ??
          gatewayURL(saved?.type === "key" ? saved.metadata?.baseURL : undefined, chatPath) ??
          gatewayURL(process.env[baseURLEnv], chatPath) ??
          (connection ? gatewayURL(defaultBaseURL, chatPath) : undefined)
        // Without a key or a URL every request Rahyar answers would fail, so an unconfigured provider lists nothing.
        if (!baseURL || !apiKey) return { connection, value: undefined, poll: false }
        // A new key or base URL changes `key`, so the shared cache invalidates on credential changes on its own.
        const key = `rahyar:${IntegrationConnection.key(connection) ?? "settings"}:${fingerprint(apiKey)}:${baseURL}`
        const previous = current?.key === key ? current : undefined
        // The shared cache keeps the last good list through transient failures and retries them.
        const models = yield* cache
          .get({ key, ...options, load: fetchModels(http, baseURL, apiKey, ctx.app) })
          .pipe(Effect.orElseSucceed(() => previous?.models))
        if (!models) return { connection, value: previous, poll: true }
        return { connection, value: { key, baseURL, models }, poll: true }
      }),
    })

    const inputs = Effect.fnUntraced(function* () {
      const request = yield* requestAuth()
      const connection = yield* ctx.integration.connection.active(integrationID)
      return [
        gatewayURL(configured.settings?.baseURL, chatPath),
        IntegrationConnection.key(connection),
        fingerprint(request.apiKey),
        fingerprint(JSON.stringify(request.headers)),
      ].join(":")
    })
    const watched = { inputs: yield* inputs(), models: JSON.stringify([...configured.models]) }
    // Config's own plugin applies the provider's headers, key and env variables after this one starts, and again after
    // each config change, so discovery follows the catalog as well as the config.
    yield* ctx.event.subscribe({ types: ["config.updated", "provider.updated", "integration.updated"] }).pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          Object.assign(configured, yield* readConfigured())
          const models = JSON.stringify([...configured.models])
          if (models !== watched.models) {
            watched.models = models
            yield* ctx.provider.reload()
          }
          const next = yield* inputs()
          if (next === watched.inputs) return
          watched.inputs = next
          yield* ctx.integration.reload()
          yield* discovered.refresh
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

    yield* ctx.provider.transform((editor) => {
      const state = discovered.current
      if (!state) return
      editor.update(providerID, (provider) => {
        provider.name = "Rahyar"
        provider.integrationID = integrationID
        provider.package = modelPackage
        provider.activation = "enabled"
        provider.settings = { ...provider.settings, baseURL: state.baseURL, provider: providerID }
      })
      const ids = new Map([...state.models.map((model) => [model.id, model.id] as const), ...configured.models])
      for (const [id, target] of ids) {
        const listed = state.models.find((model) => model.id === id)
        editor.models.update(providerID, id, (model) => {
          model.modelID = Model.ID.make(target)
          model.name = listed?.name ?? id
          if (listed?.ownedBy) model.family = Model.Family.make(listed.ownedBy)
          // Rahyar reports no capabilities, so nothing is inferred from a model's name: tools stay on, as the
          // OpenAI-compatible default has them, and no input modality is advertised beyond text. A model config
          // keeps its own capabilities when it names this model.
          if (!configured.models.has(id))
            model.capabilities = { tools: true, input: ["text"], output: ["text"] }
          if (listed?.context) model.limit.context = listed.context
          if (listed?.output) model.limit.output = listed.output
        })
      }
      // A successful refresh replaces the list: an ID the API no longer returns leaves, unless config names it.
      for (const [id] of editor.get(providerID)?.models ?? []) {
        if (!state.models.some((model) => model.id === id) && !configured.models.has(id))
          editor.models.remove(providerID, id)
      }
    })
  }),
} satisfies PluginInternal.InternalPlugin)

type Discovered = {
  readonly id: string
  readonly name?: string
  readonly ownedBy?: string
  readonly context?: number
  readonly output?: number
}

function fetchModels(http: HttpClient.HttpClient, baseURL: string, apiKey: string, app: App.Info) {
  // The base URL ends in its version segment, so the list is one segment below it. A proxy or self-hosted
  // deployment may serve the list at the base URL's own `/models` instead; the first spelling that answers wins.
  const get = (path: string) =>
    http
      .execute(
        HttpClientRequest.get(`${baseURL}${path}`).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.setHeader("User-Agent", App.useragent(app)),
          HttpClientRequest.bearerToken(apiKey),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(List)),
        Effect.timeout("15 seconds"),
      )
  const versioned = baseURL.endsWith("/v1") ? "/models" : "/v1/models"
  const bare = baseURL.endsWith("/v1") ? "/v1/models" : "/models"
  return get(versioned).pipe(
    Effect.catch((error) =>
      // A host that serves the list only at the other spelling answers 404 for this one.
      HttpClientError.isHttpClientError(error) &&
      error.reason._tag === "StatusCodeError" &&
      error.reason.response.status === 404
        ? get(bare)
        : Effect.fail(error),
    ),
    Effect.map(parseList),
  )
}

// One model per ID, in the order the API listed them: a host that lists an ID twice keeps its first entry's metadata.
function parseList(body: Schema.Schema.Type<typeof List>): readonly Discovered[] {
  const data = "data" in body ? body.data : body
  const found = new Map<string, Discovered>()
  for (const raw of data) {
    const decoded = typeof raw === "string" ? Listed.make({ id: raw }) : Option.getOrUndefined(decodeListed(raw))
    if (!decoded || found.has(decoded.id)) continue
    found.set(decoded.id, {
      id: decoded.id,
      ...(decoded.name ? { name: decoded.name } : {}),
      ...(decoded.owned_by ? { ownedBy: decoded.owned_by } : {}),
      ...(contextLength(decoded) ? { context: contextLength(decoded) } : {}),
      ...(maxOutput(decoded) ? { output: maxOutput(decoded) } : {}),
    })
  }
  return [...found.values()]
}

const contextLength = (model: Listed) =>
  model.context_length ??
  model.context_window ??
  model.max_context_length ??
  model.max_model_len ??
  model.top_provider?.context_length ??
  model.max_input_tokens ??
  undefined

const maxOutput = (model: Listed) => model.max_output_tokens ?? model.max_completion_tokens ?? undefined
