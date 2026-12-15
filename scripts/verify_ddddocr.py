#!/usr/bin/env python3
"""Verify trained ddddocr custom model accuracy on dataset_labeled."""
import glob, os, json
import ddddocr

ocr = ddddocr.DdddOcr(
    import_onnx_path="best_captcha_ddddocr.onnx",
    charsets_path="charset_ddddocr.json",
)

paths = [p for p in glob.glob("dataset_labeled/*.png") if "raw_" not in p]
total = correct = char_total = char_correct = 0
wrong = []
for path in paths:
    label = os.path.splitext(os.path.basename(path))[0]
    with open(path, "rb") as f:
        pred = ocr.classification(f.read())
    total += 1
    correct += int(pred == label)
    char_total += max(len(label), len(pred))
    char_correct += sum(1 for a, b in zip(label, pred) if a == b)
    if pred != label:
        wrong.append((os.path.basename(path), label, pred))

print(f"Total: {total}")
print(f"Exact match: {correct}/{total} = {correct/total*100:.1f}%")
print(f"Char accuracy: {char_correct}/{char_total} = {char_correct/char_total*100:.1f}%")
print(f"\nFirst 20 wrong:")
for f, label, pred in wrong[:20]:
    print(f"  {f}: label={label!r} pred={pred!r}")
