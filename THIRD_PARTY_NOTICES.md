# Dictionary services and Japanese analysis data

## English dictionary service

English lookups use [Free Dictionary API](https://dictionaryapi.dev/), whose responses include definitions, examples, pronunciations and source references from Wiktionary. LinguaMate requests entries on demand, keeps their original definitions, and labels machine translations separately. The card provides a Wiktionary link for checking the original entry; English definitions are not bundled as a redistributed dataset in this repository.

## Kuromoji.js 0.1.2 and IPADIC

[Kuromoji.js](https://github.com/takuyaa/kuromoji.js), copyright Takuya Asano and contributors, is distributed under the Apache License 2.0. The bundled code includes its original dependency notices. Its only LinguaMate modification is replacing the browser dictionary loader's XMLHttpRequest with fetch so it runs inside a Manifest V3 service worker. Dictionary files are unchanged.

- [Apache License](src/vendor/kuromoji/LICENSE-2.0.txt)
- [IPADIC / NAIST / ICOT copyright and conditions](src/vendor/kuromoji/NOTICE.md)
- [Exact package source and SHA-256](src/vendor/kuromoji/SOURCE.json)

## JMdict

This package uses the [JMdict Japanese-English dictionary](https://www.edrdg.org/jmdict/j_jmdict.html), created by the Electronic Dictionary Research and Development Group (EDRDG) and its contributors, distributed as JSON by [scriptin/jmdict-simplified](https://github.com/scriptin/jmdict-simplified). The common English subset (22,647 entries) supplies frequency classification and fallback lookups. Since 1.10.0, the full English snapshot (218,930 entries) is available through 32 compressed shards. Version 1.11.0 queries the full snapshot for common words as well, preserving all matching senses and usage notes. An index of written nouns and mixed-script expressions supports compound segmentation and contextual readings. A second index of unambiguous readings for written verbs and adjectives supports checks against IPADIC. Both snapshots are dated 2026-10-19.

The data and LinguaMate's compact derivative are licensed under [Creative Commons Attribution-ShareAlike 4.0](https://creativecommons.org/licenses/by-sa/4.0/). LinguaMate shortens field names and removes unused fields, retaining headword, reading, sense restrictions and English glosses; no machine translation is added to the dictionary file. The runtime marks generated translations separately from dictionary definitions.

- [EDRDG licence statement](src/vendor/jmdict/EDRDG-LICENCE.html)
- [CC BY-SA 4.0 legal text](src/vendor/jmdict/CC-BY-SA-4.0.txt)
- [Snapshot date, source archive and checksums](src/vendor/jmdict/SOURCE.json)
- [Full English supplement source and per-file checksums](src/vendor/jmdict/extended/SOURCE.json)

### Rebuild and update

Python 3.10+ can rebuild the pinned assets without additional packages:

```sh
python tools/vendor_japanese.py --cache-dir .git
python tools/vendor_japanese_extended.py
```

Before publishing a release containing Japanese data, check for an updated JMdict snapshot (the upstream distribution normally updates weekly). To select the latest snapshot explicitly:

```sh
python tools/vendor_japanese.py --refresh-jmdict --cache-dir .git
node --test tests/*.test.cjs
```

Review the generated `SOURCE.json` and dictionary tests, then update the script's pinned release and SHA-256. Publish the refreshed data, these notices and the licence files together. Existing installed extensions receive new data with extension updates; analysis never downloads executable code or sends captions to the dictionary supplier.

## Chinese meanings for Japanese entries

LinguaMate 1.18.0 includes a modified extract of [Tomoshi dictionary open data, v2026-11-16](https://github.com/tomoshi-app/tomoshi-dict-data/releases/tag/v2026-11-16). JMdict © Electronic Dictionary Research and Development Group (EDRDG). JMdict-derived Chinese gloss translations and usage notes © Y1Z (Tomoshi), produced with language-model assistance and model review. See the upstream [licensing table](https://github.com/tomoshi-app/tomoshi-dict-data/blob/main/LICENSE.md) and [attribution notices](https://github.com/tomoshi-app/tomoshi-dict-data/blob/main/NOTICE.md). The extracted data and LinguaMate's modified Chinese dictionary files are distributed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) ([local licence](src/vendor/jmdict/CC-BY-SA-4.0.txt)).

The [build script](tools/vendor_japanese_chinese.py) checks the source archive digest, matches original JMdict entry IDs and complete English gloss lists against the bundled snapshot, and extracts only corresponding Chinese glosses and notes from `zh_defs` and `zh_defs_zhtw`. It excludes example sentences. LinguaMate indexes written expressions and compresses data by locale and entry ID. [Source details, counts and checksums](src/vendor/jmdict/zh/SOURCE.json) accompany the files. The source data can contain errors.

After changing the JMdict snapshot, rebuild the Chinese data in the same checkout so the sense numbers still match. The build needs Python 3.10+ and the `zstandard` package. Runtime lookup requires neither Python nor access to the source repository.

```sh
python -m pip install zstandard
python -B tools/vendor_japanese_chinese.py
```

## Local Japanese speech recognition

The YouTube audio worker bundles the browser distributions of [Transformers.js 3.8.1](https://www.npmjs.com/package/@huggingface/transformers/v/3.8.1) and [ONNX Runtime Web 1.22.0-dev.20250409-89f8206ba4](https://www.npmjs.com/package/onnxruntime-web/v/1.22.0-dev.20250409-89f8206ba4). The two ONNX imports in the Transformers bundle resolve to the packaged WASM-only entry point. The extension ships the WASM loader and binary alongside it. The Transformers response reader delegates to LinguaMate’s streaming reader to report downloaded bytes when the response length is unavailable.

- [Transformers.js licence](src/vendor/audio-asr/LICENSE-transformers.txt) and the [licence of the bundled Hugging Face Jinja implementation](src/vendor/audio-asr/LICENSE-jinja.txt)
- [ONNX Runtime licence](src/vendor/audio-asr/LICENSE-onnxruntime.txt) and [third-party notices](src/vendor/audio-asr/ThirdPartyNotices-onnxruntime.txt)

Model data downloads on demand from the pinned [Xenova/whisper-base snapshot](https://huggingface.co/Xenova/whisper-base/tree/64da57285918e20ea79ea5c88eed7197933abaa8) for Japanese transcription and [shrippen/kaiwa-kana-ctc snapshot](https://huggingface.co/shrippen/kaiwa-kana-ctc/tree/99dd836ea672ee18abc88c7d6bb54fbbd187835b) for kana recognition. These models run locally.

## Japanese pitch accent and recordings

The [Kanjium](https://github.com/mifunetoshiro/kanjium) pitch-accent data was provided by Uros O. through his free database. LinguaMate normalizes the writing and reading keys and indexes the documented Tokyo pitch values for dictionary forms under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).

Recordings are sourced from the [Tofugu and WaniKani pronunciation collection](https://github.com/tofugu/japanese-vocabulary-pronunciation-audio), also under CC BY-SA 4.0. LinguaMate requests the original unmodified recording from the pinned upstream revision when the learner clicks the recording button. The collection includes native speakers from Tokyo and Kansai. The pitch chart represents the dictionary's Tokyo pattern.

The [pronunciation index provenance](src/vendor/japanese-pronunciation/SOURCE.json) contains the pinned inputs and source checksum. Rebuild it with `python tools/vendor_japanese_pronunciation.py`.
