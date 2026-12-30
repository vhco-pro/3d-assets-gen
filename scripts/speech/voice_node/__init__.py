"""Asset Studio's ComfyUI queue adapter. The speech runtime runs out of process."""

import os
import re
import subprocess
import time
from pathlib import Path

import comfy.model_management as models
import folder_paths
from aiohttp import web
from server import PromptServer

from .windows_job import WorkerJob

JOB_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
ROOT = Path(os.environ.get("LOCALAPPDATA", "")) / "AssetStudioSpeech"
PYTHON = ROOT / "venv" / "Scripts" / "python.exe"
MODEL = ROOT / "qwen-voice-design"
WORKER = Path(__file__).with_name("worker.py")
TIMEOUT_SECONDS = 270


def runtime_ready():
    return (
        os.name == "nt"
        and PYTHON.is_file()
        and (ROOT / "runtime-ready").is_file()
        and (MODEL / "model.safetensors").is_file()
        and (MODEL / "speech_tokenizer" / "model.safetensors").is_file()
    )


@PromptServer.instance.routes.get("/asset-studio/voice-ready")
async def voice_ready(_request):
    return web.json_response({"ready": runtime_ready()})


def run_worker(request, output):
    models.throw_exception_if_processing_interrupted()
    models.unload_all_models()
    models.soft_empty_cache()
    child = None
    try:
        with WorkerJob() as job:
            child = subprocess.Popen(
                [str(PYTHON), str(WORKER), str(request), str(MODEL), str(output), "--wait-for-owner"],
                stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                close_fds=True, creationflags=subprocess.CREATE_NO_WINDOW,
            )
            job.assign(child)
            child.stdin.write(b"1")
            child.stdin.close()
            deadline = time.monotonic() + TIMEOUT_SECONDS
            while child.poll() is None:
                models.throw_exception_if_processing_interrupted()
                if time.monotonic() >= deadline:
                    raise RuntimeError("The voice take timed out.")
                time.sleep(0.1)
            if child.returncode != 0:
                raise RuntimeError("The speech worker could not finish this take.")
    finally:
        if child is not None:
            # Closing the Job Object terminates the child tree. If assignment failed,
            # closing stdin releases the unstarted worker without loading any model.
            if child.stdin is not None:
                child.stdin.close()
            child.wait()
        output.with_suffix(".pending").unlink(missing_ok=True)


class AssetStudioVoiceDesign:
    RETURN_TYPES = ()
    FUNCTION = "synthesize"
    CATEGORY = "Asset Studio"
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "job_id": ("STRING", {"default": ""}),
            "attempt_id": ("STRING", {"default": ""}),
        }}

    @classmethod
    def IS_CHANGED(cls, **_inputs):
        return float("nan")

    def synthesize(self, job_id, attempt_id):
        if not JOB_ID.fullmatch(job_id) or not JOB_ID.fullmatch(attempt_id):
            raise ValueError("Invalid voice job identifier.")
        if not runtime_ready():
            raise RuntimeError("The Asset Studio speech runtime is unavailable.")
        request = Path(folder_paths.get_input_directory()) / "asset-studio" / f"{job_id}.json"
        subfolder = f"asset-studio/{job_id}"
        output = Path(folder_paths.get_output_directory()) / subfolder / f"{attempt_id}.wav"
        output.parent.mkdir(parents=True, exist_ok=True)
        if not output.is_file():
            run_worker(request, output)
        return {"ui": {"audio": [{"filename": output.name, "subfolder": subfolder, "type": "output"}]}}


NODE_CLASS_MAPPINGS = {"AssetStudioVoiceDesign": AssetStudioVoiceDesign} if runtime_ready() else {}
