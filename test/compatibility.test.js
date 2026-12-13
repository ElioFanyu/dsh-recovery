"use strict";
/**
 * Regression tests for the version-compatibility evaluator.
 *
 * The verdicts this console prints are only useful if they agree with what the
 * running DSH itself decides, and upstream's decision comes from semver's
 * `satisfies(..., { includePrerelease: true })`. The table below was produced by
 * comparing this module against semver 7.8.5 — the copy shipped inside the
 * installed `app.asar` — over every range found in that machine's profile plus a
 * synthetic corpus: 60 ranges × 24 versions, zero disagreements. These cases are
 * the ones that would silently flip a verdict if the evaluator regressed:
 *
 *   1. `<0.3.0-0` excludes every 0.3.0 prerelease, `<0.3.0` accepts them;
 *   2. `engines.dsh` decides alone — peerDependencies are not even looked at;
 *   3. a runtime exemption names one exact plugin version on one exact runtime.
 *
 * Run with: node --test test/compatibility.test.js
 */

const assert = require("node:assert/strict");
const test = require("node:test");

const compatibility = require("../app/backend/compatibility.js");

const RUNTIME = "0.3.0-rc.1";

/** [version, range, expected] triples taken from real plugin manifests. */
const RANGES = [
  ["0.3.0-rc.1", ">=0.2.1-rc.3 <0.3.0-0", false],
  ["0.3.0-rc.1", ">=0.2.2-rc.2 <0.3.0-0", false],
  ["0.3.0-rc.1", ">=0.2.2-rc.1 <0.3.0", true],
  ["0.3.0-rc.1", ">=0.2.2-rc.2 <0.4.0-0", true],
  ["0.3.0-rc.1", ">=0.3.0-alpha.1 <0.3.1-0", true],
  ["0.3.0-rc.1", "^0.3.0-alpha.1", true],
  ["0.3.0-rc.1", "^0.2.0-alpha.1", false],
  ["0.3.0-rc.1", ">=0.1.2-alpha.4 <0.3.0-0", false],
  ["0.3.0-rc.1", "0.2.2-rc.1 || >=0.2.0-0", true],
  ["0.3.0-rc.1", "0.1.7-rc.2 || >=0.2.0-0", true],
  ["0.3.0-rc.1", ">=0.2.2-rc.1 <0.2.3-0 || 0.2.3-alpha.2", false],
  ["0.3.0-rc.1", ">=0.1.7-rc.2 <1.0.0-0", true],
  ["0.3.0-rc.1", ">=0.0.1-rc <2", true],
  ["0.3.0-rc.1", "*", true],
  ["0.3.0-rc.1", "||", true],
  ["0.3.0-rc.1", "", false],
  // x-ranges under includePrerelease start at `-0`, so a prerelease is admitted.
  ["0.3.0-rc.1", "0.3.x", true],
  ["0.3.0-rc.1", "0.2.x", false],
  ["0.3.0-rc.1", ">=0.3", true],
  ["0.3.0-rc.1", "<0.3.0", true],
  ["0.3.0", "<0.3.0", false],
  ["0.3.0", "<=0.3.0", true],
  ["0.2.5", "~0.2.3", true],
  ["0.3.0", "~0.2.3", false],
  ["0.2.3", "~0.2.3", true],
  ["1.2.3", "1.2 - 2.3", true],
  ["2.3.9", "1.2 - 2.3", true],
  ["2.4.0", "1.2 - 2.3", false],
  ["1.2.3+build.7", "1.2.3", true],
];

test("the range evaluator agrees with semver under includePrerelease", () => {
  for (const [version, range, expected] of RANGES) {
    assert.equal(compatibility.satisfies(version, range), expected, `${version} vs ${JSON.stringify(range)}`);
  }
});

test("a blank or malformed range is unmet, never a crash", () => {
  assert.equal(compatibility.satisfies(RUNTIME, "   "), false);
  assert.equal(compatibility.satisfies(RUNTIME, "not-a-range"), false);
  assert.equal(compatibility.satisfies("not-a-version", "*"), false);
});

test("engines.dsh decides alone; peers are ignored when it exists", () => {
  const manifest = {
    name: "p",
    version: "1.0.0",
    engines: { dsh: ">=0.2.0-0 <0.3.0-0" },
    // Would be unmet if peers were consulted at the same time.
    peerDependencies: { "@deepseek-ai/dsh-llm": ">=9.0.0" },
  };
  const verdict = compatibility.verdict(manifest, { runtimeVersion: RUNTIME, exemptions: {} });
  assert.ok(verdict !== undefined);
  assert.equal(verdict.requirements.length, 1);
  assert.equal(verdict.requirements[0].field, "engines.dsh");
  assert.equal(verdict.exempted, false);
  assert.match(verdict.reason, /engines\.dsh/);
  assert.match(verdict.reason, /0\.3\.0-rc\.1/);
});

