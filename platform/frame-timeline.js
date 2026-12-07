/** 仅合并相邻且字节完全相同的采样帧；重复返回的画面仍是新的时序位置。 */
export function mergeAdjacentFrames(parts) {
  const frames = []
  let previous = null
  for (const part of Array.isArray(parts) ? parts : []) {
    if (!part || typeof part.data !== 'string') continue
    const bytes = Buffer.from(part.data, 'base64')
    if (!bytes.length) continue
    const times = Array.isArray(part.sampleSecs) && part.sampleSecs.length ? part.sampleSecs : [part.sec]
    const sampleSecs = times.map((sec) => Number.isFinite(Number(sec)) && Number(sec) >= 0 ? Number(sec) : 0)
    if (previous && bytes.equals(previous)) frames.at(-1).sampleSecs.push(...sampleSecs)
    else frames.push({ ...part, sec: sampleSecs[0], sampleSecs: [...sampleSecs] })
    previous = bytes
  }
  return frames
}

/** 每张提交图片对应的原始采样时点；不把多个采样点伪装成连续时长。 */
export function frameTimeLabel(frame) {
  const times = Array.isArray(frame.sampleSecs) && frame.sampleSecs.length ? frame.sampleSecs : [frame.sec]
  return times.map((sec) => sec + 's').join(',')
}

export function frameTimelineText(frames) {
  return frames.map((frame) => frameTimeLabel(frame) + (frame.sampleSecs?.length > 1 ? '（相邻相同画面合并）' : '')).join(' → ')
}
