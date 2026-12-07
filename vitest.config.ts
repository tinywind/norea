import { configDefaults, defineConfig } from "vitest/config";
import { INTEGRATION_TEST_FILES } from "./scripts/verify.mjs";

const suite = process.env.NOREA_VITEST_SUITE;
const allTests = ["src/**/*.test.ts", "src/**/*.test.tsx"];

export default defineConfig({
  test: {
    environment: "node",
    include: suite === "integration" ? [...INTEGRATION_TEST_FILES] : allTests,
    exclude:
      suite === "unit"
        ? [...configDefaults.exclude, ...INTEGRATION_TEST_FILES]
        : configDefaults.exclude,
    maxWorkers: "50%",
    reporters: ["default"],
  },
});
