/** GIF 与消息视频只处理已唤醒的轮次。链接另按私聊、群聊和提及情况判断。 */
export function shouldReadMedia(ev, cfg) {
  if (!ev?.wake) return false
  if (cfg.onlyWhenAddressed === false) return true
  return ['at', 'quote', 'keyword', 'followup', 'private'].includes(String(ev.wake.kind || ''))
}

/** 按采样帧的文件头确定格式。侧车默认返回 JPEG，RIFF 容器还需核对 WEBP 标识。 */
export function frameMediaType(buf) {
  if (!buf?.length) return 'image/jpeg'
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg'
  if (buf.slice(0, 3).toString('latin1') === 'GIF') return 'image/gif'
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return 'image/jpeg'
}

/** 原视频和链接使用相同的拒绝原因，各插件自行决定是否向模型提示。 */
export function videoFailureText(code) {
  switch (String(code || '')) {
    case 'too_long': return '这视频太长了，我看不动…'
    case 'too_big': return '这视频太大了，我看不动…'
    case 'busy': return '我这会儿正看着别的视频，等会儿再看~'
    case 'nomatch': return '这链接我打不开…'
    case 'download_failed': return '这链接我打不开（平台可能要求登录）…'
    default: return '这视频我没看成…'
  }
}
