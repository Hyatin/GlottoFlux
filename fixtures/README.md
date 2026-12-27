# Original deterministic fixtures (Phase I-A)

Three generated JSON manifests, regenerated with `node scripts/generate-fixtures.mjs`:
- F-A: two chapters, 12 source sentences and anchors, four paragraphs; target and native full coverage, independent simplified/summary/explanation. A01 maps two English spans to one source anchor. Target paragraph one = 9000 ms virtual duration.
- F-A-phrase: 13 anchors, still 12 source sentences; first sentence split into two phrase anchors. Its source document is the same, content version different.
- F-A-unaligned: same 12-anchor spine as F-A, distinct representation/track versions; A03/A04 merged English mapping with unavailable interior time boundary, simplified A04 lacks media.

All text is original, authored for this project; `mediaAvailability: virtual_only` intentionally means no real audio file is distributed or resolvable. The generator hashes exact deterministic silent PCM WAV reference bytes; neither silence nor synthetic timecodes constitute authentic spoken-language audio or alignment evidence. Text and manifest digest integrity tested separately. The actual Web probe generates a distinct four-second calibration signal. No commercial content, credentials, or downloaded novels included. Human linguistic review and genuine TTS alignment are future tasks.
