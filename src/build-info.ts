declare const VOXLOOM_SOURCE_REVISION: string;
declare const VOXLOOM_SOURCE_DIRTY: boolean;
declare const VOXLOOM_RUNTIME_SOURCE_REVISION: string;
declare const VOXLOOM_RUNTIME_SOURCE_DIRTY: boolean;
declare const VOXLOOM_BINARY_MODE: string;

export const BUILD_INFO = Object.freeze({
  dingtalkStreamVersion: "2.1.7-beta.1",
  // Outbound OpenAPI calls are direct REST over the IPv4-pinned transport;
  // no @alicloud SDK ships anymore.
  dingtalkOpenApiVersion: "direct-rest",
  voxloomSourceRevision:
    typeof VOXLOOM_SOURCE_REVISION === "string"
      ? VOXLOOM_SOURCE_REVISION
      : "development",
  voxloomSourceDirty:
    typeof VOXLOOM_SOURCE_DIRTY === "boolean" ? VOXLOOM_SOURCE_DIRTY : true,
  runtimeSourceRevision:
    typeof VOXLOOM_RUNTIME_SOURCE_REVISION === "string"
      ? VOXLOOM_RUNTIME_SOURCE_REVISION
      : "development",
  runtimeSourceDirty:
    typeof VOXLOOM_RUNTIME_SOURCE_DIRTY === "boolean"
      ? VOXLOOM_RUNTIME_SOURCE_DIRTY
      : true,
  binaryMode:
    typeof VOXLOOM_BINARY_MODE === "string"
      ? VOXLOOM_BINARY_MODE
      : "source",
});
