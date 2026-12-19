import { useClient } from "../context/client"
import { useClipboard } from "../context/clipboard"
import { useData } from "../context/data"
import { useDialog } from "../ui/dialog"
import { DialogPrompt, type DialogPromptAction } from "../ui/dialog-prompt"
import { DialogSelect } from "../ui/dialog-select"
import { useToast } from "../ui/toast"
import { useConfig, type ProviderSummary } from "../config"
import { useLocation } from "../context/location"
import { createSignal, onMount } from "solid-js"
import {
  copyLabel,
  formatCopy,
  parsePasted,
  redactError,
  redactSecret,
  resolveCopyTarget,
  suggestProviderIdentity,
  type CopyTarget,
} from "../util/provider-copy"

type Action = "name" | "id" | "baseURL" | "apiKey" | "models" | "discover" | "test" | "paste" | "manage" | "save" | "back"

export function DialogProviderAdd(props: { initial?: ProviderSummary; onDone?: () => void }) {
  const dialog = useDialog()
  const config = useConfig()
  const client = useClient()
  const toast = useToast()
  const clipboard = useClipboard()
  const data = useData()
  const location = useLocation().ref ?? data.location.default()
  const host = config.providers

  const [name, setName] = createSignal(props.initial?.name ?? "")
  const [id, setID] = createSignal(props.initial?.id ?? "")
  const [baseURL, setBaseURL] = createSignal(props.initial?.baseURL ?? "")
  const [apiKey, setAPIKey] = createSignal("")
  const [models, setModels] = createSignal(props.initial?.models.join(", ") ?? "")
  const [focused, setFocused] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)
  const [status, setStatus] = createSignal<string>()

  if (!host) {
    return (
      <DialogSelect
        title="Add custom provider"
        options={[{ title: "Unavailable", value: "none", description: "Config updates are not available in this client" }]}
        onSelect={() => dialog.clear()}
      />
    )
  }
  // A separate const so the definite assignment flows into the closures below.
  const hostControl = host

  const close = () => {
    props.onDone?.()
    dialog.clear()
  }

  const checkClipboard = async () => {
    try {
      const content = await clipboard.read()
      if (!content) return
      const parsed = parsePasted(content.data)
      let updated = false
      // Last paste wins for the field it provides; leave other fields untouched.
      // This handles users copying URL first, then key, or vice versa.
      if (parsed.baseURL && parsed.baseURL !== baseURL()) {
        setBaseURL(parsed.baseURL)
        updated = true
        // Auto-suggest name and ID from the hostname if they are still empty.
        const suggested = suggestProviderIdentity(parsed.baseURL)
        if (suggested.id && !id()) setID(suggested.id)
        if (suggested.name && !name()) setName(suggested.name)
      }
      if (parsed.apiKey && parsed.apiKey !== apiKey()) {
        setAPIKey(parsed.apiKey)
        updated = true
      }
      if (updated) {
        const parts = [parsed.baseURL ? "base URL" : "", parsed.apiKey ? "API key" : ""].filter(Boolean)
        toast.show({ variant: "success", message: `Detected ${parts.join(" and ")} from clipboard` })
        setStatus("Auto-filled from clipboard")
      }
    } catch {
      // Clipboard unavailable; that's fine
    }
  }

  const menu = () =>
    dialog.replace(() => (
      <DialogSelect
        title={props.initial ? `Edit ${props.initial.id}` : "Add custom provider"}
        description={status()}
        options={[
          { title: "Provider name", value: "name" as Action, footer: name() || "Required" },
          { title: "Provider ID", value: "id" as Action, footer: id() || "Required" },
          { title: "Base URL", value: "baseURL" as Action, footer: baseURL() || "Required" },
          { title: "API key", value: "apiKey" as Action, footer: redactSecret(apiKey()) },
          { title: "Models", value: "models" as Action, footer: modelIDs().length ? `${modelIDs().length} configured` : "Required" },
          { title: "Discover models", value: "discover" as Action, description: "Read /models from the endpoint" },
          { title: "Test connection", value: "test" as Action, description: "Send one minimal chat request" },
          { title: "Paste from clipboard", value: "paste" as Action, description: "Auto-detect URL and key" },
          { title: "Copy base URL", value: "copy:baseURL" as Action },
          { title: "Copy API key", value: "copy:apiKey" as Action },
          { title: "Copy both", value: "copy:both" as Action },
          { title: "Copy as JSON", value: "copy:json" as Action },
          { title: "Smart copy", value: "copy:smart" as Action, description: "Copy the focused field, or choose" },
          { title: props.initial ? "Save provider" : "Add provider", value: "save" as Action },
          { title: "Manage custom providers", value: "manage" as Action },
          { title: "Cancel", value: "back" as Action },
        ]}
        onSelect={(option) => void run(option.value)}
        onCancel={close}
      />
    ))

  const modelIDs = () =>
    models()
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter(Boolean)

  async function copy(target: CopyTarget) {
    const values = { baseURL: baseURL(), apiKey: apiKey() }
    if (target === "apiKey" && !values.apiKey) {
      setStatus("Enter an API key first")
      toast.show({ variant: "warning", message: "Enter an API key first" })
      return menu()
    }
    if ((target === "both" || target === "json") && !values.apiKey) {
      setStatus("Enter an API key to copy both values")
      toast.show({ variant: "warning", message: "Enter an API key to copy both values" })
      return menu()
    }
    if (target === "baseURL" && !values.baseURL) {
      setStatus("Enter a base URL first")
      toast.show({ variant: "warning", message: "Enter a base URL first" })
      return menu()
    }
    try {
      await clipboard.write(formatCopy(values, target))
      setStatus(copyLabel(target))
      toast.show({ variant: "success", message: copyLabel(target) })
    } catch {
      setStatus("Clipboard is unavailable")
      toast.show({ variant: "error", message: "Clipboard is unavailable" })
    }
    menu()
  }

  function smartCopy() {
    const target = resolveCopyTarget(focused(), undefined)
    if (target) return void copy(target)
    type CopyChoice = CopyTarget | "cancel"
    dialog.replace(() => (
      <DialogSelect
        title="Copy what?"
        options={[
          { title: "Base URL", value: "baseURL" as CopyChoice },
          { title: "API key", value: "apiKey" as CopyChoice },
          { title: "Both, readable", value: "both" as CopyChoice },
          { title: "Both, JSON", value: "json" as CopyChoice },
          { title: "Cancel", value: "cancel" as CopyChoice },
        ]}
        onSelect={(option) => {
          if (option.value === "cancel") return menu()
          return void copy(option.value as CopyTarget).then(menu)
        }}
        onCancel={menu}
      />
    ))
  }

  const actions = (): DialogPromptAction[] => [
    { title: "Copy base URL", command: "dialog.provider.copy_base_url", onTrigger: () => void copy("baseURL") },
    { title: "Copy API key", command: "dialog.provider.copy_api_key", onTrigger: () => void copy("apiKey") },
    { title: "Copy both", command: "dialog.provider.copy_both", onTrigger: () => void copy("both") },
    { title: "Copy JSON", command: "dialog.provider.copy_json", onTrigger: () => void copy("json") },
  ]

  function edit(field: Action, title: string, placeholder: string, value: string, apply: (next: string) => void) {
    setFocused(field)
    dialog.replace(() => (
      <DialogPrompt
        title={title}
        placeholder={placeholder}
        value={value}
        actions={actions()}
        onCancel={menu}
        onConfirm={(next) => {
          apply(next)
          menu()
        }}
      />
    ))
  }

  async function discover() {
    if (!baseURL()) return setStatus("Enter a base URL first")
    setBusy(true)
    setStatus("Discovering models…")
    try {
      const found = await hostControl.discover(baseURL(), apiKey() || undefined)
      if (found.length > 0) setModels(found.map((model) => model.id).join(", "))
      setStatus(found.length ? `Discovered ${found.length} model(s)` : "No models returned; enter them manually")
    } catch (cause) {
      setStatus(redactError(cause))
      toast.show({ variant: "error", message: "Model discovery failed" })
    } finally {
      setBusy(false)
      menu()
    }
  }

  async function test() {
    if (!baseURL()) return setStatus("Enter a base URL first")
    if (!apiKey()) return setStatus("Enter an API key first")
    const model = modelIDs()[0]
    if (!model) return setStatus("Enter at least one model ID")
    setBusy(true)
    setStatus("Testing connection…")
    try {
      const result = await hostControl.test(baseURL(), apiKey(), model)
      setStatus(result.message)
      toast.show({ variant: result.ok ? "success" : "error", message: result.message })
    } catch (cause) {
      setStatus(redactError(cause))
      toast.show({ variant: "error", message: redactError(cause) })
    } finally {
      setBusy(false)
      menu()
    }
  }

  async function save() {
    if (busy()) return
    if (!name() || !id() || !baseURL() || modelIDs().length === 0) {
      setStatus("Fill in name, ID, base URL and at least one model")
      return menu()
    }
    setBusy(true)
    setStatus("Saving provider…")
    try {
      await hostControl.add({
        id: id(),
        name: name(),
        baseURL: baseURL(),
        models: modelIDs().map((model) => ({ id: model })),
      })
      if (apiKey()) {
        await client.api.credential.create({
          integrationID: id(),
          value: { type: "key", key: apiKey() },
          label: `${name()} key`,
          activate: true,
        })
        setAPIKey("")
      }
      data.location.provider.invalidate(location)
      data.location.model.invalidate(location)
      data.location.integration.invalidate(location)
      await Promise.all([
        data.location.provider.sync(location),
        data.location.model.sync(location),
        data.location.integration.sync(location),
      ])
      setStatus(`Saved ${id()}`)
      toast.show({ variant: "success", message: `Added ${name()}` })
      close()
    } catch (cause) {
      setStatus(redactError(cause))
      toast.show({ variant: "error", message: redactError(cause) })
      setBusy(false)
      menu()
    }
  }

  async function manage() {
    let providers: ProviderSummary[]
    try {
      providers = await hostControl.list()
    } catch (cause) {
      toast.show({ variant: "error", message: redactError(cause) })
      return menu()
    }
    const provider = (value: string) => providers.find((item) => item.id === value)
    dialog.replace(() => (
      <DialogSelect
        title="Custom providers"
        options={[
          ...providers.flatMap((p) => [
            {
              title: p.name ?? p.id,
              value: p.id,
              description: `${p.id} · ${p.models.length} model(s) · edit`,
            },
            {
              title: `Remove ${p.id}`,
              value: `remove:${p.id}`,
              description: "Also removes saved credentials for this provider",
            },
          ]),
          { title: "Back", value: "" },
        ]}
        onSelect={(option) => {
          if (!option.value) return menu()
          if (option.value.startsWith("remove:")) {
            const target = option.value.slice(7)
            dialog.replace(() => (
              <DialogSelect
                title={`Remove ${target}?`}
                options={[
                  { title: "Yes, remove provider and credentials", value: "yes" },
                  { title: "Cancel", value: "no" },
                ]}
                onSelect={(choice) => {
                  if (choice.value === "yes") return void remove(target)
                  return void manage()
                }}
                onCancel={() => void manage()}
              />
            ))
            return
          }
          const found = provider(option.value)
          if (!found) return menu()
          setName(found.name ?? "")
          setID(found.id)
          setBaseURL(found.baseURL ?? "")
          setModels(found.models.join(", "))
          setStatus(`Editing ${found.id}; enter a new key to replace it`)
          menu()
        }}
        onCancel={menu}
      />
    ))
  }

  async function remove(id: string) {
    setBusy(true)
    try {
      await hostControl.remove(id)
      const credentials = await client.api.credential.list()
      await Promise.all(
        credentials
          .filter((credential) => credential.integrationID === id)
          .map((credential) => client.api.credential.remove({ credentialID: credential.id })),
      )
      data.location.provider.invalidate(location)
      data.location.model.invalidate(location)
      await Promise.all([data.location.provider.sync(location), data.location.model.sync(location)])
      toast.show({ variant: "success", message: `Removed ${id}` })
      close()
    } catch (cause) {
      toast.show({ variant: "error", message: redactError(cause) })
      setBusy(false)
      void manage()
    }
  }

  async function run(action: string) {
    if (action.startsWith("copy:")) {
      const target = action.slice(5)
      if (target === "smart") return smartCopy()
      return copy(target as CopyTarget)
    }
    switch (action as Action) {
      case "name":
        return edit("name", "Provider name", "My AI provider", name(), setName)
      case "id":
        return edit("id", "Provider ID", "my-provider", id(), setID)
      case "baseURL":
        return edit("baseURL", "API base URL", "https://api.example.com/v1", baseURL(), setBaseURL)
      case "apiKey":
        setFocused("apiKey")
        return edit("apiKey", "API key", "sk-…", "", setAPIKey)
      case "models":
        return edit(
          "models",
          "Model IDs",
          "model-a, model-b",
          models(),
          setModels,
        )
      case "discover":
        return discover()
      case "test":
        return test()
      case "manage":
        return void manage()
      case "paste":
        await checkClipboard()
        return menu()
      case "save":
        return save()
      case "back":
        return close()
    }
  }

  onMount(() => {
    menu()
    void checkClipboard()
  })
  return <DialogSelect title="Add custom provider" options={[]} onSelect={() => undefined} />
}
