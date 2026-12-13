import numpy as np
import cv2
from scipy.optimize import linear_sum_assignment

class SimpleTracker:
    """
    A simple IoU-based object tracker inspired by SORT/ByteTrack.
    """
    def __init__(self, max_age=30, min_iou=0.3):
        self.max_age = max_age
        self.min_iou = min_iou
        self.tracks = [] # List of dicts: {"track_id": int, "bbox": dict, "age": int, "hits": int, "identity_id": int}
        self.next_track_id = 1

    def reset(self):
        self.tracks = []
        self.next_track_id = 1
        self._previous_gray = None

    def _compute_iou(self, box1, box2):
        """Computes IoU between two bounding boxes {"x1", "y1", "x2", "y2"}."""
        xA = max(box1["x1"], box2["x1"])
        yA = max(box1["y1"], box2["y1"])
        xB = min(box1["x2"], box2["x2"])
        yB = min(box1["y2"], box2["y2"])
        
        interArea = max(0, xB - xA) * max(0, yB - yA)
        
        box1Area = (box1["x2"] - box1["x1"]) * (box1["y2"] - box1["y1"])
        box2Area = (box2["x2"] - box2["x1"]) * (box2["y2"] - box2["y1"])
        
        denom = float(box1Area + box2Area - interArea)
        return interArea / denom if denom > 0 else 0

    def _association_score(self, track_box, detection_box):
        """Combine overlap and normalized center distance for fast motion."""
        iou = self._compute_iou(track_box, detection_box)
        tcx = (track_box["x1"] + track_box["x2"]) / 2.0
        tcy = (track_box["y1"] + track_box["y2"]) / 2.0
        dcx = (detection_box["x1"] + detection_box["x2"]) / 2.0
        dcy = (detection_box["y1"] + detection_box["y2"]) / 2.0
        diagonal = max(1.0, np.hypot(track_box["x2"] - track_box["x1"], track_box["y2"] - track_box["y1"]))
        center_similarity = max(0.0, 1.0 - float(np.hypot(tcx - dcx, tcy - dcy)) / (diagonal * 1.5))
        return 0.70 * iou + 0.30 * center_similarity, iou, center_similarity

    def _match_score(self, track, detection):
        """Use face appearance when available to survive occlusion/re-entry."""
        geometric, iou, center = self._association_score(track["bbox"], detection["bbox"])
        previous = track.get("embedding")
        current = detection.get("embedding")
        if previous is None or current is None:
            return geometric, iou, center
        previous = np.asarray(previous, dtype=np.float32)
        current = np.asarray(current, dtype=np.float32)
        denominator = max(1e-6, float(np.linalg.norm(previous) * np.linalg.norm(current)))
        appearance = float(np.dot(previous, current) / denominator)
        # ArcFace-style embeddings are especially useful when two faces
        # overlap; retain geometry as a gate and let appearance break ties.
        appearance = max(0.0, min(1.0, (appearance + 1.0) * 0.5))
        return 0.55 * geometric + 0.45 * appearance, iou, center

    @staticmethod
    def _embedding_similarity(left, right):
        if left is None or right is None:
            return None
        left = np.asarray(left, dtype=np.float32)
        right = np.asarray(right, dtype=np.float32)
        denominator = max(1e-6, float(np.linalg.norm(left) * np.linalg.norm(right)))
        return float(np.dot(left, right) / denominator)

    def _flow_shift(self, track, previous_gray, current_gray):
        """Estimate a skipped-frame box shift from sparse optical flow."""
        if previous_gray is None or current_gray is None:
            return 0.0, 0.0
        box = track["bbox"]
        x1, y1, x2, y2 = map(int, (box["x1"], box["y1"], box["x2"], box["y2"]))
        height, width = current_gray.shape[:2]
        x1, y1 = max(0, x1), max(0, y1)
        x2, y2 = min(width - 1, x2), min(height - 1, y2)
        if x2 - x1 < 12 or y2 - y1 < 12:
            return 0.0, 0.0

        grid_x = np.linspace(x1 + 2, x2 - 2, 4, dtype=np.float32)
        grid_y = np.linspace(y1 + 2, y2 - 2, 4, dtype=np.float32)
        points = np.array([[x, y] for y in grid_y for x in grid_x], dtype=np.float32).reshape(-1, 1, 2)
        next_points, status, _ = cv2.calcOpticalFlowPyrLK(
            previous_gray, current_gray, points, None,
            winSize=(15, 15), maxLevel=2,
            criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 15, 0.03),
        )
        if next_points is None or status is None:
            return 0.0, 0.0
        valid = status.reshape(-1).astype(bool)
        if valid.sum() < 4:
            return 0.0, 0.0
        shifts = next_points.reshape(-1, 2)[valid] - points.reshape(-1, 2)[valid]
        dx, dy = np.median(shifts, axis=0)
        # Reject a noisy optical-flow jump; the detector will correct it next.
        limit = max(8.0, 0.35 * max(x2 - x1, y2 - y1))
        return float(np.clip(dx, -limit, limit)), float(np.clip(dy, -limit, limit))

    def _advance_track(self, track, previous_gray, current_gray):
        # Optical flow is useful for short detector gaps, but after an
        # occlusion it can lock onto the occluder. Use it only briefly, then
        # continue with the last trusted velocity until re-detection.
        if track.get("age", 0) <= 5:
            dx, dy = self._flow_shift(track, previous_gray, current_gray)
        else:
            dx, dy = 0.0, 0.0
        if dx == 0.0 and dy == 0.0:
            dx, dy = track.get("vx", 0.0), track.get("vy", 0.0)
        track["bbox"] = {
            "x1": track["bbox"]["x1"] + dx,
            "y1": track["bbox"]["y1"] + dy,
            "x2": track["bbox"]["x2"] + dx,
            "y2": track["bbox"]["y2"] + dy,
        }
        track["vx"], track["vy"] = dx, dy

    def update(self, detections: list[dict], frame: np.ndarray | None = None) -> list[dict]:
        """
        Update tracker with new detections.
        detections: list of {"bbox": {"x1", "y1", "x2", "y2"}, "identity_id": int (optional)}
        Returns list of updated tracks: {"track_id", "bbox", "age", "hits", "identity_id"}
        """
        current_gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY) if frame is not None else None
        previous_gray = getattr(self, "_previous_gray", None)
        self._previous_gray = current_gray

        # If no tracks, just add all detections as new tracks
        if not self.tracks:
            for det in detections:
                self.tracks.append({
                    "track_id": self.next_track_id,
                    "bbox": det["bbox"],
                    "vx": 0.0,
                    "vy": 0.0,
                    "age": 0,
                    "hits": 1,
                    "identity_id": det.get("identity_id"),
                    "embedding": det.get("embedding"),
                    "uncertainty": 1.0 - float(np.clip(det.get("confidence", 0.5), 0.0, 1.0)),
                })
                self.next_track_id += 1
            return self.tracks.copy()

        # If no detections, increment age for all tracks and remove old ones
        if not detections:
            active_tracks = []
            for track in self.tracks:
                track["age"] += 1
                # Keep the box moving during detector gaps. Previously the
                # track was kept alive but its coordinates remained frozen,
                # which caused blur drift and frequent identity loss on fast
                # motion or crowded scenes.
                self._advance_track(track, previous_gray, current_gray)
                track["uncertainty"] = min(1.0, 0.25 + track["age"] / max(1, self.max_age))
                if track["age"] <= self.max_age:
                    active_tracks.append(track)
            self.tracks = active_tracks
            return self.tracks.copy()

        # Compute IoU matrix between existing tracks and new detections
        iou_matrix = np.zeros((len(self.tracks), len(detections)), dtype=np.float32)
        association_matrix = np.zeros_like(iou_matrix)
        center_matrix = np.zeros_like(iou_matrix)
        for t, track in enumerate(self.tracks):
            for d, det in enumerate(detections):
                association_matrix[t, d], iou_matrix[t, d], center_matrix[t, d] = self._match_score(track, det)

        # Cost matrix for Hungarian algorithm (we want to maximize IoU, so minimize 1-IoU)
        cost_matrix = 1.0 - association_matrix
        
        # Linear assignment
        row_ind, col_ind = linear_sum_assignment(cost_matrix)
        
        matched_tracks = set()
        matched_detections = set()
        
        # Update matched tracks
        for r, c in zip(row_ind, col_ind):
            if association_matrix[r, c] >= self.min_iou and (iou_matrix[r, c] >= self.min_iou or center_matrix[r, c] >= 0.45):
                # Calculate velocity
                old_cx = (self.tracks[r]["bbox"]["x1"] + self.tracks[r]["bbox"]["x2"]) / 2
                old_cy = (self.tracks[r]["bbox"]["y1"] + self.tracks[r]["bbox"]["y2"]) / 2
                new_cx = (detections[c]["bbox"]["x1"] + detections[c]["bbox"]["x2"]) / 2
                new_cy = (detections[c]["bbox"]["y1"] + detections[c]["bbox"]["y2"]) / 2
                
                # The displacement is measured across all frames since the
                # last successful match. Store per-frame velocity because it
                # is applied once for each skipped frame.
                elapsed_frames = max(1, self.tracks[r]["age"] + 1)
                self.tracks[r]["vx"] = (new_cx - old_cx) / elapsed_frames
                self.tracks[r]["vy"] = (new_cy - old_cy) / elapsed_frames
                self.tracks[r]["bbox"] = detections[c]["bbox"]
                self.tracks[r]["age"] = 0
                self.tracks[r]["hits"] += 1
                confidence = float(np.clip(detections[c].get("confidence", 0.5), 0.0, 1.0))
                quality = float(association_matrix[r, c])
                self.tracks[r]["uncertainty"] = float(np.clip(0.65 * (1.0 - confidence) + 0.35 * (1.0 - quality), 0.0, 1.0))
                
                # Update identity if detection has one
                det_identity = detections[c].get("identity_id")
                if det_identity is not None:
                    existing_embedding = self.tracks[r].get("embedding")
                    detection_embedding = detections[c].get("embedding")
                    similarity = self._embedding_similarity(existing_embedding, detection_embedding)
                    # Do not let a transient recognition mismatch replace a
                    # stable identity while the face appearance agrees.
                    if self.tracks[r].get("identity_id") is None or similarity is None or similarity < 0.45:
                        self.tracks[r]["identity_id"] = det_identity
                if detections[c].get("embedding") is not None:
                    self.tracks[r]["embedding"] = detections[c]["embedding"]
                    
                matched_tracks.add(r)
                matched_detections.add(c)
                
        # Handle unmatched tracks (increment age and apply velocity)
        active_tracks = []
        for t, track in enumerate(self.tracks):
            if t not in matched_tracks:
                track["age"] += 1
                # Apply velocity for smooth interpolation when detection drops
                self._advance_track(track, previous_gray, current_gray)
                track["uncertainty"] = min(1.0, 0.25 + track["age"] / max(1, self.max_age))
                
            if track["age"] <= self.max_age:
                active_tracks.append(track)
                
        # Handle unmatched detections (create new tracks)
        for d, det in enumerate(detections):
            if d not in matched_detections:
                active_tracks.append({
                    "track_id": self.next_track_id,
                    "bbox": det["bbox"],
                    "vx": 0.0,
                    "vy": 0.0,
                    "age": 0,
                    "hits": 1,
                    "identity_id": det.get("identity_id"),
                    "embedding": det.get("embedding"),
                    "uncertainty": 1.0 - float(np.clip(det.get("confidence", 0.5), 0.0, 1.0)),
                })
                self.next_track_id += 1
                
        self.tracks = active_tracks
        return self.tracks.copy()
