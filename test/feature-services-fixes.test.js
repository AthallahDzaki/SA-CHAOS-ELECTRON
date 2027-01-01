import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractYoutubeStartFromUrl } from "../main/server/features/donation-overlay-service.js";
import { SoundboardService } from "../main/server/features/soundboard-service.js";

test("YouTube start time supports seconds and h/m/s formats", () => {
  const cases = {
    "https://youtu.be/abc?t=15": 15,
    "https://youtu.be/abc?t=65s": 65,
    "https://youtu.be/abc?t=1m5s": 65,
    "https://youtu.be/abc?t=2m": 120,
    "https://www.youtube.com/watch?v=abc&t=1h2m3s": 3723,
    "https://www.youtube.com/watch?v=abc&start=42": 42,
    "https://www.youtube.com/watch?v=abc#t=1m5s": 65,
    "cek https://youtu.be/abc?t=1m5s mantap": 65,
    "https://youtu.be/abc?t=mmm": 0,
    "https://youtu.be/abc": 0,
  };
  for (const [url, expected] of Object.entries(cases)) {
    assert.equal(extractYoutubeStartFromUrl(url), expected, url);
  }
  assert.equal(extractYoutubeStartFromUrl(null), 0);
});

test("updateClip keeps the remote audio URL for MyInstants clips", () => {
  const rootPath = mkdtempSync(path.join(os.tmpdir(), "sa-soundboard-"));
  try {
    const service = new SoundboardService({
      localConfig: { rootPath, readJSON: (_p, fallback) => fallback, writeJSON() {} },
      sseHub: { broadcast() {}, registerSnapshotProvider() {} },
    });
    const remoteUrl = "https://www.myinstants.com/media/sounds/vine-boom.mp3";
    service.config.clips = [
      { id: "web", name: "Web", volume: 80, remoteUrl },
      { id: "local", name: "Local", volume: 80, filename: "a.mp3" },
    ];
    assert.equal(service.updateClip("web", { volume: 50 }).audioUrl, remoteUrl);
    assert.equal(service.updateClip("local", { volume: 50 }).audioUrl, "/config/soundboard/audio/local");
  } finally {
    rmSync(rootPath, { recursive: true, force: true });
  }
});
