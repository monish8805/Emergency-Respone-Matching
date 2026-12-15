import json, re, fitz
toc = json.load(open("toc.json")); doc = fitz.open("body.pdf")
norm = lambda s: re.sub(r"\s+", " ", s).strip()
texts = [norm(p.get_text()) for p in doc]
out = {}; miss = []
for t in toc:
    hit = [i+1 for i, x in enumerate(texts) if norm(t) in x]
    if hit: out[t] = hit[-1] if len(hit) > 1 else hit[0]
    else: miss.append(t)
json.dump(out, open("pages.json", "w"))
print(len(doc), "pages;", len(out), "found; missing:", miss[:5])
