"""Verify that the Windows Job Object owns the venv launcher and its descendants."""

import ctypes
import os
import subprocess
import sys
import tempfile
import time
from ctypes import wintypes
from pathlib import Path

sys.path.insert(0, str(Path(__file__).with_name("voice_node")))
from windows_job import WorkerJob


def wait_for_marker(marker):
    deadline = time.monotonic() + 15
    while not marker.is_file():
        if time.monotonic() >= deadline:
            raise RuntimeError("The rehearsal child did not start.")
        time.sleep(0.05)


def child(marker):
    grandchild = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
    pending = marker.with_suffix(".tmp")
    pending.write_text(f"{os.getpid()} {grandchild.pid}")
    pending.replace(marker)
    time.sleep(120)


def assert_stopped(marker):
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    for pid in map(int, marker.read_text().split()):
        handle = kernel.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if handle:
            try:
                if kernel.WaitForSingleObject(handle, 5000) != 0:
                    raise RuntimeError("An owned speech descendant survived.")
            finally:
                kernel.CloseHandle(handle)
        elif ctypes.get_last_error() != 87:  # ERROR_INVALID_PARAMETER, no such process
            raise ctypes.WinError(ctypes.get_last_error())


def main():
    if len(sys.argv) > 1:
        mode, path = sys.argv[1:]
        marker = Path(path)
        if mode == "child":
            child(marker)
        else:
            with WorkerJob() as job:
                job.start([sys.executable, __file__, "child", str(marker)])
                wait_for_marker(marker)
                os._exit(47)
        return
    with tempfile.TemporaryDirectory() as root:
        marker = Path(root) / "cancel"
        with WorkerJob() as job:
            job.start([sys.executable, __file__, "child", str(marker)])
            wait_for_marker(marker)
        assert_stopped(marker)
        print("OK Windows Job Object drained both descendants after cancellation.")

        marker = Path(root) / "crash"
        result = subprocess.run([sys.executable, __file__, "parent", str(marker)], timeout=25, check=False)
        if result.returncode != 47:
            raise RuntimeError("The rehearsal parent did not reach the crash point.")
        assert_stopped(marker)
        print("OK Windows Job Object killed both descendants on parent exit.")


if __name__ == "__main__":
    main()
