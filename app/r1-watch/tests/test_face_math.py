"""Pure geometry of the face engine: pose from the transformation matrix, eye/lip measures, box pairing."""

from __future__ import annotations

import math

import pytest

from r1_watch.engines.face import (
    CHIN,
    FOREHEAD,
    IRIS_CENTRES,
    LEFT_EYE,
    LIP_LEFT,
    LIP_LOWER,
    LIP_RIGHT,
    LIP_UPPER,
    RIGHT_EYE,
    euler_from_matrix,
    landmark_measures,
    merge_faces,
)


def rot(yaw: float, pitch: float, roll: float, scale: float = 1.0) -> list[list[float]]:
    y, p, r = (math.radians(a) for a in (yaw, pitch, roll))
    rz = [[math.cos(r), -math.sin(r), 0], [math.sin(r), math.cos(r), 0], [0, 0, 1]]
    ry = [[math.cos(y), 0, math.sin(y)], [0, 1, 0], [-math.sin(y), 0, math.cos(y)]]
    rx = [[1, 0, 0], [0, math.cos(p), -math.sin(p)], [0, math.sin(p), math.cos(p)]]

    def mul(a, b):  # type: ignore[no-untyped-def]
        return [[sum(a[i][k] * b[k][j] for k in range(3)) for j in range(3)] for i in range(3)]

    m = mul(mul(rz, ry), rx)
    out = [[m[i][j] * scale for j in range(3)] + [0.0] for i in range(3)]
    out.append([0.0, 0.0, 0.0, 1.0])
    return out


@pytest.mark.parametrize("yaw,pitch,roll", [(0, 0, 0), (30, 0, 0), (-45, 10, 5), (10, -25, -8), (60, 20, 0)])
def test_pose_round_trip(yaw: float, pitch: float, roll: float) -> None:
    for scale in (1.0, 3.7):
        y, p, r = euler_from_matrix(rot(yaw, pitch, roll, scale))
        assert abs(y - yaw) < 1e-6 and abs(p - pitch) < 1e-6 and abs(r - roll) < 1e-6


def test_a_flipped_canonical_axis_never_reads_as_180_degrees() -> None:
    m = rot(5, 0, 0)
    flipped = [[m[0][0], -m[0][1], -m[0][2], 0], [m[1][0], -m[1][1], -m[1][2], 0], [m[2][0], -m[2][1], -m[2][2], 0], [0, 0, 0, 1]]
    y, p, r = euler_from_matrix(flipped)
    assert abs(p) <= 90 and abs(r) <= 90 and abs(abs(y) - 5) < 1e-6


def synthetic_points(iris_dx: float = 0.0, iris_dy: float = 0.0, mouth_open: float = 2.0) -> list[tuple[float, float]]:
    pts = [(100.0, 100.0)] * 478
    pts = list(pts)

    def eye(spec: dict, cx: float) -> None:
        pts[spec["outer"]] = (cx - 15 if spec is RIGHT_EYE else cx + 15, 100.0)
        pts[spec["inner"]] = (cx + 15 if spec is RIGHT_EYE else cx - 15, 100.0)
        pts[spec["upper"]] = (cx, 95.0)
        pts[spec["lower"]] = (cx, 105.0)
        p1, p2, p3, p4, p5, p6 = spec["ear"]
        pts[p2] = (cx - 5, 95.0)
        pts[p3] = (cx + 5, 95.0)
        pts[p5] = (cx + 5, 105.0)
        pts[p6] = (cx - 5, 105.0)

    eye(RIGHT_EYE, 80.0)
    eye(LEFT_EYE, 160.0)
    pts[IRIS_CENTRES[0]] = (80.0 + iris_dx, 100.0 + iris_dy)
    pts[IRIS_CENTRES[1]] = (160.0 + iris_dx, 100.0 + iris_dy)
    pts[LIP_LEFT], pts[LIP_RIGHT] = (100.0, 200.0), (140.0, 200.0)
    pts[LIP_UPPER], pts[LIP_LOWER] = (120.0, 200.0 - mouth_open / 2), (120.0, 200.0 + mouth_open / 2)
    pts[FOREHEAD], pts[CHIN] = (120.0, 40.0), (120.0, 260.0)
    return pts


def test_eye_and_lip_measures() -> None:
    m = landmark_measures(synthetic_points(), to_src=2.0)
    assert m["eye_h"] == pytest.approx(0.0) and m["eye_v"] == pytest.approx(0.0)
    assert m["eye_px"] == pytest.approx(60.0) and m["ear"] == pytest.approx(10 / 30)
    assert m["lip_open"] == pytest.approx(2 / 40) and m["height_px"] == pytest.approx(440.0)
    looking = landmark_measures(synthetic_points(iris_dx=6.0, iris_dy=-3.0, mouth_open=8.0), to_src=1.0)
    assert looking["eye_h"] == pytest.approx(0.2) and looking["eye_v"] == pytest.approx(-0.1)
    assert looking["lip_open"] == pytest.approx(0.2)
    assert landmark_measures([(0.0, 0.0)] * 10, 1.0)["eye_h"] is None


def test_detector_and_landmark_faces_are_paired_by_overlap() -> None:
    dets = [((0, 0, 100, 100), 0.9), ((300, 0, 360, 60), 0.4)]
    lms = [((5, 5, 95, 105), {"yaw": 1.0}), ((600, 600, 700, 700), {"yaw": 2.0})]
    merged = merge_faces(dets, lms)
    assert merged[0] == ((0, 0, 100, 100), 0.9, {"yaw": 1.0})
    assert merged[1] == ((300, 0, 360, 60), 0.4, None)
    assert merged[2] == ((600, 600, 700, 700), None, {"yaw": 2.0})
