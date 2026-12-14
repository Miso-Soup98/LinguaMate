"""Build optional Chinese sense data for the exact JMdict files in this checkout.

Requires Python 3.10+ and zstandard. Only the verified compressed input is
cached under .git; a temporary SQLite file is used during the build.
"""
import gzip
import hashlib
import json
import pathlib
import re
import shutil
import sqlite3
import tempfile
import urllib.request

import zstandard

from vendor_japanese_extended import ROOT, key

RELEASE = "v2026-11-16"
URL = f"https://github.com/tomoshi-app/tomoshi-dict-data/releases/download/{RELEASE}/tomoshi-dict-open.db.zst"
SHA256 = "793d26a8963bff8b4dc39e83190d6f1608449f25aa5a8b5f9163c44e8c39b684"
SOURCE = ROOT / "src/vendor/jmdict"
OUT = SOURCE / "zh"
BUCKETS = 16


def forms(entry):
    return {key(s) for s in entry["k"] + [r["t"] for r in entry["r"]]}


def read_jmdict():
    with gzip.open(SOURCE / "common.json.gz") as f:
        common = {w["id"]: w for w in json.load(f)["words"]}
    common_keys = set().union(*(forms(w) for w in common.values()))
    # Only bypass the full dictionary if there is no other matching spelling
    # or reading. A priority flag must never hide a less common homograph.
    extra = set()
    entries = {}
    expressions = {}
    for file in sorted((SOURCE / "extended").glob("[0-9][0-9].json.gz")):
        with gzip.open(file) as f:
            for w in json.load(f)["words"]:
                ident = w["id"]
                if ident in entries:
                    continue
                if ident not in common:
                    extra.update(forms(w) & common_keys)
                elif w != common[ident]:
                    raise ValueError(f"Different common and full records for {ident}")
                entries[ident] = [s["g"] for s in w["s"]]
                for form in w["k"]:
                    if not re.search("[をにがとでへも]|から", form) or not re.search("[いうくすつぬぶむぐる]$", form):
                        continue
                    for index, sense in enumerate(w["s"]):
                        if ("exp" in sense["p"] and ("*" in sense["k"] or form in sense["k"])
                                and "*" in sense["r"]):
                            expressions.setdefault(form, []).append((ident, index))
                            break
    return common.keys(), sorted(extra), entries, expressions


def align(source, target):
    # The two snapshots have different dates. Match the original, unfiltered
    # sense by its complete English gloss list, never by translated keywords.
    for i, glosses in enumerate(target):
        if i < len(source) and source[i] == glosses:
            yield i
        elif source.count(glosses) == 1 and target.count(glosses) == 1:
            yield source.index(glosses)
        else:
            yield None


def chinese_sense(sense):
    text = "；".join(g["text"].strip() for g in sense.get("glosses", []) if g.get("text"))
    if not text:
        return None
    note = (sense.get("notes") or "").strip()
    return [text, note] if note else text


def build(db):
    common, extra, entries, expressions = read_jmdict()
    OUT.mkdir(exist_ok=True)
    hashes = {}
    counts = {}

    def save(name, data):
        raw = json.dumps(data, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode()
        compressed = gzip.compress(raw, compresslevel=9, mtime=0)
        (OUT / name).write_bytes(compressed)
        hashes[name] = hashlib.sha256(compressed).hexdigest()

    for locale, table in [("zh-CN", "zh_defs"), ("zh-TW", "zh_defs_zhtw")]:
        groups = [{} for _ in range(BUCKETS)]
        frequent = {}
        count = 0
        for ident, raw, definitions in db.execute(
            f"SELECT id, e.data, z.data FROM entries e JOIN {table} z ON e.id=z.entry_id WHERE z.locale=?", (locale,)
        ):
            if ident not in entries:
                continue
            english = [[g["text"] for g in s["glosses"] if g["lang"] == "eng"]
                       for s in json.loads(raw)["senses"]]
            chinese = json.loads(definitions)["senses"]
            # Extract only localized glosses and usage notes, never examples.
            data = [chinese_sense(chinese.get(str(i), {})) if i is not None else None
                    for i in align(english, entries[ident])]
            if not any(data):
                continue
            count += sum(map(bool, data))
            target = frequent if ident in common else groups[int(ident) // 10 % BUCKETS]
            target[ident] = data
        phrases = {}
        for form, matches in expressions.items():
            if len(matches) != 1:
                continue
            ident, index = matches[0]
            row = frequent.get(ident) or groups[int(ident) // 10 % BUCKETS].get(ident)
            if row and row[index]:
                phrases[form] = row[index][0] if isinstance(row[index], list) else row[index]
        counts[locale] = {"common": len(frequent), "entries": len(frequent) + sum(map(len, groups)),
                          "senses": count, "expressions": len(phrases)}
        if count < 240000:
            raise ValueError(f"Check JMdict version and alignment for {locale}")
        save(f"{locale}-common.json.gz", {"entries": frequent, "extra": extra, "phrases": phrases})
        for i, group in enumerate(groups):
            save(f"{locale}-{i:02d}.json.gz", group)
    meta = {"source": "Tomoshi dictionary open data (Y1Z), derived from JMdict / EDRDG",
            "url": URL, "archiveSha256": SHA256, "license": "CC-BY-SA-4.0",
            "tables": ["entries", "zh_defs", "zh_defs_zhtw"], "buckets": BUCKETS,
            "jmdict": json.loads((SOURCE / "extended/SOURCE.json").read_text("utf-8"))["dataDate"],
            "modification": "Matched original JMdict entry IDs and gloss lists. Retained Chinese definitions and notes only, compressed by locale and entry ID.",
            "counts": counts, "outputSha256": hashes}
    (OUT / "SOURCE.json").write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", "utf-8")
    print(counts)


if __name__ == "__main__":
    archive = ROOT / ".git/tomoshi-dict-open.db.zst"
    if not archive.exists():
        with urllib.request.urlopen(URL, timeout=180) as response, archive.open("wb") as out:
            shutil.copyfileobj(response, out)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != SHA256:
        raise ValueError("Tomoshi archive checksum mismatch")
    with tempfile.TemporaryDirectory() as temp:
        path = pathlib.Path(temp) / "dictionary.db"
        with archive.open("rb") as src, path.open("wb") as dest:
            zstandard.ZstdDecompressor().copy_stream(src, dest)
        db = sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True)
        try:
            build(db)
        finally:
            db.close()
