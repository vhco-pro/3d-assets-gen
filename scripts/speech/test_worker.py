"""Check the legacy and structured request envelopes without loading the checkpoint."""

import importlib.util
import unittest
from pathlib import Path

worker_spec = importlib.util.spec_from_file_location(
    "asset_studio_speech_worker", Path(__file__).with_name("voice_node") / "worker.py"
)
worker = importlib.util.module_from_spec(worker_spec)
worker_spec.loader.exec_module(worker)


class VoiceWorkerTests(unittest.TestCase):
    def test_legacy_requests_keep_the_original_defaults(self):
        self.assertEqual(
            worker.voice_options({"direction": "A quiet warning."}),
            ("A quiet warning.", "English", {"max_new_tokens": 384}, 24000),
        )

    def test_structured_request_passes_explicit_settings(self):
        request = {
            "protocol": 2,
            "design": {
                "mode": "design",
                "compiled_instruct": "Speak softly.",
                "language": "French",
                "generation_tuning": {"top_k": 50, "max_new_tokens": 2048},
                "sample_rate": 48000,
            },
        }
        self.assertEqual(
            worker.voice_options(request),
            ("Speak softly.", "French", {"top_k": 50, "max_new_tokens": 2048}, 48000),
        )
        self.assertNotIn("direction", request)

    def test_rejects_an_unknown_protocol_before_loading_the_checkpoint(self):
        with self.assertRaisesRegex(ValueError, "unsupported speech protocol"):
            worker.voice_options({"protocol": 3, "direction": "A quiet warning."})


if __name__ == "__main__":
    unittest.main()
