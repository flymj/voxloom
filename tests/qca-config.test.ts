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

  test("a scheme without a host is rejected instead of normalizing to https:", () => {
    for (const endpoint of ["https://", "https:///", "https://  ", "not-a-url"]) {
      expect(() =>
        resolvePaths("/tmp/voxloom-qca-test", { VOXLOOM_QCA_ENDPOINT: endpoint })
      ).toThrow("VOXLOOM_QCA_ENDPOINT must be an https URL");
    }
  });

  test("every trailing slash is stripped from an endpoint", () => {
    const paths = resolvePaths("/tmp/voxloom-qca-test", {
      VOXLOOM_QCA_ENDPOINT: "https://example.invalid/api///",
    });
    expect(paths.qcaEndpoint).toBe("https://example.invalid/api");
  });

  test("an uppercase scheme is accepted and canonicalized", () => {
    const paths = resolvePaths("/tmp/voxloom-qca-test", {
      VOXLOOM_QCA_ENDPOINT: "HTTPS://example.invalid",
    });
    expect(paths.qcaEndpoint).toBe("https://example.invalid");
  });

  test("the token is read from the environment and trimmed", () => {
    expect(readInjectedQcaPat({ VOXLOOM_QCA_PAT: "  pt-abc  " })).toBe("pt-abc");
    expect(readInjectedQcaPat({})).toBeNull();
    expect(readInjectedQcaPat({ VOXLOOM_QCA_PAT: "   " })).toBeNull();
  });
});
