/** 侧车请求统一入口：认证由侧车运维持有，业务插件不读取或传递凭据。 */
export function requestSidecar(bot, url, options = {}) {
  if (typeof bot?.shared?.sidecarFetch === 'function') return bot.shared.sidecarFetch(url, options)
  // 兼容未装配控制器/未配置鉴权的独立插件；固定服务端点不跟随重定向。
  return fetch(url, { ...options, redirect: 'error' })
}
