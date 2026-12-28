"""Build the VPAT Remarks Finder data from the VPAT Generator workbook,
filling gaps from Adithya's VPAT Conformance Calculator.

Usage:
  python build_remarks.py [workbook.xlsm] [adithya_index.html]

Writes index.html (finder-template.html with the data inlined) next to this
script. The VPAT Tools Suite (../suite.html) shows it as the "VPAT Remarks
Finder" tab, only when the suite is opened from A11y Helper's VPAT add-on.
Re-run it whenever the workbook or Adithya's tool is updated.
"""
import difflib
import json
import re
import sys
from pathlib import Path

import openpyxl

HERE = Path(__file__).resolve().parent
WORKBOOK = Path(sys.argv[1] if len(sys.argv) > 1 else r"C:\Users\DQ_Bharadwaj\Desktop\VPAT_Generator_Template_3.1.xlsm")
ADITHYA = Path(sys.argv[2] if len(sys.argv) > 2 else r"D:\My tools\vpat-conformance-calculator\index.html")

LEVELS = [("s", "Supports"), ("p", "Partially Supports"), ("d", "Does not Support"), ("n", "Not Applicable")]

# Rules that exist only in Adithya's tool carry no checkpoint, so their SC is assigned here.
ADITHYA_ONLY_SC = {
    "timeout-no-control-toast": "2.2.1",
    "alt-text-missing-active": "1.1.1",
    "alt-text-essential-image-text-active": "1.1.1",
    "label-is-missing-select": "3.3.2",
}


def clean(v):
    if v is None:
        return ""
    s = str(v).replace("_x000D_", "").replace("\r", "")
    return s.strip()


# Lead-in phrases and platform prefixes that one source adds and the other leaves out.
# A difference made only of these is not a wording difference.
IGNORED = re.compile(
    r"(This occurs )?(on|in) the following (page|screen|component|view)s?(\(s\))?:"
    r"|The following (exceptions|issues) exist:|The following (exception|issue) exists:"
    r"|(Exceptions|Examples) (are noted in|include):"
    r"|(?:^|(?<=\n))\s*(Web|Software|iOS|Android|Desktop)\s*:",
    re.I)


def strip_ignored(s):
    s = IGNORED.sub(" ", s)
    s = s.replace("\u201c", '"').replace("\u201d", '"').replace("\u2018", "'").replace("\u2019", "'")
    return re.sub(r"[\s\u00a0]+", " ", s).strip()


def norm(s):
    """Comparison key: ignored phrases, quote style, spacing, case and a final full stop don't count."""
    return strip_ignored(s).replace('"', "'").rstrip(".").lower()


def word_diff(sheet, adithya):
    """Word-level diff of the two texts (ignored phrases left out).
    Returns [[op, text], ...] with op '=' same, '+' only in Adithya's tool, '-' only in the sheet."""
    a, b = strip_ignored(sheet).split(" "), strip_ignored(adithya).split(" ")
    segs = []
    for op, i1, i2, j1, j2 in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes():
        if op == "equal":
            segs.append(["=", " ".join(a[i1:i2])])
        else:
            if i2 > i1:
                segs.append(["-", " ".join(a[i1:i2])])
            if j2 > j1:
                segs.append(["+", " ".join(b[j1:j2])])
    return segs


def sc_from_checkpoint(cp):
    cp = cp.strip()
    m = re.match(r"^(\d+\.\d+\.\d+)", cp)
    if m:
        return m.group(1)
    m = re.match(r"^(?:508-2017-|en301549-)(\d+(?:\.\d+)+)$", cp)
    if m:
        return m.group(1)
    return ""


def load_adithya():
    s = ADITHYA.read_text(encoding="utf-8")
    i = s.find("window.VDATA=")
    if i < 0:
        sys.exit("Could not find window.VDATA in Adithya's tool")
    obj, _ = json.JSONDecoder().raw_decode(s, s.index("{", i))
    return obj


