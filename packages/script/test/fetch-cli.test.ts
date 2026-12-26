import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// @ts-expect-error plain ESM packaging helper without declaration file
import {
  detectLocalCliVersion,
  normalizeCliVersion,
  parseCliVersion,
  resolveLocalCliVersion,
} from "../../desktop/scripts/fetch-cli.mjs"

const script = path.resolve(import.meta.dir, "../../desktop/scripts/fetch-cli.mjs")

describe("fetch-cli local binary version detection", () => {
  test("parses and normalizes CLI --version output", () => {
    expect(parseCliVersion("opencode v0.0.0-dev-202612191116\n")).toBe("0.0.0-dev-202612191116")
    expect(parseCliVersion("opencode 1.2.3")).toBe("1.2.3")
    expect(normalizeCliVersion("v2.5.1", "--version")).toBe("2.5.1")
    expect(() => parseCliVersion("not a version")).toThrow("Could not parse CLI --version output")
    expect(() => normalizeCliVersion("latest", "OPENCODE_CLI_VERSION")).toThrow("Invalid CLI version")
  })

  test("uses the executable's reported version when no override is given", () => {
    const detected = detectLocalCliVersion(process.execPath)
    expect(resolveLocalCliVersion(process.execPath, undefined, undefined)).toEqual({
      version: detected,
      detected,
    })
    expect(resolveLocalCliVersion(process.execPath, `v${detected}`, detected)).toEqual({
      version: detected,
      detected,
    })
    expect(resolveLocalCliVersion(process.execPath, undefined, detected)).toEqual({
      version: detected,
      detected,
    })
  }, 20_000)

  test("fails on version conflicts instead of trusting metadata", () => {
    const detected = detectLocalCliVersion(process.execPath)
    const wrong = detected === "9.9.9" ? "8.8.8" : "9.9.9"
    expect(() => resolveLocalCliVersion(process.execPath, wrong, undefined)).toThrow("CLI version conflict")
    expect(() => resolveLocalCliVersion(process.execPath, undefined, wrong)).toThrow("CLI version conflict")
    expect(() => resolveLocalCliVersion(process.execPath, detected, wrong)).toThrow("Conflicting CLI versions")
  })

  test("fails packaging on a CLI version conflict before staging", () => {
    // spawnSync launches two Bun processes; allow for slow CI filesystems.
    const dest = mkdtempSync(path.join(tmpdir(), "fetch-cli-test-"))
    try {
      const result = spawnSync(process.execPath, [script, "--target", "windows-x64", "--dest", dest], {
        encoding: "utf8",
        env: {
          ...process.env,
          OPENCODE_RUNE_CLI_BIN: process.execPath,
          OPENCODE_RUNE_VERSION: "0.0.0-dev-1",
          OPENCODE_CLI_VERSION: "9.9.9",
        },
      })
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain("CLI version conflict")
      expect(existsSync(path.join(dest, "opencode-cli.version"))).toBe(false)
    } finally {
      rmSync(dest, { recursive: true, force: true })
    }
  }, 20_000)
})