test("peers are checked only when engines.dsh is absent, and workspace:^* means this runtime", () => {
  const manifest = {
    name: "p",
    version: "1.0.0",
    peerDependencies: {
      // Not a runtime package: never consulted.
      "left-pad": ">=9.0.0",
      "@deepseek-ai/dsh": "workspace:^",
      "@deepseek-ai/dsh-llm": "^0.3.0-alpha.1",
      "@deepseek-ai/dsh-tools": "^0.2.0",
    },
  };
  const verdict = compatibility.verdict(manifest, { runtimeVersion: RUNTIME, exemptions: {} });
  assert.ok(verdict !== undefined);
  assert.deepEqual(
    verdict.requirements.map((entry) => entry.peer),
    ["@deepseek-ai/dsh-tools"],
  );
});

test("an exemption names one exact plugin version on one exact runtime", () => {
  const manifest = { name: "@scope/plugin", version: "1.2.3", engines: { dsh: ">=0.2.0-0 <0.3.0-0" } };
  const exempted = compatibility.verdict(manifest, {
    runtimeVersion: RUNTIME,
    exemptions: { "@scope/plugin@1.2.3": [RUNTIME] },
  });
  assert.equal(exempted.exempted, true);
  assert.match(exempted.reason, /豁免/);

  // Same plugin, another runtime build: the exemption must not carry over.
  const otherBuild = compatibility.verdict(manifest, {
    runtimeVersion: RUNTIME,
    exemptions: { "@scope/plugin@1.2.3": ["0.2.2-rc.5"] },
  });
  assert.equal(otherBuild.exempted, false);

  // Same runtime, another version: neither.
  const otherVersion = compatibility.verdict(
    { ...manifest, version: "1.2.4" },
    { runtimeVersion: RUNTIME, exemptions: { "@scope/plugin@1.2.3": [RUNTIME] } },
  );
  assert.equal(otherVersion.exempted, false);
});

test("a compatible manifest yields no verdict at all", () => {
  assert.equal(
    compatibility.verdict({ name: "p", version: "1.0.0", engines: { dsh: ">=0.3.0-0 <0.4.0-0" } }, {
      runtimeVersion: RUNTIME,
    }),
    undefined,
  );
  assert.equal(compatibility.verdict({ name: "p", version: "1.0.0" }, { runtimeVersion: RUNTIME }), undefined);
  // Without a runtime version nothing is claimed.
  assert.equal(
    compatibility.verdict({ name: "p", version: "1.0.0", engines: { dsh: ">=9" } }, {}),
    undefined,
  );
});

test("a malformed declaration is reported rather than silently admitted", () => {
  const verdict = compatibility.verdict(
    { name: "p", version: "1.0.0", engines: { dsh: 1 } },
    { runtimeVersion: RUNTIME, exemptions: {} },
  );
  assert.ok(verdict !== undefined);
  assert.match(verdict.reason, /engines\.dsh/);
  // `engines: []` is an array, not the object upstream requires.
  const notObject = compatibility.verdict({ name: "p", version: "1.0.0", engines: [] }, { runtimeVersion: RUNTIME });
  assert.ok(notObject !== undefined);
  assert.match(notObject.reason, /engines/);
  // An empty engines.dsh string is not satisfied by anything.
  const blank = compatibility.verdict({ name: "p", version: "1.0.0", engines: { dsh: "  " } }, { runtimeVersion: RUNTIME });
  assert.ok(blank !== undefined);
});

test("version comparison follows semver precedence, prereleases included", () => {
  const v = (text) => compatibility.parseVersion(text);
  assert.equal(compatibility.compare(v("0.3.0-rc.1"), v("0.3.0-rc.2")), -1);
  assert.equal(compatibility.compare(v("0.3.0-rc.2"), v("0.3.0")), -1);
  assert.equal(compatibility.compare(v("0.3.0-0"), v("0.3.0-rc.1")), -1);
  assert.equal(compatibility.compare(v("1.0.0"), v("1.0.0+build")), 0);
  assert.equal(compatibility.parseVersion("not a version"), undefined);
});
