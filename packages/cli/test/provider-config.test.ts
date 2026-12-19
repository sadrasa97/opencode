import { expect, test } from "bun:test"
import path from "path"
import { tmpdir } from "./fixture/tmpdir"
import {
  buildProviderEntry,
  create,
  mergeProviderEntry,
  parseModelList,
  redact,
  validateBaseURL,
  validateProviderID,
} from "../src/config/provider"

const input = {
  id: "my-provider",
  name: "My AI Provider",
  baseURL: "https://api.example.com/v1",
  models: [{ id: "qwen-model", name: "Qwen Model", context: 128000, output: 8192 }],
}

test("validates provider IDs and base URLs", () => {
  expect(validateProviderID("my-provider")).toBeUndefined()
  expect(validateProviderID("my.provider_2")).toBeUndefined()
  expect(validateProviderID("bad/id")).toBeString()
  expect(validateProviderID("")).toBeString()
  expect(validateBaseURL("https://api.example.com/v1")).toBeUndefined()
  expect(validateBaseURL("api.example.com/v1")).toBeString()
  expect(validateBaseURL("https://user:pass@api.example.com/v1")).toBeString()
  expect(validateBaseURL("ftp://api.example.com/v1")).toBeString()
})

test("builds a config entry with no secret and the native package", () => {
  const entry = buildProviderEntry(input) as any
  expect(entry.package).toBe("@opencode/ai/providers/openai-compatible")
  expect(entry.settings.baseURL).toBe(input.baseURL)
  expect(entry.models["qwen-model"]).toMatchObject({
    name: "Qwen Model",
    limit: { context: 128000, output: 8192 },
  })
  expect(JSON.stringify(entry)).not.toContain("sk-")
  expect(entry.apiKey).toBeUndefined()
})

test("merging preserves existing models and unrelated settings", () => {
  const existing = {
    name: "Old",
    package: "@opencode/ai/providers/openai-compatible",
    identity: "acme",
    settings: { baseURL: "https://old.example.com/v1", timeout: 1000 },
    models: { old: { name: "Old model" }, shared: { name: "Before" } },
  }
  const merged = mergeProviderEntry(existing, buildProviderEntry(input) as any, false) as any
  expect(merged.identity).toBe("acme")
  expect(merged.settings.timeout).toBe(1000)
  expect(merged.settings.baseURL).toBe(input.baseURL)
  expect(Object.keys(merged.models).sort()).toEqual(["old", "qwen-model", "shared"])
  expect(merged.models.shared.name).toBe("Before")
  const replaced = mergeProviderEntry(existing, buildProviderEntry(input) as any, true) as any
  expect(Object.keys(replaced.models)).toEqual(["qwen-model"])
})

test("parses model lists without trusting malformed or duplicate entries", () => {
  const models = parseModelList({
    data: [{ id: "a", name: "A" }, { id: "a" }, { name: "no id" }, "nonsense", { id: 4 }],
  })
  expect(models).toEqual([{ id: "a", name: "A" }])
  expect(() => parseModelList({ objects: [] })).toThrow()
})

test("redacts keys completely from display", () => {
  expect(redact("sk-abcdefghijklmnop")).not.toContain("abcdefghijkl")
  expect(redact("abc")).toBe("****")
})

test("adds a provider without changing unrelated configuration or comments", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "opencode.jsonc")
  await Bun.write(
    file,
    `{
  "$schema": "https://opencode.ai/config.json",
  // keep this comment
  "model": "anthropic/claude-sonnet-5-5",
  "mcp": { "servers": { "context7": { "type": "remote", "url": "https://mcp.example.com" } } },
  "plugin": ["my-plugin"],
  "provider": { "openai": { "models": { "gpt": {} } } }
}
`,
  )
  const service = create(file, path.join(directory.path, "locks"))
  const summary = await service.add(input)
  expect(summary).toMatchObject({ id: "my-provider", name: input.name, baseURL: input.baseURL })
  const text = await Bun.file(file).text()
  expect(text).toContain("// keep this comment")
  expect(text).toContain('"anthropic/claude-sonnet-5-5"')
  expect(text).toContain("context7")
  expect(text).toContain("my-plugin")
  expect(text).toContain('"gpt"')
  expect(text).not.toContain("sk-")
})

test("adding the same provider twice merges models and never duplicates the key", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "opencode.json")
  const service = create(file, path.join(directory.path, "locks"))
  await service.add(input)
  await service.add({
    ...input,
    models: [{ id: "second", name: "Second" }],
  })
  const listed = await service.list()
  expect(listed).toHaveLength(1)
  expect([...listed[0]!.models].sort()).toEqual(["qwen-model", "second"])
})

test("removing a provider leaves other providers and settings intact", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "opencode.json")
  const service = create(file, path.join(directory.path, "locks"))
  await service.add(input)
  await service.add({ ...input, id: "other-provider", name: "Other" })
  await service.remove("my-provider")
  const listed = await service.list()
  expect(listed.map((item) => item.id)).toEqual(["other-provider"])
  const text = await Bun.file(file).text()
  expect(text).toContain("other-provider")
  expect(text).toContain("$schema")
})

test("rejects built-in provider IDs unless explicitly allowed", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "opencode.json")
  const service = create(file, path.join(directory.path, "locks"))
  await expect(service.add({ ...input, id: "openai" })).rejects.toThrow()
  await service.add({ ...input, id: "openai", allowBuiltin: true })
  expect((await service.list()).map((item) => item.id)).toEqual(["openai"])
})
