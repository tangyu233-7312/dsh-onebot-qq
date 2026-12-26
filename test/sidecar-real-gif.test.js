import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fork, spawnSync } from 'node:child_process'
import { once } from 'node:events'

// 自制 16×16 红/蓝两帧，各一秒；无外部内容与网络依赖。
const GIF = Buffer.from('R0lGODlhEAAQAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAZAAAACwAAAAAEAAQAAAIHQABCBxIsKDBgwgTKlzIsKHDhxAjSpxIsaLFgQEBACH5BAFkAAEALAAAAAAQABAAgQAA/wAAAAAAAAAAAAgdAAEIHEiwoMGDCBMqXMiwocOHECNKnEixosWBAQEAOw==', 'base64')
const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg'
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe'
const available = [ffmpeg, ffprobe].every(bin => spawnSync(bin, ['-version'], { timeout: 10000 }).status === 0)

test('真实 HTTP /read：GIF 保留红蓝顺序且改名不误判，普通和稀疏 MP4 保留画面变化', { skip: available ? false : '需要本机 ffmpeg/ffprobe', timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-real-gif-'))
  let child
  t.after(async () => {
    if (child && child.exitCode === null) {
      const done = once(child, 'exit')
      child.kill()
      await done
    }
    fs.rmSync(dir, { recursive: true, force: true })
  })
  for (const name of ['server.mjs', 'subtitle.mjs', 'download.mjs']) {
    fs.copyFileSync(new URL('../sidecar/' + name, import.meta.url), path.join(dir, name))
  }
  fs.copyFileSync(new URL('../scripts/test-fixtures/sidecar-real-runner.mjs', import.meta.url), path.join(dir, 'runner.mjs'))
  fs.writeFileSync(path.join(dir, 'sidecar.config.json'), JSON.stringify({
    port: 0, host: '127.0.0.1', ffmpegPath: ffmpeg, ffprobePath: ffprobe,
    allowLocalDirs: [dir], subtitle: false, extras: false,
  }))
  const gif = path.join(dir, 'two-colors.gif')
  fs.writeFileSync(gif, GIF)
  const mp4 = path.join(dir, 'two-colors.mp4')
  const encode = spawnSync(ffmpeg, ['-nostdin', '-ignore_loop', '1', '-i', gif, '-vf', 'fps=10', '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', '-y', mp4, '-hide_banner', '-loglevel', 'error'], { timeout: 15000 })
  assert.equal(encode.status, 0, String(encode.stderr))
  // 不经 fps 补帧，保留真实的两帧稀疏时间轴；正常视频对照不能掩盖该已知失败。
  const sparseMp4 = path.join(dir, 'two-colors-sparse.mp4')
  const sparseEncode = spawnSync(ffmpeg, ['-nostdin', '-ignore_loop', '1', '-i', gif, '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', '-y', sparseMp4, '-hide_banner', '-loglevel', 'error'], { timeout: 15000 })
  assert.equal(sparseEncode.status, 0, String(sparseEncode.stderr))
  const sparseProbe = spawnSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=nb_frames', '-of', 'json', sparseMp4], { timeout: 10000 })
  assert.equal(sparseProbe.status, 0, String(sparseProbe.stderr))
  assert.equal(Number(JSON.parse(String(sparseProbe.stdout)).streams?.[0]?.nb_frames), 2, '稀疏 MP4 夹具必须只有两帧')
  child = fork(path.join(dir, 'runner.mjs'), [], { env: { ...process.env, TEMP: dir, TMP: dir }, silent: true })
  let logs = ''
  child.stdout.on('data', data => { logs += data })
  child.stderr.on('data', data => { logs += data })
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('侧车启动超时：' + logs)), 10000)
    child.once('message', message => { clearTimeout(timer); resolve(message.port) })
    child.once('exit', code => { clearTimeout(timer); reject(new Error('侧车退出：' + code + logs)) })
  })
  const renamed = path.join(dir, 'qq-renamed.jpg')
  fs.writeFileSync(renamed, GIF)
  const read = async (file, maxSeconds) => {
    const response = await fetch('http://127.0.0.1:' + port + '/read', {
      method: 'POST', body: JSON.stringify({ url: file, frames: 6, maxSeconds }), signal: AbortSignal.timeout(20000),
    })
    return response.json()
  }
  assert.equal((await read(mp4, 0.1)).code, 'too_long')
  const files = [gif, renamed, mp4, sparseMp4]
  const videos = await Promise.all([read(mp4, 10), read(sparseMp4, 10)])
  for (const [i, file] of files.entries()) {
    const result = i < 2 ? await read(file, 10) : videos[i - 2]
    assert.equal(result.ok, true, JSON.stringify(result) + logs)
    assert.equal(result.frames.length, 6, path.basename(file) + ' 必须真实抽出六张')
    const colors = result.frames.map(frame => {
      const decoded = spawnSync(ffmpeg, ['-nostdin', '-i', frame.path, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1', '-hide_banner', '-loglevel', 'error'], { timeout: 10000 })
      assert.equal(decoded.status, 0, String(decoded.stderr))
      assert.ok(decoded.stdout.length >= 3)
      const [red, green, blue] = decoded.stdout
      assert.ok(green < 20)
      return red > blue ? 'red' : 'blue'
    })
    assert.deepEqual(colors, ['red', 'red', 'red', 'blue', 'blue', 'blue'], path.basename(file))
    for (const [i, frame] of result.frames.entries()) {
      assert.ok(frame.sec >= 0 && frame.sec < result.durationSec)
      if (i > 0) assert.ok(frame.sec >= result.frames[i - 1].sec, path.basename(file) + ' 时间标签必须单调')
      if (file === mp4) assert.ok(Math.abs(frame.sec - result.durationSec * (i + 0.5) / 6) < 0.002)
    }
  }
})
