#!/usr/bin/env python3
"""Captcha solver.

Reads the six characters in a captcha picture using the trained CRNN+CTC model
(best_captcha_ddddocr.onnx, built by scripts/train_ddddocr.py).

Two ways to turn the model's output into characters:
  - greedy: one character per step, keeps whatever comes out. Fast, but drops
    characters, so it fails ~14% of the time on this site.
  - beam: considers many whole answers at once and prefers one that is exactly
    six characters long, which is what this website always uses. Same weights,
    ~8% failure.

Prints a single line by default. `--json` prints text, confidence and whether
the answer was six characters, which the worker uses to decide about retrying.

    solve_captcha.py <image.png>          # print the code
    solve_captcha.py --json <image.png>   # print {text, confidence, length_ok}
    solve_captcha.py --stdin              # read image bytes from stdin
    solve_captcha.py --serve              # stay running; base64 pictures in, JSON out
    solve_captcha.py --bench <dir>        # accuracy against filenames
"""
import base64
import sys
import os
import glob
import json
import signal

import cv2
import numpy as np

CODE_LENGTH = 6
IMG_WIDTH = 160
IMG_HEIGHT = 40
BEAM_WIDTH = 25
TOP_K = 10
TIMEOUT_SECONDS = 20

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
ONNX_PATH = os.path.join(ROOT, "best_captcha_ddddocr.onnx")
CHARSET_PATH = os.path.join(ROOT, "charset_ddddocr.json")

# Kept in step with charset_ddddocr.json so the model's class numbers always map
# to the same characters.
DEFAULT_CHARSET = "12345678ABCDEFHJKLNPRSTUVXYZabcdefhijknprstuvxyz"


def _load_charset():
    try:
        with open(CHARSET_PATH, encoding="utf-8") as handle:
            return json.load(handle)["charset"]
    except (OSError, KeyError, ValueError):
        return [""] + list(DEFAULT_CHARSET)


CHARSET = _load_charset()
SESSION = None


def _load_session():
    global SESSION
    if SESSION is not None:
        return SESSION
    try:
        import onnxruntime
        if os.path.exists(ONNX_PATH):
            SESSION = onnxruntime.InferenceSession(ONNX_PATH, providers=["CPUExecutionProvider"])
        else:
            SESSION = False
    except ImportError:
        SESSION = False
    return SESSION


def preprocess_bytes(data: bytes) -> np.ndarray:
    nparr = np.frombuffer(data, np.uint8)
    img = cv2.imdecode(nparr, cv2.IMREAD_UNCHANGED)
    if img is None:
        raise ValueError("Could not decode image bytes")
    if img.ndim == 3 and img.shape[2] == 4:
        gray = img[:, :, 3]
    elif img.ndim == 3:
        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    else:
        gray = img
    gray = cv2.resize(gray, (IMG_WIDTH, IMG_HEIGHT), interpolation=cv2.INTER_AREA)
    if img.ndim == 3 and img.shape[2] == 4:
        _, binary = cv2.threshold(gray, 127, 255, cv2.THRESH_BINARY)
    else:
        _, binary = cv2.threshold(gray, 150, 255, cv2.THRESH_BINARY_INV)
    return (binary.astype(np.float32) / 255.0)[np.newaxis, np.newaxis, :, :]  # 1 x 1 x H x W


def _log_softmax(row: np.ndarray) -> np.ndarray:
    shifted = row - row.max()
    return shifted - np.log(np.exp(shifted).sum())


def beam_decode(logits: np.ndarray):
    """logits: (T, C) -> (text, confidence, length_ok).

    Tracks every plausible prefix and, at the end, prefers the best one that is
    exactly CODE_LENGTH characters. Confidence is the per-step average
    probability of the chosen answer, so it is comparable between pictures.
    """
    logp = np.stack([_log_softmax(row) for row in logits])  # (T, C)
    # prefix -> (log probability of paths ending in blank, ending in a character)
    beams = {(): (0.0, -np.inf)}

    for t in range(logp.shape[0]):
        row = logp[t]
        top = np.argsort(row)[-(TOP_K + 1):]
        nxt: dict = {}

        def get(prefix):
            return nxt.get(prefix, (-np.inf, -np.inf))

        for prefix, (p_blank, p_char) in beams.items():
            total = np.logaddexp(p_blank, p_char)
            b, c = get(prefix)
            nxt[prefix] = (np.logaddexp(b, total + row[0]), c)
            for cls in top:
                if cls == 0:
                    continue
                ch = CHARSET[int(cls)]
                if prefix and prefix[-1] == ch:
                    # The same character twice needs a blank between, or it merges.
                    b, c = get(prefix)
                    nxt[prefix] = (b, np.logaddexp(c, p_char + row[cls]))
                    longer = prefix + (ch,)
                    b, c = get(longer)
                    nxt[longer] = (b, np.logaddexp(c, p_blank + row[cls]))
                else:
                    longer = prefix + (ch,)
                    b, c = get(longer)
                    nxt[longer] = (b, np.logaddexp(c, total + row[cls]))

        beams = dict(sorted(nxt.items(), key=lambda kv: -np.logaddexp(kv[1][0], kv[1][1]))[:BEAM_WIDTH])

    ranked = sorted(((np.logaddexp(pb, pc), prefix) for prefix, (pb, pc) in beams.items()), reverse=True)
    six = [prefix for _, prefix in ranked if len(prefix) == CODE_LENGTH]
    best = six[0] if six else ranked[0][1]
    score = next(score for score, prefix in ranked if prefix == best)
    confidence = float(min(np.exp(score / max(logp.shape[0], 1)), 1.0))
    return "".join(best), confidence, bool(six)


