#!/usr/bin/env python3
"""
OmniRun GGUF conversion wrapper.

Runs llama.cpp's convert_hf_to_gguf.py but falls back to the standard
ByteLevel ("default") pre-tokenizer when the converter cannot recognize a
custom-trained BPE (from-scratch models train their own vocab, so the
converter's known-hash lookup can never match them). The resulting GGUF uses
llama.cpp's default GPT-2 style pre-tokenization, which matches how the
scratch trainer builds its tokenizer (ByteLevel + regex).
"""
from __future__ import annotations

import os
import runpy
import sys

LLAMA_CPP_DIR = (
    os.environ.get("OMNIRUN_LLAMA_CPP_DIR", "").strip()
    or r"C:\Users\PC\.unsloth\llama.cpp"
)

if LLAMA_CPP_DIR not in sys.path:
    sys.path.insert(0, LLAMA_CPP_DIR)

try:
    from conversion import base as _conversion_base
    from conversion import llama as _conversion_llama

    _patched_classes = 0
    for _name in dir(_conversion_base):
        _obj = getattr(_conversion_base, _name)
        if not (isinstance(_obj, type)):
            continue
        _orig = getattr(_obj, "get_vocab_base_pre", None)
        if _orig is None or getattr(_orig, "_omnirun_patched", False):
            continue

        def _make_patched(orig):  # type: ignore[no-untyped-def]
            def _patched(self, tokenizer):
                try:
                    return orig(self, tokenizer)
                except NotImplementedError:
                    # custom-trained BPE: use the standard ByteLevel pre-tokenizer
                    return "default"

            _patched._omnirun_patched = True
            return _patched

        setattr(_obj, "get_vocab_base_pre", _make_patched(_orig))
        _patched_classes += 1

    # Force the BPE (GPT-2) vocab path for Llama models with custom-trained
    # tokenizers: the sentencepiece/llama-hf paths write a vocab count that
    # mismatches the model's padded embedding tensor (e.g. a scratch model
    # built with vocab_size 8192 but a 1,484-token BPE), producing a GGUF that
    # llama-server refuses to load. The GPT-2 path writes proper BPE vocab +
    # merges, which llama-server pads to the embedding size.
    _llama_orig_set_vocab = getattr(_conversion_llama.LlamaModel, "set_vocab", None)
    if _llama_orig_set_vocab is not None and not getattr(
        _llama_orig_set_vocab, "_omnirun_patched", False
    ):
        def _patched_set_vocab(self):  # type: ignore[no-untyped-def]
            try:
                return self._set_vocab_gpt2()
            except Exception:
                return _llama_orig_set_vocab(self)

        _patched_set_vocab._omnirun_patched = True
        _conversion_llama.LlamaModel.set_vocab = _patched_set_vocab
        _patched_classes += 1

    if _patched_classes == 0:
        print("omnirun-wrapper: WARNING - no vocab classes patched", file=sys.stderr)
except Exception:
    import traceback

    print("omnirun-wrapper: patch failed", file=sys.stderr)
    traceback.print_exc()

converter_path = os.path.join(LLAMA_CPP_DIR, "convert_hf_to_gguf.py")
sys.argv = [converter_path, *sys.argv[1:]]
runpy.run_path(converter_path, run_name="__main__")
