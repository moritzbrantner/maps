import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

/** The part of a consuming app's compiled Tailwind stylesheet that Maps used to override. */
const appStyles = `
  @layer theme, base, components, utilities;
  @layer theme { :root { --radius-lg: 3px; } }
  @layer base { button { padding: 0; } }
  @layer utilities {
    .relative { position: relative; }
    .flex-col { flex-direction: column; }
    @media (width >= 80rem) {
      .xl\\:sticky { position: sticky; }
      .xl\\:flex-row { flex-direction: row; }
    }
  }
`;

for (const stylesheet of ["styles.css", "styles.full.css"]) {
  for (const order of ["app first", "maps first"]) {
    test(`${stylesheet} leaves the app's responsive classes alone, ${order} @smoke`, async ({
      page,
    }) => {
      // `maplibre.css` is imported by URL and holds no layers; the page needs neither.
      const mapsStyles = readFileSync(path.join(process.cwd(), stylesheet), "utf8").replace(
        '@import "./maplibre.css";',
        "",
      );
      const sheets = order === "app first" ? [appStyles, mapsStyles] : [mapsStyles, appStyles];
      await page.setContent(`
        ${sheets.map((css) => `<style>${css}</style>`).join("")}
        <div id="layout" class="relative xl:sticky flex-col xl:flex-row"></div>
        <button id="utility" class="px-3">Button</button>
        <div id="light" class="mb-maps__feature-popup">Popup</div>
        <div style="--popover: rgb(1, 2, 3); --popover-foreground: rgb(250, 251, 252)">
          <div id="themed" class="mb-maps__feature-popup">Popup</div>
        </div>
      `);

      const layout = page.locator("#layout");
      await expect(layout).toHaveCSS("position", "sticky");
      await expect(layout).toHaveCSS("flex-direction", "row");
      expect(
        await page.evaluate(() =>
          getComputedStyle(document.documentElement).getPropertyValue("--radius-lg").trim(),
        ),
      ).toBe("3px");
      // A utility only Maps ships still beats the app's reset.
      await expect(page.locator("#utility")).toHaveCSS("padding-left", "12px");
      await expect(page.locator("#light")).toHaveCSS("background-color", "rgb(255, 255, 255)");
      await expect(page.locator("#themed")).toHaveCSS("background-color", "rgb(1, 2, 3)");
      await expect(page.locator("#themed")).toHaveCSS("color", "rgb(250, 251, 252)");
    });
  }
}