def greedy_decode(logits: np.ndarray) -> str:
    seq = logits.argmax(axis=-1)
    out, prev = [], None
    for point in seq:
        point = int(point)
        if point != prev:
            out.append(point)
            prev = point
    return "".join(CHARSET[s] for s in out if s != 0)


def solve_bytes(data: bytes):
    """Returns (text, confidence, length_ok). Empty text when the model is missing."""
    sess = _load_session()
    if not sess:
        return "", 0.0, False
    inp = preprocess_bytes(data)
    input_name = sess.get_inputs()[0].name
    logits = sess.run(None, {input_name: inp})[0]  # (T, 1, C)
    logits = np.squeeze(logits, axis=1)  # (T, C)
    return beam_decode(logits)


def serve() -> None:
    """Stays running: one base64 picture per input line, one JSON answer per output line."""
    for line in sys.stdin:
        try:
            text, confidence, length_ok = solve_bytes(base64.b64decode(line))
        except Exception as error:  # one bad picture must not end the process
            print(error, file=sys.stderr)
            text, confidence, length_ok = "", 0.0, False
        print(json.dumps({"text": text, "confidence": round(confidence, 4), "length_ok": length_ok}), flush=True)


def solve(image_path: str):
    with open(image_path, "rb") as handle:
        return solve_bytes(handle.read())


def bench(image_dir: str, greedy: bool = False) -> None:
    paths = [p for p in glob.glob(os.path.join(image_dir, "*.png")) if "raw_" not in p]
    total = correct = char_total = char_correct = 0
    wrong = []
    for path in paths:
        label = os.path.splitext(os.path.basename(path))[0]
        with open(path, "rb") as handle:
            data = handle.read()
        sess = _load_session()
        if not sess:
            raise SystemExit("no model found at " + ONNX_PATH)
        inp = preprocess_bytes(data)
        logits = np.squeeze(sess.run(None, {sess.get_inputs()[0].name: inp})[0], axis=1)
        pred = greedy_decode(logits) if greedy else beam_decode(logits)[0]
        total += 1
        correct += int(pred == label)
        char_total += max(len(label), len(pred))
        char_correct += sum(1 for a, b in zip(label, pred) if a == b)
        if pred != label:
            wrong.append([os.path.basename(path), label, pred])
    print(json.dumps({
        "total": total,
        "exact_acc": round(correct / total * 100, 2) if total else 0,
        "char_acc": round(char_correct / char_total * 100, 2) if char_total else 0,
        "wrong": wrong[:30],
    }, indent=2))


if __name__ == "__main__":
    args = sys.argv[1:]
    as_json = "--json" in args
    args = [a for a in args if a != "--json"]
    if args[:1] == ["--serve"]:
        serve()
        sys.exit(0)
    if args[:1] != ["--bench"]:
        # Default action kills the process, even while stuck inside native code.
        signal.signal(signal.SIGALRM, signal.SIG_DFL)
        signal.alarm(TIMEOUT_SECONDS)
    if args[:1] == ["--bench"] and len(args) >= 2:
        bench(args[1], greedy="--greedy" in args)
    elif args[:1] == ["--stdin"]:
        text, confidence, length_ok = solve_bytes(sys.stdin.buffer.read())
        print(json.dumps({"text": text, "confidence": round(confidence, 4), "length_ok": length_ok})
              if as_json else text)
    elif len(args) == 1 and not args[0].startswith("--"):
        text, confidence, length_ok = solve(args[0])
        print(json.dumps({"text": text, "confidence": round(confidence, 4), "length_ok": length_ok})
              if as_json else text)
    else:
        print(__doc__)
        sys.exit(1)
