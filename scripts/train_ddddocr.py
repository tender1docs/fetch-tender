#!/usr/bin/env python3
"""Train a CRNN + CTC model on dataset_labeled/ and export to ONNX for ddddocr.

Completely separate from train_ocr.py (the existing 6-head CNN). Does not touch
any training files, weights, or datasets used by the existing process.
"""
import os
import glob
import json
import random
from typing import List, Tuple

import cv2
import numpy as np
import torch
import torch.nn as nn
from torch.utils.data import Dataset, DataLoader
import torch.onnx

# ---- Configuration (mirrors the existing CNN charset so labels line up) ----
CHARSET = "12345678ABCDEFHJKLNPRSTUVXYZabcdefhijknprstuvxyz"
NUM_CLASSES = len(CHARSET)          # 54 real chars; +1 for CTC blank = 55
IMG_WIDTH = 160
IMG_HEIGHT = 40

CHAR_TO_IDX = {ch: i + 1 for i, ch in enumerate(CHARSET)}  # index 0 = blank
IDX_TO_CHAR = {i + 1: ch for i, ch in enumerate(CHARSET)}
IDX_TO_CHAR[0] = ""                                            # CTC blank

DEVICE = torch.device("cpu")
EPOCHS = 25
BATCH = 32
LR = 1e-4
VAL_FRAC = 0.2
SEED = 42

# ---- Preprocessing (same alpha-channel fix as the existing trainer) ----
def preprocess_image(image_path: str) -> np.ndarray:
    img = cv2.imread(image_path, cv2.IMREAD_UNCHANGED)
    if img is None:
        raise ValueError(f"Could not read {image_path}")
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
    return (binary.astype(np.float32) / 255.0)[np.newaxis, :, :]  # 1 x H x W


class CaptchaDataset(Dataset):
    def __init__(self, image_paths: List[str]):
        self.samples = []
        for path in image_paths:
            label = os.path.splitext(os.path.basename(path))[0]
            if all(ch in CHAR_TO_IDX for ch in label):
                self.samples.append((path, label))
        random.shuffle(self.samples)

    def __len__(self):
        return len(self.samples)

    def __getitem__(self, idx):
        path, label = self.samples[idx]
        img = torch.from_numpy(preprocess_image(path))            # 1 x H x W
        target = torch.tensor([CHAR_TO_IDX[ch] for ch in label], dtype=torch.long)
        return img, target


def collate_fn(batch):
    images = torch.stack([b[0] for b in batch], dim=0)            # B x 1 x H x W
    targets = [b[1] for b in batch]
    target_lengths = torch.tensor([t.numel() for t in targets], dtype=torch.long)
    targets_concat = torch.cat(targets) if targets else torch.tensor([], dtype=torch.long)
    return images, targets_concat, target_lengths


# ---- CRNN + CTC model ----
class CRNN(nn.Module):
    def __init__(self, num_classes: int):
        super().__init__()
        self.cnn = nn.Sequential(
            nn.Conv2d(1, 64, 3, padding=1), nn.ReLU(True), nn.MaxPool2d(2, 2),      # 80 x 20
            nn.Conv2d(64, 128, 3, padding=1), nn.ReLU(True), nn.MaxPool2d(2, 2),    # 40 x 10
            nn.Conv2d(128, 256, 3, padding=1), nn.ReLU(True),
            nn.Conv2d(256, 256, 3, padding=1), nn.ReLU(True), nn.MaxPool2d((2, 1), (2, 1)),  # 20 x 5
            nn.Conv2d(256, 512, 3, padding=1), nn.BatchNorm2d(512), nn.ReLU(True),
            nn.Conv2d(512, 512, 3, padding=1), nn.BatchNorm2d(512), nn.ReLU(True), nn.MaxPool2d((2, 1), (2, 1)),  # 10 x 2
            nn.Conv2d(512, 512, 2, padding=0), nn.ReLU(True),                       # 9 x 1  (height -> 1)
        )
        self.rnn_lstm = nn.LSTM(512, 256, bidirectional=True, batch_first=True)
        self.rnn_fc = nn.Linear(512, num_classes)

    def forward(self, x):
        x = self.cnn(x)                                        # B x 512 x 1 x W'
        x = x.squeeze(2)                                       # B x 512 x W'
        x = x.transpose(1, 2)                                  # B x W' x 512
        x, _ = self.rnn_lstm(x)                                # B x W' x 512
        x = self.rnn_fc(x)                                     # B x W' x num_classes
        x = x.transpose(0, 1)                                  # W' x B x num_classes (CTC layout)
        return x


