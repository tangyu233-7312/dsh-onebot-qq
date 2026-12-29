/** 只读设备系统时钟，所有时区转换均在本机完成。 */
const BEIJING_ZONE = 'Asia/Shanghai'
function timeFormatter(timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset' })
}
const beijingClock = timeFormatter(BEIJING_ZONE)
const beijingWeekday = new Intl.DateTimeFormat('zh-CN', { timeZone: BEIJING_ZONE, weekday: 'long' })

function localParts(ms, timeZone) {
  const formatter = timeZone === BEIJING_ZONE ? beijingClock : timeFormatter(timeZone)
  const parts = Object.fromEntries(formatter.formatToParts(new Date(ms)).map((p) => [p.type, p.value]))
  return { date: parts.year + '-' + parts.month + '-' + parts.day,
    time: parts.hour + ':' + parts.minute + ':' + parts.second,
    offset: parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName.replace(/^GMT/, '') }
}

export function beijingTime(ms) {
  const p = localParts(ms, BEIJING_ZONE)
  return p.date + ' ' + p.time + ' +08:00'
}

export function readDeviceTime(ms = Date.now()) {
  const deviceTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const device = localParts(ms, deviceTimeZone)
  return { ok: true, source: '设备系统时钟（未联网）', unixMs: ms,
    beijingTime: beijingTime(ms), timeZone: BEIJING_ZONE, utcOffset: '+08:00',
    weekday: beijingWeekday.format(new Date(ms)),
    utc: new Date(ms).toISOString(), deviceTimeZone,
    deviceTime: device.date + ' ' + device.time + ' ' + device.offset }
}

/** 设备本地日历日。经历与空间按本地零点分日，不按 UTC 分日。 */
export function localDateOf(ms) {
  const d = new Date(Number(ms) || Date.now())
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return d.getFullYear() + '-' + mm + '-' + dd
}

/** 经历列表和自查工具显示相同的本地时分。 */
export function localHourMinute(ms) {
  const d = new Date(Number(ms) || Date.now())
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}
