#!/usr/bin/env python3
"""
OmniRun Independent Fine-Tuning Worker (Zero Unsloth Dependency).
Powered by Liger Kernel + TRL + PEFT + bitsandbytes + PyTorch.
"""

from __future__ import annotations

import argparse
import inspect
import json
import os
import re
import shutil
import signal
import subprocess
import sys
from pathlib import Path
from typing import Any

import torch
from datasets import load_dataset
from peft import LoraConfig, PeftModel, prepare_model_for_kbit_training
from transformers import (
    AutoConfig,
    AutoModelForCausalLM,
    AutoTokenizer,
    BitsAndBytesConfig,
    TrainerCallback,
)
from trl import SFTConfig, SFTTrainer

try:
    from liger_kernel.transformers import AutoLigerKernelForCausalLM

    LIGER_AVAILABLE = True
except ImportError:
    AutoLigerKernelForCausalLM = None
    LIGER_AVAILABLE = False


def emit_json(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def emit_status(stage: str, message: str) -> None:
    emit_json({"event": "status", "stage": stage, "message": message})


def get_peak_vram_gb() -> float:
    if not torch.cuda.is_available():
        return 0.0
    try:
        allocated = max(
            torch.cuda.max_memory_allocated(),
            torch.cuda.memory_allocated(),
        )
        return round(allocated / (1024 ** 3), 2)
    except Exception:
        return 0.0


class JsonProgressCallback(TrainerCallback):
    """Emits structured single-line JSON metrics to stdout on every logging step."""

    def on_log(self, args, state, control, logs=None, **kwargs):
        if not logs:
            return
        loss_val = logs.get("loss")
        if loss_val is None:
            loss_val = logs.get("train_loss")
        if loss_val is None:
            return

        lr_val = logs.get("learning_rate", args.learning_rate)
        emit_json(
            {
                "step": int(state.global_step),
                "total_steps": int(max(state.max_steps or 1, 1)),
                "loss": round(float(loss_val), 4),
                "lr": float(lr_val),
                "vram_gb": get_peak_vram_gb(),
            }
        )


class OmniRunSFTTrainer(SFTTrainer):
    """
    SFTTrainer subclass supporting optional CPU activation offloading via
    PyTorch's torch.autograd.graph.save_on_cpu(pin_memory=True).
    """

    def __init__(self, *args, cpu_offload: bool = False, **kwargs):
        super().__init__(*args, **kwargs)
        self.cpu_offload = cpu_offload

    def training_step(self, model, inputs, *args, **kwargs):
        if self.cpu_offload:
            use_pin_memory = bool(torch.cuda.is_available())
            with torch.autograd.graph.save_on_cpu(pin_memory=use_pin_memory):
                return super().training_step(model, inputs, *args, **kwargs)
        return super().training_step(model, inputs, *args, **kwargs)


def sanitize_job_name(raw_name: str) -> str:
    clean = re.sub(r"[^a-zA-Z0-9._-]+", "-", raw_name.strip()).strip(".-")
    return clean[:64] if clean else "omnirun-finetuned"


def resolve_output_dir(job_name: str, explicit_dir: str | None) -> Path:
    trained_root = (Path.home() / ".omnirun" / "trained").resolve()
    trained_root.mkdir(parents=True, exist_ok=True)
    if explicit_dir:
        candidate = Path(explicit_dir).expanduser().resolve()
    else:
        candidate = (trained_root / sanitize_job_name(job_name)).resolve()
    return candidate


def find_convert_hf_to_gguf_script(explicit_path: str | None) -> Path | None:
    candidates: list[Path] = []
    if explicit_path:
        candidates.append(Path(explicit_path).expanduser())
    env_convert = os.environ.get("LLAMA_CONVERT_SCRIPT", "").strip()
    if env_convert:
        candidates.append(Path(env_convert).expanduser())
    llama_bin = os.environ.get("LLAMA_SERVER_BIN", "").strip()
    if llama_bin:
        bin_dir = Path(llama_bin).expanduser().resolve().parent
        candidates.extend(
            [
                bin_dir / "convert_hf_to_gguf.py",
                bin_dir.parent / "convert_hf_to_gguf.py",
                bin_dir.parent.parent / "convert_hf_to_gguf.py",
            ]
        )
    which_convert = shutil.which("convert_hf_to_gguf.py")
    if which_convert:
        candidates.append(Path(which_convert))

    for candidate in candidates:
        try:
            if candidate.is_file():
                return candidate.resolve()
        except Exception:
            continue
    return None


def format_chat_examples(examples: dict[str, Any], tokenizer: Any) -> list[str]:
    texts: list[str] = []
    messages_col = examples.get("messages", [])
    for messages in messages_col:
        if hasattr(tokenizer, "apply_chat_template") and getattr(
            tokenizer, "chat_template", None
        ):
            texts.append(
                tokenizer.apply_chat_template(
                    messages,
                    tokenize=False,
                    add_generation_prompt=False,
                )
            )
        else:
            joined = "\n".join(
                f"<|{m.get('role', 'user')}|>\n{m.get('content', '')}"
                for m in messages
                if isinstance(m, dict)
            )
            texts.append(joined)
    return texts


def merge_and_save_model(
    base_model_id: str,
    adapter_dir: Path,
    merged_dir: Path,
    tokenizer: Any,
    trainer_model: Any,
) -> None:
    emit_status("merging", "Merging LoRA weights into base model...")
    merged_dir.mkdir(parents=True, exist_ok=True)

    try:
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

        base_fp16 = AutoModelForCausalLM.from_pretrained(
            base_model_id,
            torch_dtype=torch.bfloat16,
            device_map="cpu",
            low_cpu_mem_usage=True,
        )
        peft_loaded = PeftModel.from_pretrained(base_fp16, str(adapter_dir))
        merged_model = peft_loaded.merge_and_unload()
        merged_model.save_pretrained(str(merged_dir), safe_serialization=True)
        tokenizer.save_pretrained(str(merged_dir))
        return
    except Exception as cpu_merge_err:
        emit_status(
            "merging",
            f"CPU BF16 merge fallback triggered ({cpu_merge_err}); merging active PEFT model directly...",
        )

    merged_direct = trainer_model.merge_and_unload()
    merged_direct.save_pretrained(str(merged_dir), safe_serialization=True)
    tokenizer.save_pretrained(str(merged_dir))


def run_training(config_path: Path) -> None:
    with config_path.open("r", encoding="utf-8") as fh:
        cfg: dict[str, Any] = json.load(fh)

    job_name = sanitize_job_name(str(cfg.get("job_name", "omnirun-finetuned")))
    base_model_id = str(cfg.get("base_model", "")).strip()
    dataset_path = str(cfg.get("dataset_path", "")).strip()
    if not base_model_id:
        raise ValueError("job.json is missing required 'base_model'.")
    if not dataset_path or not Path(dataset_path).is_file():
        raise FileNotFoundError(f"Training dataset not found: {dataset_path}")

    use_liger = bool(cfg.get("use_liger", True))
    cpu_offload = bool(cfg.get("cpu_offload", False))
    allow_full_merge = bool(cfg.get("allow_full_merge", True))
    lora_r = max(1, int(cfg.get("lora_r", 16)))
    lora_alpha = max(1, int(cfg.get("lora_alpha", lora_r * 2)))
    learning_rate = float(cfg.get("learning_rate", 2e-4))
    epochs = max(0.1, float(cfg.get("epochs", 1)))
    batch_size = max(1, int(cfg.get("batch_size", 2)))
    max_seq_length = max(128, int(cfg.get("max_seq_length", 2048)))
    convert_to_gguf = bool(cfg.get("convert_to_gguf", True))
    gguf_quant = str(cfg.get("gguf_quant", "q8_0")).strip() or "q8_0"

    output_dir = resolve_output_dir(job_name, cfg.get("output_dir"))
    adapter_dir = output_dir / "lora_adapter"
    work_dir = output_dir / "_checkpoints"
    output_dir.mkdir(parents=True, exist_ok=True)
    adapter_dir.mkdir(parents=True, exist_ok=True)

    emit_status(
        "initializing",
        f"Job '{job_name}' · Base: {base_model_id} · Liger: {use_liger} · CPU Offload: {cpu_offload}",
    )

    tokenizer = AutoTokenizer.from_pretrained(base_model_id, use_fast=True)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token
    tokenizer.padding_side = "right"

    # Tiny models (e.g. scratch-built 15M models) must not be 4-bit
    # quantized - bitsandbytes fails or corrupts them. Skip NF4 below ~100M.
    try:
        _model_cfg = AutoConfig.from_pretrained(base_model_id)
        _approx_params = (
            getattr(_model_cfg, "vocab_size", 0) * getattr(_model_cfg, "hidden_size", 0)
            + getattr(_model_cfg, "num_hidden_layers", 0)
            * getattr(_model_cfg, "hidden_size", 0)
            * 13
        )
    except Exception:
        _approx_params = 1_000_000_000
    use_bnb = torch.cuda.is_available() and _approx_params >= 100_000_000

    bnb_config = BitsAndBytesConfig(
        load_in_4bit=True,
        bnb_4bit_quant_type="nf4",
        bnb_4bit_compute_dtype=torch.bfloat16,
        bnb_4bit_use_double_quant=True,
    )

    use_cuda = torch.cuda.is_available()
    compute_dtype = (
        torch.bfloat16
        if (use_cuda and torch.cuda.is_bf16_supported())
        else (torch.float16 if use_cuda else torch.float32)
    )

    if use_liger and LIGER_AVAILABLE and AutoLigerKernelForCausalLM is not None:
        emit_status(
            "loading_model",
            "Loading 4-bit NF4 model with AutoLigerKernelForCausalLM (fused Triton kernels)...",
        )
        model = AutoLigerKernelForCausalLM.from_pretrained(
            base_model_id,
            quantization_config=bnb_config if use_bnb else None,
            torch_dtype=compute_dtype,
            device_map="auto" if use_cuda else None,
        )
    else:
        if use_liger and not LIGER_AVAILABLE:
            emit_status(
                "loading_model",
                "liger-kernel not detected; falling back to AutoModelForCausalLM...",
            )
        else:
            emit_status("loading_model", "Loading 4-bit NF4 model with AutoModelForCausalLM...")
        model = AutoModelForCausalLM.from_pretrained(
            base_model_id,
            quantization_config=bnb_config if use_bnb else None,
            torch_dtype=compute_dtype,
            device_map="auto" if use_cuda else None,
        )

    if use_bnb:
        model = prepare_model_for_kbit_training(model, use_gradient_checkpointing=True)
    model.config.use_cache = False

    lora_config = LoraConfig(
        r=lora_r,
        lora_alpha=lora_alpha,
        lora_dropout=0.05,
        bias="none",
        task_type="CAUSAL_LM",
        target_modules=[
            "q_proj",
            "k_proj",
            "v_proj",
            "o_proj",
            "gate_proj",
            "up_proj",
            "down_proj",
        ],
    )

    emit_status("loading_dataset", f"Loading JSONL dataset from {dataset_path}...")
    dataset = load_dataset("json", data_files=dataset_path, split="train")

    def prepare_row(row: dict[str, Any]) -> dict[str, str]:
        if "messages" in row and isinstance(row["messages"], list):
            formatted = format_chat_examples({"messages": [row["messages"]]}, tokenizer)[0]
            return {"text": formatted}
        if "text" in row and isinstance(row["text"], str):
            return {"text": row["text"]}
        return {"text": json.dumps(row, ensure_ascii=False)}

    dataset = dataset.map(prepare_row)

    sft_config_sig = inspect.signature(SFTConfig.__init__).parameters
    sft_kwargs: dict[str, Any] = {
        "output_dir": str(work_dir),
        "per_device_train_batch_size": batch_size,
        "gradient_accumulation_steps": 4,
        "learning_rate": learning_rate,
        "num_train_epochs": epochs,
        "logging_steps": 1,
        "save_strategy": "no",
        "optim": "paged_adamw_8bit" if use_cuda else "adamw_torch",
        "gradient_checkpointing": True,
        "bf16": bool(use_cuda and torch.cuda.is_bf16_supported()),
        "fp16": bool(use_cuda and not torch.cuda.is_bf16_supported()),
        "lr_scheduler_type": "cosine",
        "warmup_ratio": 0.05,
        "report_to": "none",
    }
    if "packing" in sft_config_sig:
        sft_kwargs["packing"] = True
    if "max_seq_length" in sft_config_sig:
        sft_kwargs["max_seq_length"] = max_seq_length
    elif "max_length" in sft_config_sig:
        sft_kwargs["max_length"] = max_seq_length
    if "dataset_text_field" in sft_config_sig:
        sft_kwargs["dataset_text_field"] = "text"

    training_args = SFTConfig(**sft_kwargs)

    trainer_sig = inspect.signature(SFTTrainer.__init__).parameters
    trainer_kwargs: dict[str, Any] = {
        "model": model,
        "args": training_args,
        "train_dataset": dataset,
        "peft_config": lora_config,
        "callbacks": [JsonProgressCallback()],
        "cpu_offload": cpu_offload,
    }
    if "processing_class" in trainer_sig:
        trainer_kwargs["processing_class"] = tokenizer
    elif "tokenizer" in trainer_sig:
        trainer_kwargs["tokenizer"] = tokenizer
    if "dataset_text_field" in trainer_sig and "dataset_text_field" not in sft_kwargs:
        trainer_kwargs["dataset_text_field"] = "text"
    if "packing" in trainer_sig and "packing" not in sft_kwargs:
        trainer_kwargs["packing"] = True
    if "max_seq_length" in trainer_sig and "max_seq_length" not in sft_kwargs:
        trainer_kwargs["max_seq_length"] = max_seq_length

    trainer = OmniRunSFTTrainer(**trainer_kwargs)

    emit_status(
        "training",
        f"Training started (cpu_offload={cpu_offload}, packing=True, optim={sft_kwargs['optim']})",
    )
    trainer.train()

    emit_status("saving_adapter", f"Saving LoRA adapter to {adapter_dir}...")
    trainer.save_model(str(adapter_dir))
    tokenizer.save_pretrained(str(adapter_dir))

    gguf_path: str | None = None
    if allow_full_merge:
        merge_and_save_model(
            base_model_id=base_model_id,
            adapter_dir=adapter_dir,
            merged_dir=output_dir,
            tokenizer=tokenizer,
            trainer_model=trainer.model,
        )

        if convert_to_gguf:
            convert_script = find_convert_hf_to_gguf_script(cfg.get("convert_script_path"))
            if convert_script is not None:
                candidate_gguf = output_dir / f"{job_name}.{gguf_quant}.gguf"
                emit_status(
                    "converting_gguf",
                    f"Converting merged weights to GGUF via {convert_script.name}...",
                )
                # OmniRun's wrapper: falls back to the standard ByteLevel
                # pre-tokenizer for custom-trained BPE vocabs (scratch models).
                wrapper_script = Path(__file__).resolve().parent / "convert_to_gguf.py"
                convert_env = {
                    **os.environ,
                    "OMNIRUN_LLAMA_CPP_DIR": str(convert_script.parent),
                }
                subprocess.run(
                    [
                        sys.executable,
                        str(wrapper_script),
                        str(output_dir),
                        "--outfile",
                        str(candidate_gguf),
                        "--outtype",
                        gguf_quant,
                    ],
                    check=True,
                    env=convert_env,
                )
                gguf_path = str(candidate_gguf)
            else:
                emit_status(
                    "converting_gguf",
                    "convert_hf_to_gguf.py not found; saved merged Hugging Face Safetensors weights.",
                )
    else:
        emit_status(
            "saving_adapter",
            "Skipped full CPU merge (allow_full_merge=False for <32 GB RAM); LoRA adapter saved safely.",
        )

    emit_json(
        {
            "event": "completed",
            "output_dir": str(output_dir),
            "adapter_dir": str(adapter_dir),
            "gguf_path": gguf_path,
        }
    )


def main() -> int:
    def _handle_signal(signum, _frame):
        emit_status("stopped", f"Received signal {signum}; shutting down training worker...")
        sys.exit(130)

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    parser = argparse.ArgumentParser(description="OmniRun Independent Liger/TRL Fine-Tuning Worker")
    parser.add_argument("--config", required=True, help="Path to job.json configuration file")
    args = parser.parse_args()

    try:
        run_training(Path(args.config).expanduser().resolve())
        return 0
    except Exception as exc:
        emit_json({"event": "error", "error": str(exc)})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
