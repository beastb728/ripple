"""
Train Ripple's gesture network and export it to ONNX.

    python training/train.py --data training/data/*.json --out public/models/ripple.onnx

Input files are the JSON datasets downloaded from the Lab's recorder (and/or
the synthetic set from `npm run synth`). Each sample is a 2 x 32 x 50 patch:
two bands (left / right tone), 32 frames (~0.7 s), 50 frequency bins.

The model is a compact CNN, about 23k parameters (~100 KB), small enough to
run in the browser with ONNX Runtime Web on every gesture. It has two outputs:
`logits` (which gesture) and `embedding` (used to match custom gestures by
nearest neighbour, so users can add gestures without retraining).

Runs on CPU in a few minutes; a free Colab or Kaggle GPU is plenty.
"""
import argparse
import base64
import glob
import json
import random

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

LABELS = ["none", "push", "pull", "tap", "swipe-left", "swipe-right"]
SHAPE = (2, 32, 50)


def load(paths):
    xs, ys, synthetic = [], [], []
    for pattern in paths:
        for path in sorted(glob.glob(pattern)) or [pattern]:
            with open(path) as f:
                doc = json.load(f)
            assert tuple(doc["shape"]) == SHAPE, f"{path}: unexpected patch shape {doc['shape']}"
            for s in doc["samples"]:
                if s["label"] not in LABELS:
                    continue
                x = np.frombuffer(base64.b64decode(s["data"]), dtype="<f4").reshape(SHAPE)
                xs.append(x)
                ys.append(LABELS.index(s["label"]))
                synthetic.append(s.get("meta", {}).get("source") == "synthetic")
    if not xs:
        raise SystemExit("No samples found.")
    return np.stack(xs), np.array(ys), np.array(synthetic)


def augment(x: torch.Tensor) -> torch.Tensor:
    """Make one laptop's recordings look like many. x: [B, 2, 32, 50]."""
    b = x.shape[0]
    # Loudness: different speaker volume, hand size, distance.
    x = x * torch.empty(b, 1, 1, 1).uniform_(0.5, 1.6)
    # Weaker speakers: the faint outer edge of the shift drops below the floor.
    floor = torch.empty(b, 1, 1, 1).uniform_(0.0, 0.04)
    x = torch.clamp(x - floor, min=0)
    # Timing: the gesture lands earlier or later in the window, and runs faster or slower.
    out = torch.zeros_like(x)
    for i in range(b):
        stretch = random.uniform(0.8, 1.25)
        frames = max(8, min(64, int(round(32 * stretch))))
        g = F.interpolate(x[i : i + 1], size=(frames, 50), mode="bilinear", align_corners=False)[0]
        g = g[:, -32:] if frames >= 32 else F.pad(g, (0, 0, 32 - frames, 0))
        shift = random.randint(-3, 2)
        g = torch.roll(g, shift, dims=1)
        if shift > 0:
            g[:, :shift] = 0
        elif shift < 0:
            g[:, shift:] = 0
        out[i] = g
    x = out
    # Hardware and room noise.
    x = torch.clamp(x + torch.randn_like(x) * torch.empty(b, 1, 1, 1).uniform_(0.0, 0.015), min=0)
    # Sometimes one speaker is much weaker than the other.
    weak = torch.rand(b) < 0.15
    ch = torch.randint(0, 2, (b,))
    x[weak, ch[weak]] *= 0.5
    return x


def mirror(x: torch.Tensor, y: torch.Tensor):
    """Swapping the left and right bands turns a left swipe into a right swipe: free data."""
    flip = torch.rand(x.shape[0]) < 0.5
    x = x.clone()
    y = y.clone()
    x[flip] = x[flip].flip(1)
    left, right = LABELS.index("swipe-left"), LABELS.index("swipe-right")
    was_left, was_right = flip & (y == left), flip & (y == right)
    y[was_left], y[was_right] = right, left
    return x, y


