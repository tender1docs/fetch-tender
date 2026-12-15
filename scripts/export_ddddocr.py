#!/usr/bin/env python3
"""Export trained CRNN weights to ONNX + charset JSON for ddddocr custom model."""
import json
import torch
import torch.nn as nn
try:
    import onnxruntime
    _HAS_ORT = True
except ImportError:
    _HAS_ORT = False

CHARSET = "12345678ABCDEFHJKLNPRSTUVXYZabcdefhijknprstuvxyz"
NUM_CLASSES = len(CHARSET)
IMG_WIDTH = 160
IMG_HEIGHT = 40


class CRNN(nn.Module):
    def __init__(self, num_classes: int):
        super().__init__()
        self.cnn = nn.Sequential(
            nn.Conv2d(1, 64, 3, padding=1), nn.ReLU(True), nn.MaxPool2d(2, 2),
            nn.Conv2d(64, 128, 3, padding=1), nn.ReLU(True), nn.MaxPool2d(2, 2),
            nn.Conv2d(128, 256, 3, padding=1), nn.ReLU(True),
            nn.Conv2d(256, 256, 3, padding=1), nn.ReLU(True),
            nn.MaxPool2d((2, 1), (2, 1)),
            nn.Conv2d(256, 512, 3, padding=1), nn.BatchNorm2d(512), nn.ReLU(True),
            nn.Conv2d(512, 512, 3, padding=1), nn.BatchNorm2d(512), nn.ReLU(True),
            nn.MaxPool2d((2, 1), (2, 1)),
            nn.Conv2d(512, 512, 2, padding=0), nn.ReLU(True),
        )
        self.rnn_lstm = nn.LSTM(512, 256, bidirectional=True, batch_first=True)
        self.rnn_fc = nn.Linear(512, num_classes)

    def forward(self, x):
        x = self.cnn(x)
        x = x.squeeze(2)
        x = x.transpose(1, 2)
        x, _ = self.rnn_lstm(x)
        x = self.rnn_fc(x)
        x = x.transpose(0, 1)
        return x


device = torch.device("cpu")
model = CRNN(NUM_CLASSES + 1).to(device)
state = torch.load("best_captcha_ddddocr.pt", map_location=device)
model.load_state_dict(state)
model.eval()

dummy = torch.randn(1, 1, IMG_HEIGHT, IMG_WIDTH, device=device)
torch.onnx.export(
    model, dummy, "best_captcha_ddddocr.onnx",
    input_names=["image"], output_names=["logits"],
    dynamic_axes={"image": {0: "batch"}, "logits": {1: "batch"}},
    opset_version=13,
    dynamo=False,
)
print("Exported best_captcha_ddddocr.onnx")

# Verify ONNX loads
if _HAS_ORT:
    sess = onnxruntime.InferenceSession("best_captcha_ddddocr.onnx", providers=["CPUExecutionProvider"])
    print("ONNX inputs:", [(i.name, i.shape) for i in sess.get_inputs()])
    print("ONNX outputs:", [(o.name, o.shape) for o in sess.get_outputs()])
else:
    print("onnxruntime not available; skipping verification")

# Charset JSON for ddddocr custom model
charset_list = [""] + list(CHARSET)
charset_info = {
    "charset": charset_list,
    "word": False,
    "image": [IMG_WIDTH, IMG_HEIGHT],
    "channel": 1,
}
with open("charset_ddddocr.json", "w", encoding="utf-8") as f:
    json.dump(charset_info, f, ensure_ascii=False, indent=2)
print("Wrote charset_ddddocr.json")
