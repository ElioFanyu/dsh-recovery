"use strict";
// "Can the running DSH load this plugin?"
//
// DeepSeek Harness refuses a plugin whose declared dsh requirements the running
// runtime does not satisfy: @deepseek-ai/dsh-app-boot evaluates the manifest when
// the profile is composed, and a bundled plugin that fails is **skipped silently**
// (the console's own 插件管理 panel shows it as 已启用 because the bundle list still
// names it). That silent skip is exactly the kind of state this console exists to
// explain, so the rules below are a faithful re-implementation of upstream:
//
//   * `engines.dsh` is authoritative: when it exists it decides alone and
//     `peerDependencies` are not looked at;
//   * otherwise every peer named `@deepseek-ai/dsh` or `@deepseek-ai/dsh-*` must
//     be satisfied, where `workspace:^` / `workspace:~` / `workspace:*` mean "the
//     running runtime";
//   * ranges are evaluated with prereleases participating, because every DSH
//     build published so far is a prerelease (0.3.0-rc.1).
//
// Nothing here loads plugin code or the target application: a manifest is JSON,
// and the requirement is a string comparison after the range is parsed. The
// semver subset below covers the shapes published plugins actually use
// (`>=x <y`, `^x`, `~x`, `1.2.x`, `*`, hyphen ranges, `||`); `satisfies` is the
// one entry point, so a future upstream rule change has a single place to land.
//
// Exemptions live in `<profile>/compatibility.json`, written by DSH's own
// `dsh plugin allow-version` / plugin manager when a user accepts the risk:
//   { "@scope/plugin@1.2.3": ["0.3.0-rc.1"] }
// A plugin listed there for this exact runtime is reported as exempted instead
// of blocking.

const fs = require("node:fs");
const path = require("node:path");

const { isFile, readJson } = require("./util");
const { openAsar } = require("./asar");

/** Where DSH keeps the inverses of its own refusals. */
const COMPATIBILITY_FILENAME = "compatibility.json";

/** Package names a peerDependency must use to be about the runtime itself. */
const DSH_PEER = /^@deepseek-ai\/dsh(?:-|$)/u;
const WORKSPACE_PEERS = new Set(["workspace:^", "workspace:~", "workspace:*"]);

// ---------------------------------------------------------------------------
// semver: parse, compare, and the range subset described above
// ---------------------------------------------------------------------------

const NUMERIC = /^\d+$/u;
const PARTIAL = /^[v=\s]*(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/u;
const COMPARATOR = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/u;
const HYPHEN = /\s+-\s+/u;

const isWildcard = (part) => part === undefined || part === "x" || part === "X" || part === "*";

const numeric = (part) => Number.parseInt(part, 10);

/** Split `1.2.3-rc.1` into its five parts, or undefined when it is not a version. */
function parseVersion(text) {
  const match = PARTIAL.exec(String(text ?? "").trim());
  if (match === null) return undefined;
  if (isWildcard(match[1]) || isWildcard(match[2]) || isWildcard(match[3])) return undefined;
  return {
    major: numeric(match[1]),
    minor: numeric(match[2]),
    patch: numeric(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split("."),
    build: match[5] === undefined ? undefined : match[5],
  };
}

/** Compare prerelease identifier lists by semver's precedence rules. */
function comparePrerelease(left, right) {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index];
    const b = right[index];
    // A version without a prerelease outranks any prerelease of the same core.
    if (a === undefined) return 1;
    if (b === undefined) return -1;
    const aNumeric = NUMERIC.test(a);
    const bNumeric = NUMERIC.test(b);
    if (aNumeric && bNumeric) {
      const diff = numeric(a) - numeric(b);
      if (diff !== 0) return diff > 0 ? 1 : -1;
      continue;
    }
    // Numeric identifiers always have lower precedence than alphanumeric ones,
    // which is why `<0.3.0-0` excludes every 0.3.0 prerelease while `-alpha`
    // still matches `<0.3.0-alpha.2`.
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    if (a !== b) return a > b ? 1 : -1;
  }
  return 0;
}

