/**
 * Python snippet injected into every voice worker (TTS + STT).
 *
 * A daemon thread polls the parent pid; the instant the parent (Electron main)
 * dies — clean quit, crash, SIGKILL, or a dev restart — the worker's ppid is
 * reparented to init and it hard-exits. This guarantees a model worker can NEVER
 * outlive the app as an orphan holding CPU/RAM, regardless of how the parent
 * went away or whether graceful `dispose()` had a chance to run. It touches only
 * the pid (never stdin), so it never conflicts with a worker that reads requests
 * on stdin in its main loop.
 */
export const PARENT_WATCHDOG = `
import os as _os, threading as _th, time as _tm
def _codexa_watch_parent(_ppid):
    while True:
        try:
            if _os.getppid() != _ppid:
                _os._exit(0)
        except Exception:
            _os._exit(0)
        _tm.sleep(1.0)
_th.Thread(target=_codexa_watch_parent, args=(_os.getppid(),), daemon=True).start()
`
