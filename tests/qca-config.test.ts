import { describe, expect, test } from "bun:test";

import { resolvePaths } from "../src/config/paths.ts";
import { readInjectedQcaPat } from "../src/secrets/credential-store.ts";

describe("QCA configuration", () => {
  test("an absent endpoint leaves the remote plane unconfigured", () => {
    const paths = resolvePaths("/tmp/voxloom-qca-test", {});
    expect(paths.qcaEndpoint).toBe("");
  });

  test("an endpoint is normalized without a trailing slash", () => {
    const paths = resolvePaths("/tmp/voxloom-qca-test", {
      VOXLOOM_QCA_ENDPOINT: "https://example.invalid/api/v1/  ",
    });
    expect(paths.qcaEndpoint).toBe("https://example.invalid/api/v1");
  });

  test("a non-HTTPS endpoint is rejected", () => {
    expect(() =>
      resolvePaths("/tmp/voxloom-qca-test", {
        VOXLOOM_QCA_ENDPOINT: "http://example.invalid",
      })
    ).toThrow("VOXLOOM_QCA_ENDPOINT must be an https URL");
  });

  test("the token is read from the environment and trimmed", () => {
    expect(readInjectedQcaPat({ VOXLOOM_QCA_PAT: "  pt-abc  " })).toBe("pt-abc");
    expect(readInjectedQcaPat({})).toBeNull();
    expect(readInjectedQcaPat({ VOXLOOM_QCA_PAT: "   " })).toBeNull();
  });
});
