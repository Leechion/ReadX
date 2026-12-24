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

"""GUI-Actor-2B on PyTorch (CUDA, MPS or CPU): Qwen2-VL from transformers plus GUI-Actor's pointer head.

GUI-Actor itself is PyTorch (github.com/microsoft/GUI-Actor, ``Qwen2VLForConditionalGenerationWithPointer``),
but its package is not on PyPI; this does what ``gui_actor_mlx`` does with transformers' own
``Qwen2VLForConditionalGeneration`` and the head written out in torch: one forward pass over
system prompt + image + description + ``pyautogui.click(<|pointer_start|><|pointer_pad|>``,
then the head scores every image token from the pointer token's last hidden state. Nothing is
projected to the vocabulary, and nothing is generated.

It loads from the staged folder ``locate_weights`` prepared (the pinned files only, content
checked), with ``local_files_only``: nothing is downloaded. Device, precision and threads come
from ``locate_torch.settings``. The head runs in float32 whatever the model's precision.

It goes through the inner ``Qwen2VLModel`` (``model.model``), which transformers 4.52 and 5.x
keep with the same methods. Where they differ the code goes by what it is given, not by the
version number: 5.x returns the image features inside an output object (``pooler_output``)
rather than as a tuple, and its processor returns ``mm_token_type_ids``, which its 3D rope index
needs (``get_rope_index`` is called by keyword: 5.x moved its second positional argument). Only
the loading argument for the precision goes by version (``dtype`` from 4.56, ``torch_dtype``
before). It has run with the real weights on 5.27.1 (CUDA on a GB10, the CPU on a Xeon), and
only that is offered (``locate_model.TRANSFORMERS``); the 4.x paths passed the tests with a tiny
random model on 4.57.6 only.

Adapted from GUI-Actor (https://github.com/microsoft/GUI-Actor), Copyright (c) 2025 Microsoft, under the
MIT License (its full text is at the top of this file); listed in scripts/adapted-code.json and the app's
THIRD_PARTY_LICENSES.txt.
"""

import math
import threading
from pathlib import Path

import numpy as np

from .gui_actor import HEAD, SIDE, SYSTEM, TAIL, model_input, point_from_logits
from .locate_model import Located, release
from .locate_torch import Settings
from .locate_weights import WEIGHTS_FILE


