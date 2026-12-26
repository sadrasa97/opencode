import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigProviderPlugin } from "@opencode/core/config/plugin/provider"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ProviderPlugins } from "@opencode/core/plugin/provider"
import { RahyarPlugin } from "@opencode/core/plugin/provider/rahyar"
import { Provider } from "@opencode/core/provider"
import { SharedCache } from "@opencode/core/shared-cache"
import { Document, Event, Info } from "@opencode/schema/config"
import { describe, expect } from "bun:test"
import { Effect, Schema } from "effect"
import { TestClock } from "effect/testing"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { IntegrationConnection } from "@opencode/core/integration/connection"
import { withEnv } from "../fixture/env"
import { advance, drain } from "../lib/clock"
import { eventually } from "../lib/eventually"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const providerID = Provider.ID.make("rahyar")
const integrationID = Integration.ID.make("rahyar")
const decode = Schema.decodeUnknownSync(Info)
const unset = { RAHYAR_API_KEY: undefined, RAHYAR_BASE_URL: undefined }
const defaultBaseURL = "https://rahyar.darkube.ir/v1"

type Reply = { readonly status: number; readonly body: unknown }

// A Rahyar-compatible API: its model route answers 401 without the key it issued, like the live service does. A
// second server on another port stands in for a base URL change, so a reload against the new URL is observable.
const api = Effect.acquireRelease(
  Effect.sync(() => {
    const state = {
      key: "sk-rah-test" as string | undefined,
      models: {
        status: 200,
        body: {
          object: "list",
          data: [
            { id: "gpt-test", object: "model", created: 1, owned_by: "openai" },
            { id: "house-model", object: "model", created: 2, owned_by: "rahyar" },
            { id: "meta-model", object: "model", created: 3, owned_by: "rahyar", context_length: 131_072, max_output_tokens: 8_192 },
            { id: "gpt-test", object: "model", created: 4 },
            { object: "model" },
          ],
        } as unknown,
      } as Reply,
      requests: [] as { readonly path: string; readonly headers: Headers }[],
    }
    const serve = (extra?: Reply) =>
      Bun.serve({
        port: 0,
        fetch: (request) => {
          const url = new URL(request.url)
          state.requests.push({ path: url.pathname, headers: request.headers })
          if (state.key && request.headers.get("authorization") !== `Bearer ${state.key}`)
            return Response.json(
              { error: { message: "Missing API key.", type: "invalid_request_error", code: "missing_api_key" } },
              { status: 401 },
            )
          if (url.pathname === "/v1/models") return Response.json((extra ?? state.models).body, { status: (extra ?? state.models).status })
          return Response.json({ error: { message: "not found" } }, { status: 404 })
        },
      })
    const server = serve()
    const other = serve({ status: 200, body: { data: [{ id: "other-url-model", object: "model" }] } })
    return { state, server, other, origin: server.url.origin, otherOrigin: other.url.origin }
  }),
  ({ server, other }) => Effect.promise(async () => {
    server.stop(true)
    other.stop(true)
  }),
)

const configure = Effect.fn(function* (providers?: unknown) {
  const config = yield* Config.Test
  yield* config.setEntries([
    new Document({
      type: "document",
      info: decode(providers ? { providers } : {}),
    }),
  ])
})

const install = Effect.fn(function* (options?: { readonly config?: boolean }) {
  const plugin = yield* Plugin.Service
  yield* RahyarPlugin.effect(yield* PluginHost.make(plugin, "test"))
  // Built-in provider plugins activate before config's, as they do in the app.
  if (options?.config) yield* ConfigProviderPlugin.Plugin.effect(yield* PluginHost.make(plugin, "test"))
})

const connect = Effect.fn(function* (key: string, metadata: Record<string, string> = {}) {
  const credentials = yield* Credential.Service
  yield* credentials.create({ integrationID, value: Credential.Key.make({ type: "key", key, metadata }) })
})

const modelIDs = Effect.gen(function* () {
  const models = yield* Model.Service
  return (yield* models.all())
    .filter((model) => model.providerID === providerID)
    .map((model): string => model.id)
    .toSorted()
})

const model = (id: string) =>
  Effect.gen(function* () {
    const models = yield* Model.Service
    return yield* eventually(models.get(providerID, Model.ID.make(id)), (found) => found !== undefined)
  })

