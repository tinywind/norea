import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const INTEGRATION_TEST_FILES = Object.freeze([
  "src/db/schema.test.ts",
  "src/db/client-recovery.test.ts",
  "src/lib/user-state/e2e-retention.test.ts",
  "src/lib/user-state/live-wire.test.ts",
]);

export function resolveWorkerCount(env = process.env, parallelism = availableParallelism()) {
  const override = Number.parseInt(env.NOREA_VERIFY_JOBS ?? "", 10);
  if (Number.isInteger(override) && override > 0) {
    return override;
  }
  return Math.max(1, Math.floor(parallelism / 2));
}

export function resolveCargoJobs(env = process.env, workers = resolveWorkerCount(env)) {
  const override = Number.parseInt(env.CARGO_BUILD_JOBS ?? "", 10);
  if (Number.isInteger(override) && override > 0) {
    return String(override);
  }
  return String(workers);
}

export function listNodeTestFiles(baseDir = rootDir) {
  const scriptsDir = join(baseDir, "scripts");
  return readdirSync(scriptsDir)
    .filter((entry) => entry.endsWith(".node-test.mjs"))
    .sort()
    .map((entry) => `scripts/${entry}`);
}

function resolvePnpmStep(scriptName, env, platform) {
  const npmExecPath = env.npm_execpath;
  if (npmExecPath && /\.[cm]?js$/i.test(npmExecPath)) {
    return {
      label: `pnpm ${scriptName}`,
      command: process.execPath,
      args: [npmExecPath, "run", scriptName],
      display: `pnpm run ${scriptName}`,
    };
  }
  return {
    label: `pnpm ${scriptName}`,
    command: platform === "win32" ? "pnpm.cmd" : "pnpm",
    args: ["run", scriptName],
    shell: platform === "win32",
    display: `pnpm run ${scriptName}`,
  };
}

function resolveVitestStep(suite, workers, baseDir, extraArgs = []) {
  const vitestBin = join(baseDir, "node_modules", "vitest", "vitest.mjs");
  const args = [vitestBin, "run", "--maxWorkers", String(workers), ...extraArgs];
  const extraDisplay = extraArgs.length > 0 ? ` ${extraArgs.join(" ")}` : "";
  return {
    label: suite === "unit" ? "Fast unit tests" : "Integration, migration, recovery, and E2E tests",
    command: process.execPath,
    args,
    env: { NOREA_VITEST_SUITE: suite },
    display: `NOREA_VITEST_SUITE=${suite} vitest run --maxWorkers ${workers}${extraDisplay}`,
  };
}

function resolveNodeTestsStep(nodeTestFiles) {
  return {
    label: "Build and repo script tests",
    command: process.execPath,
    args: ["--test", ...nodeTestFiles],
    display: `node --test ${nodeTestFiles.join(" ")}`,
  };
}

