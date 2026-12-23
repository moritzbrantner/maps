import { describe, expect, it } from "vitest";

import { browserTestPort } from "../e2e/helpers/test-port";

describe("browserTestPort", () => {
  it("keeps the suite's default without MAPS_TEST_PORT", () => {
    expect(browserTestPort(5181, {})).toBe(5181);
    expect(browserTestPort(5181, { MAPS_TEST_PORT: "" })).toBe(5181);
  });

  it("moves every suite to MAPS_TEST_PORT", () => {
    expect(browserTestPort(5181, { MAPS_TEST_PORT: "6200" })).toBe(6200);
  });

  it.each(["0", "65536", "-1", "51.5", "0x1435", "port"])("rejects %s", (value) => {
    expect(() => browserTestPort(5181, { MAPS_TEST_PORT: value })).toThrow(/MAPS_TEST_PORT/);
  });
});
