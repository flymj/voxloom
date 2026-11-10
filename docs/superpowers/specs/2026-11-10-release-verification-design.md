# Optional native-shard release verification

The SAIL recovery release must run the complete verification contract before deployment. Long monolithic runs have exposed unrelated test-global state and platform fixture assumptions, making each correction expensive to revalidate.

Two viable approaches are the existing single Bun test process and Bun's native file sharding. The implementation choice is an opt-in native-shard runner; the default remains one process. This is an agent implementation decision under the user's instruction to repair, test and deploy directly.

`VOXLOOM_VERIFY_SHARDS` accepts integers 1 through 8. Every native shard index from 1 through N must run exactly once with the same Bun executable. No file filters, test exclusions, test-case concurrency or ignored failures are introduced. Each shard has a private retained log; the parent waits for every child and fails if any child fails.

Only a successful complete test stage may proceed to typecheck, compile, compiled smoke and compile-all, in their existing order. Invalid configuration must fail before spawning. Child failure and interruption must not permit deployment. Product execution and account behavior are unchanged.
