import { type ParseError, parse as parseJsonc } from "jsonc-parser";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import type {
  CanonConfig,
  MarkdownlintConfig,
  ReferencesConfig,
} from "./types.ts";

import { STUDIO_MARKDOWNLINT_BASELINE } from "./baseline.ts";
import { deepMerge, isPlainObject, type PlainObject } from "./merge.ts";

/** Raised when a config file exists but cannot be loaded or parsed. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

/** Config filenames tried at a repo root, with executable formats rejected. */
export const CONFIG_FILENAMES = [
  "canon.config.ts",
  "canon.config.mts",
  "canon.config.mjs",
  "canon.config.js",
  "canon.config.jsonc",
  "canon.config.json",
] as const;

/** The effective configuration for a run, plus where it came from. */
export type ResolvedConfig = {
  config: CanonConfig | undefined;
  configPath: string | undefined;
  /** The `llms.txt` generator config, or `undefined` when the repo declares none. */
  llms: ResolvedLlmsConfig | undefined;
  markdownlint: MarkdownlintConfig;
  references: ResolvedReferencesConfig;
  /** Human-readable description of the config source, for logging. */
  source: string;
};

/** The `llms.txt` generator settings for a run, with defaults applied. */
export type ResolvedLlmsConfig = {
  output: string;
  project: string;
  sections: ResolvedLlmsSection[];
  summary: string;
};

/** A section of the `llms.txt` index with defaults applied. */
export type ResolvedLlmsSection = {
  prefix: string;
  shallow: boolean;
  title: string;
};

/** The reference-checker settings for a run, with defaults applied. */
export type ResolvedReferencesConfig = Required<ReferencesConfig>;

/**
 * Compute the effective markdownlint config from a loaded canon config.
 *
 * Unless `extends` is `false`, the config's `markdownlint` overrides are
 * deep-merged over the studio baseline so a repo can adjust one rule without
 * re-declaring the whole baseline. This is pure — the linter and the structural
 * operations consume exactly this object.
 */
export function resolveMarkdownlintConfig(
  config: CanonConfig,
): MarkdownlintConfig {
  const overrides = (config.markdownlint ?? {}) as PlainObject;
  if (config.extends === false) {
    return { ...overrides } as MarkdownlintConfig;
  }
  return deepMerge(
    STUDIO_MARKDOWNLINT_BASELINE as PlainObject,
    overrides,
  ) as MarkdownlintConfig;
}

/**
 * Compute the effective reference-checker settings from a loaded canon config.
 * The checker has no studio baseline, so this only fills defaults; `ignore`
 * defaults to empty (resolve every internal reference).
 */
export function resolveReferencesConfig(
  config: CanonConfig,
): ResolvedReferencesConfig {
  return { ignore: [...(config.references?.ignore ?? [])] };
}

/** Default output path for the generated doc index. */
export const DEFAULT_LLMS_OUTPUT = "llms.txt";

/**
 * Find the first existing config file at `cwd`, or `undefined` if none.
 */
