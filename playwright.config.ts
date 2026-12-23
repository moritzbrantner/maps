import { defineConfig, devices } from "@playwright/test";

import { browserTestPort } from "./e2e/helpers/test-port";
import { WEBGPU_SWIFTSHADER_ARGS } from "./e2e/helpers/webgpu-args";

const port = browserTestPort(5181);

export default defineConfig({
  expect: {
    toHaveScreenshot: {
      animations: "disabled",
      maxDiffPixelRatio: 0.02,
    },
  },
  projects: [
    {
      name: "chromium",
      grepInvert: /@mobile/,
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: {
          args: WEBGPU_SWIFTSHADER_ARGS,
        },
        viewport: { height: 1000, width: 1440 },
      },
    },
    {
      name: "mobile-chromium",
      grep: /@mobile/,
      use: {
        ...devices["Pixel 5"],
        launchOptions: {
          args: WEBGPU_SWIFTSHADER_ARGS,
        },
        viewport: { height: 844, width: 390 },
      },
    },
  ],
  reporter: [["list"], ["html", { open: "never" }]],
  snapshotPathTemplate: "{testDir}/__screenshots__/{testFilePath}/{arg}{ext}",
  timeout: 60_000,
  testDir: "e2e",
  // Software GPU rendering shares the CI runner's CPU with browser assertions.
  // One worker prevents independent GPU contexts from starving each other.
  workers: process.env.CI ? 1 : undefined,
  // Software-GPU timing on shared CI runners makes single attempts flaky. A retry that passes is
  // still reported as flaky, so instability stays visible without failing the whole run.
  retries: process.env.CI ? 2 : 0,
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    video: "retain-on-failure",
  },
  webServer: {
    command: `VITE_MAPS_WASM_SHOWCASE=1 bun run dev -- --host 127.0.0.1 --port ${port} --strictPort`,
    reuseExistingServer: false,
    url: `http://127.0.0.1:${port}`,
  },
});
