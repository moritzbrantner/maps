import { defineConfig, devices } from "@playwright/test";

import { browserTestPort } from "./e2e/helpers/test-port";
import { WEBGPU_SWIFTSHADER_ARGS } from "./e2e/helpers/webgpu-args";

const port = browserTestPort(5182);

export default defineConfig({
  outputDir: "test-results-hosted",
  projects: [
    {
      name: "hosted-chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: {
          args: WEBGPU_SWIFTSHADER_ARGS,
        },
        viewport: { height: 1000, width: 1440 },
      },
    },
  ],
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "playwright-report-hosted" }],
    ["./e2e-hosted/state-coverage-reporter.ts"],
  ],
  testDir: "e2e-hosted",
  testMatch: "**/*.spec.ts",
  timeout: 60_000,
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    video: "retain-on-failure",
  },
  webServer: {
    command: `bunx --bun vite preview --host 127.0.0.1 --port ${port} --strictPort --base /maps/`,
    reuseExistingServer: false,
    url: `http://127.0.0.1:${port}/maps/`,
  },
});