def train():
    random.seed(SEED)
    np.random.seed(SEED)
    torch.manual_seed(SEED)

    image_paths = sorted(glob.glob("dataset_labeled/*.png"))
    n_val = max(1, int(len(image_paths) * VAL_FRAC))
    val_paths, train_paths = image_paths[:n_val], image_paths[n_val:]

    train_loader = DataLoader(CaptchaDataset(train_paths), batch_size=BATCH,
                              shuffle=True, collate_fn=collate_fn, num_workers=0)
    val_loader = DataLoader(CaptchaDataset(val_paths), batch_size=BATCH,
                            shuffle=False, collate_fn=collate_fn, num_workers=0)

    model = CRNN(NUM_CLASSES + 1).to(DEVICE)
    criterion = nn.CTCLoss(blank=0, zero_infinity=True)
    optimizer = torch.optim.Adam(model.parameters(), lr=LR)

    best_val = -1.0
    for epoch in range(1, EPOCHS + 1):
        model.train()
        total_loss = 0.0
        for images, targets, target_lengths in train_loader:
            images = images.to(DEVICE)
            targets = targets.to(DEVICE)
            target_lengths = target_lengths.to(DEVICE)

            logits = model(images)                              # T x B x C
            log_probs = nn.functional.log_softmax(logits, dim=2)
            input_lengths = torch.full((images.size(0),), log_probs.size(0),
                                       dtype=torch.long, device=DEVICE)

            loss = criterion(log_probs, targets, input_lengths, target_lengths)
            optimizer.zero_grad()
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), max_norm=1.0)
            optimizer.step()
            total_loss += loss.item()

        # validation exact-match
        model.eval()
        exact = 0
        total = 0
        with torch.no_grad():
            for images, targets, target_lengths in val_loader:
                images = images.to(DEVICE)
                logits = model(images)
                probs = logits.softmax(dim=2)
                preds = probs.argmax(dim=2).transpose(0, 1)     # B x T

                offset = 0
                for i in range(preds.size(0)):
                    t_len = int(target_lengths[i].item())
                    label = targets[offset:offset + t_len].tolist()
                    offset += t_len

                    # CTC greedy decode: collapse repeats, drop blank(0)
                    seq = []
                    prev = None
                    for p in preds[i].tolist():
                        if p != prev:
                            seq.append(p)
                            prev = p
                    seq = [s for s in seq if s != 0]

                    if seq == label:
                        exact += 1
                    total += 1

        val_acc = exact / total * 100 if total else 0.0
        print(f"Epoch {epoch:03d} | Loss: {total_loss/max(1,len(train_loader)):.4f} | Val exact: {val_acc:5.1f}%", flush=True)

        if val_acc > best_val:
            best_val = val_acc
            torch.save(model.state_dict(), "best_captcha_ddddocr.pt")
            print(f"  -> new best val exact {val_acc:.1f}%, saved best_captcha_ddddocr.pt")

    # ---- Export ONNX ----
    model.load_state_dict(torch.load("best_captcha_ddddocr.pt", map_location=DEVICE))
    model.eval()
    dummy = torch.randn(1, 1, IMG_HEIGHT, IMG_WIDTH, device=DEVICE)
    torch.onnx.export(
        model, dummy, "best_captcha_ddddocr.onnx",
        input_names=["image"], output_names=["logits"],
        dynamic_axes={"image": {0: "batch"}, "logits": {1: "batch"}},
        opset_version=13,
        dynamo=False,
    )
    print("Exported best_captcha_ddddocr.onnx")

    # ---- Charset JSON for ddddocr ----
    charset_list = [""] + list(CHARSET)          # index 0 = CTC blank
    charset_info = {
        "charset": charset_list,
        "word": False,
        "image": [IMG_WIDTH, IMG_HEIGHT],        # [width, height] for PIL resize
        "channel": 1,
    }
    with open("charset_ddddocr.json", "w", encoding="utf-8") as f:
        json.dump(charset_info, f, ensure_ascii=False, indent=2)
    print("Wrote charset_ddddocr.json")
    print(f"Best validation exact-match: {best_val:.1f}%")


if __name__ == "__main__":
    train()
