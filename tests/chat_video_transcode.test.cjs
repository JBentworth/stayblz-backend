const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, readFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const {
  chatVideoTranscodeOn,
  hasFaststart,
  iphoneSafe,
  mp4FileName,
  probeVideoFile,
  transcodeToIphone,
} = require("../dist/lib/chatVideoTranscode");
const { resolveFfmpeg } = require("../dist/lib/workoutTranscode");

function ffmpeg(args) {
  const result = spawnSync(resolveFfmpeg().path, ["-hide_banner", "-y", ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.error);
}

async function sample(dir, name, extra) {
  const file = path.join(dir, name);
  ffmpeg([
    "-f", "lavfi", "-i", "testsrc=size=160x120:rate=30:duration=0.4",
    "-f", "lavfi", "-i", "sine=frequency=880:duration=0.4",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-ar", "44100",
    "-shortest",
    ...extra,
    file,
  ]);
  return file;
}

test("the transcode flag stays off unless it is exactly on", () => {
  assert.equal(chatVideoTranscodeOn({}), false);
  assert.equal(chatVideoTranscodeOn({ CHAT_VIDEO_TRANSCODE: "off" }), false);
  assert.equal(chatVideoTranscodeOn({ CHAT_VIDEO_TRANSCODE: "on" }), true);
  assert.equal(mp4FileName("Clip.MOV"), "Clip.mp4");
});

test("a level 6.2 video is transcoded and an already safe video passes through", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "stayblz-chat-video-test-"));
  try {
    const unsafePath = await sample(dir, "high.mp4", ["-profile:v", "high", "-level", "6.2", "-movflags", "+faststart"]);
    const safePath = await sample(dir, "safe.mp4", ["-profile:v", "main", "-level", "4.0", "-tag:v", "avc1", "-movflags", "+faststart"]);
    const unsafe = await probeVideoFile(unsafePath);
    const safe = await probeVideoFile(safePath);
    assert.equal(unsafe.codec, "h264");
    assert.equal(iphoneSafe(unsafe), false);
    assert.ok(unsafe.level == null || unsafe.level > 42, `expected level above 4.2, got ${unsafe.level}`);
    assert.equal(safe.codec, "h264");
    assert.ok(safe.level <= 42, `expected level 4.2 or lower, got ${safe.level}`);
    assert.equal(safe.pixFmt, "yuv420p");
    assert.equal(safe.audioCodec, "aac");
    assert.equal(hasFaststart(await readFile(safePath)), true);
    assert.equal(iphoneSafe(safe), true);

    const converted = await transcodeToIphone(await readFile(unsafePath));
    assert.equal(converted.changed, true);
    assert.equal(converted.after.codec, "h264");
    assert.ok(converted.after.level <= 41, `expected level 4.1 or lower, got ${converted.after.level}`);
    assert.equal(converted.after.pixFmt, "yuv420p");
    assert.equal(converted.after.audioCodec, "aac");
    assert.equal(converted.after.faststart, true);
    assert.equal(iphoneSafe(converted.after), true);

    const passed = await transcodeToIphone(await readFile(safePath));
    assert.equal(passed.changed, false);
    assert.equal(passed.body.equals(await readFile(safePath)), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
