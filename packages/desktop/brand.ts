import { readFileSync } from "node:fs"
import path from "node:path"
import { Result, Schema } from "effect"

// The desktop app's identity in one place: its name, app id, URL scheme, icons, Linux metainfo and update feed.
// OpenCode's own builds use OPENCODE below. A downstream app (such as mberrys/research-desktop) sets
// OPENCODE_DESKTOP_BRAND to the path of a brand JSON file at build time to ship under its own identity, so it never
// shares settings, links or updates with an installed OpenCode. Everything identity-related reads from here.

export type BrandChannel = "dev" | "beta" | "prod"

const PerChannel = Schema.Struct({
  dev: Schema.NonEmptyString,
  beta: Schema.NonEmptyString,
  prod: Schema.NonEmptyString,
})

const BrandSchema = Schema.Struct({
  /** Product name per channel: window titles, installers, menus, and the folder Electron keeps settings in. */
  name: PerChannel,
  /** Reverse-DNS app id per channel. Also the Linux desktop entry and metainfo file name. */
  appId: PerChannel,
  /** rpm package name per channel. */
  packageName: PerChannel,
  /** URL scheme the app registers, without "://". */
  scheme: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9+.-]*$/)),
  /** Installer and archive base name, as in `<artifact>-win-x64.exe`. */
  artifact: Schema.NonEmptyString,
  /** Folder holding dev/, beta/ and prod/ icon sets, relative to the brand file (or this package for OPENCODE). */
  icons: Schema.NonEmptyString,
  /** Generic update feed URL per channel. Without one the build has no app-update.yml, so the updater stays off. */
  updates: Schema.optional(
    Schema.Struct({
      dev: Schema.optional(Schema.NonEmptyString),
      beta: Schema.optional(Schema.NonEmptyString),
      prod: Schema.optional(Schema.NonEmptyString),
    }),
  ),
  /** Where the bundled CLI comes from: "download" may fetch a published OpenCode CLI, "local" requires packages/cli/dist. */
  cli: Schema.Literals(["download", "local"]),
  /** Linux metainfo (AppStream) text. */
  metainfo: Schema.Struct({
    summary: Schema.NonEmptyString,
    description: Schema.NonEmptyString,
    developer: Schema.Struct({ id: Schema.NonEmptyString, name: Schema.NonEmptyString }),
    license: Schema.NonEmptyString,
    homepage: Schema.optional(Schema.String),
    bugtracker: Schema.optional(Schema.String),
    vcs: Schema.optional(Schema.String),
    screenshot: Schema.optional(Schema.String),
  }),
})

export type Brand = typeof BrandSchema.Type

const BrandFile = Schema.fromJsonString(BrandSchema)

const packageDir = import.meta.dirname

export const OPENCODE: Brand = {
  name: { dev: "OpenCode Dev", beta: "OpenCode Beta", prod: "OpenCode" },
  appId: { dev: "ai.opencode.desktop.dev", beta: "ai.opencode.desktop.beta", prod: "ai.opencode.desktop" },
  packageName: { dev: "opencode-dev", beta: "opencode-beta", prod: "opencode" },
  scheme: "opencode",
  artifact: "opencode-desktop",
  icons: path.join(packageDir, "icons"),
  updates: {
    dev: "https://opencode.ai/update/api/dev/desktop/opencode/",
    beta: "https://opencode.ai/update/api/beta/desktop/opencode/",
    prod: "https://opencode.ai/update/api/latest/desktop/opencode/",
  },
  cli: "download",
  metainfo: {
    summary: "Open source AI coding agent",
    description: "OpenCode is an open source agent that helps you write and run code with any AI model.",
    developer: { id: "ly.anoma", name: "Anomaly Innovations Inc." },
    license: "MIT",
    homepage: "https://opencode.ai",
    bugtracker: "https://github.com/anomalyco/opencode/issues",
    vcs: "https://github.com/anomalyco/opencode",
    screenshot:
      "https://raw.githubusercontent.com/anomalyco/opencode/b75d4d1c5ec449585d515c756fc81f080a157a9a/packages/web/src/assets/lander/screenshot.png",
  },
}

/** True when the build uses OpenCode's own identity. */
export function isOpenCode(brand: Brand) {
  return brand === OPENCODE
}

/** The brand named by OPENCODE_DESKTOP_BRAND, or OPENCODE. Relative paths resolve from the current directory. */
export function loadBrand(file = process.env.OPENCODE_DESKTOP_BRAND): Brand {
  if (!file) return OPENCODE
  const resolved = path.resolve(file)
  const brand = Schema.decodeUnknownResult(BrandFile)(readFileSync(resolved, "utf8"))

  if (Result.isFailure(brand)) throw new Error(`${resolved}: not a valid brand file\n${brand.failure.message}`)
  const channels = ["dev", "beta", "prod"] as const

  if (
    brand.success.scheme === OPENCODE.scheme ||
    channels.some((channel) => brand.success.appId[channel] === OPENCODE.appId[channel])
  )
    throw new Error(`${resolved}: a brand must not reuse OpenCode's scheme or app ids`)

  return { ...brand.success, icons: path.resolve(path.dirname(resolved), brand.success.icons) }
}

/** What the main process needs at run time, embedded by electron.vite.config.ts. */
export function runtimeBrand(brand: Brand) {
  return { name: brand.name, appId: brand.appId, scheme: brand.scheme }
}

export type RuntimeBrand = ReturnType<typeof runtimeBrand>
