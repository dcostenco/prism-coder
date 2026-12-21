import { describe, it, expect } from "vitest";
import { Ajv } from "ajv";
import { APP_CHECK_TOOL } from "../../src/tools/appCheckDefinitions.js";

describe("appCheck inputSchema", () => {
  const ajv = new Ajv({ strict: false });
  const validate = ajv.compile(APP_CHECK_TOOL.inputSchema);

  const validInitialRequest = {
    origin: "http://127.0.0.1:3000",
    start: "/help",
    config: "M390",
    spec: {
      steps: [
        { op: "goto", path: "/help" },
        { op: "activate", locator: { by: "role", role: "button", name: "More" } },
      ],
    },
  };
  it("accepts a first goto without duplicate start but still requires a device and origin", () => {
    const { origin, spec, config } = validInitialRequest;
    expect(validate({ origin, spec, config })).toBe(true);
    expect(validate({ origin, spec })).toBe(false);
    expect(validate({ config, spec })).toBe(false);
    expect(validate({ origin, spec, config, start: null })).toBe(false);
  });

  it("accepts a valid initial request", () => {
    expect(validate(validInitialRequest)).toBe(true);
  });

  it("accepts a retest with compare_to alone", () => {
    expect(
      validate({
        compare_to: "run_00",
      })
    ).toBe(true);
  });

  it("rejects spec with empty object", () => {
    expect(
      validate({ ...validInitialRequest, spec: {} })
    ).toBe(false);
  });

  it("rejects spec with empty steps array", () => {
    expect(
      validate({ ...validInitialRequest, spec: { steps: [] } })
    ).toBe(false);
  });

  it("rejects timeout_ms of 60000", () => {
    expect(
      validate({ ...validInitialRequest, timeout_ms: 60000 })
    ).toBe(false);
  });

  it("rejects missing name on button locator", () => {
    expect(
      validate({
        origin: "http://127.0.0.1:3000",
        start: "/help",
        config: "M390",
        spec: {
          steps: [
            { op: "goto", path: "/help" },
            { op: "activate", locator: { by: "role", role: "button" } },
          ],
        },
      })
    ).toBe(false);
  });

  it("rejects mixed initial and compare_to", () => {
    expect(
      validate({ ...validInitialRequest, compare_to: "run_00" })
    ).toBe(false);
  });

  it("rejects an empty call", () => {
    expect(validate({})).toBe(false);
  });
});
