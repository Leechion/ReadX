# Parts of this file are adapted from GUI-Actor (https://github.com/microsoft/GUI-Actor),
# used under its licence, reproduced here verbatim from its LICENSE file:
#
# MIT License
#
# Copyright (c) 2025 Microsoft
#
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documentation files (the "Software"), to deal
# in the Software without restriction, including without limitation the rights
# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
# copies of the Software, and to permit persons to whom the Software is
# furnished to do so, subject to the following conditions:
#
# The above copyright notice and this permission notice shall be included in all
# copies or substantial portions of the Software.
#
# THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
# IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
# FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
# AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
# LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
# OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
# SOFTWARE.

"""GUI-Actor-2B: what every backend shares (the prompt, the input size, reading the pointer's scores).

GUI-Actor (github.com/microsoft/GUI-Actor, ``src/gui_actor/{modeling.py, inference.py}``) is
Qwen2-VL with an attention pointer head over the image patches: one forward pass, no decoding,
a score per image patch. These parts come from PR #6 (``engines/base.py``,
``engines/loop_candidates.py``) unchanged in what they compute; they take a Pillow image instead
of a BGRA array. They need numpy, which every model backend brings; nothing imports this module
unless a backend loads.
Adapted from GUI-Actor (https://github.com/microsoft/GUI-Actor), Copyright (c) 2025 Microsoft, under the
MIT License (its full text is at the top of this file); listed in scripts/adapted-code.json and the app's
THIRD_PARTY_LICENSES.txt.
"""

import numpy as np

from .locate_model import Located, ModelError

REPO = "microsoft/GUI-Actor-2B-Qwen2-VL"
SIDE = 448  # longest input side: PR #6's bake-off best point (16x16 grid: 484 ms median, 98.1% hits)
TOKEN_PX = 28  # one image token after the 2x2 merge of 14 px patches
HEAD = "multi_patch_pointer_head."  # the pointer head's keys in the checkpoint
# The prompt ends at the pointer token: causal, so what would follow cannot change its state.
TAIL = "<|im_end|>\n<|im_start|>assistant<|recipient|>os\npyautogui.click(<|pointer_start|><|pointer_pad|>"

SYSTEM = (
    "You are a GUI agent. Given a screenshot of the current GUI and a human instruction, your task is to locate the "
    "screen element that corresponds to the instruction. You should output a PyAutoGUI action that performs a click "
    "on the correct position. To indicate the click location, we will use some special tokens, which is used to "
    "refer to a visual patch later. For example, you can output: pyautogui.click(<your_special_token_here>).")


def fit_size(width: int, height: int, max_side: int, multiple: int) -> tuple[int, int]:
    """Model input size: the longer side at most ``max_side``, both sides multiples of ``multiple``."""
    scale = min(1.0, max_side / max(width, height))
    return (max(multiple, round(width * scale / multiple) * multiple),
            max(multiple, round(height * scale / multiple) * multiple))


def model_input(image, side: int = SIDE, multiple: int = TOKEN_PX):
    """The RGB picture the model sees: a uniform resize, sides multiples of ``multiple``."""
    from PIL import Image

    rgb = image.convert("RGB")
    size = fit_size(*rgb.size, side, multiple)
    return rgb if size == rgb.size else rgb.resize(size, Image.BILINEAR)


def to_frame(u: float, v: float, width: int, height: int) -> tuple[float, float]:
    """A position in [0, 1] of the model's input to the frame's pixels, kept inside the frame.

    The input is a uniform resize of the whole frame, so the same fraction applies.
    """
    return (min(max(u, 0.0), 1.0) * (width - 1e-6), min(max(v, 0.0), 1.0) * (height - 1e-6))


def region_point(scores: np.ndarray, columns: int, rows: int,
                 share: float = 0.3) -> tuple[float, float, float, float, int]:
    """GUI-Actor's ``get_prediction_region_point``.

    The patches scoring above ``share`` of the best, in 4-connected regions; the region with the
    highest mean score; its score-weighted centre in [0, 1]. Returns (u, v, that mean score, the
    region's summed score, its number of patches).
    """
    grid = scores.reshape(rows, columns)
    on = grid > grid.max() * share
    seen = np.zeros_like(on)
    best = None
    for y0, x0 in zip(*np.nonzero(on)):
        if seen[y0, x0]:
            continue
        stack, cells = [(y0, x0)], []
        seen[y0, x0] = True
        while stack:
            y, x = stack.pop()
            cells.append((y, x))
            for yy, xx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
                if 0 <= yy < rows and 0 <= xx < columns and on[yy, xx] and not seen[yy, xx]:
                    seen[yy, xx] = True
                    stack.append((yy, xx))
        ys, xs = np.array(cells).T
        found = grid[ys, xs]
        mean = float(found.mean())
        if best is None or mean > best[2]:
            best = (float((((xs + 0.5) / columns) * found).sum() / found.sum()),
                    float((((ys + 0.5) / rows) * found).sum() / found.sum()), mean, float(found.sum()), len(cells))
    return best


def point_from_logits(raw, rows: int, columns: int, width: int, height: int) -> Located:
    """The pointer head's raw scores over the ``rows`` x ``columns`` image tokens to a point in the frame.

    Softmax, then GUI-Actor's region point. The confidence is the probability inside that region:
    it does not change with the number of tokens or the target's size (the best token's share,
    used before, did: an even spread over 6 tokens gave 0.17, and a sure target over 7 tokens at
    most 0.14). A region over more than half of the tokens points at nothing (an even spread is
    one region over all of them): its confidence is 0. Scores that are not finite (a numeric failure, as
    float16 can give) or that leave no region are a ``ModelError``, never a point.
    """
    raw = np.asarray(raw, dtype=np.float64).reshape(-1)
    if raw.size != rows * columns or raw.size == 0:
        raise ModelError(f"the model gave {raw.size} scores for {rows}x{columns} image tokens")
    if not np.all(np.isfinite(raw)):
        raise ModelError("the model's scores were not finite numbers")
    scores = np.exp(raw - raw.max())
    scores /= scores.sum()
    found = region_point(scores, columns, rows)
    if found is None:
        raise ModelError("the model's scores marked no region")
    u, v, _, mass, cells = found
    x, y = to_frame(u, v, width, height)
    return Located(x, y, min(1.0, mass) if 2 * cells <= raw.size else 0.0)
