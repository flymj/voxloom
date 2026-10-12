# Pinyin bigram model notice

`pinyin-bigram.bin` (`aerie.pinyin-bigram.v1`) is a table of word-pair counts. It is derived
statistics, not a copy of any text: only counts of adjacent dictionary words remain, no sentence
or passage of the corpus can be reconstructed from it.

## Sources

- Corpus: `pleisto/wikipedia-cn-20230720-filtered`
  (https://huggingface.co/datasets/pleisto/wikipedia-cn-20230720-filtered), a filtered simplified
  Chinese Wikipedia dump of 2023-07-20. Wikipedia text is licensed under
  [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/); attribution goes to the
  Wikipedia contributors (page histories are available on zh.wikipedia.org). The statistics are
  distributed under the same license (CC BY-SA 4.0).
- Word list: the `rime-ice` dictionary in `../pinyin-ice/pinyin.dict` (GPL-3.0-only, see
  `../pinyin-ice/NOTICE.md`). Only the word texts are used, to segment the corpus and to name the
  model's words; no pinyin or weights are copied.

## Pinning

`SOURCE.bigram.json` records the corpus file name, byte size and SHA-256, the SHA-256 of the
dictionary used to tokenise, every training parameter (pruning threshold, held-out document
interval, tokenizer), the corpus and model statistics, and the SHA-256 and size of the output.
Every 100th document (index % 100 = 0) is held out and never counted, for evaluation.

To reproduce, download the corpus file, check it against the recorded SHA-256 (the trainer refuses
a file whose `SHA256SUMS` entry does not match), and run the command recorded in
`SOURCE.bigram.json` (`scripts/ime/train-pinyin-bigram.ts`); the output is deterministic.
`node --test scripts/pinyin-assets.test.mjs` verifies the recorded digest, header and counts.
