#!/usr/bin/env python3
"""
OmniRun Tiny Transformer-From-Scratch Worker (Learning Mode).
Trains a custom BPE tokenizer + randomly initialized LlamaForCausalLM on a .txt corpus.
"""

from __future__ import annotations

import argparse
import json
import math
import re
import signal
import sys
import time
from pathlib import Path
from typing import Any

import torch
from tokenizers import Tokenizer, decoders, models, pre_tokenizers, trainers
from transformers import LlamaConfig, LlamaForCausalLM, PreTrainedTokenizerFast


def emit_json(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def emit_status(stage: str, message: str) -> None:
    emit_json({"event": "status", "stage": stage, "message": message})


def sanitize_job_name(raw_name: str) -> str:
    clean = re.sub(r"[^a-zA-Z0-9._-]+", "-", raw_name.strip()).strip(".-")
    return clean[:64] if clean else "omnirun-scratch"


def resolve_output_dir(job_name: str, explicit_dir: str | None) -> Path:
    root = (Path.home() / ".omnirun" / "scratch").resolve()
    root.mkdir(parents=True, exist_ok=True)
    if explicit_dir:
        return Path(explicit_dir).expanduser().resolve()
    return (root / sanitize_job_name(job_name)).resolve()


def train_bpe_tokenizer(corpus_path: Path, vocab_size: int, output_dir: Path) -> PreTrainedTokenizerFast:
    emit_status("tokenizer", f"Training custom BPE tokenizer (vocab_size={vocab_size}) on {corpus_path.name}...")
    tokenizer = Tokenizer(models.BPE(unk_token="<unk>"))
    tokenizer.pre_tokenizer = pre_tokenizers.ByteLevel(add_prefix_space=False, use_regex=True)
    tokenizer.decoder = decoders.ByteLevel()

    trainer = trainers.BpeTrainer(
        vocab_size=vocab_size,
        min_frequency=2,
        special_tokens=["<pad>", "<bos>", "<eos>", "<unk>"],
        # Seed the standard 256 byte-level tokens at the start of the vocab
        # (the GPT-2 / Llama pattern) so llama.cpp's convert_hf_to_gguf.py
        # recognizes the BPE pre-tokenizer instead of raising
        # "BPE pre-tokenizer was not recognized".
        initial_alphabet=pre_tokenizers.ByteLevel.alphabet(),
    )
    tokenizer.train([str(corpus_path)], trainer=trainer)

    tokenizer_json_path = output_dir / "tokenizer.json"
    tokenizer.save(str(tokenizer_json_path))

    hf_tokenizer = PreTrainedTokenizerFast(
        tokenizer_file=str(tokenizer_json_path),
        bos_token="<bos>",
        eos_token="<eos>",
        unk_token="<unk>",
        pad_token="<pad>",
    )
    hf_tokenizer.save_pretrained(str(output_dir))
    return hf_tokenizer


@torch.no_grad()
def generate_sample(
    model: LlamaForCausalLM,
    tokenizer: PreTrainedTokenizerFast,
    seed_text: str,
    device: torch.device,
    max_new_tokens: int = 40,
) -> str:
    was_training = model.training
    model.eval()
    try:
        prompt = seed_text.strip()[:48] or "The"
        encoded = tokenizer(prompt, return_tensors="pt")
        input_ids = encoded["input_ids"].to(device)
        if input_ids.shape[1] == 0:
            bos_id = tokenizer.bos_token_id or 1
            input_ids = torch.tensor([[bos_id]], dtype=torch.long, device=device)

        out = model.generate(
            input_ids=input_ids,
            max_new_tokens=max_new_tokens,
            do_sample=True,
            temperature=0.85,
            top_k=40,
            pad_token_id=tokenizer.pad_token_id or 0,
            eos_token_id=tokenizer.eos_token_id or 2,
        )
        decoded = tokenizer.decode(out[0], skip_special_tokens=True)
        return " ".join(decoded.split())[:220]
    finally:
        if was_training:
            model.train()


def run_scratch_training(config_path: Path) -> None:
    with config_path.open("r", encoding="utf-8") as fh:
        cfg: dict[str, Any] = json.load(fh)

    job_name = sanitize_job_name(str(cfg.get("job_name", "tiny-llama-scratch")))
    corpus_path = Path(str(cfg.get("corpus_path", "")).strip()).expanduser().resolve()
    if not corpus_path.is_file():
        raise FileNotFoundError(f"Training corpus .txt file not found: {corpus_path}")

    hidden_size = max(128, int(cfg.get("hidden_size", 256)))
    num_layers = max(2, int(cfg.get("num_hidden_layers", 6)))
    num_heads = max(2, int(cfg.get("num_attention_heads", 4)))
    if hidden_size % num_heads != 0:
        num_heads = max(2, min(num_heads, hidden_size // 32 or 2))
        while hidden_size % num_heads != 0 and num_heads > 1:
            num_heads -= 1

    vocab_size = max(512, int(cfg.get("vocab_size", 8192)))
    context_length = max(64, int(cfg.get("context_length", 256)))
    total_steps = max(10, int(cfg.get("steps", 1000)))
    batch_size = max(1, int(cfg.get("batch_size", 8)))
    learning_rate = float(cfg.get("learning_rate", 5e-4))

    output_dir = resolve_output_dir(job_name, cfg.get("output_dir"))
    output_dir.mkdir(parents=True, exist_ok=True)

    emit_status(
        "initializing",
        f"Scratch job '{job_name}' · hidden={hidden_size}, layers={num_layers}, heads={num_heads}, vocab={vocab_size}",
    )

    hf_tokenizer = train_bpe_tokenizer(corpus_path, vocab_size, output_dir)
    actual_vocab_size = max(len(hf_tokenizer), vocab_size)

    raw_text = corpus_path.read_text(encoding="utf-8", errors="ignore")
    if not raw_text.strip():
        raise ValueError("Uploaded .txt corpus is empty.")

    token_ids = hf_tokenizer.encode(raw_text, add_special_tokens=False)
    min_tokens_needed = context_length + 2
    if len(token_ids) < min_tokens_needed:
        repeats = math.ceil(min_tokens_needed / max(1, len(token_ids)))
        token_ids = (token_ids * repeats)[: max(min_tokens_needed, len(token_ids) * repeats)]

    tokens_tensor = torch.tensor(token_ids, dtype=torch.long)
    emit_status(
        "tokenizing",
        f"Tokenized corpus into {len(token_ids):,} tokens (context={context_length})",
    )

    intermediate_size = ((int(hidden_size * 8 / 3) + 63) // 64) * 64
    llama_config = LlamaConfig(
        vocab_size=actual_vocab_size,
        hidden_size=hidden_size,
        intermediate_size=intermediate_size,
        num_hidden_layers=num_layers,
        num_attention_heads=num_heads,
        num_key_value_heads=num_heads,
        max_position_embeddings=max(context_length, 512),
        bos_token_id=hf_tokenizer.bos_token_id or 1,
        eos_token_id=hf_tokenizer.eos_token_id or 2,
        pad_token_id=hf_tokenizer.pad_token_id or 0,
        tie_word_embeddings=True,
    )

    use_cuda = torch.cuda.is_available()
    device = torch.device("cuda" if use_cuda else "cpu")
    use_bf16 = bool(use_cuda and torch.cuda.is_bf16_supported())
    dtype = torch.bfloat16 if use_bf16 else (torch.float16 if use_cuda else torch.float32)

    emit_status("initializing_model", "Initializing random LlamaForCausalLM weights...")
    model = LlamaForCausalLM(llama_config).to(device=device, dtype=dtype)
    param_count = sum(p.numel() for p in model.parameters())
    emit_status(
        "training",
        f"Training from scratch: {param_count / 1e6:.2f}M params on {device.type.upper()} ({dtype})",
    )

    optimizer = torch.optim.AdamW(model.parameters(), lr=learning_rate, weight_decay=0.01)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(
        optimizer, T_max=total_steps, eta_min=learning_rate * 0.05
    )

    seed_prompt = " ".join(raw_text.strip().split()[:6]) or "Once upon a time"
    log_interval = max(1, min(25, total_steps // 20))
    max_start_idx = max(1, len(tokens_tensor) - context_length - 1)

    model.train()
    window_start = time.perf_counter()
    window_tokens = 0

    for step in range(1, total_steps + 1):
        starts = torch.randint(0, max_start_idx, (batch_size,))
        batch = torch.stack([tokens_tensor[s : s + context_length] for s in starts]).to(device)
        window_tokens += batch.numel()

        optimizer.zero_grad(set_to_none=True)
        with torch.amp.autocast(
            device_type="cuda" if use_cuda else "cpu",
            dtype=dtype,
            enabled=use_cuda,
        ):
            outputs = model(input_ids=batch, labels=batch)
            loss = outputs.loss

        loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        optimizer.step()
        scheduler.step()

        is_sample_step = step == 1 or step % 100 == 0 or step == total_steps
        is_log_step = step % log_interval == 0 or is_sample_step

        if is_log_step:
            elapsed = max(1e-4, time.perf_counter() - window_start)
            tok_per_sec = int(round(window_tokens / elapsed))
            window_start = time.perf_counter()
            window_tokens = 0

            loss_val = round(float(loss.detach().item()), 4)
            perplexity = round(math.exp(min(loss_val, 20.0)), 2)

            payload: dict[str, Any] = {
                "step": step,
                "total_steps": total_steps,
                "loss": loss_val,
                "perplexity": perplexity,
                "tok_per_sec": tok_per_sec,
            }
            if is_sample_step:
                payload["sample_text"] = generate_sample(model, hf_tokenizer, seed_prompt, device)
            emit_json(payload)

    emit_status("saving", f"Saving Hugging Face Llama model and tokenizer to {output_dir}...")
    model.save_pretrained(str(output_dir), safe_serialization=True)
    hf_tokenizer.save_pretrained(str(output_dir))

    # Declare the tokenizer as Llama BPE so llama.cpp's convert_hf_to_gguf.py
    # recognizes it (a plain PreTrainedTokenizerFast class name makes the
    # converter fall back to looking for a sentencepiece tokenizer.model).
    tc_path = Path(output_dir) / "tokenizer_config.json"
    try:
        tc = json.loads(tc_path.read_text(encoding="utf-8")) if tc_path.exists() else {}
        tc["tokenizer_class"] = "LlamaTokenizerFast"
        tc_path.write_text(json.dumps(tc, indent=2), encoding="utf-8")
    except Exception:
        pass

    emit_json(
        {
            "event": "completed",
            "output_dir": str(output_dir),
            "param_count": param_count,
        }
    )


def main() -> int:
    def _handle_signal(signum, _frame):
        emit_status("stopped", f"Received signal {signum}; stopping scratch trainer...")
        sys.exit(130)

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    parser = argparse.ArgumentParser(description="OmniRun Tiny Transformer-From-Scratch Worker")
    parser.add_argument("--config", required=True, help="Path to scratch_job.json")
    args = parser.parse_args()

    try:
        run_scratch_training(Path(args.config).expanduser().resolve())
        return 0
    except Exception as exc:
        emit_json({"event": "error", "error": str(exc)})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