class GuiActorTorch:
    name = "gui-actor-2b-torch"

    def __init__(self, folder: Path, settings: Settings, torch, side: int = SIDE):
        import transformers
        from safetensors import safe_open
        from transformers import AutoProcessor, Qwen2VLForConditionalGeneration

        self.torch, self.settings, self.side = torch, settings, side
        if settings.threads:
            torch.set_num_threads(settings.threads)
        dtype = getattr(torch, settings.dtype)
        # The checkpoint also holds the pointer head, which transformers' class does not know: loaded below.
        model = Qwen2VLForConditionalGeneration.from_pretrained(
            str(folder), **precision(transformers.__version__, dtype), local_files_only=True,
            attn_implementation="sdpa")
        self.model = model.to(settings.device).eval()
        self.processor = AutoProcessor.from_pretrained(str(folder), local_files_only=True)
        with safe_open(str(folder / WEIGHTS_FILE), framework="pt") as weights:
            head = {key.removeprefix(HEAD): weights.get_tensor(key).to(settings.device, torch.float32)
                    for key in weights.keys() if key.startswith(HEAD)}
        if not head:
            raise ValueError(f"{WEIGHTS_FILE} holds no pointer head ({HEAD}*)")
        self.head = PointerHead(head, torch)
        tokens = self.processor.tokenizer
        self.pad_id = tokens.convert_tokens_to_ids("<|pointer_pad|>")
        self.image_id = tokens.convert_tokens_to_ids("<|image_pad|>")
        self.inner = self.model.model  # Qwen2VLModel: visual + language_model, in 4.52+ and 5.x
        if self.inner.config.image_token_id != self.image_id:
            raise ValueError("the tokenizer's <|image_pad|> is not the model's image token")
        self._lock = threading.Lock()  # one pass at a time: a stopped call's pass may still be running

    def locate(self, image, description: str) -> Located:
        with self._lock, self.torch.inference_mode():
            return self._locate(image, description)

    def _locate(self, image, description: str) -> Located:
        torch, device = self.torch, self.settings.device
        shown = model_input(image, self.side)
        text = ("<|im_start|>system\n" + SYSTEM + "<|im_end|>\n<|im_start|>user\n"
                "<|vision_start|><|image_pad|><|vision_end|>" + description + TAIL)
        encoded = self.processor(text=[text], images=[shown], return_tensors="pt").to(device)
        return point_from_logits(*self.scores(encoded), *image.size)

    def scores(self, encoded) -> tuple:
        """One pass over the processor's output: (the head's raw scores, rows, columns) of the image tokens."""
        torch, inner = self.torch, self.inner
        ids, grid, mask = encoded["input_ids"], encoded["image_grid_thw"], encoded["attention_mask"]
        pixels = encoded["pixel_values"].to(inner.visual.dtype)
        features = image_features(inner.get_image_features(pixels, grid), torch)
        is_image = ids[0] == self.image_id
        if int(is_image.sum()) != features.shape[0]:
            raise ValueError(f"{int(is_image.sum())} image tokens for {features.shape[0]} image features")
        embeddings = inner.get_input_embeddings()(ids).clone()
        embeddings[0, is_image] = features.to(embeddings.dtype)
        positions, _ = inner.get_rope_index(**rope_arguments(encoded))
        hidden = inner.language_model(inputs_embeds=embeddings, position_ids=positions, attention_mask=mask,
                                      use_cache=False).last_hidden_state
        pads = torch.nonzero(ids[0] == self.pad_id)
        if pads.numel() == 0:
            raise ValueError("the prompt has no <|pointer_pad|> token")
        pad_row = int(pads[-1])
        raw = self.head.logits(embeddings[0, is_image].float(), hidden[0, pad_row:pad_row + 1].float())[0]
        rows, columns = (grid[0, 1:] // 2).tolist()
        return np.asarray(raw.float().cpu()), rows, columns


def precision(version: str, dtype) -> dict:
    """The loading argument for the precision: ``dtype`` from transformers 4.56, ``torch_dtype`` before."""
    return {"dtype": dtype} if (release(version) or (0,)) >= (4, 56) else {"torch_dtype": dtype}


def image_features(found, torch):
    """``get_image_features``' answer as one (image tokens, width) tensor.

    transformers 4.x gives a tuple of tensors, one per image; 5.x an output object whose
    ``pooler_output`` is that tuple (``last_hidden_state`` there is before the 2x2 merge).
    """
    found = getattr(found, "pooler_output", found)
    if isinstance(found, (list, tuple)):
        found = torch.cat(list(found), dim=0)
    if getattr(found, "ndim", None) != 2:
        raise ValueError(f"image features of shape {tuple(getattr(found, 'shape', ()))}, not (tokens, width)")
    return found


def rope_arguments(encoded) -> dict:
    """``get_rope_index``'s arguments, by name: 5.x also needs the processor's ``mm_token_type_ids``."""
    arguments = {"input_ids": encoded["input_ids"], "image_grid_thw": encoded["image_grid_thw"],
                 "attention_mask": encoded["attention_mask"]}
    if "mm_token_type_ids" in encoded:
        arguments["mm_token_type_ids"] = encoded["mm_token_type_ids"]
    return arguments


class PointerHead:
    """GUI-Actor's ``VisionHead_MultiPatch`` in torch (eval mode: dropout off), as ``gui_actor_mlx.PointerHead``."""

    def __init__(self, weights: dict, torch, heads: int = 8):
        self.torch, self.heads = torch, heads
        self.in_w, self.in_b = weights["self_attention.in_proj_weight"], weights["self_attention.in_proj_bias"]
        self.out_w, self.out_b = weights["self_attention.out_proj.weight"], weights["self_attention.out_proj.bias"]
        self.ln_w, self.ln_b = weights["layer_norm.weight"], weights["layer_norm.bias"]
        self.enc = [(weights[f"projection_enc.{i}.weight"], weights[f"projection_enc.{i}.bias"]) for i in (0, 2)]
        self.dec = [(weights[f"projection_dec.{i}.weight"], weights[f"projection_dec.{i}.bias"]) for i in (0, 2)]
        self.size = self.ln_w.shape[0]

    def _mlp(self, x, layers):
        functional = self.torch.nn.functional
        (w0, b0), (w1, b1) = layers
        return functional.linear(functional.gelu(functional.linear(x, w0, b0)), w1, b1)

    def logits(self, enc, dec):
        """The pointer query's unnormalised match with every image token: shape (1, image tokens)."""
        torch, d, h = self.torch, self.size, self.heads
        functional = torch.nn.functional
        n = enc.shape[0]
        q, k, v = (t.reshape(n, h, d // h).transpose(0, 1) for t in functional.linear(enc, self.in_w, self.in_b)
                   .chunk(3, dim=-1))
        a = functional.scaled_dot_product_attention(q[None], k[None], v[None], scale=1 / math.sqrt(d // h))[0]
        a = functional.linear(a.transpose(0, 1).reshape(n, d), self.out_w, self.out_b)
        ctx = functional.layer_norm(enc + a, (d,), self.ln_w, self.ln_b, 1e-5)
        return (self._mlp(dec, self.dec) @ self._mlp(ctx, self.enc).T) / math.sqrt(d)