export function buildVerificationPlan(mode, options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const workers = options.workers ?? resolveWorkerCount(env);
  const cargoJobs = options.cargoJobs ?? resolveCargoJobs(env, workers);
  const includeAndroid = options.includeAndroid ?? env.NOREA_VERIFY_ANDROID === "1";
  const baseDir = options.rootDir ?? rootDir;
  const nodeTestFiles = options.nodeTestFiles ?? listNodeTestFiles(baseDir);
  const extraArgs = options.extraArgs ?? [];

  if (mode === "unit") {
    return {
      mode,
      workers,
      cargoJobs,
      steps: [resolveVitestStep("unit", workers, baseDir, extraArgs)],
      notes: [],
    };
  }

  if (mode === "integration") {
    return {
      mode,
      workers,
      cargoJobs,
      steps: [resolveVitestStep("integration", workers, baseDir, extraArgs)],
      notes: [],
    };
  }

  if (mode === "scripts") {
    return {
      mode,
      workers,
      cargoJobs,
      steps: [resolveNodeTestsStep(nodeTestFiles)],
      notes: [],
    };
  }

  const notes = [];
  const steps = [
    resolvePnpmStep("lint", env, platform),
    resolvePnpmStep("format:check", env, platform),
    resolvePnpmStep("tsc", env, platform),
    resolveVitestStep("unit", workers, baseDir),
    resolveNodeTestsStep(nodeTestFiles),
  ];

  if (mode === "push") {
    if (platform === "win32") {
      steps.push({
        label: "Windows Rust check",
        command: "cargo",
        args: ["check", "--manifest-path", "src-tauri/Cargo.toml", "-j", cargoJobs],
        env: { CARGO_BUILD_JOBS: cargoJobs },
        display: `CARGO_BUILD_JOBS=${cargoJobs} cargo check --manifest-path src-tauri/Cargo.toml -j ${cargoJobs}`,
      });
    } else {
      notes.push("Skipping desktop Rust check outside Windows.");
    }
    return { mode, workers, cargoJobs, steps, notes };
  }

  if (mode === "full") {
    steps.push(resolveVitestStep("integration", workers, baseDir));
    steps.push(resolvePnpmStep("build", env, platform));

    if (platform === "win32") {
      steps.push(
        {
          label: "Windows Rust formatting check",
          command: "rustfmt",
          args: [
            "--edition",
            "2021",
            "--check",
            "src/db/tx/metadata_journal.rs",
            "src/db/work_metadata/document.rs",
          ],
          cwd: join(baseDir, "src-tauri"),
          display:
            "(src-tauri) rustfmt --edition 2021 --check src/db/tx/metadata_journal.rs src/db/work_metadata/document.rs",
        },
        {
          label: "Windows Rust Clippy check",
          command: "cargo",
          args: [
            "clippy",
            "--lib",
            "--locked",
            "--no-deps",
            "-j",
            cargoJobs,
            "--",
            "-D",
            "clippy::correctness",
          ],
          cwd: join(baseDir, "src-tauri"),
          env: { CARGO_BUILD_JOBS: cargoJobs },
          display: `(src-tauri) CARGO_BUILD_JOBS=${cargoJobs} cargo clippy --lib --locked --no-deps -j ${cargoJobs} -- -D clippy::correctness`,
        },
        {
          label: "Windows Rust unit tests",
          command: "cargo",
          args: ["test", "--lib", "--locked", "-j", cargoJobs, "--", `--test-threads=${cargoJobs}`],
          cwd: join(baseDir, "src-tauri"),
          env: { CARGO_BUILD_JOBS: cargoJobs },
          display: `(src-tauri) CARGO_BUILD_JOBS=${cargoJobs} cargo test --lib --locked -j ${cargoJobs} -- --test-threads=${cargoJobs}`,
        },
      );
    } else {
      notes.push("Skipping Windows Rust checks outside Windows.");
    }

    if (includeAndroid) {
      const gradlew = platform === "win32" ? "gradlew.bat" : "./gradlew";
      steps.push({
        label: "Android JVM unit tests",
        command: gradlew,
        args: [":app:testUniversalDebugUnitTest", "--no-daemon", `--max-workers=${workers}`],
        cwd: join(baseDir, "src-tauri/gen/android"),
        shell: platform === "win32",
        display: `(src-tauri/gen/android) ${gradlew} :app:testUniversalDebugUnitTest --no-daemon --max-workers=${workers}`,
      });
    } else {
      notes.push(
        "Skipping Android JVM unit tests. Set NOREA_VERIFY_ANDROID=1 after Android SDK/build setup to include them.",
      );
    }

    return { mode, workers, cargoJobs, steps, notes };
  }

  throw new Error(
    `Unsupported verification mode: ${mode}. Expected push, full, unit, integration, or scripts.`,
  );
}

export function parseCliArgs(argv) {
  const mode = argv[0];
  if (!mode) {
    throw new Error(
      "Missing verification mode. Expected push, full, unit, integration, or scripts.",
    );
  }
  const rest = argv.slice(1);
  let dryRun = false;
  const extraArgs = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--") {
      if (mode === "push" || mode === "full") {
        continue;
      }
      extraArgs.push(...rest.slice(index + 1));
      break;
    }
    if (arg === "--dry-run" && (mode === "push" || mode === "full")) {
      dryRun = true;
      continue;
    }
    extraArgs.push(arg);
  }
  return { mode, dryRun, extraArgs };
}

function formatSeconds(ms) {
  return `${(ms / 1000).toFixed(2)}s`;
}

function runVerification(argv) {
  const { mode, dryRun, extraArgs } = parseCliArgs(argv);
  const plan = buildVerificationPlan(mode, { extraArgs });

  if (dryRun) {
    console.log(
      `[dry-run] verify-${plan.mode} (maxWorkers=${plan.workers}, cargoJobs=${plan.cargoJobs})`,
    );
    for (const [index, step] of plan.steps.entries()) {
      console.log(`  ${index + 1}. [${step.label}] ${step.display}`);
    }
    for (const note of plan.notes) {
      console.log(`  note: ${note}`);
    }
    return;
  }

  const startedAt = Date.now();
  for (const step of plan.steps) {
    const stepStart = Date.now();
    console.log(`\n==> ${step.label}: ${step.display}`);
    const result = spawnSync(step.command, step.args, {
      cwd: step.cwd ?? rootDir,
      env: { ...process.env, ...step.env },
      shell: step.shell ?? false,
      stdio: "inherit",
    });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      process.exit(result.status ?? 1);
    }
    console.log(`✓ ${step.label} (${formatSeconds(Date.now() - stepStart)})`);
  }

  for (const note of plan.notes) {
    console.log(`i ${note}`);
  }

  if (mode === "push" || mode === "full") {
    console.log(`\nverify-${mode} passed in ${formatSeconds(Date.now() - startedAt)}.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runVerification(process.argv.slice(2));
}
