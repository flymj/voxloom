// Public resource facade for the administration console.
//
// The canonical assets are the deterministic client build in
// ./console/generated.ts, produced by `bun run console:build` from
// src/admin/console/client. This module only re-exports them so the server
// routes (src/admin/console-server.ts) and the compiled-binary embedding keep
// one stable import path. Do not add UI code or a second asset copy here.
export { CONSOLE_CSS, CONSOLE_HTML, CONSOLE_JS } from "./console/generated.ts";
