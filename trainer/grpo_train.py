#!/usr/bin/env python3
"""
OmniRun GRPO (RL) Worker - trains a model with reinforcement learning
(TRL GRPOTrainer) using a math-verifier reward: the model is rewarded when
its generated answer matches the dataset's expected answer.

Works on Hugging Face repo ids OR local model dirs (e.g. a scratch-built
model at D:\\OmniRun Data\\scratch\\tiny-llama-...).

Uses the same JSON stdout status protocol as train.py, so the Train Studio
streams steps/loss live over SSE.
"""

from __future__ import annotations

import argparse
import json
import re
import signal
import sys
import time
from pathlib import Path
from typing import Any

import torch
from datasets import load_dataset
from transformers import AutoModelForCausalLM, AutoTokenizer, TrainerCallback
from trl import GRPOConfig, GRPOTrainer


def emit_json(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def emit_status(stage: str, message: str) -> None:
    emit_json({"event": "status", "stage": stage, "message": message})


def normalize_number(text: str) -> str | None:
    """Extract the first number from text (digits, commas, minus, decimals)."""
    if not text:
        return None
    match = re.search(r"-?\$?\d[\d,]*\.?\d*", text.replace(",", ""))
    if match is None:
        return None
    return match.group(0).replace(",", "").replace("$", "")


def build_reward():
    def reward_fn(completions, **kwargs) -> list[float]:
        rewards: list[float] = []
        answers = kwargs.get("answer", [None] * len(completions))
        for completion, expected in zip(completions, answers):
            text = completion if isinstance(completion, str) else str(completion)
            score = 0.0
            if "Answer" in text or "=" in text:
                score += 0.1  # format reward: answers like the training data
            expected_num = normalize_number(str(expected or ""))
            if expected_num is not None and expected_num in text.replace(",", ""):
                score += 1.0  # correct answer reward
            rewards.append(score)
        return rewards

    reward_fn.__name__ = "math_answer_reward"
    return reward_fn


class MetricsEmitter(TrainerCallback):
    def __init__(self, total_steps: int, started_at: float):
        self.total_steps = total_steps
        self.started_at = started_at

    def on_log(self, args, state, control, logs=None, **kwargs):  # type: ignore[override]
        if not logs:
            return
        step = int(logs.get("step", state.global_step) or state.global_step)
        vram_gb = 0.0
        try:
            if torch.cuda.is_available():
                vram_gb = round(torch.cuda.memory_reserved() / 1024**3, 2)
        except Exception:
            vram_gb = 0.0
        emit_json(
            {
                "event": "metric",
                "step": step,
                "total_steps": self.total_steps,
                "loss": float(
                    logs.get("loss", logs.get("loss/regr_trpol", 0.0)) or 0.0
                ),
                "reward": float(
                    logs.get(
                        "reward",
                        logs.get("rewards/math_answer_reward/mean", 0.0),
                    )
                    or 0.0
                ),
                "lr": float(logs.get("learning_rate", 0.0) or 0.0),
                "vram_gb": vram_gb,
            }
        )


def run_grpo(config_path: Path) -> None:
    with config_path.open("r", encoding="utf-8") as fh:
        cfg: dict[str, Any] = json.load(fh)

    job_name = str(cfg.get("job_name", "grpo-run"))
    base_model_id = str(cfg.get("base_model", "")).strip()
    dataset_path = Path(str(cfg.get("dataset_path", "")).strip())
    if not base_model_id:
        raise ValueError("base_model is required for GRPO training.")
    if not dataset_path.is_file():
        raise FileNotFoundError(f"Training dataset not found: {dataset_path}")

    output_dir = Path(str(cfg.get("output_dir", "")) or f"./grpo-{job_name}").expanduser()
    output_dir.mkdir(parents=True, exist_ok=True)

    total_steps = max(10, int(cfg.get("steps", 200)))
    batch_size = max(1, int(cfg.get("batch_size", 2)))
    learning_rate = float(cfg.get("learning_rate", 1e-5) or 1e-5)
    num_generations = max(2, int(cfg.get("num_generations", 4)))

    emit_status("loading_model", f"Loading {base_model_id} for GRPO training...")

    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.bfloat16 if device == "cuda" and torch.cuda.is_bf16_supported() else torch.float32
    model = AutoModelForCausalLM.from_pretrained(
        base_model_id, torch_dtype=dtype, device_map=device if device == "cuda" else None
    )
    tokenizer = AutoTokenizer.from_pretrained(base_model_id, use_fast=True)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token

    emit_status("loading_dataset", f"Loading prompts + expected answers from {dataset_path.name}...")
    ds = load_dataset("json", data_files=str(dataset_path), split="train")

    def to_prompt_row(row: dict[str, Any]) -> dict[str, str]:
        instruction = str(row.get("instruction", "")).strip()
        expected = str(row.get("output", row.get("answer", ""))).strip()
        prompt = instruction if instruction else str(row.get("text", "")).strip()
        return {"prompt": f"Question: {prompt}\nAnswer:", "answer": expected}

    ds = ds.map(to_prompt_row, remove_columns=ds.column_names)

    grpo_config = GRPOConfig(
        output_dir=str(output_dir),
        learning_rate=learning_rate,
        per_device_train_batch_size=batch_size,
        gradient_accumulation_steps=4,
        max_steps=total_steps,
        num_generations=num_generations,
        max_completion_length=48,
        temperature=1.0,
        logging_steps=1,
        save_strategy="no",
        report_to="none",
        bf16=(device == "cuda" and torch.cuda.is_bf16_supported()),
        use_vllm=False,
    )

    emit_status(
        "training",
        f"GRPO training: {total_steps} steps, reward = correct math answer match...",
    )
    trainer = GRPOTrainer(
        model=model,
        reward_funcs=build_reward(),
        args=grpo_config,
        train_dataset=ds,
    )
    trainer.add_callback(MetricsEmitter(total_steps, time.time()))
    trainer.train()

    emit_status("saving", f"Saving GRPO-trained model to {output_dir}...")
    trainer.model.save_pretrained(str(output_dir), safe_serialization=True)
    tokenizer.save_pretrained(str(output_dir))

    # Declare the tokenizer as Llama BPE so llama.cpp's converter writes the
    # model's padded vocab size (matches the embedding tensor) instead of the
    # tokenizer count - otherwise the GGUF fails to load with a vocab mismatch.
    tc_path = output_dir / "tokenizer_config.json"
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
            "adapter_dir": None,
            "gguf_path": None,
        }
    )


def main() -> int:
    def _handle_signal(signum, _frame):
        emit_status("stopped", f"Received signal {signum}; stopping GRPO worker...")
        sys.exit(130)

    signal.signal(signal.SIGTERM, _handle_signal)
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", required=True, type=Path)
    args = parser.parse_args()
    try:
        run_grpo(args.config)
        return 0
    except Exception as exc:  # noqa: BLE001
        emit_json({"event": "error", "error": f"{type(exc).__name__}: {exc}"})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
