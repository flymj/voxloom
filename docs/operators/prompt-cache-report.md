# Prompt cache report

`voxloom [--data-dir PATH] ops cache-report [--since 90m|24h|7d] [--json]`
measures prompt-cache behaviour from facts VoxLoom already records. It is
read-only, creates nothing, and prints identifiers and counters only: no prompt
text, no instruction-block digests, no user content. Default window: 24h
(maximum 366d; telemetry itself is retained for 30 days).

## Where the data is read from

`model.usage` is written by the process that runs the Runtime, into that
process's own data directory. The report reads every store it can find under
`--data-dir`: `<data>/telemetry.sqlite` (in-process Runtime / Console) and
`<data>/local-executor/telemetry.sqlite` (local executor mode, e.g. `voxloom
up`), and merges their rows. An isolated executor runs as another OS user and
keeps its store in its own data directory, which this command cannot see from
the Console's directory: run the report as that user, or pass `--data-dir` set
to the executor's data directory.

## What it shows

Cache facts come from retained `model.usage` telemetry. One row per
(agent, provider, API format, model binding, upstream model, purpose); a field
the event did not carry shows as `unknown`.

- `requests`: persisted usage facts in the window (not provider attempts).
- `cacheObserved` / `cacheUnavailable` / `unavailableShare`: whether the
  provider reported both cache read and write counters. High unavailable
  share means the provider or adapter reports no cache data, not that caching
  failed.
- `normalizedInputTokens`, `cacheReadTokens`, `cacheWriteTokens`: sums.
  Normalized input counts cached tokens once, whether the provider reports them
  as part of input (`subset_of_input`, OpenAI style) or beside it
  (`separate_from_input`, Anthropic style).
- `hitRatio` = cache read tokens / normalized input tokens, over only the
  requests with observed cache and known semantics (`ratioRequests`,
  `ratioInputTokens`). Observed-cache requests with unknown semantics are
  counted in `unknownSemanticsRequests` and left out. `null` means a zero
  denominator.

Prefix stability comes from the per-Run context manifests in the registry.
For each agent it reports the share of consecutive runs whose stable-prefix
digest was identical (`stablePrefixReuseRate`, and the same measure within one
Runtime session). If the registry or manifests cannot be read it prints
`Prefix stability: not recorded`. Runs submitted before the admission record
existed show under agent `unknown`.

## How to read it

- Low `hitRatio` with a high `stablePrefixReuseRate`: the prefix is stable but
  caching is off or not reported; check the next section.
- Low `stablePrefixReuseRate`: the prefix keeps changing, so no cache could hit.
- A stable digest is not proof of a cache hit; only cache read tokens are.
- A truncated scan (shown in the output) makes totals a lower bound.

## Anthropic caching is off by default

The Runtime's Anthropic adapter sends the system prompt as one cacheable block,
but explicit caching is enabled only when both the environment variable
`FLYCLAW_PROMPT_CACHE_ANTHROPIC` is truthy and the model's
`supports_prompt_cache` capability is true. VoxLoom sets neither. VoxLoom orders
instruction blocks by stability but flattens them to one string before
submitting, so block boundaries are not passed to the adapter.

## Recommended experiment

1. Run the report on a deployment and keep the output as the baseline.
2. Enable both switches on one deployment only.
3. Run the same workload for a comparable window and compare `hitRatio`,
   `cacheWriteTokens` and `unavailableShare` per model binding.
4. Only then consider passing block boundaries to the adapter. No saving is
   assumed; decide from the numbers.
