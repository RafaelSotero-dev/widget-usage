import subprocess
import threading


MAX_GJS_STDERR_BYTES = 4096
_SAFE_DIAGNOSTIC = "GJS stderr suppressed"


class BoundedStderr:
    """Drain a subprocess pipe while retaining only a capped byte count."""

    def __init__(self, pipe, limit=MAX_GJS_STDERR_BYTES):
        self._pipe = pipe
        self._limit = limit
        self._captured_bytes = 0
        self._lock = threading.Lock()
        self._done = threading.Event()
        self._thread = threading.Thread(target=self._drain, daemon=True)
        self._thread.start()

    def _drain(self):
        try:
            while True:
                chunk = self._pipe.read(4096)
                if not chunk:
                    return
                if isinstance(chunk, str):
                    chunk = chunk.encode("utf-8", errors="replace")
                with self._lock:
                    remaining = self._limit - self._captured_bytes
                    if remaining > 0:
                        self._captured_bytes += min(len(chunk), remaining)
        except (OSError, ValueError):
            # The owner may close the pipe while terminating a stuck process.
            return
        finally:
            self._done.set()

    def snapshot(self):
        with self._lock:
            return self._captured_bytes

    def finish(self, timeout=1):
        self._done.wait(timeout)
        return self.snapshot()

    def close(self):
        try:
            self._pipe.close()
        except (OSError, ValueError):
            pass
        self._thread.join(timeout=1)


def sanitized_stderr(stderr):
    """Return a fixed message; stderr content is never reproduced."""
    return _SAFE_DIAGNOSTIC


def gjs_process_failure(process, stderr_capture, _reason):
    """Build a fixed diagnostic without exposing process or stderr details."""
    if process.poll() is not None:
        stderr_capture.finish()
    else:
        stderr_capture.snapshot()
    return _SAFE_DIAGNOSTIC


def close_process_stderr(process, stderr_capture):
    """Close a bounded capture after the process has been reaped."""
    stderr_capture.finish()
    stderr_capture.close()
    if process.stderr is not None:
        process.stderr.close()


def run_gjs(command, *, cwd=None, env=None, timeout=5):
    """Run GJS with bounded stderr and a fixed diagnostic result."""
    process = subprocess.Popen(
        command,
        cwd=cwd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    stderr_capture = BoundedStderr(process.stderr)
    try:
        try:
            process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
        stdout = process.stdout.read().decode("utf-8", errors="replace")
        return subprocess.CompletedProcess(
            command,
            process.returncode,
            stdout=stdout,
            stderr=_SAFE_DIAGNOSTIC,
        )
    finally:
        close_process_stderr(process, stderr_capture)
        if process.stdout is not None:
            process.stdout.close()