/** -1 / 0 / 1 like `semver.compare`, ignoring build metadata. */
function compare(left, right) {
  for (const field of ["major", "minor", "patch"]) {
    const diff = left[field] - right[field];
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

/** A comparator such as `>=1.2.3` reduced to `{ op, version }`. */
const comparator = (op, version) => ({ op, version: typeof version === "string" ? parseVersion(version) : version });

/** `>=lower <upper` covers a partial version, the way semver expands `1.2.x`. */
const between = (lower, upper) => [comparator(">=", lower), comparator("<", upper)];

/** `^1.2.3` — the leftmost non-zero field is the one that may not change. */
function caret(major, minor, patch, prerelease) {
  const suffix = prerelease === undefined ? "" : `-${prerelease}`;
  if (major === 0 && minor === 0) return between(`0.0.${patch}${suffix}`, `0.0.${patch + 1}-0`);
  if (major === 0) return between(`0.${minor}.${patch}${suffix}`, `0.${minor + 1}.0-0`);
  return between(`${major}.${minor}.${patch}${suffix}`, `${major + 1}.0.0-0`);
}

/**
 * Expand one range token into the comparators that must all hold.
 *
 * With prereleases participating (upstream passes `includePrerelease: true`),
 * a partial lower bound starts at `x.y.z-0` so that a prerelease build of the
 * same version is admitted: `>=1.2` has to accept `1.2.0-rc.1`.
 */
function expand(token) {
  const match = COMPARATOR.exec(token);
  const op = match[1] ?? "";
  const text = match[2];
  const parts = PARTIAL.exec(text);
  if (parts === null) return undefined;
  const majorText = parts[1];
  const minorText = parts[2];
  const patchText = parts[3];
  const prerelease = parts[4];
  const majorX = isWildcard(majorText);
  const minorX = majorX || isWildcard(minorText);
  const patchX = minorX || isWildcard(patchText);
  const major = majorX ? 0 : numeric(majorText);
  const minor = minorX ? 0 : numeric(minorText);
  const patch = patchX ? 0 : numeric(patchText);

  if (op === "^") {
    if (majorX) return [];
    if (minorX) return between(`${major}.0.0`, `${major + 1}.0.0-0`);
    if (patchX) return caret(major, minor, 0);
    return caret(major, minor, patch, prerelease);
  }
  if (op === "~") {
    if (majorX) return [];
    if (minorX) return between(`${major}.0.0`, `${major + 1}.0.0-0`);
    if (patchX) return between(`${major}.${minor}.0`, `${major}.${minor + 1}.0-0`);
    return between(`${major}.${minor}.${patch}${prerelease === undefined ? "" : `-${prerelease}`}`, `${major}.${minor + 1}.0-0`);
  }
  if (op === "=" || op === "") {
    if (majorX) return [];
    // An x-range lower bound starts at `-0`, so `0.3.x` admits `0.3.0-rc.1`
    // exactly like semver does under `includePrerelease`.
    if (minorX) return between(`${major}.0.0-0`, `${major + 1}.0.0-0`);
    if (patchX) return between(`${major}.${minor}.0-0`, `${major}.${minor + 1}.0-0`);
    return [comparator("=", `${major}.${minor}.${patch}${prerelease === undefined ? "" : `-${prerelease}`}`)];
  }

  // `> 1.2`, `< 2`, `<= 1.2.x`: a partial bound is moved to the field boundary
  // above or below it, which is what makes `< 2` cover 1.9.9 too.
  if (patchX) {
    if (majorX) return op === ">" || op === "<" ? [comparator("<", "0.0.0-0")] : EMPTY;
    // Zeroed fields start at `-0` so a prerelease of the boundary version is
    // admitted, the same way `includePrerelease` works upstream.
    const boundary = minorX ? `${major}.0.0-0` : `${major}.${minor}.0-0`;
    const above = minorX ? `${major + 1}.0.0-0` : `${major}.${minor + 1}.0-0`;
    if (op === ">") return [comparator(">=", above)];
    if (op === "<=") return [comparator("<", above)];
    return [comparator(op, boundary)];
  }
  return [comparator(op, `${major}.${minor}.${patch}${prerelease === undefined ? "" : `-${prerelease}`}`)];
}

const EMPTY = Object.freeze([]);

/**
 * `1.2.3 - 2.3` as comparators.
 *
 * A partial bound names the whole field range it stands for: `- 2.3` ends below
 * 2.4.0, and a full `- 2.3.4` ends below 2.3.5 so prereleases of 2.3.4 stay out,
 * which is what `includePrerelease` means upstream.
 */
function hyphenSet(low, high) {
  const lowParts = PARTIAL.exec(low);
  const highParts = PARTIAL.exec(high);
  if (lowParts === null || highParts === null) return undefined;
  const field = (parts, index) => (isWildcard(parts[index]) ? undefined : numeric(parts[index]));
  const set = [];
  const lowMajor = field(lowParts, 1);
  const lowMinor = field(lowParts, 2);
  const lowPatch = field(lowParts, 3);
  if (lowMajor !== undefined) {
    const base = `${lowMajor}.${lowMinor ?? 0}.${lowPatch ?? 0}`;
    const suffix = lowParts[4] === undefined ? "" : `-${lowParts[4]}`;
    set.push(comparator(">=", lowPatch === undefined ? `${base}-0` : `${base}${suffix}`));
  }
  const highMajor = field(highParts, 1);
  const highMinor = field(highParts, 2);
  const highPatch = field(highParts, 3);
  if (highMajor !== undefined) {
    if (highMinor === undefined) set.push(comparator("<", `${highMajor + 1}.0.0-0`));
    else if (highPatch === undefined) set.push(comparator("<", `${highMajor}.${highMinor + 1}.0-0`));
    else if (highParts[4] === undefined) set.push(comparator("<", `${highMajor}.${highMinor}.${highPatch + 1}-0`));
    else set.push(comparator("<=", `${highMajor}.${highMinor}.${highPatch}-${highParts[4]}`));
  }
  return set;
}

/** Split one range string into OR-ed sets of comparators; undefined when invalid. */
function parseRange(text) {
  const raw = String(text ?? "").trim();
  // Upstream rejects a blank range before semver sees it (`range.trim() !== ''`).
  if (raw === "") return undefined;
  const sets = [];
  for (const alternative of raw.split("||")) {
    const trimmed = alternative.trim();
    // An empty alternative (`*`, or the trailing half of `1.2.3 ||`) matches
    // every version, which is how semver reads it.
    if (trimmed === "") {
      sets.push(EMPTY);
      continue;
    }
    if (HYPHEN.test(trimmed)) {
      const [low, high] = trimmed.split(HYPHEN).map((part) => part.trim());
      const set = hyphenSet(low, high);
      if (set === undefined) return undefined;
      sets.push(set);
      continue;
    }
    const set = [];
    for (const token of trimmed.split(/\s+/u)) {
      if (token === "" || token === "*" || token === "x" || token === "X") continue;
      const expanded = expand(token);
      if (expanded === undefined) return undefined;
      set.push(...expanded);
    }
    sets.push(set);
  }
  return sets;
}

/** Whether `version` satisfies `range`, with prereleases participating. */
function satisfies(version, range) {
  const parsed = typeof version === "string" ? parseVersion(version) : version;
  const sets = parseRange(range);
  if (parsed === undefined || sets === undefined) return false;
  return sets.some((set) =>
    set.every((entry) => {
      const diff = compare(parsed, entry.version);
      if (entry.op === ">=") return diff >= 0;
      if (entry.op === ">") return diff > 0;
      if (entry.op === "<=") return diff <= 0;
      if (entry.op === "<") return diff < 0;
      return diff === 0;
    }),
  );
}

// ---------------------------------------------------------------------------
// Requirements, runtime version, exemptions
// ---------------------------------------------------------------------------

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The unmet requirements of one manifest, or an empty list when it declares none.
 *
 * A malformed declaration is reported as unmet with the reason naming the field:
 * upstream refuses such a plugin too ("its declared dsh requirements cannot be
 * validated"), and staying silent would hide exactly the failure the user asks
 * this panel about.
 */
function unmetRequirements(manifest, runtimeVersion) {
  if (!isObject(manifest)) return [{ field: "package.json", range: "(无法读取)", detail: "清单不是 JSON 对象" }];
  if (Object.hasOwn(manifest, "engines")) {
    if (!isObject(manifest.engines)) return [{ field: "engines", range: "(不是对象)", detail: "engines 必须是对象" }];
  }
  const engines = isObject(manifest.engines) ? manifest.engines : {};
  if (Object.hasOwn(engines, "dsh")) {
    const range = engines.dsh;
    if (typeof range !== "string") return [{ field: "engines.dsh", range: "(不是字符串)", detail: "engines.dsh 必须是字符串" }];
    if (range.trim() === "") return [{ field: "engines.dsh", range: "\"\"", detail: "engines.dsh 为空，不被任何版本满足" }];
    return satisfies(runtimeVersion, range) ? [] : [{ field: "engines.dsh", range }];
  }
  if (!Object.hasOwn(manifest, "peerDependencies")) return [];
  if (!isObject(manifest.peerDependencies)) return [{ field: "peerDependencies", range: "(不是对象)", detail: "peerDependencies 必须是对象" }];
  const unmet = [];
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    if (!DSH_PEER.test(name)) continue;
    if (typeof range !== "string") {
      unmet.push({ field: `peerDependencies["${name}"]`, range: "(不是字符串)", detail: `${name} 的版本要求必须是字符串` });
      continue;
    }
    // `workspace:^`, `workspace:~` and `workspace:*` describe a peer that ships
    // with the runtime itself, so upstream substitutes the running version.
    const wanted = WORKSPACE_PEERS.has(range) ? runtimeVersion : range;
    if (!satisfies(runtimeVersion, wanted)) unmet.push({ field: `peerDependencies["${name}"]`, range, peer: name });
  }
  return unmet;
}

/**
 * Read the runtime version the target application would report.
 *
 * `@deepseek-ai/dsh-app-boot` is what upstream reads (`getDshRuntimeVersion`), so
 * it is tried first; the runtime package and the shell's own manifest are the
 * next best answers, and an unpacked `resources/app` or a manual selection can
 * still supply the shell version as a last resort.
 */
function runtimeVersionOf(target) {
  const resourcesDir = typeof target?.resourcesDir === "string" ? target.resourcesDir : undefined;
  if (resourcesDir !== undefined) {
    const archive = path.join(resourcesDir, "app.asar");
    if (isFile(archive)) {
      let handle;
      try {
        handle = openAsar(archive);
        for (const [entry, source] of [
          ["dsh/node_modules/@deepseek-ai/dsh-app-boot/package.json", "app.asar!/dsh-app-boot"],
          ["dsh/package.json", "app.asar!/dsh"],
          ["package.json", "app.asar!/package.json"],
        ]) {
          const manifest = handle.readJson(entry);
          if (typeof manifest?.version === "string" && parseVersion(manifest.version) !== undefined) {
            return { version: manifest.version, source };
          }
        }
      } catch {
        // An unreadable archive is not this section's failure to report.
      } finally {
        if (handle !== undefined) handle.close();
      }
    }
    for (const manifestPath of [
      path.join(resourcesDir, "app", "node_modules", "@deepseek-ai", "dsh-app-boot", "package.json"),
      path.join(resourcesDir, "app", "package.json"),
    ]) {
      if (!isFile(manifestPath)) continue;
      const parsed = readJson(manifestPath);
      if (parsed.ok && typeof parsed.value?.version === "string" && parseVersion(parsed.value.version) !== undefined) {
        return { version: parsed.value.version, source: manifestPath };
      }
    }
  }
  if (typeof target?.appVersion === "string" && parseVersion(target.appVersion) !== undefined) {
    return { version: target.appVersion, source: "应用清单版本" };
  }
  return undefined;
}

/**
 * Read `<profile>/compatibility.json` the way upstream does.
 *
 * A damaged file authorizes nothing but is reported rather than thrown: the
 * console must still be able to show the profile it was opened to repair.
 */
function readExemptions(profileDir) {
  const file = path.join(profileDir, COMPATIBILITY_FILENAME);
  const result = { file, exists: isFile(file), exemptions: {}, warnings: [] };
  if (!result.exists) return result;
  const parsed = readJson(file);
  if (!parsed.ok) {
    result.warnings.push(`${COMPATIBILITY_FILENAME} 无法解析：${parsed.error}`);
    return result;
  }
  if (!isObject(parsed.value)) {
    result.warnings.push(`${COMPATIBILITY_FILENAME} 顶层必须是对象（形如 { "包名@版本": ["0.3.0-rc.1"] }）`);
    return result;
  }
  for (const [key, versions] of Object.entries(parsed.value)) {
    if (!Array.isArray(versions) || versions.some((version) => typeof version !== "string")) {
      result.warnings.push(`${COMPATIBILITY_FILENAME}: ${JSON.stringify(key)} 的值必须是版本字符串数组，已忽略`);
      continue;
    }
    result.exemptions[key] = versions;
  }
  return result;
}

/** The exported key upstream uses for an exemption: exact `name@version`. */
const exemptionKey = (name, version) => `${name}@${version}`;

/**
 * The compatibility of one installed manifest.
 *
 * @param manifest - parsed plugin `package.json` (needs name/version only when it
 *   declares an unmet requirement).
 * @param context - `{ runtimeVersion, exemptions }`.
 * @returns undefined when every requirement is met, else the verdict to render.
 */
function verdict(manifest, context) {
  const { runtimeVersion, exemptions = {} } = context ?? {};
  if (typeof runtimeVersion !== "string") return undefined;
  const unmet = unmetRequirements(manifest, runtimeVersion);
  if (unmet.length === 0) return undefined;
  const name = typeof manifest?.name === "string" && manifest.name.trim() !== "" ? manifest.name : "(未命名插件)";
  const version = typeof manifest?.version === "string" && manifest.version.trim() !== "" ? manifest.version : "(无版本)";
  const key = exemptionKey(name, version);
  const exempted = Array.isArray(exemptions[key]) && exemptions[key].includes(runtimeVersion);
  const shown = unmet.map((entry) => ({
    field: entry.field,
    range: entry.range,
    detail: entry.detail,
    // Which peer, when the requirement came from peerDependencies: the field
    // string is the full `peerDependencies["…"]` path, the peer is the name a
    // reader recognises.
    peer: entry.peer,
  }));
  return {
    runtimeVersion,
    name,
    version,
    key,
    exempted,
    requirements: shown,
    // One short sentence per verdict: the row has one line for it, and the chip
    // says the rest ("不兼容" / "已豁免").
    reason: reasonText(shown, runtimeVersion, exempted),
  };
}

/**
 * Chinese one-liner for the plugin row: which requirement is violated and
 * whether the profile already authorizes it.
 */
function reasonText(requirements, runtimeVersion, exempted) {
  const first = requirements[0];
  const rest = requirements.length > 1 ? ` 等 ${requirements.length} 项` : "";
  const field = first.field === "engines.dsh" ? "engines.dsh" : `${first.peer ?? first.field}`;
  const detail = first.detail === undefined ? "" : `（${first.detail}）`;
  const head = `${field} 要求 ${first.range}${detail}，当前 DSH ${runtimeVersion} 不满足${rest}`;
  return exempted ? `${head}；已在 compatibility.json 中豁免（风险自担）` : head;
}

module.exports = {
  COMPATIBILITY_FILENAME,
  DSH_PEER,
  compare,
  comparePrerelease,
  exemptionKey,
  parseRange,
  parseVersion,
  readExemptions,
  reasonText,
  runtimeVersionOf,
  satisfies,
  unmetRequirements,
  verdict,
};
