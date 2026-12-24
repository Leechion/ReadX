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

"""GUI-Actor-2B on MLX (Apple silicon): Qwen2-VL from mlx-vlm plus a port of GUI-Actor's pointer head.

From PR #6's ``engines/gui_actor_mlx.py``, keeping only what ``locate`` needs: one forward pass
over system prompt + image + description + ``pyautogui.click(<|pointer_start|><|pointer_pad|>``;
the head scores every image token from the pointer token's last hidden state. The prompt stops
at the pointer token (causal: what follows cannot change it), and nothing is projected to the
vocabulary. The system prompt's state is computed once and kept. Not taken: the yes/no question,
several asks per frame (``look_many``) and quantization, which were experiments.

The weights are read from the staged folder ``locate_weights`` prepared: the pinned files only,
their content checked. Nothing is downloaded here.
Adapted from GUI-Actor (https://github.com/microsoft/GUI-Actor), Copyright (c) 2025 Microsoft, under the
MIT License (its full text is at the top of this file); listed in scripts/adapted-code.json and the app's
THIRD_PARTY_LICENSES.txt.
"""

import dataclasses
import math
import threading
from pathlib import Path

import numpy as np

from .gui_actor import HEAD, SIDE, SYSTEM, TAIL, model_input, point_from_logits
from .locate_model import Located, Stopwatch
from .locate_weights import WEIGHTS_FILE



class PointerHead:
    """GUI-Actor's ``VisionHead_MultiPatch`` in MLX (eval mode: dropout off)."""

    def __init__(self, weights: dict, size: int, heads: int = 8):
        import mlx.core as mx

        self.mx, self.size, self.heads = mx, size, heads
        self.in_w, self.in_b = weights["self_attention.in_proj_weight"], weights["self_attention.in_proj_bias"]
        self.out_w, self.out_b = weights["self_attention.out_proj.weight"], weights["self_attention.out_proj.bias"]
        self.ln_w, self.ln_b = weights["layer_norm.weight"], weights["layer_norm.bias"]
        self.enc = [(weights[f"projection_enc.{i}.weight"], weights[f"projection_enc.{i}.bias"]) for i in (0, 2)]
        self.dec = [(weights[f"projection_dec.{i}.weight"], weights[f"projection_dec.{i}.bias"]) for i in (0, 2)]

    @staticmethod
    def _mlp(x, layers):
        import mlx.nn as nn

        (w0, b0), (w1, b1) = layers
        return nn.gelu(x @ w0.T + b0) @ w1.T + b1

    def logits(self, enc, dec):
        """The pointer query's unnormalised match with every image token."""
        mx, d, h = self.mx, self.size, self.heads
        n = enc.shape[0]
        qkv = enc @ self.in_w.T + self.in_b
        q, k, v = (t.reshape(n, h, d // h).transpose(1, 0, 2) for t in mx.split(qkv, 3, axis=-1))
        a = mx.fast.scaled_dot_product_attention(q[None], k[None], v[None], scale=1 / math.sqrt(d // h))[0]
        a = a.transpose(1, 0, 2).reshape(n, d) @ self.out_w.T + self.out_b
        ctx = mx.fast.layer_norm(enc + a, self.ln_w, self.ln_b, 1e-5)
        return ((self._mlp(dec, self.dec) @ self._mlp(ctx, self.enc).T) / math.sqrt(d)).astype(mx.float32)


class GuiActorMLX:
    name = "gui-actor-2b-mlx"

    def __init__(self, folder: Path, side: int = SIDE, timing: bool = False):
        import mlx.core as mx
        from mlx_vlm import load

        self.mx = mx
        # strict=False: the checkpoint also holds the pointer head (loaded below), which mlx-vlm does not know.
        self.model, self.processor = load(str(folder), strict=False)
        weights = {key.removeprefix(HEAD): value for key, value in mx.load(str(folder / WEIGHTS_FILE)).items()
                   if key.startswith(HEAD)}
        if not weights:
            raise ValueError(f"{WEIGHTS_FILE} holds no pointer head ({HEAD}*)")
        self.head = PointerHead(weights, self.model.config.text_config.hidden_size)
        mx.eval(self.model.parameters(), list(weights.values()))
        tokens = self.processor.tokenizer
        self.pad_id = tokens.convert_tokens_to_ids("<|pointer_pad|>")
        self.image_id = tokens.convert_tokens_to_ids("<|image_pad|>")
        self.vision_start = tokens.convert_tokens_to_ids("<|vision_start|>")
        self.side = side
        self._prefix = None  # (the system prompt's token ids, its cached state)
        self._lock = threading.Lock()  # one pass at a time: a stopped call's pass may still be running
        self._watch = Stopwatch(timing, mx.eval)  # OPENSKYDIVE_MODEL_TIMING: off unless measuring

    def locate(self, image, description: str) -> Located:
        with self._lock:
            return self._locate(image, description)

    def _locate(self, image, description: str) -> Located:
        mx, watch = self.mx, self._watch
        watch.start()
        shown = model_input(image, self.side)
        text = ("<|im_start|>system\n" + SYSTEM + "<|im_end|>\n<|im_start|>user\n"
                "<|vision_start|><|image_pad|><|vision_end|>" + description + TAIL)
        encoded = self.processor(text=[text], images=[shown], return_tensors="np")
        ids = np.asarray(encoded["input_ids"][0])
        full = mx.array(encoded["input_ids"])
        watch.lap("prep")  # the picture scaled, the prompt and pixels encoded
        features = self.model.get_input_embeddings(
            full, mx.array(encoded["pixel_values"]), image_grid_thw=mx.array(encoded["image_grid_thw"]),
            mask=mx.array(encoded["attention_mask"]))
        embeddings, positions = features.inputs_embeds, features.position_ids
        watch.lap("vision", embeddings)
        language = self.model.language_model.model
        start, cache = self._system_prompt(ids, full, embeddings, positions)
        try:
            hidden = language(full[:, start:], inputs_embeds=embeddings[:, start:], cache=cache,
                              position_ids=positions[..., start:])
            watch.lap("language", hidden)
            image_rows = mx.array(np.nonzero(ids == self.image_id)[0])
            pad_row = int(np.nonzero(ids == self.pad_id)[0][-1]) - start
            raw = np.asarray(self.head.logits(embeddings[0, image_rows], hidden[0, pad_row:pad_row + 1])[0])
            watch.lap("head")
        finally:
            for layer in cache:
                layer.trim(layer.offset - start)
        rows, columns = (np.asarray(encoded["image_grid_thw"][0])[1:] // 2).tolist()
        point = point_from_logits(raw, rows, columns, *image.size)
        parts = watch.parts()
        return point if parts is None else dataclasses.replace(point, parts=parts)

    def _system_prompt(self, ids, full, embeddings, positions):
        """The system prompt's state, computed once: where it ends, and the cache that holds it."""
        from mlx_vlm.models.cache import make_prompt_cache

        start = int(np.nonzero(ids == self.vision_start)[0][0])
        if self._prefix is None or not np.array_equal(self._prefix[0], ids[:start]):
            cache = make_prompt_cache(self.model.language_model)
            self.model.language_model.model(full[:, :start], inputs_embeds=embeddings[:, :start], cache=cache,
                                             position_ids=positions[..., :start])
            self.mx.eval([layer.state for layer in cache])
            self._prefix = (ids[:start].copy(), cache)
        return start, self._prefix[1]
