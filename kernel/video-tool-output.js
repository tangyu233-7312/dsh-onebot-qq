/** 视频工具先存正式附件，再把引用投给模型；文件路径本身不是图片。 */
export async function admitVideoToolImages(value, attachments, log) {
  if (!Array.isArray(value?.images) || !value.images.length) return value
  const { images, ...text } = value
  try {
    if (!attachments?.saveImage && !attachments?.saveImages) throw new Error('宿主附件服务不可用')
    const inputs = images.map(im => ({ mediaType: im.mediaType, data: Buffer.from(im.data, 'base64'), name: im.name }))
    let refs
    if (attachments.saveImages) refs = await attachments.saveImages(inputs)
    else {
      // 较早的宿主只有单图接口，先完成全部校验再保存。
      for (const input of inputs) await attachments.validateImage(input)
      refs = []
      for (const input of inputs) refs.push(await attachments.saveImage(input))
    }
    if (!Array.isArray(refs) || refs.length !== images.length || images.some((_, i) => !refs[i]))
      throw new Error('宿主未返回完整图片引用')
    log.info(`[看视频] 工具回执已挂 ${refs.length} 张画面`)
    return { ...text, visualStatus: 'available', images: refs.map((attachment, i) => ({
      attachment, name: images[i].name, ...(images[i].path ? { path: images[i].path } : {}),
    })) }
  } catch (error) {
    const reason = String(error?.message || error)
    log.warn(`[看视频] 画面未送达：${reason}`)
    return { ...text, ...(typeof text.frames === 'number' ? { framesExtracted: text.frames, frames: 0 } : {}),
      images: [], visualStatus: 'unavailable', visualError: reason,
      message: '画面未送达，本次只能参考文字和已取得的字幕，不能按标题补编画面。' }
  }
}

export function renderVideoToolOutput(value) {
  // 附件只随图片块投递。原始留帧路径与内部会话号不进模型，也不把留帧总数当成本次图片数。
  const { images, visualError, ...text } = value
  if (Array.isArray(text.items)) {
    text.items = text.items.map(({ frames, framesDir, sessionId, ...item }) => item)
  }
  const parts = [{ type: 'text', text: JSON.stringify(text) }]
  for (const image of images || []) {
    if (!image.attachment) continue
    parts.push({ type: 'text', text: '[视频画面：' + image.name + ']' },
      { type: 'image', attachment: image.attachment })
  }
  return parts
}
