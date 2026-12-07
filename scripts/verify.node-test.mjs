import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";
import {
  buildVerificationPlan,
  INTEGRATION_TEST_FILES,
  resolveCargoJobs,
  resolveWorkerCount,
} from "./verify.mjs";

test("every configured integration test file exists on disk", () => {
  assert.ok(INTEGRATION_TEST_FILES.length > 0);
  for (const file of INTEGRATION_TEST_FILES) {
    assert.equal(existsSync(file), true, `Missing integration test file: ${file}`);
  }
});

test("worker and cargo job caps default to half the available cores and honor overrides", () => {
  assert.equal(resolveWorkerCount({}, 16), 8);
  assert.equal(resolveWorkerCount({}, 1), 1);
  assert.equal(resolveWorkerCount({ NOREA_VERIFY_JOBS: "4" }, 16), 4);
  assert.equal(resolveCargoJobs({}, 6), "6");
  assert.equal(resolveCargoJobs({ CARGO_BUILD_JOBS: "3" }, 6), "3");
});

test("verify-push runs fast static checks, unit tests, script tests, and Windows cargo check", () => {
  const linuxPlan = buildVerificationPlan("push", {
    platform: "linux",
    workers: 4,
    cargoJobs: "4",
    nodeTestFiles: ["scripts/verify.node-test.mjs"],
  });
  assert.deepEqual(
    linuxPlan.steps.map((step) => step.label),
    [
      "pnpm lint",
      "pnpm format:check",
      "pnpm tsc",
      "Fast unit tests",
      "Build and repo script tests",
    ],
  );
  assert.equal(linuxPlan.steps[3].env.NOREA_VITEST_SUITE, "unit");
  assert.ok(linuxPlan.steps[3].args.includes("--maxWorkers"));
  assert.ok(linuxPlan.steps[3].args.includes("4"));

  const windowsPlan = buildVerificationPlan("push", {
    platform: "win32",
    workers: 4,
    cargoJobs: "4",
    nodeTestFiles: ["scripts/verify.node-test.mjs"],
  });
  assert.equal(windowsPlan.steps.at(-1).label, "Windows Rust check");
  assert.equal(windowsPlan.steps.at(-1).env.CARGO_BUILD_JOBS, "4");
});

test("verify-full includes integration suites, production build, Windows Rust suite, and optional Android tests", () => {
  const windowsFull = buildVerificationPlan("full", {
    platform: "win32",
    workers: 4,
    cargoJobs: "4",
    includeAndroid: true,
    nodeTestFiles: ["scripts/verify.node-test.mjs"],
  });
  assert.deepEqual(
    windowsFull.steps.map((step) => step.label),
    [
      "pnpm lint",
      "pnpm format:check",
      "pnpm tsc",
      "Fast unit tests",
      "Build and repo script tests",
      "Integration, migration, recovery, and E2E tests",
      "pnpm build",
      "Windows Rust formatting check",
      "Windows Rust Clippy check",
      "Windows Rust unit tests",
      "Android JVM unit tests",
    ],
  );
  assert.equal(windowsFull.steps[5].env.NOREA_VITEST_SUITE, "integration");
  assert.ok(windowsFull.steps.at(-1).args.includes("--max-workers=4"));
});

test("dry-run prints the full plan without executing commands", () => {
  const result = spawnSync(process.execPath, ["scripts/verify.mjs", "full", "--dry-run"], {
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[dry-run\] verify-full/);
  assert.match(result.stdout, /NOREA_VITEST_SUITE=unit/);
  assert.match(result.stdout, /NOREA_VITEST_SUITE=integration/);
  assert.match(result.stdout, /pnpm run build/);
});
