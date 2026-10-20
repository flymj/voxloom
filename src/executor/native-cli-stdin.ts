import { z } from "zod";
import { NATIVE_CLI_MAX_STDIN_BASE64_CHARS, validNativeCliStdin } from "./native-cli-contract.ts";
export { NATIVE_CLI_MAX_STDIN_BYTES, NATIVE_CLI_MAX_STDIN_BASE64_CHARS, validNativeCliStdin } from "./native-cli-contract.ts";

export const nativeCliStdinSchema = z.string().max(NATIVE_CLI_MAX_STDIN_BASE64_CHARS).refine(validNativeCliStdin);
