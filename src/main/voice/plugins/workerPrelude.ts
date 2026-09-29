/**
 * Python snippet injected into every voice worker (TTS + STT).
 *
 * A daemon thread watches the parent (Electron main); the instant it dies —
 * clean quit, crash, SIGKILL, or a dev restart — the worker hard-exits. This
 * guarantees a model worker can NEVER outlive the app as an orphan holding
 * CPU/RAM, regardless of how the parent went away or whether graceful
 * `dispose()` had a chance to run. It touches only the parent handle/pid (never
 * stdin), so it never conflicts with a worker that reads requests on stdin in
 * its main loop.
 *
 * PLATFORM: on posix the parent-death signal is reparenting — the orphan's ppid
 * changes to init (1), which the poll detects. Windows has no reparenting, so
 * `getppid()` keeps returning the stale (dead) pid forever; there the worker
 * instead opens a SYNCHRONIZE handle to the parent and waits on it (the kernel
 * signals the handle the moment the parent exits). The Python decides at runtime
 * via `os.name`, and the Win32 path falls back to the posix poll if ctypes/the
 * Win32 wait is somehow unavailable.
 */
export const PARENT_WATCHDOG = `
import os as _os, threading as _th, time as _tm
def _codexa_watch_parent_posix(_ppid):
    while True:
        try:
            if _os.getppid() != _ppid:
                _os._exit(0)
        except Exception:
            _os._exit(0)
        _tm.sleep(1.0)
def _codexa_watch_parent_win(_ppid):
    try:
        import ctypes as _ct
        _k = _ct.windll.kernel32
        _SYNCHRONIZE = 0x00100000
        _h = _k.OpenProcess(_SYNCHRONIZE, False, _ppid)
        if not _h:
            _os._exit(0)
        while True:
            # 0 == WAIT_OBJECT_0 (parent exited); 0x102 == WAIT_TIMEOUT (alive).
            if _k.WaitForSingleObject(_h, 1000) == 0:
                _os._exit(0)
    except Exception:
        _codexa_watch_parent_posix(_ppid)
_ppid0 = _os.getppid()
_target = _codexa_watch_parent_win if _os.name == 'nt' else _codexa_watch_parent_posix
_th.Thread(target=_target, args=(_ppid0,), daemon=True).start()
`