class RippleNet(nn.Module):
    def __init__(self, classes=len(LABELS), embed=64):
        super().__init__()

        def block(i, o):
            return nn.Sequential(nn.Conv2d(i, o, 3, padding=1), nn.BatchNorm2d(o), nn.ReLU(inplace=True))

        self.features = nn.Sequential(block(2, 16), nn.MaxPool2d(2), block(16, 32), nn.MaxPool2d(2), block(32, 48))
        self.embed = nn.Linear(48 * 2, embed)
        self.head = nn.Linear(embed, classes)

    def forward(self, patch):
        # The values are small fractions of the tone peak; a square root spreads them out.
        f = self.features(torch.sqrt(torch.clamp(patch, min=0)))
        pooled = torch.cat([f.mean(dim=(2, 3)), f.amax(dim=(2, 3))], dim=1)
        embedding = self.embed(pooled)
        return self.head(F.relu(embedding)), embedding


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", nargs="+", default=["training/data/*.json"])
    ap.add_argument("--out", default="public/models/ripple.onnx")
    ap.add_argument("--epochs", type=int, default=30)
    ap.add_argument("--batch", type=int, default=128)
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--seed", type=int, default=0)
    args = ap.parse_args()
    torch.manual_seed(args.seed)
    random.seed(args.seed)
    np.random.seed(args.seed)

    x, y, synthetic = load(args.data)
    print(f"{len(x)} samples ({int(synthetic.sum())} synthetic)")
    for i, name in enumerate(LABELS):
        print(f"  {name:12s} {int((y == i).sum())}")

    order = np.random.permutation(len(x))
    cut = int(len(x) * 0.85)
    tr, va = order[:cut], order[cut:]
    xt, yt = torch.tensor(x[tr]), torch.tensor(y[tr])
    xv, yv = torch.tensor(x[va]), torch.tensor(y[va])

    device = "cuda" if torch.cuda.is_available() else "cpu"
    model = RippleNet().to(device)
    print(f"{sum(p.numel() for p in model.parameters())} parameters, training on {device}")
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-3)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=args.lr, total_steps=args.epochs * ((len(xt) + args.batch - 1) // args.batch))

    def evaluate():
        model.eval()
        with torch.no_grad():
            pred = torch.cat([model(xv[i : i + 512].to(device))[0].argmax(1).cpu() for i in range(0, len(xv), 512)])
        return pred

    for epoch in range(args.epochs):
        model.train()
        perm = torch.randperm(len(xt))
        total = 0.0
        for i in range(0, len(xt), args.batch):
            idx = perm[i : i + args.batch]
            xb, yb = mirror(augment(xt[idx]), yt[idx])
            logits, _ = model(xb.to(device))
            loss = F.cross_entropy(logits, yb.to(device), label_smoothing=0.05)
            opt.zero_grad()
            loss.backward()
            opt.step()
            sched.step()
            total += loss.item() * len(idx)
        acc = (evaluate() == yv).float().mean().item()
        print(f"epoch {epoch + 1:2d}  loss {total / len(xt):.3f}  val acc {acc:.3f}")

    pred = evaluate()
    print("\nheld-out results (rows = truth, columns = predicted)")
    print(" " * 13 + " ".join(f"{n[:6]:>6s}" for n in LABELS))
    for i, name in enumerate(LABELS):
        row = [int(((yv == i) & (pred == j)).sum()) for j in range(len(LABELS))]
        print(f"{name:12s} " + " ".join(f"{v:6d}" for v in row))
    none = LABELS.index("none")
    false_triggers = ((yv == none) & (pred != none)).sum().item() / max(1, (yv == none).sum().item())
    print(f"\nnon-gestures wrongly accepted: {false_triggers:.1%}  (this drives false triggers per hour)")
    if synthetic.all():
        print("NOTE: every sample was synthetic. These numbers say the pipeline works, not that it works on a real laptop.")

    model.eval().cpu()
    torch.onnx.export(
        model, (torch.zeros(1, *SHAPE),), args.out,
        input_names=["patch"], output_names=["logits", "embedding"],
        opset_version=17, dynamo=False,
    )
    import os
    print(f"wrote {args.out} ({os.path.getsize(args.out) / 1024:.0f} KB)")


if __name__ == "__main__":
    main()
