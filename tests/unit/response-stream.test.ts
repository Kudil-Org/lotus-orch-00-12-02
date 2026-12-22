// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { describe, expect, it } from 'vitest';
import { responseFrames, waitForStream } from '../../packages/ui/src/lib/response-stream';

describe('chat presentation stream', () => {
  it('reveals cumulative chunks and always ends with the complete response', () => {
    const text = 'A short question and its answer. '.repeat(100);
    const frames = responseFrames(text);
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.length).toBeLessThanOrEqual(46);
    expect(frames.at(-1)).toBe(text);
    for (let i = 1; i < frames.length; i++) expect(frames[i]!.startsWith(frames[i-1]!)).toBe(true);
  });
  it('keeps emoji code points complete and handles empty and short messages', () => {
    const text = 'Hi \u{1f331}!'.repeat(20);
    for (const frame of responseFrames(text)) expect(frame).not.toMatch(/[\ud800-\udbff]$/);
    expect(responseFrames('')).toEqual(['']);
    expect(responseFrames('OK')).toEqual(['OK']);
  });
  it('cancels animation waits when a run is aborted', async () => {
    const controller = new AbortController();
    const wait = waitForStream(5000, controller.signal);
    controller.abort();
    expect(await wait).toBe(false);
    expect(await waitForStream(5000,controller.signal)).toBe(false);
    expect(await waitForStream(0,new AbortController().signal)).toBe(true);
  });
});
