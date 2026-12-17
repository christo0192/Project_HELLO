"""Lexy lab: local camera tests for the R1 watcher, run on the owner's laptop.

The lab measures the REAL watcher code (the ``pb_face`` MediaPipe analyser and ``FaceAbsentRule``)
on a laptop webcam, and compares vision models on labelled frames, so the face-missing check and
the scene note can be calibrated without booking a Google Meet interview. Nothing here runs in
production. See ``README.md`` ("Lexy lab: local camera tests") and ``python -m lexy_lab --help``.

Native packages (``cv2``, ``av``, ``mediapipe``, ``sounddevice``, ``winsound``) are imported only
inside the camera and audio functions, so every pure part is tested without them.
"""