describe("RahyarPlugin", () => {
  it.effect("is registered", () =>
    Effect.sync(() => expect(ProviderPlugins.map((item) => item.id)).toContain("opencode.provider.rahyar")),
  )

  it.effect("asks for the API key, with the URL field only when nothing else sets the URL", () =>
    withEnv(unset, () =>
      Effect.gen(function* () {
        const integrations = yield* Integration.Service
        const bus = yield* Bus.Service
        yield* configure()
        yield* install()

        // The official URL is the default, so the field is offered with it as a placeholder.
        expect((yield* integrations.get(integrationID))?.methods).toEqual([
          {
            type: "key",
            label: "Rahyar API key",
            form: [
              expect.objectContaining({
                key: "baseURL",
                placeholder: defaultBaseURL,
                pattern: "^https?://\\S+$",
              }),
            ],
          },
          { type: "env", names: ["RAHYAR_API_KEY"] },
        ])

        // Managed config that names the URL leaves only the key to ask for.
        yield* configure({ rahyar: { settings: { baseURL: "http://127.0.0.1:9/v1" } } })
        yield* bus.publish(Event.Updated, {})
        const methods = yield* eventually(
          integrations.get(integrationID).pipe(Effect.map((integration) => integration?.methods ?? [])),
          (list) => list[0]?.type === "key" && list[0].form === undefined,
        )
        expect(methods).toEqual([
          { type: "key", label: "Rahyar API key" },
          { type: "env", names: ["RAHYAR_API_KEY"] },
        ])
      }),
    ),
  )

  it.effect("discovers every listed model with exact IDs and safe defaults for unknown metadata", () =>
    withEnv(unset, () =>
      Effect.gen(function* () {
        const rahyar = yield* api
        const providers = yield* Provider.Service
        yield* configure({ rahyar: { settings: { baseURL: rahyar.origin + "/v1" } } })
        yield* connect("sk-rah-test")
        yield* install()

        const gpt = yield* model("gpt-test")
        expect(rahyar.state.requests[0]?.path).toBe("/v1/models")
        expect(rahyar.state.requests[0]?.headers.get("authorization")).toBe("Bearer sk-rah-test")
        expect(yield* providers.get(providerID)).toMatchObject({
          name: "Rahyar",
          integrationID,
          package: "@opencode/ai/providers/openai-compatible",
          activation: "enabled",
          settings: { baseURL: rahyar.origin + "/v1", provider: "rahyar" },
        })
        // The exact IDs the API returned, duplicates and metadata-less entries dropped, in API order.
        expect(yield* modelIDs).toEqual(["gpt-test", "house-model", "meta-model"])
        expect(gpt).toMatchObject({
          modelID: "gpt-test",
          name: "gpt-test",
          family: "openai",
          // No capability is inferred from a model's name: tools stay on, no image input is advertised.
          capabilities: { tools: true, input: ["text"], output: ["text"] },
        })
        expect(yield* model("house-model")).toMatchObject({ name: "house-model", family: "rahyar" })
        expect(yield* model("meta-model")).toMatchObject({
          limit: { context: 131_072, output: 8_192 },
        })
      }),
    ),
  )

  it.effect("parses compatible list formats and keeps models with partial metadata", () =>
    withEnv(unset, () =>
      Effect.gen(function* () {
        const rahyar = yield* api
        const models = yield* Model.Service
        rahyar.state.models = {
          status: 200,
          body: {
            data: [
              { id: "openrouter-id", owned_by: "openrouter", context_length: 200_000 },
              { id: { not: "a string" } },
              { id: "no-meta" },
              null,
              42,
            ],
          },
        }
        yield* configure({ rahyar: { settings: { baseURL: rahyar.origin + "/v1" } } })
        yield* connect("sk-rah-test")
        yield* install()

        expect(yield* model("openrouter-id")).toMatchObject({
          name: "openrouter-id",
          family: "openrouter",
          limit: { context: 200_000 },
        })
        expect(yield* model("no-meta")).toBeDefined()
        // Malformed entries are dropped, never crash discovery.
        expect((yield* models.all()).filter((model) => model.providerID === providerID)).toHaveLength(2)
      }),
    ),
  )

  it.effect("keeps the provider unlisted without a key, then discovers once one is saved", () =>
    withEnv(unset, () =>
      Effect.gen(function* () {
        const rahyar = yield* api
        const providers = yield* Provider.Service
        yield* configure({ rahyar: { settings: { baseURL: rahyar.origin + "/v1" } } })
        yield* install()

        // Rahyar answers every route without a key, so an unconfigured provider lists nothing.
        yield* drain
        expect(yield* providers.get(providerID)).toBeUndefined()
        expect(rahyar.state.requests).toHaveLength(0)

        yield* connect("sk-rah-test")
        expect(yield* model("gpt-test")).toBeDefined()
        expect(rahyar.state.requests[0]?.headers.get("authorization")).toBe("Bearer sk-rah-test")
      }),
    ),
  )

  it.effect("discovers from the environment key from the first request", () =>
    Effect.gen(function* () {
      const rahyar = yield* api
      yield* withEnv({ RAHYAR_API_KEY: "sk-rah-test", RAHYAR_BASE_URL: `${rahyar.origin}/v1` }, () =>
        Effect.gen(function* () {
          yield* configure()
          yield* install()

          expect(yield* model("gpt-test")).toBeDefined()
          // The env method is registered before the first discovery, so even that one sends the key.
          expect(rahyar.state.requests[0]?.path).toBe("/v1/models")
          expect(rahyar.state.requests[0]?.headers.get("authorization")).toBe("Bearer sk-rah-test")
        }),
      )
    }),
  )

  it.effect("uses a configured base URL and key before config's plugin applies them", () =>
    withEnv(unset, () =>
      Effect.gen(function* () {
        const rahyar = yield* api
        yield* configure({
          rahyar: { settings: { baseURL: `${rahyar.origin}/v1`, apiKey: "sk-rah-test" } },
        })
        yield* install()

        expect(yield* model("gpt-test")).toBeDefined()
        expect(rahyar.state.requests[0]?.path).toBe("/v1/models")
        expect(rahyar.state.requests[0]?.headers.get("authorization")).toBe("Bearer sk-rah-test")
        expect((yield* (yield* Provider.Service).get(providerID))?.settings?.baseURL).toBe(rahyar.origin + "/v1")
      }),
    ),
  )

  it.effect("normalizes a base URL so requests never double the /v1 segment", () =>
    withEnv(unset, () =>
      Effect.gen(function* () {
        const rahyar = yield* api
        // Entered with a trailing slash and the version segment, as the docs and other clients write it.
        yield* configure({ rahyar: { settings: { baseURL: `${rahyar.origin}/v1/` } } })
        yield* connect("sk-rah-test")
        yield* install()

        expect(yield* model("gpt-test")).toBeDefined()
        expect(rahyar.state.requests[0]?.path).toBe("/v1/models")
        expect((yield* (yield* Provider.Service).get(providerID))?.settings?.baseURL).toBe(rahyar.origin + "/v1")
      }),
    ),
  )

  it.effect(
    "invalidates the cache when the key changes",
    () =>
      withEnv(unset, () =>
        Effect.gen(function* () {
          const rahyar = yield* api
          const models = yield* Model.Service
          yield* configure({ rahyar: { settings: { baseURL: rahyar.origin + "/v1" } } })
          yield* connect("sk-rah-test")
          yield* install()
          expect(yield* model("gpt-test")).toBeDefined()
          const before = rahyar.state.requests.length

          // A second key replaces the active one; discovery loads again for it, and its list replaces the first's.
          rahyar.state.models = {
            status: 200,
            body: { data: [{ id: "second-key-model", object: "model" }] },
          }
          // The service now answers with the rotated key, so the test's own credential must match it.
          rahyar.state.key = "sk-rah-second"
          yield* connect("sk-rah-second")
          yield* eventually(
            models.get(providerID, Model.ID.make("second-key-model")),
            (model) => model !== undefined,
          )
          expect(rahyar.state.requests.length).toBeGreaterThan(before)
          expect(rahyar.state.requests.at(-1)?.headers.get("authorization")).toBe("Bearer sk-rah-second")
        }),
      ),
    30_000,
  )

  it.effect(
    "invalidates the cache when the base URL changes",
    () =>
      withEnv(unset, () =>
        Effect.gen(function* () {
          const rahyar = yield* api
          const models = yield* Model.Service
          const bus = yield* Bus.Service
          yield* configure({ rahyar: { settings: { baseURL: `${rahyar.origin}/v1` } } })
          yield* connect("sk-rah-test")
          yield* install()
          expect(yield* model("gpt-test")).toBeDefined()

          // A new URL for the same key reloads discovery against it, and its list replaces the first's.
          yield* configure({ rahyar: { settings: { baseURL: `${rahyar.otherOrigin}/v1` } } })
          yield* bus.publish(Event.Updated, {})
          yield* eventually(
            models.get(providerID, Model.ID.make("other-url-model")),
            (listed) => listed !== undefined,
          )
          // The replacement is immediate once discovery lands, so a direct read already sees the old ID gone.
          expect(yield* models.get(providerID, Model.ID.make("gpt-test"))).toBeUndefined()
        }),
      ),
    30_000,
  )

  it.effect(
    "keeps the last model list through transient failures and recovers",
    () =>
      withEnv(unset, () =>
        Effect.gen(function* () {
          const rahyar = yield* api
          const models = yield* Model.Service
          const cache = yield* SharedCache.Service
          const integrations = yield* Integration.Service
          yield* configure({ rahyar: { settings: { baseURL: rahyar.origin + "/v1" } } })
          yield* connect("sk-rah-test")
          yield* install()
          expect(yield* model("gpt-test")).toBeDefined()

          // The plugin's own cache entry for the active credential, which its first discovery just filled. A
          // forced load under the same key re-fetches, so the failure and the recovery are observed exactly as
          // the plugin's own refresh would see them.
          const connection = yield* integrations.connection.active(integrationID)
          const key = `rahyar:${IntegrationConnection.key(connection)}:${SharedCache.fingerprint("sk-rah-test")}:${rahyar.origin}/v1`
          const fetch = HttpClient.HttpClient.pipe(
            Effect.flatMap((http) =>
              http.execute(
                HttpClientRequest.get(`${rahyar.origin}/v1/models`).pipe(HttpClientRequest.bearerToken("sk-rah-test")),
              ),
            ),
            Effect.flatMap(
              HttpClientResponse.schemaBodyJson(Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) })),
            ),
            Effect.map((body) => body.data.map((model) => ({ id: model.id }))),
          ).pipe(Effect.provide(FetchHttpClient.layer))

          // A 503 is transient: the cache retries it, then keeps the last good list instead of failing.
          rahyar.state.models = { status: 503, body: { error: { message: "unavailable" } } }
          const kept = yield* cache.get({ key, force: true, load: fetch })
          expect(kept.map((model) => model.id)).toEqual(["gpt-test", "house-model", "meta-model"])

          // The next catalog replaces it once the service answers again.
          rahyar.state.models = {
            status: 200,
            body: { object: "list", data: [{ id: "recovered-model", object: "model" }] },
          }
          const recovered = yield* cache.get({ key, force: true, load: fetch })
          expect(recovered.map((model) => model.id)).toEqual(["recovered-model"])
          // The provider still serves the catalog the plugin last applied.
          expect(yield* models.get(providerID, Model.ID.make("gpt-test"))).toBeDefined()
        }),
      ),
    30_000,
  )

  it.effect("keeps configured models and their metadata over discovery", () =>
    withEnv(unset, () =>
      Effect.gen(function* () {
        const rahyar = yield* api
        yield* configure({
          rahyar: {
            settings: { baseURL: `${rahyar.origin}/v1` },
            models: {
              "gpt-test": { name: "Pinned GPT", limit: { output: 1_000 }, capabilities: { tools: false } },
              "home-grown": { modelID: "house-model" },
            },
          },
        })
        yield* connect("sk-rah-test")
        yield* install({ config: true })

        const pinned = yield* model("gpt-test")
        expect(pinned).toMatchObject({
          name: "Pinned GPT",
          // The config overlay merges into Rahyar's defaults: only tools turn off, and an unset context keeps
          // Rahyar's default.
          capabilities: { tools: false, input: ["text", "image"], output: ["text"] },
          limit: { context: 200_000, output: 1_000 },
        })
        // A config model pointing at another model keeps its own name and routes to the target's ID.
        expect(yield* model("home-grown")).toMatchObject({ modelID: "house-model", name: "home-grown" })
        // Discovery lands asynchronously; wait for the models only it can add before comparing the whole list.
        expect(yield* model("house-model")).toBeDefined()
        expect(yield* model("meta-model")).toBeDefined()
        // Configured models survive the refresh even when the API does not list them.
        expect(yield* modelIDs).toEqual(["gpt-test", "home-grown", "house-model", "meta-model"])
      }),
    ),
    30_000,
  )

  it.effect(
    "survives malformed and empty catalogs without dropping the provider",
    () =>
      withEnv(unset, () =>
        Effect.gen(function* () {
          const rahyar = yield* api
          const models = yield* Model.Service
          yield* configure({ rahyar: { settings: { baseURL: rahyar.origin + "/v1" } } })
          yield* connect("sk-rah-test")
          yield* install()
          expect(yield* model("gpt-test")).toBeDefined()

          // An empty catalog is a valid answer: the provider stays, and the models the API no longer lists leave.
          // A new credential changes the discovery input, so the plugin re-discovers against the empty answer.
          rahyar.state.models = { status: 200, body: { object: "list", data: [] } }
          rahyar.state.key = "sk-rah-empty"
          yield* connect("sk-rah-empty")
          yield* eventually(
            models.get(providerID, Model.ID.make("gpt-test")),
            (listed) => listed === undefined,
          )
          expect(yield* modelIDs).toEqual([])

          // A malformed body is a failure, not a crash. The credential stays, so the cache's retries expire its
          // freshness window and re-fetch: the failure keeps the last good value, which is the empty list, and the
          // provider stays registered.
          rahyar.state.models = { status: 200, body: "<html>not json</html>" }
          const before = rahyar.state.requests.length
          yield* TestClock.adjust("10 minutes")
          yield* advance(() => rahyar.state.requests.length - before >= 4)
          yield* drain
          expect(yield* modelIDs).toEqual([])
          const provider = yield* Provider.Service
          expect((yield* provider.get(providerID))?.name).toBe("Rahyar")
        }),
      ),
    30_000,
  )

  it.effect(
    "does not list models for a rejected key and asks for a new one",
    () =>
      withEnv(unset, () =>
        Effect.gen(function* () {
          const rahyar = yield* api
          yield* configure({ rahyar: { settings: { baseURL: rahyar.origin + "/v1" } } })
          yield* connect("sk-rah-test")
          yield* install()
          expect(yield* model("gpt-test")).toBeDefined()
          const before = rahyar.state.requests.length

          // The service rotates its key: discovery fails with 401, which is not transient, so the cache keeps the
          // last good list for its freshness window.
          rahyar.state.key = "sk-rah-rotated"
          yield* advance(() => rahyar.state.requests.length - before >= 1)
          yield* drain
          expect(yield* model("gpt-test")).toBeDefined()

          // A credential matching the new key becomes active and brings the models back.
          yield* connect("sk-rah-rotated")
          // Wait for the request that carries the rotated key, not for the model: the cache still serves the last
          // good list after the 401, so the model check passes before the new fetch even runs.
          yield* advance(() => rahyar.state.requests.some((request) => request.headers.get("authorization") === "Bearer sk-rah-rotated"))
          yield* drain
          expect(yield* model("gpt-test")).toBeDefined()
          expect(rahyar.state.requests.at(-1)?.headers.get("authorization")).toBe("Bearer sk-rah-rotated")
        }),
      ),
    30_000,
  )

  it.effect(
    "never exposes the key in the provider or model state",
    () =>
      withEnv(unset, () =>
        Effect.gen(function* () {
          const rahyar = yield* api
          const providers = yield* Provider.Service
          const models = yield* Model.Service
          yield* configure({ rahyar: { settings: { baseURL: rahyar.origin + "/v1" } } })
          // The mock answers every key it is given, so the test's own key is the one discovery must carry.
          rahyar.state.key = "sk-rah-secret"
          yield* connect("sk-rah-secret")
          yield* install()
          yield* model("gpt-test")
          // A periodic refresh runs too, so several requests must all carry the key and nowhere else.
          yield* drain

          const provider = yield* providers.get(providerID)
          expect(JSON.stringify(provider)).not.toContain("sk-rah-secret")
          expect(JSON.stringify(yield* models.all())).not.toContain("sk-rah-secret")
          // The key travels only as the bearer header of the request to the configured endpoint.
          expect(rahyar.state.requests.every((request) => request.path === "/v1/models")).toBe(true)
        }),
      ),
    30_000,
  )

  it.live(
    "discovers the live Rahyar catalog when RAHYAR_LIVE_API_KEY is set",
    () =>
      withEnv({ RAHYAR_API_KEY: process.env.RAHYAR_LIVE_API_KEY }, () =>
        Effect.gen(function* () {
          const key = process.env.RAHYAR_LIVE_API_KEY
          if (!key) return
          const models = yield* Model.Service
          yield* configure()
          yield* install()

          const listed = yield* eventually(
            models.all(),
            (all) => all.some((model) => model.providerID === providerID),
          )
          const rahyar = listed.filter((model) => model.providerID === providerID)
          // Every model the live API lists is registered under its exact ID.
          const response = yield* Effect.promise(
            () =>
              fetch(`${defaultBaseURL}/models`, { headers: { authorization: `Bearer ${key}` } }).then(
                (r) => r.json() as Promise<{ data: Array<{ id: string }> }>,
              ),
          )
          const ids = response.data.map((model) => model.id).toSorted()
          expect(rahyar.map((model) => String(model.id)).toSorted()).toEqual(ids)
          expect(ids.length).toBeGreaterThan(0)
        }),
      ),
    30_000,
  )
})

