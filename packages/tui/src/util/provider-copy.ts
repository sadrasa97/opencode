/** Copy targets for provider connection details. `undefined` means the caller must ask the user. */
export type CopyTarget = "baseURL" | "apiKey" | "both" | "json"

export interface CopyValues {
  readonly baseURL: string
  readonly apiKey: string
}

/** Fields a user can focus, mapped to the value a smart copy should take from that field. */
export const fieldTargets: Readonly<Partial<Record<string, CopyTarget>>> = {
  baseurl: "baseURL",
  url: "baseURL",
  apikey: "apiKey",
  key: "apiKey",
}

/**
 * Choose what to copy. An explicit action always wins; a focused field wins next; otherwise the caller shows a menu.
 * Never defaults to a credential when the target is ambiguous.
 */
export function resolveCopyTarget(focused: string | undefined, explicit: CopyTarget | undefined): CopyTarget | undefined {
  if (explicit) return explicit
  if (!focused) return undefined
  return fieldTargets[focused.toLowerCase()]
}

export function formatCopy(values: CopyValues, target: CopyTarget): string {
  if (target === "baseURL") return values.baseURL
  if (target === "apiKey") return values.apiKey
  if (target === "json")
    return JSON.stringify({ baseURL: values.baseURL, apiKey: values.apiKey }, null, 2)
  return `Base URL:\n${values.baseURL}\n\nAPI Key:\n${values.apiKey}`
}

/** Notification text. Deliberately never includes the secret itself. */
export function copyLabel(target: CopyTarget): string {
  if (target === "baseURL") return "Copied base URL"
  if (target === "apiKey") return "Copied API key"
  if (target === "json") return "Copied base URL and API key as JSON"
  return "Copied base URL and API key"
}

/** Show just enough of a key to recognize which one is configured, without disclosing it. */
export function redactSecret(value: string): string {
  if (!value) return "not set"
  if (value.length <= 4) return "••••"
  return `${value.slice(0, 2)}••••${value.slice(-2)}`
}

/** Error text safe to display or log; no key material can reach it. */
export function redactError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.replace(/\bsk-[A-Za-z0-9][A-Za-z0-9_-]{4,}\b/g, "sk-[redacted]")
}

/**
 * Parse pasted content to extract baseURL and apiKey when both are present.
 * Supports several common formats:
 *   - Raw URL + key on separate lines
 *   - JSON with "baseURL"/"apiKey" or "base_url"/"api_key"
 *   - "URL: https://..." and "Key: sk-..." patterns
 */
export function parsePasted(text: string): { baseURL?: string; apiKey?: string } {
  const trimmed = text.trim()
  if (!trimmed) return {}

  // Try JSON first
  try {
    const json = JSON.parse(trimmed)
    const baseURL = json.baseURL || json.base_url
    const apiKey = json.apiKey || json.api_key
    if (baseURL || apiKey) return { baseURL, apiKey }
  } catch {
    // Not JSON; try plain text
  }

  // Extract any HTTP(S) URL
  const urlMatch = trimmed.match(/https?:\/\/[^\s"'<>\n]+/)
  const baseURL = urlMatch ? urlMatch[0] : undefined

  // Look for API key patterns (sk-, ghp_, sk-ant-, etc.)
  const keyMatch = trimmed.match(/\b(sk-[A-Za-z0-9][A-Za-z0-9_-]{10,}|sk-ant-[A-Za-z0-9][A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{36,}|AIza[A-Za-z0-9_-]{35})\b/)
  const apiKey = keyMatch ? keyMatch[0] : undefined

  // Only return if we found something
  if (baseURL || apiKey) return { baseURL, apiKey }
  return {}
}

/** Derive a safe provider ID and display name from a base URL hostname. */
export function suggestProviderIdentity(baseURL: string): { id: string; name: string } {
  let host = ""
  try {
    host = new URL(baseURL).hostname
  } catch {
    return { id: "", name: "" }
  }
  // api.openai.com -> openai; my-provider.example.com -> my-provider
  // Skip common prefixes like "api", "www", "app", etc.
  const parts = host.replace(/^www\./, "").split(".")
  let label = parts[0] ?? ""
  if (parts.length >= 2 && ["api", "app", "gateway", "service"].includes(label.toLowerCase())) {
    label = parts[1] ?? label
  }
  const id = label.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64)
  if (!id || /^[a-z0-9]$/.test(id)) return { id, name: label }
  return { id, name: label }
}