def main():
    A = load_adithya()
    wb = openpyxl.load_workbook(WORKBOOK, read_only=True, data_only=True)

    # SC display names
    names = {}
    for r in wb["VPAT Generator Tables"].iter_rows(min_row=2, values_only=True):
        if r[7] and r[8]:
            names.setdefault(clean(r[8]), clean(r[7]))

    # SC-level remarks (VPAT IDL)
    scs = []
    idl_rows = list(wb["VPAT IDL"].iter_rows(values_only=True))
    hdr = idl_rows[0]
    col = {h: i for i, h in enumerate(hdr) if h}
    for r in idl_rows[1:]:
        sc = clean(r[col["Criteria"]])
        if not sc:
            continue
        a = A["acrintro"].get(sc, {})
        entry = {
            "sc": sc,
            "std": clean(r[col["Version"]]),
            "cp": clean(r[col["Checkpoint"]]),
            "name": names.get(sc, clean(r[col["Checkpoint"]])),
            "lv": {},
        }
        for k, label in LEVELS:
            sheet = clean(r[col[label]])
            adi = clean(a.get(k))
            if sheet:
                item = {"t": sheet, "src": "sheet"}
                if adi and norm(adi) != norm(sheet):
                    item["alt"] = adi
                    item["diff"] = word_diff(sheet, adi)
            elif adi:
                item = {"t": adi, "src": "adithya"}
            else:
                item = {"t": "", "src": "none"}
            entry["lv"][k] = item
        scs.append(entry)

    # Bullet language (All Bullet Language), one entry per rule
    bl_rows = list(wb["All Bullet Language"].iter_rows(values_only=True))
    rules = {}
    for r in bl_rows[1:]:
        rid = clean(r[1])
        if not rid:
            continue
        e = rules.setdefault(rid, {"id": rid, "cps": [], "type": "", "impact": "", "short": "",
                                   "one": "", "mul": "", "desc": "", "platform": "", "src": "sheet"})
        cp = clean(r[4])
        if cp and cp not in e["cps"]:
            e["cps"].append(cp)
        for key, idx in (("type", 2), ("impact", 3), ("short", 6), ("one", 7), ("mul", 8),
                         ("desc", 10), ("platform", 12)):
            if not e[key] and clean(r[idx]):
                e[key] = clean(r[idx])
        if not e["short"] and clean(r[5]):
            e["short"] = clean(r[5])

    rm, fb = A["rulemap"], A["fallback"]
    for rid, e in rules.items():
        adi = rm.get(rid) or [None, None, None]
        if not e["one"] and adi[0]:
            e["one"], e["mul"], e["src"] = clean(adi[0]), clean(adi[1]), "adithya"
        elif e["one"] and adi[0]:
            if norm(adi[0]) != norm(e["one"]):
                e["alt_one"], e["diff_one"] = clean(adi[0]), word_diff(e["one"], clean(adi[0]))
            if e["mul"] and adi[1] and norm(adi[1]) != norm(e["mul"]):
                e["alt_mul"], e["diff_mul"] = clean(adi[1]), word_diff(e["mul"], clean(adi[1]))
        if not e["one"]:
            e["src"] = "none"
            if not e["desc"]:
                e["desc"] = clean(adi[2]) or clean(fb.get(rid))
    for rid, sc in ADITHYA_ONLY_SC.items():
        if rid not in rules and rid in rm:
            one, mul, desc = rm[rid]
            rules[rid] = {"id": rid, "cps": [sc], "type": "issue", "impact": "", "short": clean(desc),
                          "one": clean(one), "mul": clean(mul), "desc": clean(desc), "platform": "",
                          "src": "adithya", "sc_inferred": True}
    for e in rules.values():
        e["scs"] = sorted({s for s in (sc_from_checkpoint(c) for c in e["cps"]) if s})
        for k in [k for k, v in e.items() if v in ("", [], None)]:
            del e[k]

    data = {"scs": scs, "rules": sorted(rules.values(), key=lambda x: x["id"]),
            "built": __import__("datetime").date.today().isoformat(),
            "sources": {"workbook": WORKBOOK.name, "adithya": "VPAT Conformance Calculator v6"}}
    js = "window.REMARKS_DATA=" + json.dumps(data, ensure_ascii=False).replace("</", "<\\/") + ";"
    out = HERE / "index.html"
    template = (HERE / "finder-template.html").read_text(encoding="utf-8")
    out.write_text(template.replace("/*DATA*/", js, 1), encoding="utf-8")

    with_text = [r for r in rules.values() if r.get("one")]
    print(f"SC rows: {len(scs)}  "
          f"(filled from Adithya: {sum(1 for s in scs for v in s['lv'].values() if v['src'] == 'adithya')} remark cells)")
    print(f"Rules: {len(rules)}  with bullet text: {len(with_text)}  "
          f"(from Adithya: {sum(1 for r in with_text if r['src'] == 'adithya')})  "
          f"no text anywhere: {len(rules) - len(with_text)}")
    print(f"Wrote {out} ({out.stat().st_size // 1024} KB)")


if __name__ == "__main__":
    main()
