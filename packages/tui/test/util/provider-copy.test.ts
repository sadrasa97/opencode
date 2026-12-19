import { expect, test } from "bun:test"
import {
  copyLabel,
  formatCopy,
  parsePasted,
  redactError,
  redactSecret,
  resolveCopyTarget,
  suggestProviderIdentity,
  type CopyTarget,
} from "../../src/util/provider-copy"

const values = { baseURL: "https://api.example.com/v1", apiKey: "sk-abcdefghijklmnop" }
const targets: CopyTarget[] = ["baseURL", "apiKey", "both", "json"]

test("each copy format contains exactly what it promises", () => {
  expect(formatCopy(values, "baseURL")).toBe(values.baseURL)
  expect(formatCopy(values, "apiKey")).toBe(values.apiKey)
  expect(formatCopy(values, "both")).toContain(`Base URL:\n${values.baseURL}`)
  expect(formatCopy(values, "both")).toContain(`API Key:\n${values.apiKey}`)
  const json = JSON.parse(formatCopy(values, "json"))
  expect(json).toEqual({ baseURL: values.baseURL, apiKey: values.apiKey })
  for (const target of targets) expect(copyLabel(target)).not.toContain(values.apiKey)
})

test("JSON is only used when explicitly selected", () => {
  expect(formatCopy(values, "both")).not.toContain('"baseURL"')
  expect(formatCopy(values, "json")).toContain('"baseURL"')
})

test("smart copy prefers an explicit target, then a focused field, then asks", () => {
  expect(resolveCopyTarget("baseURL", "apiKey")).toBe("apiKey")
  expect(resolveCopyTarget("apiKey", undefined)).toBe("apiKey")
  expect(resolveCopyTarget("baseURL", undefined)).toBe("baseURL")
  expect(resolveCopyTarget("model", undefined)).toBeUndefined()
  expect(resolveCopyTarget(undefined, undefined)).toBeUndefined()
})

test("secret display and errors never leak the key", () => {
  expect(redactSecret(values.apiKey)).not.toContain("abcdefghijkl")
  expect(redactSecret("")).toBe("not set")
  expect(redactError(new Error(`request failed for ${values.apiKey}`))).not.toContain(values.apiKey)
})

test("parsePasted extracts URL and key from mixed formats", () => {
  const urlOnly = parsePasted("https://api.example.com/v1")
  expect(urlOnly.baseURL).toBe("https://api.example.com/v1")
  expect(urlOnly.apiKey).toBeUndefined()

  const keyOnly = parsePasted("sk-abcdefghijklmnop1234")
  expect(keyOnly.baseURL).toBeUndefined()
  expect(keyOnly.apiKey).toBe("sk-abcdefghijklmnop1234")

  const bothLines = parsePasted("https://api.example.com/v1\nsk-abcdefghijklmnop1234")
  expect(bothLines.baseURL).toBe("https://api.example.com/v1")
  expect(bothLines.apiKey).toBe("sk-abcdefghijklmnop1234")

  const jsonFormat = parsePasted('{"baseURL":"https://api.example.com/v1","apiKey":"sk-abcdefghijklmnop1234"}')
  expect(jsonFormat.baseURL).toBe("https://api.example.com/v1")
  expect(jsonFormat.apiKey).toBe("sk-abcdefghijklmnop1234")

  const mixedCase = parsePasted('{"base_url":"https://api.example.com/v1","api_key":"sk-abcdefghijklmnop1234"}')
  expect(mixedCase.baseURL).toBe("https://api.example.com/v1")
  expect(mixedCase.apiKey).toBe("sk-abcdefghijklmnop1234")

  const withNoise = parsePasted("Base URL: https://api.example.com/v1\nAPI Key: sk-abcdefghijklmnop1234")
  expect(withNoise.baseURL).toBe("https://api.example.com/v1")
  expect(withNoise.apiKey).toBe("sk-abcdefghijklmnop1234")

  const empty = parsePasted("")
  expect(empty.baseURL).toBeUndefined()
  expect(empty.apiKey).toBeUndefined()
})

test("suggestProviderIdentity derives safe id and name from hostname", () => {
  const openai = suggestProviderIdentity("https://api.openai.com/v1")
  expect(openai.id).toBe("openai")
  expect(openai.name).toBe("openai")

  const custom = suggestProviderIdentity("https://my-provider.example.com/v1")
  expect(custom.id).toBe("my-provider")
  expect(custom.name).toBe("my-provider")

  const invalid = suggestProviderIdentity("not a url")
  expect(invalid.id).toBe("")
  expect(invalid.name).toBe("")
})