export function discoverConfigPath(cwd: string): string | undefined {
  for (const name of CONFIG_FILENAMES) {
    const candidate = resolve(cwd, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Parse a JSONC config file without executing repository code.
 * Throws {@link ConfigError} for invalid or executable config formats.
 */
export async function loadConfigFile(path: string): Promise<CanonConfig> {
  if (/\.jsonc?$/.test(path)) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      throw new ConfigError(`Could not read config file: ${path}`, {
        cause: error,
      });
    }
    const errors: ParseError[] = [];
    const parsed: unknown = parseJsonc(text, errors, {
      allowTrailingComma: true,
    });
    if (errors.length > 0) {
      throw new ConfigError(`Invalid JSONC in config file: ${path}`);
    }
    if (!isConfigModule(parsed)) {
      throw new ConfigError(`Config file does not match the Canon schema: ${path}`);
    }
    return parsed;
  }
  throw new ConfigError(
    `Executable TypeScript config is unsupported; migrate to JSONC: ${path}`,
  );
}

/**
 * Resolve the effective config for a run: an explicit `configPath` wins,
 * otherwise the first `canon.config.*` found at `cwd`, otherwise the bundled
 * studio baseline. Throws {@link ConfigError} only when a config file is present
 * but broken.
 */
export async function resolveConfig(options: {
  configPath?: string | undefined;
  cwd: string;
  stable?: boolean;
}): Promise<ResolvedConfig> {
  const { configPath, cwd, stable = false } = options;
  const path = configPath
    ? isAbsolute(configPath)
      ? configPath
      : resolve(cwd, configPath)
    : discoverConfigPath(cwd);

  if (!path) {
    return {
      config: undefined,
      configPath: undefined,
      llms: undefined,
      markdownlint: { ...STUDIO_MARKDOWNLINT_BASELINE },
      references: { ignore: [] },
      source: "studio baseline (no config file found)",
    };
  }

  if (stable && !/\.jsonc?$/.test(path)) {
    throw new ConfigError(
      `Stable Canon runs require schema-valid JSONC config: ${path}`,
    );
  }
  const config = await loadConfigFile(path);
  return {
    config,
    configPath: path,
    llms: resolveLlmsConfig(config),
    markdownlint: resolveMarkdownlintConfig(config),
    references: resolveReferencesConfig(config),
    source: path,
  };
}

/**
 * Compute the effective `llms.txt` generator settings, or `undefined` when the
 * config declares no `llms` block. Applies section defaults (`prefix` → `""`,
 * `shallow` → `false`) and the default output path.
 */
export function resolveLlmsConfig(
  config: CanonConfig,
): ResolvedLlmsConfig | undefined {
  const llms = config.llms;
  if (!llms) {
    return undefined;
  }
  return {
    output: llms.output ?? DEFAULT_LLMS_OUTPUT,
    project: llms.project,
    sections: llms.sections.map((section) => ({
      prefix: section.prefix ?? "",
      shallow: section.shallow ?? false,
      title: section.title,
    })),
    summary: llms.summary,
  };
}

function isConfigModule(value: unknown): value is CanonConfig {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["extends", "llms", "markdownlint", "references"]) ||
    (value.extends !== undefined && typeof value.extends !== "boolean")
  ) {
    return false;
  }

  if (
    value.markdownlint !== undefined &&
    (!isPlainObject(value.markdownlint) ||
      !Object.entries(value.markdownlint).every(([key, setting]) =>
        isValidMarkdownlintSetting(key, setting)
      ))
  ) {
    return false;
  }

  if (
    value.references !== undefined &&
    (!isPlainObject(value.references) ||
      !hasOnlyKeys(value.references, ["ignore"]) ||
      (value.references.ignore !== undefined &&
        (!Array.isArray(value.references.ignore) ||
          !value.references.ignore.every(isNonEmptyString))))
  ) {
    return false;
  }

  return value.llms === undefined || isValidLlmsConfig(value.llms);
}

function isValidMarkdownlintSetting(key: string, value: unknown): boolean {
  if (key === "$schema") return typeof value === "string";
  if (key === "extends") return false;
  return typeof value === "boolean" || isPlainObject(value);
}

function isValidLlmsConfig(value: unknown): boolean {
  if (
    !isPlainObject(value) ||
    !hasOnlyKeys(value, ["output", "project", "sections", "summary"]) ||
    !isNonEmptyString(value.project) ||
    !isNonEmptyString(value.summary) ||
    (value.output !== undefined && !isNonEmptyString(value.output)) ||
    !Array.isArray(value.sections)
  ) {
    return false;
  }

  return value.sections.every(
    (section) =>
      isPlainObject(section) &&
      hasOnlyKeys(section, ["prefix", "shallow", "title"]) &&
      isNonEmptyString(section.title) &&
      (section.prefix === undefined || typeof section.prefix === "string") &&
      (section.shallow === undefined || typeof section.shallow === "boolean"),
  );
}

function hasOnlyKeys(
  value: PlainObject,
  allowedKeys: readonly string[],
): boolean {
  return Object.keys(value).every((key) => allowedKeys.includes(key));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
