# KMEM D-ATIS history

The generator retains observations for the past 720 elapsed hours, including the exact cutoff. It prunes by the original UTC observation time. A later retrieval never extends a broadcast's life. Identical normalized broadcasts combine provider names and retain the earliest recorded first-seen time. Different text, letters and arrival or departure variants remain distinct.

Lookup reads the ordinary generated `atis_history.json`. Its `coverageStartZ` and `coverageEndZ` describe the earliest and latest retained observations. The older `archiveStartedZ` field tracks the initial collection date. A gap between archived reports can reflect missed retrievals or a period without an observed change. These records cannot establish when a provider first published a broadcast.

## One-time migration

The seed comes from the public `atis_history.json` history at [84e108f5](https://github.com/btenner1013/kmem-ops-board/commit/84e108f548843c3824880383f5d6405ec29c536f). It contains 1,026 KMEM broadcasts from November 30 at 13:54 UTC through December 30 at 12:54 UTC, 2026. There were 860 distinct observation times. Five additional records shared the same letter and timestamp with another report but had different wording. The longest interval between retained observations was 120 minutes.

The first ordinary publisher after release reads the reviewed seed in its scratch clone, verifies its digest, merges it with the existing archive and that run's live broadcasts, and prunes any observations outside the rolling window. The archive and its `backfillCommit` marker are written together. If the write or publication fails, the next host still sees the previous published file and can retry. Missing or invalid seed data does not block live archiving. Once the seed ages out, the generator ignores it entirely.

The seed contains broadcast fields and public source identifiers only. The updater does not invoke the extractor, scan Git history, make additional requests or create a separate publication. The underscore directory holds migration inputs outside normal Jekyll output. There is no non-KMEM seed.

## Verification

Run the following from the Board checkout with an existing full local Board archive containing the pinned revision. The verifier makes no fetches.

```text
python -B backfill_atis_history.py <path-to-full-local-Board-repository>
python -B -m unittest -b test_atis_history
```

The verifier compares the reconstructed broadcasts with both the reviewed digest and the committed seed. Its optional `--create` flag can recreate a missing seed from matching history only. It cannot replace a seed or write the publisher's active archive.
