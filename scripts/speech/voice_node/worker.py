"""Generate one dry WAV from the pinned, offline VoiceDesign checkpoint."""

import argparse
import json
import os
import sys
import time
from pathlib import Path

REVISION = "5ecdb67327fd37bb2e042aab12ff7391903235d3"


def generate(job_path, model_path, output, device):
    job = json.loads(job_path.read_text(encoding="utf-8"))
    text = job["text"]
    direction = job["direction"]
    seed = job["seed"]
    if job["revision"] != REVISION or (model_path / "revision.txt").read_text().strip() != REVISION:
        raise ValueError("the installed checkpoint revision differs from the job")
    if not isinstance(text, str) or not text.strip() or len(text) > 300:
        raise ValueError("invalid spoken text")
    if not isinstance(direction, str) or not direction.strip() or len(direction) > 700:
        raise ValueError("invalid direction")
    if type(seed) is not int or not 0 <= seed < 2**32:
        raise ValueError("invalid seed")

    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    import soundfile
    import torch
    from qwen_tts import Qwen3TTSModel

    if device == "cpu":
        torch.set_num_threads(min(4, torch.get_num_threads()))
    started = time.monotonic()
    model = Qwen3TTSModel.from_pretrained(
        str(model_path.resolve()),
        device_map=device,
        dtype=torch.float32 if device == "cpu" else torch.bfloat16,
        attn_implementation="sdpa",
        local_files_only=True,
    )
    loaded = time.monotonic()
    torch.manual_seed(seed)
    waves, rate = model.generate_voice_design(
        text=text, language="English", instruct=direction, max_new_tokens=384
    )
    wave = waves[0]
    peak = float(abs(wave).max()) if wave.size else 0
    if wave.ndim != 1 or rate != 24000 or not 0 < peak < float("inf"):
        raise ValueError("invalid model output")
    temporary = output.with_suffix(".pending")
    try:
        soundfile.write(temporary, wave, rate, format="WAV", subtype="PCM_24")
        temporary.replace(output)
    finally:
        temporary.unlink(missing_ok=True)
    print(json.dumps({
        "outputSeconds": len(wave) / rate,
        "loadSeconds": loaded - started,
        "generateSeconds": time.monotonic() - loaded,
        "peakGpuBytes": torch.cuda.max_memory_reserved() if device != "cpu" else None,
    }))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("job", type=Path)
    parser.add_argument("model", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--device", choices=("cpu", "cuda:0"), default="cuda:0")
    parser.add_argument("--quiet", action="store_true")
    args = parser.parse_args()
    if args.quiet:
        sys.stdout = open(os.devnull, "w")
        sys.stderr = sys.stdout
    try:
        generate(args.job, args.model, args.output, args.device)
    except Exception as error:
        print(f"Speech generation failed ({type(error).__name__}).", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
