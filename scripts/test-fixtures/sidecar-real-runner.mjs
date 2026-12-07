// 仅发现临时端口；不替换命令、解码、HTTP、下载或文件读取。
import http from 'node:http'
const listen = http.Server.prototype.listen
http.Server.prototype.listen = function (...args) {
  this.once('listening', () => process.send?.({ port: this.address().port }))
  args[0] = 0
  return listen.apply(this, args)
}
await import('./server.mjs')
