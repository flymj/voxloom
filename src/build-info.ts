declare const VOXLOOM_RUNTIME_SOURCE_REVISION: string;
declare const VOXLOOM_BINARY_MODE: string;

export const BUILD_INFO = Object.freeze({
  dingtalkStreamVersion: "2.1.7-beta.1",
  dingtalkOpenApiVersion: "2.2.46",
  runtimeSourceRevision:
    typeof VOXLOOM_RUNTIME_SOURCE_REVISION === "string"
      ? VOXLOOM_RUNTIME_SOURCE_REVISION
      : "development",
  binaryMode:
    typeof VOXLOOM_BINARY_MODE === "string"
      ? VOXLOOM_BINARY_MODE
      : "source",
});
