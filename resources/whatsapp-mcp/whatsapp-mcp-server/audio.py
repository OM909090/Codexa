import atexit
from contextlib import contextmanager
import os
import subprocess
import tempfile
import threading

FFMPEG_TIMEOUT_S = 60

_TEMP_LOCK = threading.Lock()
_TRACKED_TEMP_FILES: set[str] = set()


def _register_temp_file(path: str) -> None:
    with _TEMP_LOCK:
        _TRACKED_TEMP_FILES.add(path)


def cleanup_temp_file(path: str) -> None:
    """Remove a tracked temporary audio file if it still exists."""
    with _TEMP_LOCK:
        _TRACKED_TEMP_FILES.discard(path)
    try:
        if path and os.path.exists(path):
            os.unlink(path)
    except OSError:
        pass


def _cleanup_all_temp_files() -> None:
    with _TEMP_LOCK:
        paths = list(_TRACKED_TEMP_FILES)
        _TRACKED_TEMP_FILES.clear()
    for path in paths:
        try:
            if os.path.exists(path):
                os.unlink(path)
        except OSError:
            pass


atexit.register(_cleanup_all_temp_files)


def convert_to_opus_ogg(
    input_file,
    output_file=None,
    bitrate="32k",
    sample_rate=24000,
    timeout=FFMPEG_TIMEOUT_S,
):
    """
    Convert an audio file to Opus format in an Ogg container.

    Args:
        input_file (str): Path to the input audio file
        output_file (str, optional): Path to save the output file. If None, replaces the
                                    extension of input_file with .ogg
        bitrate (str, optional): Target bitrate for Opus encoding (default: "32k")
        sample_rate (int, optional): Sample rate for output (default: 24000)
        timeout (int, optional): Subprocess timeout in seconds (default: 60)

    Returns:
        str: Path to the converted file

    Raises:
        FileNotFoundError: If the input file doesn't exist
        RuntimeError: If ffmpeg is missing, times out, or fails to convert
    """
    if not os.path.isfile(input_file):
        raise FileNotFoundError(f"Input file not found: {input_file}")

    if output_file is None:
        output_file = os.path.splitext(input_file)[0] + ".ogg"

    output_dir = os.path.dirname(output_file)
    if output_dir and not os.path.exists(output_dir):
        os.makedirs(output_dir)

    cmd = [
        "ffmpeg",
        "-i", input_file,
        "-c:a", "libopus",
        "-b:a", bitrate,
        "-ar", str(sample_rate),
        "-application", "voip",
        "-vbr", "on",
        "-compression_level", "10",
        "-frame_duration", "60",
        "-y",
        output_file,
    ]

    try:
        subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=True,
            timeout=timeout,
        )
        return output_file
    except FileNotFoundError as e:
        raise RuntimeError("ffmpeg executable not found on PATH. Install ffmpeg to convert audio.") from e
    except subprocess.TimeoutExpired as e:
        raise RuntimeError(f"ffmpeg timed out after {timeout}s while converting audio.") from e
    except subprocess.CalledProcessError as e:
        detail = (e.stderr or "").strip()
        raise RuntimeError(f"ffmpeg failed to convert audio (exit {e.returncode}): {detail}") from e


def convert_to_opus_ogg_temp(input_file, bitrate="32k", sample_rate=24000, timeout=FFMPEG_TIMEOUT_S):
    """
    Convert an audio file to Opus format in an Ogg container and store in a temporary file.
    Tracked via an atexit registry so temp files are cleaned up on process exit.
    """
    temp_file = tempfile.NamedTemporaryFile(suffix=".ogg", delete=False)
    temp_path = temp_file.name
    temp_file.close()
    _register_temp_file(temp_path)

    try:
        convert_to_opus_ogg(input_file, temp_path, bitrate, sample_rate, timeout=timeout)
        return temp_path
    except Exception:
        cleanup_temp_file(temp_path)
        raise


@contextmanager
def converted_opus_ogg(input_file, bitrate="32k", sample_rate=24000, timeout=FFMPEG_TIMEOUT_S):
    """Context manager yielding a temporary converted .ogg path and unlinking it on exit."""
    temp_path = convert_to_opus_ogg_temp(input_file, bitrate=bitrate, sample_rate=sample_rate, timeout=timeout)
    try:
        yield temp_path
    finally:
        cleanup_temp_file(temp_path)


if __name__ == "__main__":
    import sys

    if len(sys.argv) < 2:
        print("Usage: python audio.py input_file [output_file]", file=sys.stderr)
        sys.exit(1)

    input_file = sys.argv[1]

    try:
        result = convert_to_opus_ogg_temp(input_file)
        print(f"Successfully converted to: {result}")
    except Exception as e:
        print(f"Error: {e}", file=sys.stderr)
        sys.exit(1)
