# Knowledge sharing discovery

The user approved: allow discovery and requests, retaining explicit per-group owner confirmation.

Each account can mark its own knowledge bases as willing to share. The default is false, including existing knowledge bases. This is an offer of discoverability, not a read grant. Only self-owned knowledge bases may be offered; imported, provisioned and borrowed resources cannot be offered again.

The owner manages this flag in the knowledge library. Administrators choosing a source account in group shared capabilities see checkboxes for that account's offered knowledge bases, labelled by name and ID. No raw ID entry or fallback enumeration of private knowledge bases is permitted. A missing, disabled or unavailable source fails closed.

Saving requests still requires the source owner's existing per-group confirmation. No model, MCP, credential or content access is granted by discovery. Confirmed grants remain independently withdrawable through existing sharing controls. Disabling discoverability hides the item and prevents new requests; it does not silently revoke confirmed grants. Previously pending private/unavailable entries can be removed but cannot be silently renewed.

Discovery returns only offered KB IDs and names. The server validates new requests against current offers, independently of the UI. Authenticated owner mutations validate ownership, account identity, origin and strict input types. Refresh, stale account switches, failed loads and disposal cannot expose another account's choices or apply an obsolete selection. Existing confirmed entries remain visible for removal.

Validation covers persistence/defaults, owner boundaries, private catalog filtering, forged IDs, unavailable source handling, existing confirmation/withdrawal, owner UI controls, admin selections and stale UI state. Required repository checks and shipped-binary checks are run with raw failures reported accurately. Publication follows the repository's independent dual-remote histories.
