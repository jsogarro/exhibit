import { expect, it } from "vitest"
import { MAX_AUDIO_SECONDS, packetDuration } from "../../../core/domain/speech/limits"

it("accepts exactly 60 seconds of Opus packets at the container timestamp precision", () => {
  const packets = Array.from({ length: 3000 }, (_, index) => ({
    pts_time: (index / 50).toFixed(6),
    duration_time: "0.020000",
  }))
  expect(packetDuration(packets)).toBe(60)
  expect(packetDuration([...packets, { pts_time: "60", duration_time: "0.000001" }])).toBe(60.000001)
  expect(packetDuration([{ pts_time: "unknown", duration_time: "1" }])).toBeNaN()
})

it("infers a missing packet duration_time strictly from the next packet pts_time while rejecting malformed or overlong inputs", () => {
  // Matches ffprobe 6.1.1 output on tones.mp4 where packet 0 omits duration_time.
  const mp4Packets = [
    { pts_time: "0.000000" },
    { pts_time: "0.021333", duration_time: "0.021333" },
    { pts_time: "0.042667", duration_time: "0.021333" },
    { pts_time: "0.064000", duration_time: "0.021333" },
    { pts_time: "0.085333", duration_time: "0.021333" },
    { pts_time: "0.106667", duration_time: "0.021333" },
    { pts_time: "0.128000", duration_time: "0.021333" },
  ]
  expect(packetDuration(mp4Packets)).toBeCloseTo(0.149333, 6)

  // Overlong gap when packet 0 omits duration_time still exceeds MAX_AUDIO_SECONDS.
  expect(
    packetDuration([
      { pts_time: "0.000000" },
      { pts_time: "61.000000", duration_time: "0.020000" },
    ]),
  ).toBeGreaterThan(MAX_AUDIO_SECONDS)

  // Malformed cases must still return NaN (HTTP 400).
  expect(packetDuration([{ pts_time: "0.000000" }])).toBeNaN()
  expect(
    packetDuration([
      { pts_time: "0.000000", duration_time: "0.020000" },
      { pts_time: "0.020000" },
    ]),
  ).toBeNaN()
  expect(
    packetDuration([
      { pts_time: "0.020000" },
      { pts_time: "0.020000", duration_time: "0.020000" },
    ]),
  ).toBeNaN()
  expect(
    packetDuration([
      { pts_time: "0.040000" },
      { pts_time: "0.020000", duration_time: "0.020000" },
    ]),
  ).toBeNaN()
  expect(
    packetDuration([
      { pts_time: "0.000000" },
      { pts_time: "unknown", duration_time: "0.020000" },
    ]),
  ).toBeNaN()
  expect(packetDuration([{ pts_time: "0.000000", duration_time: "" }])).toBeNaN()
  expect(packetDuration([{ pts_time: "0.000000", duration_time: "0" }])).toBeNaN()
  expect(packetDuration([{ pts_time: "0.000000", duration_time: "-0.02" }])).toBeNaN()
  expect(packetDuration([{ pts_time: "0.000000", duration_time: "N/A" }])).toBeNaN()
  expect(packetDuration([{ duration_time: "0.020000" }])).toBeNaN()
})
