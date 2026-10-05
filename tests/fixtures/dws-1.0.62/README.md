# DWS 1.0.62 real-trace fixtures

Sanitised real capture taken on 2026-10-05 from DWS v1.0.62 (commit 70323e14, build 2026-09-16T08:35:04Z).
Files `00`-`04` are the version, device login (stderr prompt and stdout JSON), `profile list`, `contact user get-self`
and `auth status` outputs, plus argv/exit/timing records. `parser-validation.json` is the supervisor's hand check.

Placeholders left as produced by the sanitiser: `CORP_A`, `USER_A`, `USER_B`, `ID_A`, `<redacted-text-N:S|M>`,
`<email>`, `<phone>`, `<token-1>`, `<token-2>`.

Two placeholders were not valid for the parser and were replaced with clearly synthetic values:

- `<token-3>` (the `callerUmt` value inside the verification URLs) -> `SYNTHETICcallerUmt0123456789abcdef`
- `USERCODE_A` (the device user code) -> `WXYZ-1234`

Do not replace these with real values. Only the tests under `tests/personal-dws-real-trace.test.ts` read this directory.
