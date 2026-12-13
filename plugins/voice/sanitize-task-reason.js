export function sanitizeTaskReason(reason) {
  let text = String(reason ?? '')
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, '[PC 网关]')
  text = text.replace(/\b((?:proxy-)?authorization)\b\s*[:=]\s*(?:(?:bearer|basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,;<>]+)/gi, '$1=[已隐藏]')
  text = text.replace(/\b((?:proxy-)?authorization)\s+(?:bearer|basic)\s+[^\s,;<>]+/gi, '$1=[已隐藏]')
  text = text.replace(/\b(?:bearer|basic)\s+[^\s,;<>]+/gi, '[认证信息已隐藏]')
  text = text.replace(/\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|credential))\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;<>]+)/gi, '$1=[已隐藏]')
  text = text.replace(/(["'])(?=(?:[A-Za-z]:\\|\/(?:home|tmp|var|Users|mnt|opt)\/))[^"']*\1/g, '[本机路径]')
  text = text.replace(/(?:[A-Za-z]:\\|\/(?:home|tmp|var|Users|mnt|opt)\/)[^\s"'<>),;]+/g, '[本机路径]')
  return text.slice(0, 240)
}
