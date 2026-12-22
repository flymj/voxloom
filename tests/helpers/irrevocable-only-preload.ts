// `bun --preload` for a child process (the agent executor): its Runtime looks like one that predates `verbatim_v1`.
import { irrevocableOnlyRuntime } from "./irrevocable-only-runtime.ts";

irrevocableOnlyRuntime();
