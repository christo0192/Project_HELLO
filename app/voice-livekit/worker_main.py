"""Start command of the worker image: ``python worker_main.py start``.

Python never reads a compiled copy of the file it is told to run, only of files
that are imported. So this file stays tiny and ``agent.py`` is imported, which
lets the main process and every job process load it from the compiled copy the
image ships (see the Dockerfile).

The guard is not optional. multiprocessing runs this file again, under the name
``__mp_main__``, in every job process; without the guard each job process would
try to start a worker of its own. Keep everything else out of this file.
"""

if __name__ == "__main__":
    from agent import run_worker_app

    run_worker_app()
