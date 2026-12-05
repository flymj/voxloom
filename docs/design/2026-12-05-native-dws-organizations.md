# DWS organizations in personal desktop mode

A native DWS profile selects one organization and user inside an existing OS login. A person can have multiple profiles. Each external group duty retains its own organization, subject, credential generation and group ID.

The local Flybots bundle starts its personal engine with `up --native-dws-profiles`. The grant belongs to the single owner resolved by personal mode with its supervised host-environment executor. An isolated executor or an ordinary server does not acquire access to the desktop's DWS login. The executable must be a direct, owner-safe local binary. The host pins its digest and checks it before use.

Organization discovery runs `dws profile list --format json` and verifies each selected organization and subject with a profile-scoped `contact user get-self`. Failed verification of one organization leaves the other verified organizations usable. The user interface receives opaque scoped handles, organization names and a completeness indicator. The native selector, user name, home directory and credentials are unnecessary for the organization picker.

Each authorized operation supplies the verified `--profile` on that invocation. No global profile switch or credential copy takes place. Existing managed duties that match a verified native login keep their stored identity and revisions. Their native route is limited to duty commands. Changes to the available profile or executable invalidate proofs associated with the old route. Discovery, native command preparation and provider claim checks are in `src/accounts/personal-tools/native-dws-profiles.ts`, `native-dws-host.ts` and `control-store.ts`.

A group search proves the selected executable's read-only search command independently. Older supported binaries use the paged `chat search` command. Binaries exposing the search shortcut use `chat +chat-search`. Event, history and group reply operations have separate requirements. Searching a group or choosing it as a candidate never enables a listener or sends a message.

Validation includes two native organizations with the same user, an existing managed binding, partial discovery, logout, restart, search pagination and source changes during a search. Business traffic in these tests is synthetic.
