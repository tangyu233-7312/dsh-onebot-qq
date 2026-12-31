// loft-build: 7080e0561096
window.__ModuleLoader__.load({
	id: 'dsh-onebot-qq',
	factory: (require) => {
		var module = { exports: {} }
		var exports = module.exports
		Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

		const react = require('react')
		const h = react.createElement
		const CHANNEL = '/qq-console'

		// ── 样式（内联，省一个 CSS 资源） ─────────────────────────────────
		// Lucide 图标来自本机构建依赖，DSH 单文件客户端无需额外运行时。授权见 LICENSE。
		const iconNodes = {
			Search: [["path",{"d":"m21 21-4.34-4.34"}],["circle",{"cx":"11","cy":"11","r":"8"}]],
			ChevronRight: [["path",{"d":"m9 18 6-6-6-6"}]],
			ChevronDown: [["path",{"d":"m6 9 6 6 6-6"}]],
			ArrowLeftRight: [["path",{"d":"M8 3 4 7l4 4"}],["path",{"d":"M4 7h16"}],["path",{"d":"m16 21 4-4-4-4"}],["path",{"d":"M20 17H4"}]],
			Info: [["circle",{"cx":"12","cy":"12","r":"10"}],["path",{"d":"M12 16v-4"}],["path",{"d":"M12 8h.01"}]],
			RotateCcw: [["path",{"d":"M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"}],["path",{"d":"M3 3v5h5"}]],
			RefreshCw: [["path",{"d":"M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"}],["path",{"d":"M21 3v5h-5"}],["path",{"d":"M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"}],["path",{"d":"M8 16H3v5"}]],
			ArrowLeft: [["path",{"d":"m12 19-7-7 7-7"}],["path",{"d":"M19 12H5"}]],
			X: [["path",{"d":"M18 6 6 18"}],["path",{"d":"m6 6 12 12"}]],
			MessageCircle: [["path",{"d":"M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"}]],
		}
		const icon = (name, size = 16) => h('svg', { key: name, 'aria-hidden': true, width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
			stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
			iconNodes[name].map(([tag, attrs], key) => h(tag, { key, ...attrs })))
		const actionLabel = label => String(label).replace(/^[^\p{L}\p{N}]+/u, '')
		const SIDEBAR_PREF_KEY = 'dsh-onebot-qq.sidebar-entry'
		const SIDEBAR_CHANGE_EVENT = 'dsh-onebot-qq:sidebar-entry-change'
		let sidebarEntryFallback
		const readSidebarEntry = () => {
			try {
				const value = localStorage.getItem(SIDEBAR_PREF_KEY)
				return value == null ? true : value !== 'false'
			} catch { return sidebarEntryFallback !== false }
		}
		const writeSidebarEntry = shown => {
			sidebarEntryFallback = Boolean(shown)
			try { localStorage.setItem(SIDEBAR_PREF_KEY, shown ? 'true' : 'false') } catch { /* 仍更新当前界面 */ }
			try { window.dispatchEvent(new Event(SIDEBAR_CHANGE_EVENT)) } catch { /* 旧宿主无自定义事件时，下次挂载读取存储 */ }
		}
		const line = '1px solid var(--qq-line)'
		const S = {
			card: { borderBottom: line, paddingBlock: 14, marginBottom: 8 },
			title: { fontSize: 15, fontWeight: 600, marginBottom: 8 },
			row: { display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0', flexWrap: 'wrap' },
			label: { flex: '1 1 auto', minWidth: 0 },
			btn: { padding: '4px 10px', minHeight: 32, borderRadius: 5, border: '1px solid var(--qq-field)', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 13 },
			input: { width: 110, minWidth: 0, maxWidth: '100%', minHeight: 32, boxSizing: 'border-box', padding: '5px 9px', borderRadius: 5, border: '1px solid var(--qq-field)', background: 'transparent', color: 'inherit', fontSize: 13 },
			chip: { display: 'inline-flex', alignItems: 'center', gap: 5, padding: '1px 6px', borderRadius: 4, background: 'var(--qq-hover)', fontSize: 12, margin: '2px 4px 2px 0' },
			badge: ok => ({ fontSize: 13, color: ok ? 'var(--qq-good)' : 'var(--qq-muted)' }),
			msg: { fontSize: 13, minHeight: 18, color: 'var(--qq-muted)', whiteSpace: 'pre-wrap' },
			group: { fontSize: 13, color: 'var(--qq-muted)', marginTop: 8, marginBottom: 2 },
			// 群卡片专用：卡片标题行 / 卡片操作行（恒定右对齐）/ 字段名固定列（两行对齐）/ 禁用态按钮
			cardHd: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
			cardCtl: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap', marginTop: 6 },
			flabel: { flex: '0 0 152px', fontSize: 12, opacity: .8, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
			// 标签页（页内切换，不占设置左侧导航）
			tabOn: { padding: '6px 12px', borderRadius: 5, border: 0, background: '#295cad', color: 'white', cursor: 'pointer', fontSize: 14, fontWeight: 500 },
		}
		const styles = `
		.qq-console {
			--qq-line: color-mix(in srgb,currentColor 14%,transparent);
			--qq-field: color-mix(in srgb,currentColor 24%,transparent);
			--qq-muted: color-mix(in srgb,currentColor 74%,transparent);
			--qq-hover: color-mix(in srgb,currentColor 6%,transparent);
			--qq-link: color-mix(in srgb,currentColor 32%,#397eee);
			--qq-good: color-mix(in srgb,currentColor 30%,#199465);
			--qq-warn: color-mix(in srgb,currentColor 30%,#e35b33);
			container: qq / inline-size; margin-inline:auto; padding:4px; max-width:1040px; min-width:0;
			font-size:14px; line-height:1.55; font-variant-numeric:tabular-nums; overflow-wrap:anywhere; accent-color:#3367bd;
		}
		.qq-console :is(input,button,select,textarea){font-family:inherit;letter-spacing:0;box-sizing:border-box;max-width:100%}
		.qq-console button{line-height:1.45;overflow-wrap:anywhere;white-space:normal;cursor:pointer;color:inherit}
		.qq-console button:not(:disabled):hover{box-shadow:inset 0 0 0 40px var(--qq-hover)}
		.qq-console button:disabled{opacity:.55;cursor:default}
		.qq-console :is(button,input,select,textarea,summary):focus-visible{outline:2px solid var(--qq-link);outline-offset:2px}
		.qq-console input[type=checkbox]{width:16px;height:16px;margin:0;vertical-align:middle;flex:none}
		.qq-console svg{display:inline-block;vertical-align:middle;flex:none;pointer-events:none}
		.qq-console summary{font-weight:500;cursor:pointer;padding-block:8px}
		.qq-console summary::marker{color:var(--qq-muted);font-size:11px}
		.qq-console :is(h3,dl,dd,ul){margin:0;padding:0}
		.qq-console h3{font-size:15px;line-height:1.5;font-weight:600}
		.qq-console :is(.qq-top,.qq-filters,.qq-main,.qq-sub,.qq-inline,.qq-heading,.qq-online,.qq-links){display:flex;align-items:center;gap:8px}
		.qq-console .qq-top{justify-content:space-between;border-bottom:1px solid var(--qq-line);margin-bottom:12px;gap:18px}
		.qq-console .qq-filters{gap:14px;font-size:13px;padding-block:6px;min-width:0;flex:1;flex-wrap:wrap;justify-content:flex-end}
		.qq-console .qq-search{position:relative;flex:1 1 180px;min-width:0;max-width:270px}
		.qq-console .qq-workspace-title{border-bottom:1px solid var(--qq-line);margin-bottom:10px;padding-bottom:8px}
		.qq-console .qq-workspace-title h1{font-size:20px;line-height:1.4;font-weight:600;margin:0}
		.qq-console .qq-search svg{position:absolute;left:10px;top:50%;transform:translateY(-50%);color:var(--qq-muted)}
		.qq-console .qq-filters label{white-space:nowrap;cursor:pointer}
		.qq-console .qq-main{gap:22px;align-self:stretch}
		.qq-console :is(nav,.qq-links) button,.qq-console .qq-section,.qq-console .qq-plain{background:transparent;border:0;border-radius:0;font-size:inherit}
		.qq-console .qq-main button{padding:10px 3px;align-self:stretch;min-height:42px;color:var(--qq-muted);border-bottom:2px solid transparent;font-size:15px}
		.qq-console .qq-main button[aria-pressed=true]{color:inherit;font-weight:600;border-color:currentColor}
		.qq-console .qq-sub{gap:4px;flex-wrap:wrap;margin-bottom:14px}
		.qq-console .qq-sub button{border-radius:5px;font-size:13px;color:var(--qq-muted);padding:6px 10px}
		.qq-console .qq-sub button[aria-pressed=true]{background:var(--qq-hover);color:inherit;font-weight:600}
		.qq-console .qq-online{flex-wrap:wrap;gap:6px 16px;font-size:13px;padding-block:2px}
		.qq-console .qq-state{display:inline-flex;align-items:center;gap:7px;white-space:nowrap;font-size:13px}
		.qq-console .qq-state::before{content:'';width:7px;height:7px;border-radius:50%;background:#9298a2;flex:none}
		.qq-console .qq-state[data-state=on]::before{background:#229666}
		.qq-console .qq-state[data-state=warn]{color:var(--qq-warn);font-weight:500}
		.qq-console .qq-state[data-state=warn]::before{background:#db632f}
		.qq-console .qq-state[data-state=off]{color:var(--qq-muted)}
		.qq-console .qq-plain,.qq-console .qq-links button{display:inline-flex;align-items:center;gap:3px;min-height:30px;padding:2px 0;font-size:13px;color:var(--qq-link);border-radius:4px}
		.qq-console .qq-plain:hover,.qq-console .qq-links button:hover{text-decoration:underline}
		.qq-console .qq-heading{justify-content:space-between;padding:8px 0;margin-top:15px;border-bottom:1px solid var(--qq-field)}
		.qq-console .qq-heading span,.qq-console .qq-explain,.qq-console .qq-metrics dt{color:var(--qq-muted);font-size:13px}
		.qq-console .qq-checks{list-style:none}
		.qq-console .qq-checks li{display:grid;align-items:center;grid-template-columns:minmax(126px,20%) 72px 1fr minmax(94px,auto);column-gap:14px;min-height:42px;box-sizing:border-box;padding:5px 0;border-bottom:1px solid var(--qq-line)}
		.qq-console .qq-checks small{color:var(--qq-muted);font-size:12px;margin-left:6px}
		.qq-console .qq-links{justify-content:flex-end;gap:5px 10px;flex-wrap:wrap}
		.qq-console .qq-metrics{display:grid;grid-template-columns:repeat(4,1fr);border-block:1px solid var(--qq-line);gap:14px 10px;padding:12px 0;margin:12px 0 6px}
		.qq-console .qq-metrics dd{font-size:18px;font-weight:550;line-height:1.5}
		.qq-console .qq-section{display:flex;align-items:center;text-align:left;gap:8px;flex:1;font-weight:550;padding:10px 0;min-height:40px}
		.qq-console .qq-setting{display:flex;align-items:center;gap:8px 14px;flex-wrap:wrap;padding:10px 0;border-bottom:1px solid var(--qq-line);scroll-margin-block:16px}
		.qq-console .qq-setting:focus-within{border-color:var(--qq-field)}
		.qq-console .qq-setting [role=alert]{flex-basis:100%;font-size:13px;color:var(--qq-warn)}
		.qq-console .qq-setting>span{max-width:100%}
		.qq-console .qq-setting>span:first-child{flex:1 1 175px}
		.qq-console .qq-jump{scroll-margin-block:12px}
		.qq-console .qq-notice{padding:7px 0;color:var(--qq-warn);font-size:13px}
		.qq-console .qq-ops{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
		.qq-console .qq-feedback{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 0;white-space:pre-wrap;font-size:13px;border-bottom:1px solid var(--qq-line)}
		.qq-console .qq-dialog{box-sizing:border-box;max-width:calc(100vw - 24px);max-height:calc(100dvh - 32px);overflow:auto;overscroll-behavior:contain;margin:auto;padding:0;border:1px solid var(--qq-field);border-radius:12px;box-shadow:0 12px 40px #0004;background:Canvas;color:CanvasText}
		.qq-console .qq-dialog::backdrop{background:#0007}
		.qq-console .qq-feedback button{flex:none;color:inherit;padding:4px}
		.qq-console .qq-feedback[data-error=true]{color:var(--qq-warn)}
		.qq-console .qq-loading{animation:qq-reveal .18s .1s backwards}
		.qq-console .qq-loading-head{display:flex;align-items:center;gap:14px;min-height:82px;padding:4px 0}
		.qq-console .qq-loading-head small{display:block;margin-top:3px;font-size:13px;color:var(--qq-muted)}
		.qq-console .qq-loading-head svg{width:68px;height:54px}
		.qq-console .qq-typing circle{animation:qq-typing 1.35s ease-in-out infinite}
		.qq-console .qq-placeholder{display:block;max-width:100%;height:10px;border-radius:4px;background:color-mix(in srgb,currentColor 9%,transparent)}
		.qq-console .qq-skeleton{position:relative;overflow:hidden}
		.qq-console .qq-skeleton .qq-checks li{grid-template-columns:minmax(118px,23%) 1fr minmax(62px,14%);gap:16px;min-height:44px}
		.qq-console .qq-skeleton .qq-checks li>span:first-child{color:var(--qq-muted);font-size:13px}
		.qq-console .qq-skeleton .qq-checks li>span:last-child{justify-self:end}
		.qq-console .qq-skeleton::after{content:'';position:absolute;inset:0;pointer-events:none;
			background:linear-gradient(105deg,transparent 28%,color-mix(in srgb,#528bf0 6%,transparent),transparent 72%);
			animation:qq-sweep 1.85s ease-in-out infinite}
		.qq-console .qq-skeleton:first-child .qq-heading{margin-top:0}
		@keyframes qq-reveal{from{opacity:0}}
		@keyframes qq-typing{0%,55%,100%{opacity:.65}25%{opacity:1;transform:translateY(-3px)}}
		@keyframes qq-sweep{from{transform:translateX(-100%)}to{transform:translateX(100%)}}
		@media (prefers-reduced-motion:reduce){
			.qq-console .qq-loading,.qq-console .qq-typing circle,.qq-console .qq-skeleton::after{animation:none}
			.qq-console .qq-skeleton::after{content:none}
		}
		.qq-console .qq-trace-filters{display:flex;gap:6px}
		@container qq (max-width:360px){
			.qq-console .qq-trace-filters{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));width:100%}
			.qq-console .qq-usage-filter .qq-trace-sort{flex:1 1 38%}
		}
		.qq-console .qq-traces{list-style:none;margin:4px 0 10px;padding:0;border-top:1px solid var(--qq-line)}
		.qq-console .qq-traces>li{border-bottom:1px solid var(--qq-line)}
		.qq-console .qq-traces summary{list-style:none;display:grid;align-items:center;grid-template-columns:16px 148px 160px 1fr auto;gap:4px 12px;padding:10px 4px;font-size:13px}
		.qq-console .qq-traces summary:hover{background:var(--qq-hover)}
		.qq-console .qq-traces details[open] summary svg{transform:rotate(90deg)}
		.qq-console .qq-traces time,.qq-console .qq-traces small{color:var(--qq-muted);font-size:13px;margin-left:8px}
		.qq-console .qq-stages{list-style:none;padding:4px 0 0;margin:0;max-width:680px}
		.qq-console .qq-stages li{display:grid;grid-template-columns:minmax(0,9em) 1fr auto;align-items:center;gap:10px;padding:3px 0;font-size:13px}
		.qq-console .qq-stages i{display:block;background:var(--qq-link);height:5px;border-radius:4px}
		.qq-console .qq-stages span:last-child{text-align:right;min-width:7em}
		@container qq (max-width:720px){
			.qq-console .qq-traces summary{grid-template-columns:16px 1fr auto;gap:4px 6px}
			.qq-console .qq-traces .qq-state{grid-column:2/-1;white-space:normal;flex-wrap:wrap}
			.qq-console .qq-traces summary>strong{grid-row:1;grid-column:3}
			.qq-console .qq-traces summary>small{grid-column:2/-1;margin-left:0}
		}
		.qq-console .qq-usage-row{border-bottom:1px solid var(--qq-line);padding:15px 0}
		.qq-console .qq-profile-row{padding:14px 0;border-bottom:1px solid var(--qq-line)}
		.qq-console .qq-profile-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,174px),1fr));gap:8px 12px;margin:8px 0}
		.qq-console .qq-profile-diff{display:grid;grid-template-columns:minmax(0,1fr) minmax(150px,35%);gap:4px 12px;align-items:baseline;padding:9px 0;border-top:1px solid var(--qq-line)}
		.qq-console .qq-profile-diff small{display:inline-block;min-width:108px;color:var(--qq-muted);font-size:12px}
		.qq-console .qq-profile-diff strong{color:var(--qq-link)}
		.qq-console .qq-profile-diff>div+div{text-align:right}
		@container qq (max-width:550px){
			.qq-console .qq-profile-diff{grid-template-columns:1fr}
			.qq-console .qq-profile-diff small{min-width:0;margin-right:8px}
			.qq-console .qq-profile-diff>div+div{text-align:left}
		}
		.qq-console .qq-usage-main{display:grid;grid-template-columns:minmax(150px,1fr) minmax(245px,1.35fr) auto;align-items:center;gap:10px 24px}
		.qq-console .qq-usage-main>div{min-width:0}
		.qq-console .qq-usage-name{font-weight:600;font-size:15px;display:block;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
		.qq-console .qq-usage-main small,.qq-console .qq-usage-meta dt{color:var(--qq-muted);font-size:12px}
		.qq-console .qq-usage-track{height:7px;background:var(--qq-hover);border-radius:3px;overflow:hidden;margin:7px 0}
		.qq-console .qq-usage-track>div{height:100%;background:var(--meter);border-radius:inherit}
		.qq-console .qq-usage-meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,158px),1fr));gap:12px 20px;margin:4px 0 12px}
		.qq-console .qq-usage-meta dd{margin:1px 0;font-size:14px;font-weight:500}
		.qq-console .qq-usage-extra{padding:14px;margin-top:12px;background:var(--qq-hover);border-radius:6px}
		.qq-console .qq-usage-filter{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding-block:10px}
		.qq-console .qq-choice{min-height:32px;padding:4px 9px;font-size:13px;border-radius:6px;background:transparent;border:1px solid var(--qq-field)}
		.qq-console .qq-choice[aria-pressed=true]{border-color:var(--qq-link);background:color-mix(in srgb,#397eee 12%,transparent);font-weight:600}
		.qq-console .qq-pressure{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding-block:10px 6px}
		.qq-console .qq-pressure .qq-plain{margin-left:auto}
		.qq-console .qq-pressure strong{margin-left:6px}
		@container qq (max-width:550px){
			.qq-console .qq-pressure{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}
			.qq-console .qq-pressure strong{display:block;margin:0;font-size:16px}
			.qq-console .qq-pressure .qq-choice{padding:6px 2px}
			.qq-console .qq-pressure .qq-plain{grid-column:1/-1}
		}
		@container qq (max-width:780px){
			.qq-console .qq-usage-main{grid-template-columns:minmax(0,1fr) auto;gap:8px}
			.qq-console .qq-usage-progress{grid-column:1 / -1;grid-row:2}
			.qq-console .qq-usage-meta{grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}
		}
		@container qq (max-width:660px){
			.qq-console .qq-top{flex-direction:column-reverse;align-items:stretch;gap:2px}
			.qq-console .qq-main{justify-content:space-between;gap:6px}
			.qq-console .qq-main button{flex:1;min-width:0;max-width:72px;font-size:14px;padding-inline:0}
			.qq-console .qq-search{max-width:none}
			.qq-console .qq-checks li{grid-template-columns:minmax(114px,1fr) 78px auto;gap:0 8px;padding:7px 0}
			.qq-console .qq-links{grid-area:1 / 3;min-width:84px}
			.qq-console .qq-explain{grid-column:1 / -1}
		}
		@container qq (max-width:460px){
			.qq-console .qq-online{gap:6px 12px}
			.qq-console .qq-metrics{grid-template-columns:1fr 1fr}
			.qq-console .qq-checks li{grid-template-columns:minmax(108px,1fr) 66px 105px}
			.qq-console .qq-setting>span:first-child{flex-basis:130px}
			.qq-console .qq-setting>input:not([type=checkbox]):not([type=number]){flex:1 1 100%}
		}
		@container qq (max-width:300px){
			.qq-console .qq-checks li{grid-template-columns:1fr auto}
			.qq-console .qq-links{grid-area:auto;grid-column:1/-1;justify-content:flex-start}
			.qq-console .qq-skeleton .qq-checks li{grid-template-columns:1fr 1fr;gap:6px}
			.qq-console .qq-skeleton .qq-checks li>span:last-child{display:none}
		}`

		// 外壳统一维护配置、状态和操作反馈。分组页复用下面的控件，特殊页面单独读取业务数据。

		/**
		 * 群唤醒词编辑（老款「填空 + 添加按钮」交互，不用多行文本框）。
		 * 可删的是 config 词表（控制台写这里）；人设 `.wake.txt` 自带的词只读展示（改人设文件）。
		 */
		function WakeWordsEditor(props) {
			const { call, run, busy, status } = props
			const { useState } = react
			const [word, setWord] = useState('')
			const [note, setNote] = useState('')
			const wake = (status && status.wake) || {}
			const cfgWords = Array.isArray(wake.cfgGlobal) ? wake.cfgGlobal.map(String) : []
			const personaWords = Array.isArray(wake.persona) ? wake.persona.map(String) : []
			const personaOnly = personaWords.filter((w) => !cfgWords.includes(w))
			const add = () => {
				const w = word.trim()
				if (!w || busy) return
				if (/[\r\n]/.test(w)) { setNote('唤醒词不能包含换行'); return }
				if (cfgWords.includes(w)) { setNote(`「${w}」已经在词表里了`); return }
				setNote('')
				Promise.resolve(run(`加唤醒词 ${w}`, () => call('group', { kind: 'keywords', op: 'add', group_id: '*', value: w })))
					.then(() => setWord(''))
					.catch(() => { /* run 自己会把错误写进消息行 */ })
			}
			const srcText = (personaOnly.length && cfgWords.length) ? '来源：人设 + config 合并'
				: personaOnly.length ? `来源：人设 ${String(wake.wakeFile || '').split(/[\\/]/).pop()}` : '来源：config'
			return h('div', { key: 'wakeWords', style: { marginLeft: 10, marginBottom: 6 } }, [
				h('div', { style: S.row, key: 'row' }, [
					h('span', { key: 'l', style: S.flabel, title: '所有群通用：群里说到这些词就唤醒（不用 @ 机器人）；config 词 / 人设词的 × 都能删' }, '免@唤醒词（全局）'),
					h('span', { key: 'src', style: S.badge(cfgWords.length > 0 || personaOnly.length > 0) }, srcText),
					...cfgWords.map((w) => h('span', { style: S.chip, key: 'c' + w, title: 'config 里的词（点 × 删除）' }, [
						w,
						h('span', {
							key: 'x', style: { cursor: 'pointer' },
							onClick: () => !busy && run(`删词 ${w}`, () => call('group', { kind: 'keywords', op: 'remove', group_id: '*', value: w })),
						}, '×'),
					])),
					...personaOnly.map((w) => h('span', {
						key: 'p' + w, style: S.chip,
						title: '来自人设文件（点 × 删除会改 personas/<当前人设>.wake.txt）',
					}, [
						w,
						h('span', {
							key: 'x', style: { cursor: 'pointer' },
							onClick: () => !busy && run(`删人设唤醒词 ${w}`, () => call('group', { kind: 'keywords', op: 'remove', group_id: '*', value: w, source: 'persona' })),
						}, '×'),
					])),
					h('input', {
						key: 'in', style: S.input, placeholder: '输入唤醒词', value: word, disabled: busy,
						onChange: (e) => { setWord(e.target.value); if (note) setNote('') },
						onKeyDown: (e) => { if (e.key === 'Enter') add() },
					}),
					h('button', { key: 'add', style: S.btn, disabled: busy || !word.trim(), onClick: add, title: '添加一个免@唤醒词（所有群共用）' }, '添加'),
				]),
				h('div', { key: 'hint', style: S.msg }, personaOnly.length
					? `人设文件自带的词也在生效；点它上面的 × 会改人设文件（personas/<当前人设>.wake.txt），加词写到 config。当前人设：${wake.wakeFile ? String(wake.wakeFile).split(/[\\/]/).pop() : '（无）'}`
					: (cfgWords.length ? '加/删立即生效；切到自带 wake.txt 的人设会自动合并。' : '还没有免@唤醒词：群里只能 @ 或引用叫醒它。')),
				note ? h('div', { key: 'note', style: S.msg }, note) : null,
			])
		}

		function Addresses({ control, run, call, busy, fieldError }) {
			const [scope, setScope] = react.useState('private')
			const [group, setGroup] = react.useState('')
			const [qq, setQq] = react.useState('')
			const [name, setName] = react.useState('')
			const previous = String(control.value ?? '')
			const rows = previous.split(/\r?\n/).filter(line => line.trim())
			const inGroup = scope === 'group'
			const valid = value => /^[1-9]\d{3,11}$/.test(value)
			const target = (inGroup ? 'group:' + group : 'private') + ' ' + qq + ' '
			const index = rows.findIndex(line => line.startsWith(target))
			const disabled = busy || !valid(qq) || (inGroup && !valid(group)) || !name.trim() || [...name.trim()].length > 24
			const save = async (next, label) => {
				if (await run(label, () => call('set', { key: control.key, previous, value: next.join('\n') }), control)) {
					setName(''); setQq('')
				}
			}
			const submit = event => {
				event.preventDefault()
				if (disabled) return
				const next = rows.slice()
				next[index < 0 ? rows.length : index] = target + name.trim()
				return save(next, '已保存称呼')
			}
			const input = (label, value, set, number) => h('input', { key: label, 'aria-label': label,
				placeholder: label, disabled: busy, value, inputMode: number ? 'numeric' : 'text',
				style: { ...S.input, flex: '1 1 106px', minWidth: 0 }, onChange: e => set(e.target.value) })
			return h('div', { 'data-setting': control.key }, [
				h('div', { key: 'hint', style: S.msg }, '同一个人在私聊和不同群里可以有不同称呼。最多 24 字，只作说话参考，不改群名片或权限。'),
				h('form', { key: 'edit', onSubmit: submit, style: { ...S.row, flexWrap: 'wrap' } }, [
					h('select', { key: 'scope', 'aria-label': '称呼范围', value: scope, disabled: busy, style: S.input,
						onChange: e => { setScope(e.target.value); setName(''); setQq('') } }, [
						h('option', { key: 'p', value: 'private' }, '私聊'), h('option', { key: 'g', value: 'group' }, '指定群'),
					]),
					inGroup && input('称呼所在群号', group, setGroup, true),
					input('对方 QQ 号', qq, setQq, true), input('常用称呼', name, setName, false),
					h('button', { key: 'save', type: 'submit', disabled, style: S.btn }, index < 0 ? '添加称呼' : '更新称呼'),
				]),
				fieldError?.key === control.key && h('div', { key: 'err', role: 'alert', style: S.msg }, fieldError.text),
				...rows.map((line, i) => {
					const [key, user, ...parts] = line.split(' ')
					const label = parts.join(' ')
					const gid = key.startsWith('group:') ? key.slice(6) : ''
					const where = (gid ? '群 ' + gid : '私聊') + ' · ' + user
					return h('div', { style: S.row, key: 'addr:' + i }, [
						h('span', { key: 'who', style: { ...S.msg, flex: 1, overflowWrap: 'anywhere' } }, where + '  ' + label),
						h('button', { key: 'edit', type: 'button', 'aria-label': '编辑称呼 ' + where, disabled: busy, style: S.btn,
							onClick: () => { setScope(gid ? 'group' : 'private'); setGroup(gid); setQq(user); setName(label) } }, '编辑'),
						h('button', { key: 'remove', type: 'button', 'aria-label': '移除称呼 ' + where, disabled: busy, style: S.btn,
							onClick: () => save(rows.filter((_, j) => i !== j), '已移除称呼') }, '移除'),
					])
				}),
			])
		}

		function disabledParent(c, schema) {
			if (!c.parentKey) return
			const parents = Array.isArray(c.parentKey) ? c.parentKey : [c.parentKey]
			return schema?.controls.find(p => p.value === false && parents.includes(p.key))
		}

		/** 开关行（支持 bool / enum / str / group / int / float / text；info = 整行说明块） */
		function ctrlRow(c, api) {
			const { run, call, fieldError, setFieldError, setTip, tip } = api
			const parentOff = disabledParent(c, api.schema)
			const busy = api.busy || !!parentOff
			const save = async (value, label, input) => {
				const saved = await run(label, () => call('set', { key: c.key, value }), c)
				if (saved === false && input) input.value = input.defaultValue
			}
			// 提示里的 ** 是文档粗体标记，tooltip 会原样露出星号 → 渲染前统一去掉
			const plainHint = String(c.hint || '').replace(/\*\*/g, '')
			const tipId = 'qq-hint-' + String(c.key || '').replace(/[^A-Za-z0-9_-]/g, '-')
			// 纯说明块（新手引导的分步骤图文）：不渲染输入框、不参与读写
			if (c.type === 'info') {
				return h('div', {
					key: c.key,
					style: Object.assign({}, S.msg, {
						marginLeft: 10, marginBottom: 6, whiteSpace: 'pre-wrap', lineHeight: 1.55,
					}),
					title: plainHint,
				}, String(c.text || ''))
			}
			// 群唤醒词：老款「填空 + 添加」交互（存储仍是 config 的文本行格式；不用多行文本框）
			if (c.key === 'gate-wake.keywords') return h(WakeWordsEditor, { key: c.key, ...api })
			if (c.key === 'persona-voice.addresses') return h(Addresses, { key: c.key, control: c, ...api })
			// 悬停解释（2026-10-11）：标题旁一个 ⓘ，悬停时由浏览器弹原生提示。
			// ⚠️ 2026-11-12：**整行**也挂 title 会让提示框出现在鼠标位置（把开关/输入框整个盖住，看着像"白板"），
			//    原生提示是系统配色、在这个深色面板里就是一块白底 —— 所以只在 ⓘ 上挂。改之前先想清楚这两点。
			const renderInput = () => {
				if (c.type === 'bool' && !c.options?.length) {
					return h('input', {
						key: 'v', type: 'checkbox', 'aria-label': c.label, checked: !!c.value, disabled: busy,
						onChange: (e) => save(e.target.checked, `${c.label}已${e.target.checked ? '开启' : '关闭'}`),
					})
				}
				if (c.type === 'enum' || c.type === 'bool') {
					const opts = Array.isArray(c.options) ? c.options : []
					return h('select', {
						key: 'v', 'aria-label': c.label, style: Object.assign({}, S.input, { width: 150 }), value: String(c.value ?? ''), disabled: busy,
						onChange: (e) => save(c.type === 'bool' ? e.target.value === 'true' : e.target.value, `${c.label}已更新`),
					}, opts.map((o) => {
						const val = o && o.value !== undefined ? o.value : o
						const lbl = o && o.label !== undefined ? o.label : val
						return h('option', { key: String(val), value: String(val) }, String(lbl))
					}))
				}
				// 带输入建议的 str（如生图模型名）：input list → <datalist>；保存逻辑与普通 str 一致
				if (c.type === 'str' && !c.secret && Array.isArray(c.suggestions) && c.suggestions.length) {
					const initStr = String(c.value ?? '')
					const listId = 'qqdl-' + String(c.key).replace(/[^A-Za-z0-9_-]/g, '-')
					return h('span', { key: 'nw', style: { display: 'inline-flex', alignItems: 'center', gap: 5 } }, [
						h('input', {
							key: `v:${initStr}`, 'aria-label': c.label, type: 'text', list: listId,
							style: Object.assign({}, S.input, { width: 200 }), defaultValue: initStr, disabled: busy,
							onBlur: (e) => {
								const raw = String(e.target.value ?? '').trim()
								if (raw === initStr.trim()) return
								return save(raw, `${c.label}已更新`, e.target)
							},
						}),
						h('datalist', { key: 'dl', id: listId },
							c.suggestions.map((v) => h('option', { key: String(v), value: String(v) }))),
					])
				}
				if (c.type === 'str' || c.type === 'group') {
					const initStr = Array.isArray(c.value) ? c.value.join(', ') : String(c.value ?? '')
					const isSecret = c.secret === true
					return h('input', {
						key: `v:${initStr}`, 'aria-label': c.label, type: isSecret ? 'password' : 'text', style: Object.assign({}, S.input, { width: 240 }),
						defaultValue: isSecret ? '' : initStr, placeholder: isSecret ? '（已配置则留空 = 不修改）' : '', disabled: busy,
						autoComplete: 'new-password',
						onBlur: (e) => {
							const raw = String(e.target.value ?? '').trim()
							if (isSecret && raw === '') return // 秘密字段留空 = 不改
							if (!isSecret && raw === initStr.trim()) return
							const nextVal = c.type === 'group' ? raw.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean) : raw
							if (isSecret) e.target.value = ''
							return save(nextVal, `${c.label}已更新`, e.target)
						},
					})
				}
				// 多行文本（2026-10-19 入群欢迎文案）：onBlur 保存，字符串原样回传；
				// key 带 c.value → 保存后 schema 回读归一化后的真值，控件重挂显示真值（同数字输入）。
				if (c.type === 'text') {
					const initText = String(c.value ?? '')
					// 提示词类字段：插件通过 helper 现算了一份「内置默认原文」（c.helperDefault），这里给一键恢复。
					// 为什么需要：默认文案升级后，改过的人是「旧副本」、没改过的人「自动跟上」，光看框分不出来 —— 给个明确的回默认。
					const helperDefault = typeof c.helperDefault === 'string' ? c.helperDefault : ''
					const canReset = Boolean(helperDefault) && initText !== helperDefault
					return h('span', { key: 'tw', style: { display: 'block', width: '100%' } }, [
						h('textarea', {
							key: `v:${c.value}`,
							style: Object.assign({}, S.input, {
								width: '100%', minHeight: 84, fontFamily: 'inherit', color: 'inherit', lineHeight: 1.5,
								resize: 'vertical', boxSizing: 'border-box',
							}),
							defaultValue: initText, 'aria-label': c.label, rows: 4, disabled: busy, spellCheck: false,
							onBlur: (e) => {
								const raw = String(e.target.value ?? '')
								if (raw === initText) return
								return save(raw, `${c.label}已保存`, e.target)
							},
						}),
						canReset ? h('button', {
							key: 'reset', style: Object.assign({}, S.btn, { marginTop: 4, fontSize: 12 }), disabled: busy,
							title: '把这段提示词恢复成插件内置的默认原文（保存后立即生效）',
							onClick: () => save(helperDefault, '恢复默认提示词'),
						}, [icon('RotateCcw', 14), ' 恢复默认提示词']) : null,
					])
				}
				return h('span', { key: 'nw', style: { display: 'inline-flex', alignItems: 'center', gap: 5 } }, [
					h('input', {
						// key 带 c.value：保存成功后 schema 回读新值 → 输入框重挂载，显示的是**归一化后的真值**
						key: `v:${c.value}`, type: 'number', 'aria-label': c.label, style: S.input, defaultValue: c.value, min: c.min, max: c.max, step: c.step, disabled: busy,
						onBlur: (e) => {
							const raw = String(e.target.value ?? '').trim()
							const v = Number(raw)
							// 前端先拦一道：超出范围 / 非数字 → 直接还原成当前值并说明，不往后端发
							const tooSmall = c.min != null && v < c.min
							const tooBig = c.max != null && v > c.max
							if (raw === '' || !Number.isFinite(v) || tooSmall || tooBig) {
								const range = `${c.min != null ? c.min : '-∞'}~${c.max != null ? c.max : '+∞'}`
								setFieldError({ key: c.key, text: `请输入 ${range}${c.unit || ''} 之间的数值，当前仍为 ${c.value}${c.unit || ''}` })
								e.target.value = c.value
								return
							}
							if (v !== c.value) return save(v, `${c.label} = ${v}${c.unit || ''}`, e.target)
							if (fieldError?.key === c.key) setFieldError(null)
						},
					}),
					c.unit ? h('span', { key: 'u', style: S.msg }, c.unit) : null,
				])
			}
			// 悬停说明：使用自绘气泡，避免原生 title 的浅色提示盖住深色面板。
			const TIP = tip && tip.key === c.key ? tip.text : ''
			return h('div', {
				className: 'qq-setting', 'data-setting': c.key, style: { position: TIP ? 'relative' : undefined, paddingInlineStart: c.parentKey ? 20 : undefined },
				key: c.key,
			}, [
				h('span', { style: S.label, key: 'l' }, [
					c.label, c.modified ? h('small', { key: 'changed', style: { ...S.chip, marginLeft: 6 } }, '已修改') : null,
					parentOff && h('small', { key: 'off', style: { ...S.msg, marginLeft: 6 } }, `开启「${parentOff.label}」后生效`),
					c.restartRequired && h('small', { key: 'restart', style: { ...S.msg, marginLeft: 6 } }, '重启后生效'),
					c.hint ? h('button', {
						key: 'i',
						type: 'button',
						style: {
							marginLeft: 6, padding: 0, width: 18, height: 18, border: 0,
							borderRadius: '50%', background: 'transparent', color: 'inherit',
							font: 'inherit', lineHeight: 1, opacity: .65, cursor: 'help',
						},
						'aria-label': `${c.label}：查看说明`,
						'aria-expanded': Boolean(TIP),
						'aria-describedby': TIP ? tipId : undefined,
						onMouseEnter: () => {
							if (setTip && !(tip && tip.key === c.key && tip.pinned)) setTip({ key: c.key, text: plainHint })
						},
						onMouseLeave: () => {
							if (setTip && tip && tip.key === c.key && !tip.pinned) setTip(null)
						},
						onFocus: () => {
							if (setTip && !(tip && tip.key === c.key && tip.pinned)) setTip({ key: c.key, text: plainHint })
						},
						onBlur: () => {
							if (setTip && tip && tip.key === c.key && !tip.pinned) setTip(null)
						},
						onClick: () => {
							if (!setTip) return
							setTip(tip && tip.key === c.key && tip.pinned
								? null
								: { key: c.key, text: plainHint, pinned: true })
						},
						onKeyDown: (e) => {
							if (e.key === 'Escape' && setTip && tip && tip.key === c.key) setTip(null)
						},
					}, icon('Info', 15)) : null,
				]),
				renderInput(),
				fieldError?.key === c.key && h('div', { key: 'error', role: 'alert' }, fieldError.text),
				c.hint && TIP ? h('div', {
					key: 'tip',
					id: tipId,
					style: {
						position: 'absolute', left: 0, top: '100%', zIndex: 50, marginTop: 4,
						maxWidth: 520, padding: '7px 11px', borderRadius: 8, fontSize: 12.5, lineHeight: 1.6,
						whiteSpace: 'pre-wrap', wordBreak: 'break-word', pointerEvents: 'none',
						background: 'rgba(24,34,46,.97)', color: '#e8f0f8',
						border: '1px solid rgba(140,180,230,.35)', boxShadow: '0 8px 24px rgba(0,0,0,.45)',
					},
				}, TIP) : null,
			])
		}

		// 通用设置、主动接话和运维复用同一条预演与确认路径。
		const ACTION_MERGED = { 入群欢迎: '群聊', 空间日记: '空间日记（看自己）', 看自己: '空间日记（看自己）' }
		function actsForPage(schema, group) {
			return (schema.actions || []).filter(a => a.onGroup && (ACTION_MERGED[a.group] || a.group) === group)
		}

		function actionButton(a, api) {
			const { busy, run, call, setBusy, setMsg, setConfirmBox, setReportBox } = api
			const label = actionLabel(a.label)
			const perform = async () => {
				if (a.prompt) return setMsg('请在聊天中请求优化生图提示词')
				const params = { id: a.id, ...a.params }
				if (!a.confirm && a.id !== 'diagnose') return run(label, () => call('action', params))
				setBusy(true); setMsg('')
				try {
					const result = await call('action', params)
					if (!result || result.ok === false) throw new Error(result?.error || result?.message || '操作失败')
					if (a.confirm) {
						setConfirmBox({
							title: a.confirm.title || `确认执行「${label}」？`,
							lines: result.previewLines?.length ? result.previewLines : [result.message || '预演没有输出'],
							okLabel: a.confirm.okLabel || '确认执行',
							onOk: () => run(label, () => call('action', { ...params, confirm: true })),
						})
					} else {
						setReportBox(result)
						setMsg(result.reportPath ? `诊断报告已保存到 ${result.reportPath}` : '报告未能保存，可复制弹窗内容')
					}
				} catch (e) { setMsg(`${label} ✗ ${e.message}`) } finally { setBusy(false) }
			}
			return h('button', { key: a.id, style: S.btn, disabled: busy, title: a.hint || '', onClick: perform }, label)
		}
		// 主动接话和记忆共用折叠控件。展开时才建立表单。
		function Fold({ title, busy, defaultOpen = false, hint, children }) {
			const [open, setOpen] = react.useState(defaultOpen)
			return h('div', { style: { marginTop: 8 } }, [
				h('button', { key: 'toggle', style: S.btn, disabled: busy, title: hint, 'aria-expanded': open,
					onClick: () => setOpen(!open) }, sectionLabel(title, open)),
				open && h('div', { key: 'body' }, children()),
			])
		}

		// 同一组只分桶一次，保留控件和小节的声明顺序。
		function groupControls(controls) {
			const plain = [], sections = new Map()
			for (const c of controls) {
				if (!c.section) { plain.push(c); continue }
				if (!sections.has(c.section)) sections.set(c.section, [])
				sections.get(c.section).push(c)
			}
			return { plain, sections }
		}

		/** 折叠块标题：<名字>（展开/收起）。名字本身带括号（如「提示词（可改）」）时会拼出两层括号，换成 · —— 2026-11-12。 */
		const sectionLabel = (name, open) => {
			const head = /[（(]/.test(name) ? `${name} · ${open ? '收起' : '展开'}` : `${name}${open ? '（收起）' : '（展开）'}`
			return (open ? '▾ ' : '▸ ') + head
		}

		// 保留旧 schema 的分组名，界面和搜索使用同一名称。
		const groupLabel = group => group === '人设与语气' ? '人格与语气' : group

		function SwitchGroup(props) {
			const { group, ...api } = props
			const { schema } = api
			const [showDisabled, setShowDisabled] = react.useState(!!api.destination)
			const hasVersions = group === '人设与语气'
			const [openSec, setOpenSec] = react.useState(api.destination ? { [api.destination.section]: true } : hasVersions ? { 人设版本: true } : {})
			const inactive = new Set((schema.modules || []).filter(m => !m.on).map(m => m.id))
			const controls = (schema.controls || []).filter(c => c.group === group)
			if (!controls.length && !hasVersions) return h('div', { style: S.msg }, `（${groupLabel(group)}组暂时没有开关）`)
			// 侧车登录和视频附加内容由多个插件共用，不能随链接解析开关隐藏。
			const hidden = new Set(controls.filter(c => group !== '侧车运维' && c.field !== 'enabled' && inactive.has(c.plugin)))
			const { plain, sections } = groupControls(showDisabled ? controls : controls.filter(c => !hidden.has(c)))
			// 核心提醒开关与图库插件共用一节，先显示控制整个插件的总开关。
			if (group === '表情包') sections.get('发送与轮换')?.sort((a, b) => Number(b.key === 'stickers.enabled') - Number(a.key === 'stickers.enabled'))
			if (hasVersions && !sections.has('人设版本')) sections.set('人设版本', [])
			const rank = name => hasVersions && name === '人设版本' ? -1 : Number(sections.get(name).every(c => c.advanced))
			const names = [...sections.keys()].sort((a, b) => rank(a) - rank(b))
			const allOpen = names.every(name => openSec[name])
			const showSection = name => {
				const open = !!openSec[name]
				const rows = sections.get(name)
				const changed = rows.filter(c => c.modified).length
				return h('div', { key: 'sec:' + name, className: 'qq-jump', 'data-section': name, style: { borderTop: line } }, [
					h('div', { style: S.row, key: 'hd' }, [
						h('button', {
							key: 'b', className: 'qq-section', 'aria-label': sectionLabel(name, open), disabled: api.busy,
							'aria-expanded': open,
							title: `${open ? '收起' : '展开'}${name}`,
							onClick: () => setOpenSec({ ...openSec, [name]: !open }),
						}, [icon(open ? 'ChevronDown' : 'ChevronRight'), name]),
						h('span', { key: 'count', style: S.msg }, `${rows.length} 项${changed ? ` · ${changed} 已修改` : ''}`),
					]),
					open ? h('div', { key: 'body' }, [
						hasVersions && name === '人设版本' && h(PersonaPanel, { key: 'versions', ...api }),
						...rows.map((c) => ctrlRow(c, api)),
						// 欢迎控件已在上方渲染，附加区只负责图片池、状态和测试。
						group === '群聊' && name === '入群欢迎' && h(WelcomeBody, { ...api, key: 'welcome' }),
						group === '表情包' && name === '原创表情包' && h(OriginalStickers, { ...api, key: 'originals',
							enabled: rows.some(c => c.key === 'stickers.originals' && c.value) && !inactive.has('stickers') }),
					]) : null,
				])
			}
			return h('div', null, [
				h('div', { key: 'gt', style: { ...S.row, marginBlock: 10 } }, [
					sections.size > 1 && h('strong', { key: 'title', style: S.label }, groupLabel(group)),
					hidden.size > 0 && h('label', { key: 'hidden', style: S.msg }, [
						h('input', { type: 'checkbox', key: 'toggle', checked: showDisabled, onChange: e => setShowDisabled(e.target.checked) }), `显示已停用的设置 (${hidden.size})`]),
					sections.size >= 3 && h('button', { key: 'all', style: S.btn,
						onClick: () => setOpenSec(allOpen ? {} : Object.fromEntries(names.map(name => [name, true]))) }, allOpen ? '全部收起' : '全部展开'),
				]),
				...plain.map(c => ctrlRow(c, api)),
				...names.map(showSection),
			])
		}

		// 各功能页顶部的「跨页指路」：只有会让人找不到开关的地方才写一行，别堆说明。
		const GROUP_NOTES = {
			'提示词': '这里每一段都是**真的拼进模型 prompt 的原文**，不是说明文字：开头契约、唤醒标记、收尾句、时间、'
				+ '「我今天的经历」、「串门特权」，以及视频/图片/文件/转发的系统提示。\n'
				+ '改完失焦即保存并热生效（下一条消息起），不用重启；**清空某个框 = 这段不再注入**，'
				+ '想还原就点该框下面的「↺ 恢复默认提示词」。\n'
				+ '主动开口（私聊/群聊各自说什么、收尾一句）也在这里 —— 「主动接话」页只留频率和风格参数。',
			'其他': '这里是低频 / 高级配置，按来源分组：权限（主人 QQ）、门禁（屏蔽群 / 群内黑名单 / 白名单 / 全局允许用户）、\n'
				+ '文件（入站落盘目录）、发图（可发图片目录白名单）、头像（缓存目录与时长）。\n'
				+ '平时不用动；每一项都有详细悬停解释。门禁类在「群聊」页每张群卡片上也有同样的开关，改哪边都一样。',
		}

		function ToolPolicyGuide({ schema, busy, navigate }) {
			const find = key => schema.controls.find(c => c.key === key)
			const current = find('promptTexts.tools.' + find('toolPolicy.initiative')?.value)
			if (!current) return null
			const preview = [
				find('toolPolicy.enabled')?.value && current.value,
				find('toolPolicy.followThrough')?.value && find('promptTexts.tools.followThrough')?.value,
			].filter(Boolean).join('\n\n')
			return h('div', null, [
				h('div', { key: 'links', style: S.row }, [
					h('span', { key: 'note', style: S.msg }, '保留完整可用工具清单。模型自行选择，不增加固定等待。'),
					h('button', { key: 'prompt', type: 'button', className: 'qq-plain', disabled: busy,
						onClick: () => navigate(current) }, ['编辑工具使用提示词', icon('ChevronRight')]),
				]),
				h('details', { key: 'preview', style: S.msg }, [
					h('summary', { key: 'title' }, '预览当前档位与补查提示'),
					h('p', { key: 'body', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, preview || '这两段提示已关闭或清空。'),
				]),
			])
		}

		/** 单个功能分组页（消息设置 / 回话 / 生图 / 表情包 / 链接解析…） */
		function StickerUsage({ usage }) {
			if (!usage) return null
			const columns = ['机会', '已提示', '尝试挑图', '已发送']
			const cell = { textAlign: 'right', padding: '5px 3px', borderBottom: line }
			return h('section', { 'aria-label': '表情包使用情况' }, [
				h('strong', { key: 'title', style: S.label }, '表情包使用情况'),
				h('table', { key: 'counts', style: { width: '100%', borderCollapse: 'collapse', fontSize: 12 } }, [
					h('thead', { key: 'head' }, h('tr', null, ['聊天', ...columns].map(label => h('th', { key: label, style: cell }, label)))),
					h('tbody', { key: 'body' }, [['private', '私聊'], ['group', '群聊']].map(([key, label]) =>
						h('tr', { key }, [h('th', { key: 'kind', style: cell }, label), ...['opportunities', 'offered', 'selected', 'sent'].map(field =>
							h('td', { key: field, style: cell }, String(usage[key]?.[field] ?? 0)))]))),
				]),
				h('div', { key: 'note', style: S.msg }, '本次启动以来的次数。机会按语境、冷却和图库筛选，提示不代表模型已读。主动挑图也计入尝试，发送按确认回执统计。'),
			])
		}

		// 只在用户展开分节后读列表。图片按需单张加载，关闭分节即释放，不随状态轮询。
		function OriginalStickers({ call, setConfirmBox, enabled, busy }) {
			const [data, setData] = react.useState(null)
			const [approved, setApproved] = react.useState(false)
			const [preview, setPreview] = react.useState(null)
			const [pending, setPending] = react.useState(false)
			const [error, setError] = react.useState('')
			const [note, setNote] = react.useState('')
			const serial = react.useRef(0)
			const request = react.useCallback(async (op, item = {}, extra = {}) => {
				const seq = ++serial.current
				setPending(true); setError(''); setNote('')
				if (op === 'list' || op === 'preview') setPreview(null)
				try {
					const { id, revision } = item
					const result = await call('originals', { op, id, revision, ...extra })
					if (seq !== serial.current) return
					if (!result?.ok) throw new Error(result?.error || '读取原创图库失败')
					if (op === 'preview') {
						setPreview({ id, revision, src: result.src, ticket: result.ticket, tags: item.tags.join('，'), weight: item.weight })
					} else {
						setData(result); setPreview(null)
						setNote(({ approve: '已保存，仅在原聊天可用。', revoke: '已撤销，图片回到待审核。', delete: '已删除原创副本。' })[op] || '')
					}
				} catch (ex) {
					if (seq === serial.current) setError(ex.message)
				} finally { if (seq === serial.current) setPending(false) }
			}, [call])
			react.useEffect(() => {
				if (enabled) request('list')
				else { setData(null); setPreview(null); setPending(false); setError(''); setNote('') }
				return () => { serial.current++ }
			}, [enabled, request])
			const disabled = busy || pending
			const all = data?.items || []
			const rows = all.filter(i => i.approved === approved)
			const item = rows.find(i => i.id === preview?.id && i.revision === preview?.revision)
			const remove = row => setConfirmBox({
				title: '删除原创表情副本？', okLabel: '确认删除',
				lines: ['#' + row.id + ' · ' + row.scope, '只删除这份副本和标签，保留生图原件与共享图库。删除后无法从这里恢复。'],
				onOk: () => request('delete', row, { confirm: true }),
			})
			return h('section', { 'aria-label': '原创图库审核', style: S.card }, [
				h('div', { key: 'intro', style: S.msg }, enabled
					? '只收开启后发回原聊天、未使用参考图的新成品。预览时请确认作品原创、适合复用，且不含隐私。'
					: '已停用。已有副本仍可查看、撤销或删除。'),
				h('div', { key: 'head', style: S.row }, [
					...(data ? [false, true].map(tab => h('button', { key: String(tab), style: tab === approved ? S.tabOn : S.btn,
						'aria-pressed': tab === approved, disabled, onClick: () => { setApproved(tab); setPreview(null); setError(''); setNote('') } },
					(tab ? '已批准 ' : '待审核 ') + all.filter(i => i.approved === tab).length)) : []),
					h('button', { key: 'reload', style: S.btn, disabled, onClick: () => request('list') },
						pending ? '处理中…' : data ? '刷新' : '查看已有副本'),
					data && h('span', { key: 'cap', style: S.msg }, '共 ' + all.length + '/' + data.capacity + ' 张 · 每聊天最多 ' + data.perChat + ' 张'),
				]),
				error && h('div', { key: 'err', role: 'alert', className: 'qq-notice' }, error),
				note && h('div', { key: 'note', role: 'status', style: S.badge(true) }, note),
				data?.notice && h('div', { key: 'notice', style: S.msg }, data.notice),
				data && !rows.length && h('div', { key: 'empty', style: S.msg }, approved ? '还没有批准的表情包。' : '没有待审核的作品。'),
				rows.length > 0 && h('div', { key: 'list', style: { maxHeight: 236, overflowY: 'auto' } }, rows.map(row =>
					h('div', { key: row.id, style: { ...S.row, borderBottom: line, paddingBlock: 7 } }, [
						h('div', { key: 'meta', style: { flex: '1 1 150px' } }, [
							h('strong', { key: 'title' }, row.scope), ' · #' + row.id,
							h('div', { key: 'time', style: S.msg }, new Date(row.at).toLocaleString('zh-CN') +
								(row.approved ? ' · ' + row.tags.join(' / ') + ' · ' + row.weight + ' 倍' : '') + (!row.allowed ? ' · 暂停使用' : '')),
						]),
						h('button', { key: 'view', style: S.btn, disabled, 'aria-pressed': row.id === item?.id,
							onClick: () => request('preview', row) }, row.id === item?.id ? '重新预览' : '预览'),
						row.approved && h('button', { key: 'undo', style: S.btn, disabled,
							onClick: () => request('revoke', row, { confirm: true }) }, '撤销批准'),
						h('button', { key: 'delete', style: S.btn, disabled, onClick: () => remove(row) }, '删除'),
					]))),
				item && h('div', { key: 'edit', style: { ...S.row, gap: 16, paddingTop: 12 } }, [
					h('img', { key: preview.ticket, src: preview.src, alt: '原创表情预览 #' + item.id,
						style: { width: 210, maxWidth: '100%', height: 210, objectFit: 'contain', background: 'var(--qq-hover)', borderRadius: 8 },
						onLoad: () => setPreview(p => p?.ticket === preview.ticket ? { ...p, ready: true } : p),
						onError: () => setError('预览加载失败，无法批准这张图片。') }),
					h('div', { key: 'options', style: { flex: '1 1 222px' } }, [
						h('strong', { key: 'scope' }, item.scope + ' · #' + item.id),
						h('div', { key: 'tags', style: S.row }, [
							h('input', { key: 'in', 'aria-label': '表情标签', placeholder: '例如 困了，晚安', maxLength: 64, disabled: disabled || !item.allowed,
								style: { ...S.input, flex: '1 1 148px' }, value: preview.tags, onChange: e => setPreview({ ...preview, tags: e.target.value }) }),
							h('select', { key: 'weight', 'aria-label': '同标签抽取权重', value: preview.weight, style: { ...S.input, width: 'auto' },
								disabled: disabled || !item.allowed, onChange: e => setPreview({ ...preview, weight: Number(e.target.value) }) },
							[0.5, 1, 2, 4].map(n => h('option', { key: n, value: n }, n + ' 倍权重'))),
						]),
						h('div', { key: 'hint', style: S.msg }, '用逗号分隔 1～3 个标签，每个 2～12 个字。仅同标签、同轮换顺序时加权，不参与随机兜底。'),
						h('div', { key: 'actions', style: S.row }, [
							h('button', { key: 'approve', style: S.btn, disabled: disabled || !preview.ready || !preview.tags.trim() || !item.allowed,
								onClick: () => request('approve', item, { confirm: true, ticket: preview.ticket,
									tags: preview.tags.trim().split(/[，,\s]+/u).filter(Boolean), weight: preview.weight }) },
							approved ? '保存标签和权重' : '确认原创并批准'),
							h('button', { key: 'cancel', style: S.btn, disabled, onClick: () => setPreview(null) }, '关闭预览'),
						]),
					]),
				]),
			])
		}

		function GroupTab(props) {
			const { group, ...api } = props
			const acts = actsForPage(props.schema, group)
			return h('div', null, [
				group === '工具使用' && h(ToolPolicyGuide, { key: 'tools', ...api }),
				group === '表情包' && h(StickerUsage, { key: 'usage', usage: api.status?.stickerUsage }),
				GROUP_NOTES[group] ? h('details', { key: 'note', style: S.msg }, [h('summary', { key: 'title' }, '设置说明'), GROUP_NOTES[group].replace(/\*\*/g, '')]) : null,
				group === '运维' && h(OneBotStatus, { ...api, key: 'connection' }),
				group === '自由时间' ? h(FreeTimePanel, { key: 'activity', ...api }) : null,
				group === '群聊' ? h(GroupCardsBody, { key: 'cards', ...api, group }) : null,
				h(SwitchGroup, { ...api, key: 'sw:' + group, group }),
				group === '运维' && h(OpsTab, { ...api, key: 'ops' }),
				acts.length ? h('div', { key: 'acts' }, [
					h('div', { style: S.group, key: 'gt' }, '操作'),
					...acts.map(a => h('div', { style: S.row, key: a.id }, actionButton(a, api))),
				]) : null,
				group === '空间日记（看自己）' ? h('div', { key: 'sv', style: Object.assign({}, S.msg, { marginTop: 6 }) },
					'※「看自己」那两个工具是只读的：翻群摘要（browse_groups）看最近几小时群里聊什么、流水账（self_log）看它今天做过什么；'
					+ '它们不读原文、不发消息，上面三个数字就是它们的上限。') : null,
			])
		}

		// 初始配置可直接执行的检查。
		const WIZARD_ACTIONS = {
			onebot: { id: 'onebot-check', label: '测试连接' },
			imagegen: { id: 'imagegen-check', label: '检查生图' },
		}

		// 总览与运行记录
		const choice = (key, label, active, onClick) => h('button', { key, type: 'button', className: 'qq-choice', 'aria-pressed': active, onClick }, label)
		function PrivateObservation({ stats: o }) {
			return h('section', { style: { ...S.msg, marginTop: 8 } }, [
				h('b', { key: 'title' }, '私聊多发 · 仅观察，不触发收尾'),
				h('div', { key: 'multi' }, `实际多发 ${o.multi} 轮（同一私聊内至少两次确认发送），其中有新输入 ${o.steered} 轮，先回看视频 ${o.watch} 轮。另有异常、中断或确认不全 ${o.incomplete} 轮。`),
				o.watch > 0 && h('div', { key: 'watch' }, `回看后多发 · 首次发送 final 未填 ${o.missing}，false ${o.more}，true ${o.done}。模型重试 ${o.retry}，自动拆条 ${o.split}，无可用字幕 ${o.noSubtitle}。`),
				(o.early > 0 || o.watch > 0) && h('div', { key: 'early' }, `回看后首次填 true 仍调工具 ${o.early} 轮，其中读到新输入后才继续 ${o.earlyAfterInput ?? 0} 轮。含只发一次的回合。`),
				h('div', { key: 'candidate' }, `拟结束 ${o.candidate} 轮。拟结束后仍有动作（读到新输入前）${o.action} 轮，有新输入 ${o.input} 轮，读到后又调工具 ${o.afterInput} 轮，仅正文 ${o.text} 轮，证据不足 ${o.unknown} 轮。`),
				h('div', { key: 'scope' }, '本次启动以来仅统计观察期间，各项可重叠。一次调用自动拆条仍算一次发送。'),
			])
		}
		function RecentReplies({ rows, archive, stats, series, observation }) {
			const [open, setOpen] = react.useState(false)
			return h('details', { onToggle: e => setOpen(e.currentTarget.open) }, [
				h('summary', { key: 'title', style: { fontWeight: 600 } }, '最近回复诊断'),
				open && stats && h('div', { key: 'private', style: S.msg }, [
					h('b', { key: 'title' }, '私聊收尾 · 本次启动以来，诊断开启期间'),
					h('div', { key: 'scope' }, '首发 · 投递已确认并正常结束 ' + stats.sent + ' 轮，每轮只看首次同聊天发送。符合提前收尾条件 ' + stats.eligible + ' 轮。'),
					h('div', { key: 'intent' }, '符合条件时，final 未填 ' + stats.missing + '，false ' + stats.more + '，true ' + stats.done
						+ '。请求收尾 ' + stats.requested + '，宿主确认 ' + stats.confirmed + '，当步结束 ' + stats.ended + '。'),
					h('div', { key: 'after' }, '其余符合条件的轮次中，有新输入 ' + stats.input + '，继续调工具 ' + stats.tools
						+ '，仅生成正文 ' + stats.text + '，其他 ' + stats.other + '。'
						+ (stats.timed ? '仅正文的 ' + stats.timed + ' 轮从工具回执到停轮平均 ' + Math.round(stats.textMs / stats.timed) + ' ms。' : '')),
					series && h('div', { key: 'series', style: { marginTop: 6 } }, '后续发送收尾 · 符合条件 ' + series.sent
						+ ' 轮，明确答完 ' + series.done + '，请求收尾 ' + series.requested + '，宿主确认 ' + series.confirmed
						+ '，当步结束 ' + series.ended + '，有新输入 ' + series.input + '。每轮只看最后一次合规的连续发送，与首发轮数有重叠。'),
				]),
				open && observation && h(PrivateObservation, { key: 'observation', stats: observation }),
				open && h(ReplyList, { key: 'list', rows, archive }),
			])
		}

		const replyStates = {
			processing: '处理中', not_woken: '未唤醒', cooldown: '冷却中', gated: '门禁拦截',
			handled_or_blocked: '已拦截或由命令处理', waiting_for_batch: '等候合批', skipped: '已跳过',
			preparing: '准备上下文', prepared: '等待提交', awaiting_consumption: '宿主已接收，等待消费',
			consumed: '宿主已消费', sent: 'QQ 已确认发送', ended_without_confirmed_send: '回合结束，未确认发送',
			consumption_unknown: '消费状态未知', send_unconfirmed: 'QQ 发送未确认',
			submission_failed: '未确认提交', ingress_failed: '入站处理失败', awake_buffered: '已交自由时间缓冲',
			proactive_suppressed: '主动候选已拦截', preparation_failed: '上下文准备失败',
		}
		const stageLabels = {
			candidate: '产生候选', waiting: '进入等待', awakeBuffered: '自由时间缓冲', preparing: '开始准备', prepared: '准备完毕',
			admitted: '宿主接收', consumed: '宿主消费', modelStart: '模型开始', modelOutput: '首步输出',
			sending: '开始发送', sendFailed: '发送未确认', sent: 'QQ 确认', ended: '回合结束', ingressFinished: '入站结束',
			suppressed: '拦截', skipped: '跳过', submissionFailed: '提交失败', prepareFailed: '准备失败', pendingExpired: '等待超时', ingressFailed: '入站失败',
		}
		const replySource = row => row.source === 'topic' ? '热聊接话' : row.source === 'silence' ? '冷场找话'
			: row.stages.awakeBuffered != null ? '自由时间' : '收到消息'
		// 一轮可以发多段，后续回合状态不能抹去之前的失败或不确定回执。
		const replyTime = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium', hour12: false })
		const failedReply = row => row.tools?.failed > 0 || row.toolUse?.failed > 0 || row.stages.submissionFailed != null || row.stages.ingressFailed != null
			|| row.stages.prepareFailed != null || ['submission_failed', 'ingress_failed', 'preparation_failed'].includes(row.outcome)
		const replyFilters = {
			全部: () => true,
			未确认: row => row.stages.sendFailed != null || ['ended_without_confirmed_send', 'send_unconfirmed', 'consumption_unknown', 'submission_failed'].includes(row.outcome),
			有失败: failedReply,
			已发送: row => row.stages.sent != null,
		}

		const toolOutcome = { ok: '成功', failed: '失败', restricted: '权限或范围受限', running: '执行中', empty: '无匹配结果', unknown: '未取得完整回执' }
		const toolDelivery = { confirmed: 'QQ 已确认', rejected: 'QQ 拒绝', unknown: '投递未确认', pending: '后台已受理' }
		const toolVisual = { not_requested: '仅请求文字', unavailable: '未取得画面' }
		const endGate = { eligible: '符合条件', disabled: '功能已关', input: '有新输入', inactive: '回合状态受限',
			sequence: '调用顺序或组合不符', unsupported: '宿主不支持', sticker: '涉及表情', format: '拆条或非普通文字',
			series_off: '连续发送收尾已关' }
		const afterSend = { ended: '当步结束', input: '有新输入', tools: '继续调工具', text: '仅生成正文', other: '其他' }
		const turnEnd = { completed: '正常完成', aborted: '已中止', error: '异常结束', 'max-tokens': '达到输出上限', blocked: '宿主拦截', unknown: '结束原因未知' }
		function ToolUse({ data }) {
			const steps = data.recent
			const observation = data.privateObservation
			const omitted = data.calls - steps.reduce((total, step) => total + step.calls.length, 0)
			const end = data.end ? turnEnd[data.end] || turnEnd.unknown : '进行中'
			const final = data.requestedEnd && (data.requestedAt ? '第 ' + data.requestedAt + ' 步' : '')
				+ (data.concludedAt ? '宿主确认收尾请求' : '已请求，未见宿主确认')
			const outcome = (label, entry) => entry && h('div', { key: label, style: S.msg }, [
				label, '第 ' + entry.step + ' 步', endGate[entry.gate],
				{ missing: 'final 未填', more: 'final=false', done: 'final=true' }[entry.choice], afterSend[entry.after],
				entry.ms != null && '回执至停轮 ' + entry.ms + ' ms'].filter(Boolean).join(' · '))
			const detail = c => [c.name || (c.undeclared ? '未列入当步声明' : '未识别工具'), toolOutcome[c.status] || toolOutcome.unknown,
				c.ms != null && c.ms + ' ms', c.count > 0 && c.count + ' 项', toolDelivery[c.delivery],
				toolVisual[c.visual], c.images != null && '返回图片 ' + c.images + ' 张',
				c.declaredEnd != null && (c.declaredEnd ? 'final=true' : 'final=false')].filter(Boolean).join(' · ')
			return h('section', { 'aria-label': '本轮工具使用', style: { marginTop: 10, overflowWrap: 'anywhere' } }, [
				h('strong', { key: 'title' }, '本轮工具使用'),
				h('div', { key: 'total', style: S.msg }, [
					data.steps + ' 步', '调用 ' + data.calls + ' 次', '除文字发送和人设读取外 ' + data.extra + ' 次',
					data.failed > 0 && '失败 ' + data.failed + ' 次', data.retries > 0 && '模型重试 ' + data.retries + ' 次', end, final,
				].filter(Boolean).join(' · ')),
				outcome('私聊首发', data.privateEnd),
				outcome('后续发送收尾', data.seriesEnd),
				observation && h('div', { key: 'observation', style: S.msg }, [
					'仅观察', '确认发送 ' + observation.sends + ' 次', observation.steered && '期间有新输入',
					observation.early && (observation.earlyAfterInput ? '回看后首次填 true，读到新输入才继续' : '回看后首次填 true 仍调工具'),
					observation.step && '第 ' + observation.step + ' 步拟结束',
					observation.action && '读到新输入前仍有动作', observation.input && '拟结束后有新输入',
					observation.afterInput && '读到新输入后又调工具', observation.text && '随后仅生成正文', observation.unknown && '证据不足',
				].filter(Boolean).join(' · ')),
				h('div', { key: 'scope', style: S.msg }, '第 ' + data.fromStep + ' 步读到本批输入，同轮插话共用以下记录。实际渠道未知。'),
				...steps.map((step, i) => {
					const prev = steps[i - 1]
					const changed = !prev || prev.model !== step.model || prev.declared !== step.declared || prev.catalog !== step.catalog
					return h('div', { key: i, style: { ...S.msg, marginTop: 6 } }, [
						h('b', { key: 'step' }, '第 ' + step.n + ' 步'),
						changed && ' · ' + (step.model || '模型未知') + ' · 声明 ' + (step.declared ?? '未知') + ' · 目录 ' + (step.catalog ?? '未知'),
						...step.calls.map((call, j) => h('div', { key: 'call' + j }, detail(call))),
					])
				}),
				(omitted > 0 || data.steps > steps.length) && h('div', { key: 'limit', style: S.msg },
					'仅显示最近 ' + steps.length + ' 步，省略 ' + omitted + ' 次调用。'),
			])
		}
		function ReplyDetails({ row }) {
			const stages = Object.keys(stageLabels).filter(k => row.stages[k] != null).sort((a, b) => row.stages[a] - row.stages[b])
			const gaps = stages.map((k, i) => row.stages[k] - (i ? row.stages[stages[i - 1]] : 0))
			const longest = Math.max(1, ...gaps)
			return h('div', { className: 'qq-usage-extra', style: { margin: '0 0 10px' } }, [
				row.context && h('div', { key: 'context', style: S.msg }, `本批 ${row.context.messages} 条消息，附图 ${row.context.images} 张（含历史 ${row.context.historyImages} 张），记忆 ${row.context.memories} 条`),
				h('ol', { key: 'stages', className: 'qq-stages', 'aria-label': '相邻阶段耗时' }, stages.map((k, i) =>
					h('li', { key: k }, [stageLabels[k], h('i', { key: 'bar', 'aria-hidden': true, style: { width: gaps[i] / longest * 100 + '%' } }),
						h('span', { key: 'time' }, '+' + gaps[i] + ' ms')]))),
				row.tools && h('div', { key: 'tools', style: S.msg }, `QQ 工具 ${row.tools.calls} 次 · 累计 ${row.tools.elapsedMs} ms`
					+ (row.tools.running ? ` · 进行中 ${row.tools.running}` : '') + (row.tools.failed ? ` · 失败 ${row.tools.failed}` : '')),
				row.toolUse && h(ToolUse, { key: 'toolUse', data: row.toolUse }),
			])
		}

		function ReplyRow({ row }) {
			const [open, setOpen] = react.useState(false)
			const sent = row.stages.sent != null
			const state = [replyStates[row.outcome] || '状态未知']
			if (sent && row.stages.sendFailed != null) state.push('另有发送未确认')
			if (row.stages.submissionFailed != null && row.outcome !== 'submission_failed') state.push('提交失败')
			if (row.toolUse?.failed) state.push('本轮工具失败 ' + row.toolUse.failed)
			else if (row.tools?.failed) state.push('工具失败 ' + row.tools.failed)
			return h('li', null, h('details', { onToggle: e => setOpen(e.currentTarget.open) }, [
				h('summary', { key: 'summary' }, [
					icon('ChevronRight', 15),
					h('span', { key: 'id' }, ['#' + row.id + ' ', h('time', { key: 'time' }, Number.isFinite(row.at) ? replyTime.format(row.at) : '—')]),
					h('small', { key: 'source' }, (row.chatType === 'group' ? '群聊' : '私聊') + ' · ' + replySource(row)),
					h('span', { key: 'state', className: 'qq-state', 'data-state': failedReply(row) || row.stages.sendFailed != null ? 'warn' : sent ? 'on' : 'off' }, state.join(' · ')),
					sent && h('strong', { key: 'first' }, '首回 ' + row.stages.sent + ' ms'),
				]),
				open && h(ReplyDetails, { key: 'detail', row }),
			]))
		}

		function ReplyList({ rows: live, archive }) {
			const [held, setHeld] = react.useState(null)
			const [filter, setFilter] = react.useState('全部')
			const [source, setSource] = react.useState('')
			const [order, setOrder] = react.useState('最新优先')
			const rows = held || live
			const pool = source ? rows.filter(row => replySource(row) === source) : rows
			const visible = pool.filter(replyFilters[filter])
			if (order === '首回最慢') visible.sort((a, b) => (b.stages.sent ?? -1) - (a.stages.sent ?? -1))
			return h('div', null, [
				archive && h('div', { key: 'archive', style: S.msg }, `聊天留档${archive.enabled ? '' : '已关闭'} · 待写 ${archive.queued} · 已写 ${archive.written} · 写入未确认 ${archive.failed} · 未入队 ${archive.refused}`),
				h('div', { key: 'filters', className: 'qq-usage-filter' }, [
					h('div', { key: 'results', role: 'group', 'aria-label': '按回复结果筛选', className: 'qq-trace-filters' },
						Object.entries(replyFilters).map(([label, test]) => choice(label, label + ' ' + pool.filter(test).length, filter === label, () => setFilter(label)))),
					h('select', { key: 'source', className: 'qq-trace-sort', 'aria-label': '回复来源', style: { ...S.input, width: 'auto' }, value: source, onChange: e => setSource(e.target.value) },
						['', '收到消息', '热聊接话', '冷场找话', '自由时间'].map(s => h('option', { key: s, value: s }, s || '全部来源'))),
					h('select', { key: 'order', className: 'qq-trace-sort', 'aria-label': '回复排序', style: { ...S.input, width: 'auto' }, value: order, onChange: e => setOrder(e.target.value) },
						['最新优先', '首回最慢'].map(s => h('option', { key: s, value: s }, s))),
					h('button', { key: 'hold', className: 'qq-plain', style: { marginLeft: 'auto' }, onClick: () => setHeld(held ? null : live) },
						held ? '恢复实时更新' : '暂停列表更新'),
				]),
				held && h('div', { key: 'held', role: 'status', className: 'qq-notice' }, '已暂停此列表，其他状态仍在更新。'),
				filter === '未确认' && h('div', { key: 'hint', style: S.msg }, '可能是主动沉默，也可能只确认了部分发送。请先核对结果，避免重复发送。'),
				visible.length ? h('ol', { key: 'rows', className: 'qq-traces' }, visible.map(row =>
					h(ReplyRow, { key: row.at + '-' + row.id, row }))) : h('p', { key: 'empty', style: S.msg }, rows.length ? '没有符合条件的回复记录' : '暂无记录'),
			])
		}

		function FreeTimePanel({ status, run, busy, call, setConfirmBox }) {
			const dashboard = status.freeTime
			if (!dashboard) return h('p', { style: S.msg }, '自由时间状态暂不可用')
			const { active, history, budget } = dashboard
			const resources = { sticker: '表情', tts: '语音', image: '生图', video: '视频', sing: '唱歌', qzone: '空间' }
			const results = { final: '自主结束', error: '异常中止', expired: '到期', owner: '主人结束', cancelled: '已取消',
				disabled: '已停用', reset: '会话已重置', 'turn-end': '回合结束', accepted: '已接单', completed: '工具完成', failed: '工具失败' }
			const clock = at => new Date(at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
			const chat = key => {
				const [kind, id] = key.split(':')
				const group = kind === 'group' && status.groupList?.find(item => item.id === id)
				return kind === 'group' ? `${group?.name || '群聊'} (${id})` : `私聊 ${id}`
			}
			const divider = { borderTop: '1px solid var(--dsh-border, #e4e7ec)', paddingBlock: 9 }
			const stop = row => setConfirmBox({ title: '结束这段自由时间？', lines: [chat(row.chatKey), `开始于 ${clock(row.startedAt)}`],
				okLabel: '确认结束', onOk: () => run('结束自由时间', () => call('action', { id: 'stop-awake', chat: row.chatKey, epoch: row.epoch })) })
			return h('section', { 'aria-label': '自由时间活动', style: { marginBottom: 16, fontVariantNumeric: 'tabular-nums' } }, [
				h('div', { key: 'title', style: S.title }, `当前活动 (${active.length})`),
				!active.length && h('div', { key: 'idle', style: S.msg }, '当前没有进行中的自由时间'),
				...active.map(row => h('div', { key: row.epoch, style: { ...divider, ...S.row, paddingBlock: 9 } }, [
					h('div', { key: 'chat', style: { flex: '1 1 220px', minWidth: 0 } }, [
						h('strong', { key: 'name' }, chat(row.chatKey)),
						h('span', { key: 'state', style: { ...S.chip, marginLeft: 8 } }, row.activity),
						h('div', { key: 'time', style: S.msg }, `${clock(row.startedAt)} 开始 · ${row.expiresAt == null ? '不限时' : `${clock(row.expiresAt)} 到期 · 剩余 ${row.remainingMinutes} 分钟`}`),
						row.idleWakeAt && h('div', { key: 'idle', style: S.msg }, `预计 ${clock(row.idleWakeAt)} 自动醒来`),
						h('div', { key: 'queue', style: S.msg }, `缓冲 ${row.queued} · 宿主接收 ${row.admitted} · 已读取 ${row.consumed}`),
					]),
					h('button', { key: 'stop', style: S.btn, disabled: busy, onClick: () => stop(row) }, '结束活动'),
				])),
				h('div', { key: 'quota', style: { ...S.title, marginTop: 16 } }, '全实例共享额度 · 剩余 / 上限'),
				budget?.ok ? h('div', { key: 'limits', style: { display: 'grid', gap: '0 18px', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 210px), 1fr))' } },
					budget.resources.map(({ kind, limits }) => h('div', { key: kind, style: divider }, [
						h('strong', { key: 'label', style: { fontSize: 13 } }, resources[kind]),
						...limits.map(limit => h('div', { key: limit.span, style: { ...S.row, ...S.msg, justifyContent: 'space-between' } }, [
							h('span', { key: 'window' }, limit.span === 60000 ? '每分钟' : limit.span === 3600000 ? '每小时' : '24 小时'),
							h('span', { key: 'left' }, limit.cap ? `${limit.remaining} / ${limit.cap}` : '额度已关闭'),
						])),
						limits.every(limit => limit.cap) && limits.some(limit => limit.retryAt) && h('div', { key: 'retry', style: S.msg },
							`${clock(Math.max(...limits.map(limit => limit.retryAt || 0)))} 恢复可用额度`),
					]))) : h('div', { key: 'error', role: 'alert', style: S.msg }, budget?.reason || '额度暂不可用'),
				h('details', { key: 'history', style: divider }, [
					h('summary', { key: 'head', style: { ...S.title, cursor: 'pointer' } }, `最近活动 (${history.length})`),
					...history.map((row, index) => h('div', { key: index, style: { ...S.msg, paddingBlock: 4 } },
						`${clock(row.at)} · ${chat(row.chatKey)} · ${row.action} · ${results[row.result] || '已结束'}`)),
				]),
			])
		}

		function PersonaPanel({ status, call, run, busy, setMsg, setConfirmBox }) {
			const { current, personas = [] } = status.persona || {}
			const [expanded, setExpanded] = react.useState(false)
			const [preview, setPreview] = react.useState(null)
			const [loading, setLoading] = react.useState(false)
			const [error, setError] = react.useState('')
			const inspect = async name => {
				setLoading(true); setPreview(null); setError(''); setMsg('')
				try {
					const result = await call('persona', { op: 'preview', name })
					if (!result?.ok || !result.revision) throw new Error(result?.error || '无法读取人设')
					setPreview(result)
				} catch (error) { setError(error.message) } finally { setLoading(false) }
			}
			const confirm = () => setConfirmBox({ title: '切换人格', lines: [`${current || '未设置'} → ${preview.name}`,
				'下一条消息起生效，保留当前对话。', ...(preview.missing.length ? ['配套文件不齐，工作区可能保留旧版文件。'] : [])],
				okLabel: '确认切换', onOk: () => run('切换人格', async () => {
					const result = await call('persona', { op: 'switch', name: preview.name, revision: preview.revision })
					if (result.ok) { setPreview(null); setExpanded(false) }
					return result
				}) })
			const pre = { whiteSpace: 'pre-wrap', font: 'inherit', fontSize: 13, padding: 12, background: 'rgba(127,127,127,.07)', maxHeight: 260, overflow: 'auto' }
			const stale = preview && preview.current !== current
			return h('section', { 'aria-label': '人设版本', style: { marginBlock: 7 } }, [
				h('div', { key: 'hd', style: { ...S.row, gap: 12, paddingBlock: 8 } }, [
					h('div', { key: 'active', style: { flex: '1 1 170px', minWidth: 0 } }, [
						h('span', { key: 'label', style: { ...S.msg, marginRight: 10 } }, '当前人格'),
						h('strong', { key: 'name', style: { fontSize: 16 } }, current || '未设置'),
					]),
					h('button', { key: 'toggle', type: 'button', className: 'qq-inline', style: { ...(expanded ? S.btn : S.tabOn), minHeight: 34, minWidth: 104, justifyContent: 'center' },
						'aria-expanded': expanded, disabled: busy || loading || !personas.length,
						onClick: () => { setExpanded(!expanded); setPreview(null); setError('') } }, [icon(expanded ? 'X' : 'ArrowLeftRight'), expanded ? '收起列表' : '切换人格']),
				]),
				!personas.length && h('div', { key: 'empty', style: S.msg }, '暂无可用的人设版本'),
				expanded && h('div', { key: 'choices', style: { ...S.row, maxHeight: 180, overflowY: 'auto', padding: 4 } }, personas.map(p => h('button', {
					key: p.name, type: 'button', style: { ...(p.name === preview?.name ? S.tabOn : S.btn), overflowWrap: 'anywhere', whiteSpace: 'normal', maxWidth: '100%' },
					'aria-label': `预览人设 ${p.name}`, 'aria-pressed': p.name === preview?.name, disabled: busy || loading, onClick: () => inspect(p.name),
				}, p.name === current ? `${p.name}（使用中）` : p.name))),
				loading && h('p', { key: 'wait', role: 'status' }, '正在读取人设'),
				error && h('p', { key: 'error', role: 'alert' }, error),
				preview && h('div', { key: 'preview' }, [
					h('div', { key: 'actions', style: { ...S.row, marginTop: 10 } }, [
						h('strong', { key: 'name', style: { flex: '1 1 145px', minWidth: 0 } }, `预览 · ${preview.name}`),
						h('button', { key: 'close', style: S.btn, onClick: () => setPreview(null) }, '关闭预览'),
						preview.name !== current && h('button', { key: 'switch', style: S.tabOn, disabled: busy || stale || !preview.body.trim(), onClick: confirm }, '切换到此版本'),
					]),
					stale && h('p', { key: 'stale', role: 'alert' }, '当前人格已变更，请重新预览。'),
					h('div', { key: 'words' }, `唤醒词 · ${preview.wake.join('、') || '无专属唤醒词'}`),
					h('details', { key: 'lines' }, [h('summary', { key: 'label' }, `专属句池 ${preview.lineCount} 句 · 共享底池 ${preview.baseCount} 句`), h('pre', { key: 'pre', style: pre }, preview.lines || '继承底池')]),
					preview.missing.length > 0 && h('p', { key: 'warn', role: 'status' }, '缺少' + preview.missing.map(key => ({ lines: '专属句池', wake: '唤醒词', baseLines: '共享底池' })[key]).join('、') + '，原投递文件可能保留。'),
					h('pre', { key: 'body', style: pre }, preview.body || '人设正文为空'),
				]),
			])
		}

		function ActivitySummary({ status }) {
			const days = status.replyDaily || []
			const today = days[0] || {}
			const average = row => row.sent ? `${(row.elapsedMs / row.sent / 1000).toFixed(2)} 秒` : '暂无'
			const metrics = [['今日入站', today.incoming || 0], ['主动尝试', today.proactive || 0], ['已确认回复', today.sent || 0], ['平均首回', average(today)]]
			const states = { submitting: '提交中', queued: '等待处理', running: '进行中', sending: '发送中', cancelled: '已取消', failed: '未完成', sent: '已完成', delivery_unknown: '投递未确认', submission_unknown: '接单未确认' }
			const jobs = status.mediaJobs || []
			const active = jobs.filter(job => ['提交中', '等待处理', '进行中', '发送中'].includes(states[job.state] || job.state))
			return h('section', { 'aria-label': '运行摘要' }, [
				h('dl', { key: 'stats', className: 'qq-metrics' },
					metrics.map(([k, v]) => h('div', { key: k }, [h('dt', { key: 'label' }, k), h('dd', { key: 'value' }, v)]))),
				h('details', { key: 'days' }, [h('summary', { key: 'label' }, '按日统计 · 北京时间'), ...days.map(row => h('div', { key: row.day, style: { ...S.msg, paddingBlock: 5 } },
					`${row.day} · 入站 ${row.incoming} · 未唤醒 ${row.notWoken} · 门禁拦截 ${row.gated} · 主动起念 ${row.proactive} · 已确认回复 ${row.sent} · 平均首回 ${average(row)} · QQ 工具 ${row.tools} 次，失败 ${row.failedTools} 次`))]),
				h('details', { key: 'jobs', open: active.length > 0 }, [h('summary', { key: 'label' }, `后台任务 · ${active.length} 项进行中`),
					jobs.length ? jobs.map(job => h('div', { key: `${job.label}-${job.id}`, style: S.row }, `${new Date(job.at).toLocaleTimeString('zh-CN')} · ${job.label} · ${job.id} · ${states[job.state] || job.state}`)) : h('p', { key: 'empty', style: S.msg }, '暂无后台任务')]),
			])
		}

		const destinations = {
			adminQq: ['adminQq', '群设置'], onebot: ['onebot.wsUrl', '连接设置'], persona: ['persona-version.enabled', '人设版本'],
			imagegen: ['imagegen.enabled', '生图设置'], toneGuard: ['tone-guard.enabled', '语气守卫'],
			videoRead: ['video-read.enabled', '群视频'], videoLink: ['video-link-read.enabled', '视频链接'],
			videoWander: ['video-wander.enabled', '观看设置'], linkParser: ['link-parser.enabled', '链接解析'],
			tts: ['voice.ttsEnabled', '语音输出'], sing: ['voice.singEnabled', '唱歌设置'],
			longMemory: ['long-memory.groupsMode', '记忆设置'], stickers: ['stickers.enabled', '表情包'],
			qzone: ['qzone.nudgeTo', '空间日记'], historyImages: ['media-context.enabled', '历史图片'],
		}
		function Checklist({ title, items, setup, schema, navigate, run, call, busy, stale }) {
			const problems = items.filter(item => setup ? item.required !== false && !item.ok : item.state === 'unavailable').length
			const summary = setup ? (problems ? `缺少 ${problems} 个必填项` : '必填项已就绪')
				: `${items.filter(item => item.state === 'on').length} 项开启，${items.filter(item => item.state === 'off').length} 项关闭，${problems} 项异常`
			return h('section', { 'aria-label': title }, [
				h('div', { key: 'head', className: 'qq-heading' }, [h('h3', { key: 'title' }, title),
					items.length > 0 && h('span', { key: 'summary', style: problems || stale ? { color: 'var(--qq-warn)' } : {} }, stale ? '上次检查结果' : summary)]),
				!items.length ? h('p', { key: 'empty', style: S.msg }, '暂无检查结果') : h('ul', { key: 'list', className: 'qq-checks' }, items.map(item => {
					const state = setup ? item.ok ? 'on' : item.required === false ? 'off' : 'warn'
						: item.state === 'unavailable' ? 'warn' : item.state
					const label = setup ? { on: '就绪', off: '未启用', warn: '待处理' }[state] : { on: '开启', off: '关闭', warn: '异常' }[state]
					const action = !stale && setup && !item.ok && WIZARD_ACTIONS[item.id]
					const [key, link] = destinations[item.id] || []
					const control = key && schema.controls.find(c => c.key === key)
					const name = item.label.replace(/（可选）$/, '')
					const needsService = state === 'warn' && ['videoRead','videoLink','videoWander','linkParser'].includes(item.id)
					const target = needsService ? schema.controls.find(c => c.key === 'sidecar-control.autoStart') || control : control
					return h('li', { key: item.id }, [
						h('div', { key: 'name' }, [name, setup && item.required === false && h('small', { key: 'optional' }, '可选')]),
						h('span', { key: 'status', className: 'qq-state', 'data-state': stale ? 'off' : state }, stale ? '待确认' : label),
						h('div', { key: 'hint', className: 'qq-explain' }, [stale && item.id === 'onebot' ? '等待重新连接' : item.hint, action && h('button', { key: 'action', className: 'qq-plain', style: { marginLeft: 10 },
							disabled: busy, onClick: () => run(action.label, () => call('action', { id: action.id })) }, action.label)]),
						h('div', { key: 'link', className: 'qq-links' }, target ? h('button', { type: 'button', disabled: busy,
							'aria-label': `设置${name}`, title: [groupLabel(target.group), target.section].filter(Boolean).join(' / '),
							onClick: () => navigate(target) }, [target !== control ? '侧车运维' : link, icon('ChevronRight', 14)]) : null),
					])
				})),
			])
		}

		function TabOverview(props) {
			const { status, busy, run, call } = props
			const health = status.health || {}
			const svc = status.services || {}
			const meta = status.meta || null
			const onboarding = Array.isArray(status.onboarding) ? status.onboarding : []
			// 功能自检（2026-11-25）：哪些功能真的用上了、没用的去哪配
			const features = Array.isArray(status.features) ? status.features : []
			const fmtCheck = (ts) => { try { return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false }) } catch { return '' } }
			const connected = health.onebotLinked && !health.onebotStale
			const online = (key, text, ok) => h('span', { key, className: 'qq-state', 'data-state': ok == null ? 'off' : ok ? 'on' : 'warn' }, text)
			return h('div', null, [
				meta?.configReady === false && h('div', { key: 'pending', className: 'qq-notice', role: 'alert' }, '必填项尚未配置完整，暂时无法连接。'),
				!props.stale && connected && health.qqLoggedIn === false && h('div', { key: 'offline', className: 'qq-notice', role: 'alert' },
					`QQ 已掉线，请在协议端重新登录。${health.qqLoginError || ''}`),
				h('div', { key: 'health', className: 'qq-online' }, [
					props.stale ? online('stale', '连接状态待确认', false) : [
						online('dsh', health.dshLinked ? 'DSH 已连接' : 'DSH 断开', health.dshLinked),
						online('onebot', connected ? 'OneBot 在线' : 'OneBot 未连接', connected),
						online('qq', !connected ? 'QQ 状态未知' : health.qqLoggedIn == null ? 'QQ 检查中' : health.qqLoggedIn ? 'QQ 已登录' : 'QQ 未登录', connected ? health.qqLoggedIn : null),
					],
					h('span', { key: 'lines', style: { ...S.msg, marginRight: 'auto' } }, props.loadingSettings
						? h('span', { className: 'qq-loading', role: 'status' }, '正在加载设置…')
						: `${status.lines?.mapped ?? 0} 个会话`),
					h('button', { key: 'check', className: 'qq-plain', disabled: busy, title: health.qqLoginCheckedAt ? `最近检查 ${fmtCheck(health.qqLoginCheckedAt)}` : '检查 QQ 登录',
						onClick: () => run('检查 QQ 登录', () => call('action', { id: 'onebot-check' })) }, [icon('RefreshCw', 14), '检查 QQ 登录']),
				]),
				h(PersonaPanel, { key: 'versions', ...props }),
				h(Checklist, { key: 'setup', ...props, setup: true, title: '初始配置', items: onboarding }),
				status.checksFailed
					? h('p', { key: 'checks', className: 'qq-notice', role: 'status' }, '功能自检暂时不可用，将自动重试。')
					: status.checksPending
					? h(LoadingSection, { key: 'checks', title: '功能自检', checking: true })
					: h(Checklist, { key: 'checks', ...props, title: '功能自检', items: features }),
				h('div', { key: 'runtime', className: 'qq-heading', style: { border: 0, paddingBottom: 0 } }, h('h3', null, '运行记录')),
				h(ActivitySummary, { key: 'summary', status }),
				h(RecentReplies, { key: 'reply-trace', rows: status.recentReplies || [], archive: status.chatArchive,
					stats: status.privateEndStats, series: status.privateSeriesStats, observation: status.privateObservationStats }),
				meta && h('details', { key: 'meta', style: { paddingBottom: 18 } }, [
					h('summary', { key: 'title' }, `版本与目录信息 · v${meta.version || '?'}`),
					...Object.entries(svc).map(([name, value]) => h('div', { key: name, style: S.msg }, `${name}  ${value}`)),
					h('div', { key: 'paths', style: S.msg }, `数据目录  ${meta.dataDir || '未指定'}\n配置文件  ${meta.configPath || '未指定'}`),
				]),
			])
		}

		// 系统 → 运维。需二次确认的清理动作单独收起。
		function OpsTab(props) {
			const actions = (props.schema.actions || []).filter(a => !a.onGroup && a.id !== 'onebot-check')
			const renderAction = a => actionButton(a, props)
			return h('section', { style: { marginTop: 16 } }, [
				h('h3', { key: 'title', style: S.title }, '运行维护'),
				h('div', { key: 'act', className: 'qq-ops' }, actions.filter(a => !a.confirm).map(renderAction)),
				actions.some(a => a.confirm) && h('details', { key: 'cleanup', style: { marginBlock: 14, borderTop: line } }, [
					h('summary', { key: 'title' }, '清理与重置'),
					h('div', { key: 'ops', className: 'qq-ops' }, actions.filter(a => a.confirm).map(renderAction)),
				]),
			])
		}

		// 运维页和总览共用轮询结果。
		function OneBotStatus(props) {
			const { call, refresh, status, busy } = props
			const { useState } = react
			const [note, setNote] = useState('')
			const [busyLocal, setBusyLocal] = useState(false)
			const health = (status && status.health) || {}
			const nap = (status && status.onebot) || {}
			const linked = Boolean(health.onebotLinked) && !health.onebotStale
			const qqLoggedIn = nap.qqLoggedIn ?? health.qqLoggedIn ?? null
			const online = linked && qqLoggedIn === true
			const loginUnknown = linked && qqLoggedIn == null
			const loginErr = nap.qqLoginError || health.qqLoginError || ''

			const test = async () => {
				setBusyLocal(true); setNote('')
				try {
					const r = await call('action', { id: 'onebot-check' })
					setNote((r && (r.message || r.error)) || '测试完成')
					await refresh()
				} catch (e) {
					setNote('测试失败：' + e.message)
				} finally { setBusyLocal(false) }
			}

			// 连接配置由父页的「OneBot 连接」小节渲染。
			return h('div', null, [
				h('div', { style: S.group, key: 'sec' }, '连接状态'),
				h('div', { style: S.row, key: 'hd' }, [
					props.stale ? h('span', { key: 'stale', className: 'qq-notice' }, '连接状态待确认') : [
						h('span', { style: S.badge(linked), key: 'br' }, linked ? 'OneBot 在线' : 'OneBot 未连接'),
						h('span', { style: S.badge(online), key: 'qq', title: loginErr || '' },
							!linked ? 'QQ 状态未知' : online ? 'QQ 已登录' : loginUnknown ? 'QQ 检查中' : 'QQ 未登录/已掉线'),
					],
					h('button', { key: 't', style: S.btn, disabled: busy || busyLocal, onClick: test, title: '核对 OneBot 和 QQ 登录状态' }, '测试连接'),
				]),
				!props.stale && h('div', { key: 'hint', style: S.msg }, !linked
					? '请检查协议端是否启动，并核对下方的地址和令牌。'
					: online
						? ''
						: loginUnknown
							? '正在检查 QQ 登录状态…'
							: `请在协议端重新登录 QQ。${loginErr}`),
				note ? h('div', { key: 'note', style: S.msg }, note) : null,
			])
		}

		const validId = text => /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text))
		function GroupCardsBody(props) {
			const { status, busy, run, call } = props
			const [gid, setGid] = react.useState('')
			const [drafts, setDrafts] = react.useState({})
			const [filter, setFilter] = react.useState('')
			const [limit, setLimit] = react.useState(6)
			const compressionDrafts = react.useMemo(() => new Map(), [status.preset?.rulesRevision])
			const search = text => { setFilter(text); setLimit(6) }
			const id = gid.trim()
			const manage = async block => {
				if (busy || !validId(id)) return
				const result = await run(block ? '屏蔽本群' : '纳入管理', () => call('group', {
					kind: block ? 'ignore' : 'allowlist', op: block ? 'add' : 'ensure', group_id: id,
				}))
				if (result) { setGid(''); search(id) }
			}
			const g = status.groups || {}
			// 欢迎群 = *（所有未被屏蔽群）时，逐群勾选没有意义 → 禁用并指路去「入群欢迎」页
			const welcomeAll = (((status.welcome || {}).groups) || []).includes('*')
			const behaviorSelect = (grp, field, label, options = [['inherit', '跟随全局'], ['off', '关闭']]) => h('label', { key: field, style: { ...S.row, justifyContent: 'space-between', gap: 6 } }, [
				h('span', { key: 'label' }, label),
				h('select', { key: 'select', value: grp.behavior?.[field] || 'inherit', disabled: busy,
					'aria-label': `${grp.name || grp.id} ${label}`, style: { ...S.input, width: 'auto', maxWidth: '100%' },
					onChange: e => run(`保存${label}`, () => call('group', { kind: 'behavior', op: 'set', group_id: grp.id, field, value: e.target.value })),
				}, options.map(([value, text]) => h('option', { key: value, value }, text))),
			])

			// 群清单：后端 status.groupList 为准；老后端没这字段时用旧字段拼一个
			const gl = Array.isArray(status.groupList) ? status.groupList : (() => {
				const ig = (g.ignore || []).map(String)
				const lineIds = ((status.lines && status.lines.group) || []).map((k) => String(k).replace(/^group:/, ''))
				const ids = [...new Set([...ig, ...Object.keys(g.allowlist || {}), ...Object.keys(g.blocklist || {}), ...Object.keys(g.keywords || {}), ...lineIds])].filter((x) => x !== '*')
				return ids.map((id) => ({
					id, ignored: ig.includes(id), runtimeIgnored: false, welcome: false,
					allowlist: ((g.allowlist || {})[id] || []).map(String),
					blocklist: ((g.blocklist || {})[id] || []).map(String),
					keywords: (g.keywords || {})[id] || [],
					hasLine: lineIds.includes(id),
				}))
			})()

			const term = filter.trim().toLowerCase()
			const matches = term ? gl.filter(grp => String(grp.id).includes(term) || grp.name?.toLowerCase().includes(term)) : gl
			const exact = term && matches.findIndex(grp => String(grp.id) === term)
			if (exact > 0) matches.unshift(...matches.splice(exact, 1))
			const toggle = (grp, kind, label, checked, title, locked = false) => h('label', {
				key: kind, className: 'qq-inline', title,
			}, [
				h('input', { key: 'check', type: 'checkbox', checked: !!checked, disabled: busy || locked,
					'aria-label': `群 ${grp.id} ${label}`,
					onChange: () => run(label, () => call('group', { kind, op: checked ? 'remove' : 'add', group_id: grp.id })),
				}), label,
			])
			const memberList = (grp, kind, label) => {
				const key = kind + grp.id
				const members = grp[kind] || []
				const value = (drafts[key] || '').trim()
				const update = next => setDrafts(old => ({ ...old, [key]: next }))
				const action = (op, qq) => run((op === 'add' ? '加入' : '移出') + label,
					() => call('group', { kind, op, group_id: grp.id, value: qq }))
				const invalid = !!value && !validId(value)
				return h('form', { key, style: S.row, onSubmit: async e => {
					e.preventDefault()
					if (!busy && validId(value) && await action('add', value)) update('')
				} }, [
					h('span', { key: 'name', style: S.msg }, `${label} · ${members.length} 人`),
					...members.map(qq => h('span', { style: S.chip, key: qq }, [qq,
						h('button', { key: 'remove', type: 'button', className: 'qq-plain', disabled: busy,
							'aria-label': `群 ${grp.id} 移出${label} ${qq}`, onClick: () => action('remove', qq) }, icon('X', 14)),
					])),
					h('input', { key: 'input', style: S.input, placeholder: 'QQ 号', inputMode: 'numeric', disabled: busy,
						'aria-label': `群 ${grp.id} ${label} QQ 号`, 'aria-invalid': invalid, value: drafts[key] || '', onChange: e => update(e.target.value) }),
					h('button', { key: 'add', type: 'submit', style: S.btn, disabled: busy || !validId(value),
						'aria-label': `群 ${grp.id} 加入${label}` }, '添加'),
					invalid && h('span', { key: 'invalid', role: 'alert', className: 'qq-notice' }, '请输入有效的数字 QQ 号'),
				])
			}

			return h('div', null, [
				h('div', { key: 'gmanage' }, [
					h('div', { style: S.row, key: 'title' }, [
						h('h3', { key: 'heading', style: { marginRight: 'auto' } }, '群聊管理'),
						h('input', { key: 'filter', type: 'search', style: { ...S.input, width: 162 }, value: filter,
							placeholder: '按群名或群号筛选', 'aria-label': '筛选群聊', onChange: e => search(e.target.value) }),
						h('span', { key: 'count', style: S.msg, role: 'status' }, term ? `${matches.length} / ${gl.length} 群` : `共 ${gl.length} 群`),
					]),
					h('form', { style: S.row, key: 'add', onSubmit: e => { e.preventDefault(); manage(false) } }, [
						h('input', { key: 'gid', style: S.input, placeholder: '群号', inputMode: 'numeric', 'aria-label': '群号', disabled: busy,
							'aria-invalid': !!id && !validId(id), value: gid, onChange: e => setGid(e.target.value) }),
						h('button', { key: 'include', type: 'submit', style: S.btn, disabled: busy || !validId(id), title: '添加群卡片，保留现有权限' }, '纳入管理'),
						h('button', { key: 'ignore', type: 'button', style: S.btn, disabled: busy || !validId(id), onClick: () => manage(true),
							title: '忽略本群的全部消息，可在群卡片取消屏蔽' }, '直接屏蔽'),
						id && !validId(id) && h('span', { key: 'invalid', role: 'alert', className: 'qq-notice' }, '请输入有效的数字群号'),
					]),
					h('div', { style: { ...S.msg, marginBlock: 8 }, key: 'hint' }, '白名单留空不限制唤醒，填写后仅名单成员和主人可唤醒。黑名单优先，成员不能直接唤醒，消息不写入本地留档，群历史与引用仍可见。'),
					!matches.length
						? h('div', { style: S.msg, key: 'none' }, term ? '没有匹配的群，请更换群名或群号。' : '输入群号即可添加群卡片。')
						: matches.slice(0, limit).map((grp) => h('div', {
							key: `g${grp.id}`,
							style: { borderTop: line, paddingBlock: 14, marginBottom: 8 },
						}, [
							// 标题行：只有群名 + 状态徽章（按钮不再放这行，位置就不会随群名长短漂移）
							h('div', { style: S.cardHd, key: 'hd' }, [
								h('span', { key: 'id', style: { fontWeight: 600 } }, grp.name ? `群 ${grp.name}（${grp.id}）` : `群 ${grp.id}`),
								h('span', { key: 'ln', style: S.badge(!!grp.hasLine) }, grp.hasLine ? '已接入' : '无会话'),
								grp.ignored ? h('span', { key: 'ig', style: S.badge(false) }, '已屏蔽') : null,
								grp.runtimeIgnored ? h('span', { key: 'rt', style: S.badge(false), title: '运行时屏蔽（只在内核内存里，不写配置）' }, '运行时屏蔽') : null,
							]),
							h('div', { style: S.cardCtl, key: 'ctl' }, [
								toggle(grp, 'ignore', '屏蔽本群', grp.ignored, '忽略本群的全部消息'),
								toggle(grp, 'spont', '允许主动接话', grp.spont, '在「主动接话」设置频率和风格'),
								toggle(grp, 'welcome', '允许入群欢迎', welcomeAll || grp.welcome,
									welcomeAll ? '请先在「入群欢迎」移除 *，再逐群设置' : '有新成员入群时发送欢迎消息', welcomeAll),
								h('button', { key: 'rst', type: 'button', style: S.btn, disabled: busy || !grp.hasLine,
									title: grp.hasLine ? '归档当前会话，下一条消息开启新会话' : '该群还没有会话',
									onClick: () => props.setConfirmBox({ title: '重置本群对话？',
										lines: [`群 ${grp.name || ''}（${grp.id}）`, '当前会话将归档，下一条消息开启新会话。'],
										okLabel: '确认重置', onOk: () => run('重置本群对话', () => call('action', { id: 'reset-session', chat: 'group:' + grp.id })) }),
								}, '重置本群对话'),
							]),
							status.preset?.mode === 'byType' && h(GroupCompression, {
								key: 'compress-' + status.preset.rulesRevision, grp, preset: status.preset, run, call, busy, drafts: compressionDrafts,
							}),
							status.preset?.mode === 'unified' && h('div', { key: 'uniform', style: S.msg }, '上下文压缩使用统一设置，可在「QQ 专用预设」开启分类。'),
							grp.behavior ? h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 214px), 1fr))', gap: '2px 22px', marginBlock: 10 }, key: 'behavior' }, [
								behaviorSelect(grp, 'proactive', '主动接话档位', [['inherit', '跟随全局'], ['topic', '仅热聊接话'], ['off', '不主动接话']]),
								behaviorSelect(grp, 'experience', '冷场经历分享'),
								behaviorSelect(grp, 'historyImages', '历史看图'),
								behaviorSelect(grp, 'memory', '长期记忆', [['inherit', '跟随全局'], ['manual', '仅手动'], ['off', '关闭']]),
								behaviorSelect(grp, 'freeTime', '自由时间'),
								behaviorSelect(grp, 'tts', '语音输出'),
								behaviorSelect(grp, 'sing', '唱歌'),
								behaviorSelect(grp, 'sticker', '表情包发送'),
								behaviorSelect(grp, 'image', '生图'),
							]) : null,
							memberList(grp, 'allowlist', '白名单'),
							memberList(grp, 'blocklist', '黑名单'),
						])),
					limit < matches.length && h('button', { key: 'more', style: S.btn, type: 'button',
						onClick: () => setLimit(n => n + 6) }, `显示更多群聊（还有 ${matches.length - limit} 个）`),
				]),
			])
		}

		// 群聊页展开「入群欢迎」小节后才读取图片池。
		function WelcomeBody(props) {
			const { status, busy, run, call, setBusy, setMsg, setConfirmBox } = props
			const { useState, useEffect, useCallback, useRef } = react
			const w = (status && status.welcome) || {}
			const [pool, setPool] = useState(null)     // {ok,dir,exists,count,images:[{name,size,mtime}]}
			const [note, setNote] = useState('')       // 读图片池失败时的提示
			const [gid, setGid] = useState('')         // 测试目标群
			const [busyPool, setBusyPool] = useState(false)
			const alive = useRef(true)

			const loadPool = useCallback(async () => {
				setBusyPool(true); setNote('')
				try {
					const r = await call('action', { id: 'welcome-images' })
					if (r && r.ok === false) throw new Error(r.error || r.message || '读取失败')
					if (alive.current) setPool(r || {})
				} catch (e) {
					if (alive.current) setNote(`读取图片池失败：${e.message}`)
				} finally { if (alive.current) setBusyPool(false) }
			}, [call])

			useEffect(() => {
				alive.current = true
				loadPool()
				return () => { alive.current = false }
			}, [loadPool])

			// 测试：先预演拿 previewLines → 二次确认 → 带 confirm:true 真发（跟运维危险动作同一套）
			const doTest = () => {
				if (!gid) return
				setBusy(true); setMsg('')
				call('action', { id: 'welcome-test', group_id: gid }).then((p) => {
					if (p && p.ok === false) throw new Error(p.error || p.message || '预演失败')
					setConfirmBox({
						title: '确认发送测试欢迎？',
						lines: (p && p.previewLines && p.previewLines.length)
							? p.previewLines
							: [ (p && p.message) || '（预演没有输出）' ],
						okLabel: '确认发送',
						onOk: () => run('测试入群欢迎', () => call('action', { id: 'welcome-test', group_id: gid, confirm: true })),
					})
				}).catch((e) => setMsg(`测试入群欢迎 ✗ ${e.message}`))
					.finally(() => setBusy(false))
			}

			const gl = Array.isArray(status && status.groupList) ? status.groupList : []
			const wGroups = Array.isArray(w.groups) ? w.groups.map(String) : []
			const nameOf = (id) => {
				const hit = gl.find((g) => String(g.id) === id)
				return hit && hit.name ? hit.name : id
			}
			const dirText = (pool && pool.dir) || w.imageDir || '（未知目录）'
			const fmtSize = (n) => (typeof n === 'number' && Number.isFinite(n))
				? (n < 1024 ? n + ' B' : (n / 1024).toFixed(1) + ' KB')
				: '?'
			const images = Array.isArray(pool && pool.images) ? pool.images : []
			const exists = pool ? (pool.exists !== false) : true
			const modeText = w.mode === 'model' ? '模型生成' : (w.mode === 'fixed' ? '固定文案' : (w.mode || '?'))

			return h('div', null, [
				h('div', { style: S.msg, key: 'note' },
					'有人入群时自动发一条欢迎（看图池里随机挑一张图一起发）。'
					+ '哪个群生效在「群聊」页每张群卡片勾「允许入群欢迎」；整群屏蔽沿用「屏蔽本群」。'),
				// ═══ 状态行（只读）：总开关 / 模式 / 开了几个群 / 后端提示 ═══
				h('div', { style: S.row, key: 'st' }, [
					h('span', { key: 'e', style: S.badge(!!w.enabled) }, `总开关 ${w.enabled ? '开' : '关'}`),
					h('span', { key: 'm' }, `模式：${modeText}`),
					h('span', { key: 'c' }, `已开启的群：${wGroups.length} 个`),
					w.error ? h('span', { key: 'err', style: { color: '#b3261e', fontSize: 12 } }, `后端提示：${w.error}`) : null,
				]),
				wGroups.length
					? h('div', { style: S.row, key: 'wg' }, [
						h('span', { key: 'l', style: S.label }, '已开启入群欢迎的群'),
						...wGroups.map((id) => h('span', { key: 'g' + id, style: S.chip, title: id }, nameOf(id))),
					])
					: null,

				// ═══ 图片池（后端扫 imageDir；不进 schema，只能按需拉）═══
				h('div', { key: 'pool' }, [
					h('div', { style: S.group, key: 't' }, '图片池（欢迎时随机挑一张）'),
					h('div', { style: S.row, key: 'hd' }, [
						h('span', { key: 'n', style: S.label }, pool ? `共 ${pool.count ?? images.length} 张` : (busyPool ? '读取中…' : '（还没读到）')),
						h('span', { key: 'd', style: { fontSize: 12, opacity: .6, wordBreak: 'break-all' } }, `目录 ${dirText}`),
						h('button', { key: 'rf', style: S.btn, disabled: busy || busyPool, onClick: loadPool, title: '重新扫描图片池目录（新放进来的图要刷新才显示）' }, '刷新'),
					]),
					note ? h('div', { key: 'ne', style: S.msg }, note) : null,
					!exists
						? h('div', { key: 'none', style: S.msg }, `目录不存在，把图片放进 ${dirText} 后点「刷新」。`)
						: images.length === 0
							? h('div', { key: 'empty', style: S.msg }, pool ? '目录里还没有图片（放进去后点「刷新」）。' : '')
							: h('div', { key: 'list', style: { marginTop: 4, maxHeight: 220, overflow: 'auto' } }, images.map((img) => h('div', {
								key: 'i' + img.name,
								style: { display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 12, padding: '2px 0' },
								title: img.mtime ? new Date(img.mtime).toLocaleString('zh-CN') : '',
							}, [
								h('span', { key: 'n', style: { flex: '1 1 auto', wordBreak: 'break-all' } }, img.name),
								h('span', { key: 's', style: { opacity: .6, whiteSpace: 'nowrap' } }, fmtSize(img.size)),
							]))),
				]),

				// ═══ 测试（预演 → 二次确认 → 真发）═══
				h('div', { key: 'test' }, [
					h('div', { style: S.group, key: 't' }, '测试（先预演，确认后才真发到群）'),
					h('div', { style: S.row, key: 'ctl' }, [
						h('select', {
							key: 'g', style: Object.assign({}, S.input, { width: 240 }), value: gid,
							disabled: busy || !gl.length, onChange: (e) => setGid(e.target.value),
						}, [
							h('option', { key: 'ph', value: '' }, gl.length ? '选择测试群…' : '（没有可选的群）'),
							...gl.map((g) => h('option', { key: String(g.id), value: String(g.id) }, `${g.name || '未命名'} (${g.id})`)),
						]),
						h('button', { key: 'go', style: S.btn, disabled: busy || !gid, onClick: doTest, title: '在选中的群里发一条测试欢迎（走真实发送链路）' }, '发送测试欢迎'),
					]),
					h('div', { style: S.msg, key: 'hint' }, '确认后会向选中的群发送一条真实欢迎消息。'),
				]),
			])
		}

		// ═══════════ 标签页③：主动接话（没人叫时偶尔接一句 + 回话风格；进阶项折叠）═══════════
		// 给一般用户看的：三档按钮 + 几个概率 + 一行"最近接没接"的状态；语境权重等进阶项收在「高级」按钮里。
		const REPLY_PRESETS = [
			{ id: 'quiet', label: '安静', hint: '每小时最多主动接话 1 次；只在特别值得接的时候开口' },
			{ id: 'semi', label: '适中（推荐）', hint: '每小时最多 3 次；看群里聊得合适才接' },
			{ id: 'active', label: '活泼', hint: '每小时最多 6 次；更容易在普通聊天里接话' },
		]
		function ReplyModeTab(props) {
			const { schema, status, busy, run, call } = props
			const all = schema.controls.filter(c => c.group === '主动接话')
			const basic = groupControls(all.filter(c => !c.advanced))
			const advanced = all.filter(c => c.advanced)
			// 带小节的进阶项也必须在点开「高级」后一次性可见。
			const advancedRows = () => {
				const { plain, sections } = groupControls(advanced)
				return [
					...plain.map(c => ctrlRow(c, props)),
					...[...sections].map(([name, rows]) => h('div', { key: name, style: { marginTop: 8 } }, [
						h('div', { key: 'hd', style: S.group }, `${name} · 共 ${rows.length} 项`),
						...rows.map(c => ctrlRow(c, props)),
					])),
				]
			}
			const reply = (status && status.reply) || null
			const fmtTime = (ts) => { try { return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false }) } catch { return '?' } }
			const groups = (reply && Array.isArray(reply.groups)) ? reply.groups : []
			return h('div', null, [
				reply?.pause?.unavailable && h('div', { key: 'paused-error', role: 'alert' }, '临时安静状态不可用，主动接话已暂停'),
				...(reply?.pause?.active || []).map(({ chatKey, until }) => h('div', { key: chatKey, style: S.msg },
					`${chatKey.replace('group:', '群 ').replace('private:', '私聊 ')} · 临时安静至 ${new Date(until).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}（北京时间）`)),
				h('div', { style: S.title, key: 'pt' }, '主动接话频率'),
				h('div', { style: S.row, key: 'presets' }, REPLY_PRESETS.map((m) => h('button', {
					key: m.id, style: S.btn, disabled: busy, title: m.hint,
					onClick: () => run(`主动接话 → ${m.label}`, () => call('action', { id: 'reply-preset', preset: m.id })),
				}, m.label))),
				h('div', { style: S.msg, key: 'ph' },
					reply && reply.enabled
						? `当前：每小时最多 ${reply.hourlyMax} 次 · 实际间隔 ≥ ${Math.round((reply.minGapMs || 0) / 60000)} 分钟 · 语境门槛 ${Math.round((reply.threshold || 0) * 100)} 分`
						: '主动接话已关闭'),
				...basic.plain.map(c => ctrlRow(c, props)),
				...[...basic.sections].map(([name, rows]) => h(Fold, {
					key: 'sec:' + name, title: name, busy, hint: `共 ${rows.length} 项`,
					children: () => rows.map(c => ctrlRow(c, props)),
				})),
				h(Fold, { key: 'advanced', title: '高级', busy, hint: `共 ${advanced.length} 项`, children: advancedRows }),
				...actsForPage(schema, '主动接话').map(a => h('div', { style: S.row, key: 'act:' + a.id }, actionButton(a, props))),
				reply ? h('div', { key: 'st' }, [
					h('div', { style: S.group, key: 'stg' }, '最近状态'),
					groups.length
						? groups.map((g) => h('div', { style: S.row, key: 'sg' + g.groupId }, [
							h('span', { style: S.label, key: 'l' }, `群 ${g.groupId}`),
							h('span', { key: 'v', style: S.msg },
								`本小时 ${g.used}/${g.max} 次`
								+ (g.lastAt
									? ` ｜ 上次 ${fmtTime(g.lastAt)} ${g.lastSent === true ? '已接话' : (g.lastSent === false ? '模型判断没接' : '')}`
									: ' ｜ 还没触发过')),
						]))
						: h('div', { style: S.msg, key: 'empty' }, '暂无允许主动接话的群。'),
					(reply.recent && reply.recent.length)
						? h('div', { style: S.msg, key: 'recent' }, '最近：' + reply.recent
							.map((r) => `${fmtTime(r.at)} 群${r.groupId} ${r.sent ? '已接' : '没接'}${r.reason === 'silence' ? '（冷场找话）' : ''}`)
							.join('；'))
						: null,
				]) : null,
			])
		}

		// ═══════════ 标签页④：子插件（8 个模块化业务子插件管理）═══════════
		function TabPlugins(props) {
			const { schema, busy, run, call } = props
			const list = schema.subPlugins || schema.modules || []
			return h('div', { key: 'subp' }, [
				h('div', { style: S.title, key: 'gt' }, `子插件  ${list.filter(p => p.on).length} / ${list.length} 已启用`),
				list.length === 0
					? h('div', { style: S.msg, key: 'empty' }, '（未读取到子插件清单）')
					: list.map((p) => h('div', {
						key: p.id,
						style: { borderTop: line, paddingBlock: 10 },
					}, [
						h('div', { style: S.row, key: 'hd' }, [
							h('span', { key: 'nm', style: Object.assign({}, S.label, { fontWeight: 550 }), title: `加载顺序 ${p.order ?? 100}` }, [p.title || p.label, h('span', { key: 'id', style: { ...S.msg, marginLeft: 8, fontWeight: 400 } }, p.id)]),
							h('span', { key: 'st', style: S.badge(!!p.on) }, p.on ? '运行中' : '已停用'),
							p.alwaysOn
								? h('span', { key: 'ao', style: { fontSize: 12, opacity: .65 } }, '基础常驻')
								: h('input', {
									key: 'tg', type: 'checkbox', 'aria-label': p.title || p.label || p.id, checked: !!p.on, disabled: busy, title: p.desc || p.hint || '',
									onChange: (e) => run(
										`子插件 ${p.id} → ${e.target.checked ? '启用' : '停用'}`,
										() => p.key ? call('set', { key: p.key, value: e.target.checked }) : call('module', { id: p.id, on: e.target.checked }),
									),
								}),
						]),
						p.desc || p.hint ? h('div', { key: 'dc', style: S.msg }, p.desc || p.hint) : null,
						p.on && p.capabilities?.fallback?.length > 0 && h('div', { key: 'fallback', style: S.msg }, p.capabilities.fallback.join('。')),
					])),
			])
		}

		// 设置分组按后端指定顺序排列。固定页由外壳添加。
		function tabDefs(schema) {
			const groups = []
			const fixed = new Set(['总览', '子插件', '配置方案', 'QQ 专用预设', '上下文监控'])
			for (const c of schema?.controls || []) {
				if (!c.group || fixed.has(c.group) || groups.includes(c.group)) continue
				groups.push(c.group)
			}
			const order = Array.isArray(schema && schema.groupOrder) ? schema.groupOrder : []
			groups.sort((a, b) => {
				const ia = order.indexOf(a)
				const ib = order.indexOf(b)
				if (ia >= 0 || ib >= 0) return (ia < 0 ? 9999 : ia) - (ib < 0 ? 9999 : ib)
				return 0
			})
			// 「其他」永远排最后（杂项汇总页，不该夹在功能页中间）
			if (groups.includes('其他')) {
				groups.splice(groups.indexOf('其他'), 1)
				groups.push('其他')
			}
			return [
				{ id: 'overview', label: '总览' },
				...groups.map((g) => ({ id: 'group:' + g, label: g, group: g })),
				{ id: 'qq-context', label: '上下文监控' },
				{ id: 'room', label: '小房间' },
				{ id: 'qq-preset', label: 'QQ 专用预设' },
				{ id: 'profiles', label: '配置方案' },
				{ id: 'plugins', label: '子插件' },
			]
		}

		const NAV = [
			{ title: '聊天', groups: ['群聊', '主动接话', '工具使用', '自由时间', '消息设置', '上下文监控', 'QQ 专用预设'] },
			{ title: '人格', groups: ['人设与语气', '记忆', '提示词', '小房间'] },
			{ title: '系统', groups: ['配置方案', '运维', '侧车运维', '其他', '子插件'] },
			{ title: '能力', groups: [] },
		]
		const categoryOf = tab => NAV.find(entry => entry.groups.includes(tab.label))?.title || '能力'

		const compactionFields = [
			['thresholdPercent', '压缩阈值', '%', 10, 90],
			['retainTokens', '近期原文', 'token', 1000, 500000],
		]
		const profileLabels = { owner: '主人私聊', private: '普通私聊', group: '普通群聊', active: '高活跃群聊' }
		const invalidPair = pair => compactionFields.find(([key, , , min, max]) =>
			!Number.isInteger(pair?.[key]) || pair[key] < min || pair[key] > max)
		const pairText = pair => pair ? pair.thresholdPercent + '% · ' + Number(pair.retainTokens).toLocaleString('en-US') + ' token' : ''

		function CompressionPair({ label, pair, change, disabled }) {
			return h('div', { style: { ...S.row, gap: '6px 14px' } }, compactionFields.map(([key, title, unit, min, max]) =>
				h('label', { key, style: { ...S.row, gap: 5, fontSize: 13 } }, [
					title,
					h('input', { key: 'number', 'aria-label': label + ' ' + title, disabled, type: 'number', min, max, step: 1,
						style: { ...S.input, width: key === 'retainTokens' ? 98 : 68 },
						value: pair[key], onChange: e => change({ ...pair, [key]: e.target.value === '' ? '' : Number(e.target.value) }) }),
					h('span', { key: 'unit', style: S.msg }, unit),
				])))
		}

		// 同一组选择用于群卡片和预设页。高活跃是手选值，任何群默认均跟随普通群聊。
		function TargetRule({ label, group, owner, value, profiles, change, disabled }) {
			const type = value === 'active' ? 'active' : value ? 'custom' : 'inherit'
			const options = [['inherit', '跟随分类'], ...(group ? [['active', '高活跃群聊']] : []), ['custom', '自定义']]
			return h('div', { style: S.row }, [
				h('select', { key: 'type', style: { ...S.input, width: 'auto' }, disabled, 'aria-label': label + ' 压缩策略', value: type,
					onChange: e => change(e.target.value === 'custom' ? { ...profiles[group ? 'group' : owner ? 'owner' : 'private'] }
						: e.target.value === 'active' ? 'active' : null) },
				options.map(([value, name]) => h('option', { key: value, value }, name))),
				type === 'custom' ? h(CompressionPair, { key: 'pair', label, disabled, pair: value, change })
					: group && h('span', { style: S.msg, key: 'pair' }, pairText(profiles[type === 'active' ? 'active' : 'group'])),
			])
		}

		function GroupCompression({ grp, preset, run, call, busy, drafts }) {
			// 筛选会暂时卸载卡片，同一版规则下保留尚未保存的编辑。
			const [draft, setValue] = react.useState(() => drafts.has(grp.id) ? drafts.get(grp.id) : grp.compaction)
			const setDraft = value => { drafts.set(grp.id, value); setValue(value) }
			const dirty = JSON.stringify(grp.compaction) !== JSON.stringify(draft)
			const save = () => run('保存本群压缩策略', () => call('preset', { op: 'target', chatKey: 'group:' + grp.id,
				value: draft, rulesRevision: preset.rulesRevision }))
			return h('div', { style: S.row }, [
				h('span', { key: 'label', style: { fontWeight: 500 } }, '上下文压缩'),
				h(TargetRule, { key: 'selection', label: '群 ' + grp.id, group: true, value: draft, profiles: preset.profiles, change: setDraft, disabled: busy }),
				dirty && h('button', { key: 'save', style: S.btn, disabled: busy || !!(draft && draft !== 'active' && invalidPair(draft)),
					onClick: save }, '保存本群策略'),
			])
		}

		function TargetRules({ rules, change, status, disabled }) {
			const [kind, setKind] = react.useState('group')
			const [id, setId] = react.useState('')
			const group = kind === 'group'
			const list = group ? status.groupList || [] : (status.lines?.private || []).map(k => ({ id: String(k).replace(/^private:/, '') }))
			const label = group ? '群号' : 'QQ 号'
			const key = kind + ':' + id
			const overrides = rules.overrides
			const exists = Object.hasOwn(overrides, key)
			const set = (chat, value) => {
				const next = { ...overrides }
				if (value === null) delete next[chat]
				else next[chat] = value
				change({ ...rules, overrides: next })
			}
			const add = active => {
				if (exists || !/^[1-9]\d{0,11}$/.test(id)) return
				set(key, active ? 'active' : { ...rules.profiles[kind] })
				setId('')
			}
			const canAdd = !disabled && !exists && /^[1-9]\d{0,11}$/.test(id)
			return h('div', { style: { paddingBlock: 8 } }, [
				h('h4', { key: 'title', style: S.title }, '指定会话'),
				h('p', { key: 'hint', style: S.msg }, '默认没有高活跃群，需手动指定。自定义优先于分类。选择「跟随分类」可取消单独设置。'),
				h('div', { style: S.row, key: 'actions' }, [
					h('select', { key: 'kind', value: kind, 'aria-label': '会话类型', style: { ...S.input, width: 86 }, disabled,
						onChange: e => { setKind(e.target.value); setId('') } }, [
						h('option', { key: 'group', value: 'group' }, '群聊'), h('option', { key: 'private', value: 'private' }, '私聊')]),
					h('input', { key: 'id', 'aria-label': label, list: 'qq-rule-ids', inputMode: 'numeric', placeholder: '选择或输入' + label,
						value: id, disabled, style: { ...S.input, width: 174 }, onChange: e => setId(e.target.value.trim()) }),
					h('datalist', { key: 'ids', id: 'qq-rule-ids' }, list.map(item => h('option', { key: item.id, value: item.id }, item.name || item.id))),
					group && h('button', { key: 'active', type: 'button', disabled: !canAdd, style: S.btn, onClick: () => add(true) }, '设为高活跃群'),
					h('button', { key: 'custom', type: 'button', disabled: !canAdd, style: S.btn, onClick: () => add(false) }, '添加自定义'),
				]),
				id && !canAdd && !disabled && h('span', { key: 'invalid', style: S.msg }, exists ? '已单独设置，请在下方修改。' : '请输入有效的' + label),
				...Object.entries(overrides).map(([chat, pair]) => {
					const [kind, id] = chat.split(':')
					const group = kind === 'group'
					const name = group && status.groupList?.find(item => String(item.id) === id)?.name
					const label = (group ? '群聊 ' : '私聊 ') + (name ? name + ' · ' : '') + id
					return h('div', { key: chat, style: { ...S.row, borderBottom: line, paddingBlock: 7 } }, [
						h('strong', { key: 'name', style: { flex: '1 1 140px' } }, label),
						h(TargetRule, { key: 'change', label, group, value: pair, profiles: rules.profiles, change: val => set(chat, val), disabled }),
					])
				}),
			])
		}
		function RuleEditor({ view, rules, change, save, status, pending, dirty }) {
			const classified = rules.mode === 'byType'
			const count = Object.values(rules.overrides).filter(item => item === 'active').length
			const invalid = Object.values(rules.profiles).some(invalidPair)
				|| Object.values(rules.overrides).some(value => value !== 'active' && invalidPair(value))
			return h('section', { 'aria-label': '会话压缩策略', style: S.card }, [
				h('h3', { key: 'head', style: S.title }, '上下文压缩'),
				h('div', { key: 'modes', style: { ...S.row, gap: 18 }, role: 'radiogroup', 'aria-label': '压缩模式' },
					[['unified', '统一设置'], ['byType', '按会话类型设置']].map(([mode, label]) =>
						h('label', { key: mode, style: S.row }, [
							h('input', { key: 'input', type: 'radio', name: 'qq-compaction', value: mode, checked: rules.mode === mode,
								disabled: pending, onChange: () => change({ ...rules, mode }) }), label,
						]))),
				view.rulesInvalid && h('p', { key: 'warning', role: 'alert', style: { color: 'var(--qq-warn)' } }, '原分类配置无效，当前使用统一参数。请检查后重新保存。'),
				h('p', { key: 'description', style: S.msg }, classified
					? '每个会话独立计算用量。达到阈值时自动总结早期内容，保留最近的对话原文。主人在群里发言时使用该群策略。'
					: '所有聊天使用下方的统一参数。已保存的分类参数和指定会话会保留，切回分类模式即可恢复。'),
				classified && h('div', { key: 'profiles' }, Object.entries(profileLabels).map(([key, label]) =>
					h('div', { key, style: { ...S.row, borderBottom: line, paddingBlock: 9 } }, [
						h('div', { key: 'name', style: { flex: '1 1 140px' } }, [
							h('strong', { key: 'title' }, label),
							key === 'active' && h('span', { key: 'count', style: { ...S.chip, marginLeft: 6 } }, '手动指定 ' + count + ' 个'),
							h('div', { key: 'default', style: S.msg }, '推荐 ' + pairText(view.recommended.profiles[key])),
						]),
						h(CompressionPair, { key: 'fields', label, pair: rules.profiles[key], disabled: pending,
							change: pair => change({ ...rules, profiles: { ...rules.profiles, [key]: pair } }) }),
					]))),
				classified && h('p', { key: 'limits', style: S.msg }, '阈值 10%–90%，原文 1,000–500,000 token。若原文预算达到模型触发量，运行时自动调低。模型单独配置优先。'),
				classified && h(TargetRules, { key: 'overrides', rules, change, status, disabled: pending }),
				invalid && h('p', { key: 'invalid', role: 'alert', style: { color: 'var(--qq-warn)' } }, '请检查比例和原文保留量，两个值都须为范围内的整数。'),
				h('div', { key: 'save', style: { ...S.row, justifyContent: 'space-between', paddingBlock: 7 } }, [
					classified && h('button', { key: 'reset', style: S.btn, disabled: pending, onClick: () => change({ ...rules, profiles: view.recommended.profiles }) }, '恢复四类推荐值'),
					h('span', { key: 'hint', style: S.msg }, dirty ? '有未保存的更改' : '当前使用' + (classified ? '分类策略' : '统一设置')),
					h('button', { key: 'apply', style: S.tabOn, disabled: pending || invalid || !dirty, onClick: save }, '保存模式与分类'),
				]),
			])
		}

		function PresetPanel({ call, status, setConfirmBox, refresh }) {
			const [view, setView] = react.useState(null)
			const [rules, setRules] = react.useState(null)
			const [draft, setDraft] = react.useState({})
			const [pending, setPending] = react.useState(true)
			const [error, setError] = react.useState('')
			const [note, setNote] = react.useState('')
			const latest = react.useRef(0)
			const request = async (op, values = {}) => {
				const epoch = ++latest.current
				setPending(true); setError(''); setNote('')
				try {
					const result = await call('preset', { op, ...values })
					if (epoch !== latest.current) return
					if (!result?.ok) throw new Error(result?.error || '未收到预设数据')
					setView(result); setDraft(result.active || {}); setRules(result.rules || null)
					if (op === 'rules') {
						setNote('已保存模式与分类，下次自动压缩检查生效')
						void refresh?.()
					} else if (op !== 'read') setNote(op === 'reset' ? '已恢复统一默认值' : '已保存统一参数')
				} catch (e) {
					if (epoch === latest.current) setError(e.message)
				} finally { if (epoch === latest.current) setPending(false) }
			}
			react.useEffect(() => {
				request('read')
				return () => { latest.current++ }
			}, [call])
			const dirty = view?.editable && compactionFields.some(([key]) => draft[key] !== view.active[key])
			const rulesDirty = rules && (view.rulesInvalid || JSON.stringify(rules) !== JSON.stringify(view.rules))
			const custom = view?.editable && compactionFields.some(([key]) => view.active[key] !== view.defaults[key])
			const invalid = invalidPair(draft)
			const confirmReset = () => setConfirmBox({ title: '恢复统一压缩默认值？',
				lines: [pairText(view.active) + ' → ' + pairText(view.defaults), '分类和指定会话设置保持不变。'],
				okLabel: '确认恢复', onOk: () => request('reset', { revision: view.revision }) })
			const binding = status?.preset
			return h('section', { 'aria-label': 'QQ 专用预设', style: { minWidth: 0, overflowWrap: 'anywhere' } }, [
				h('div', { key: 'head', className: 'qq-heading' }, [
					h('h3', { key: 'name' }, 'QQ 专用预设 · qq-chat'),
					h('button', { key: 'refresh', className: 'qq-plain', disabled: pending, title: '重新读取预设', 'aria-label': '重新读取预设',
						onClick: () => dirty || rulesDirty ? setConfirmBox({ title: '放弃未保存的修改？', lines: [], okLabel: '重新读取', onOk: () => request('read') }) : request('read') }, icon('RefreshCw')),
				]),
				h('div', { key: 'scope', style: { ...S.row, marginTop: 8 } }, ['group', 'private'].map(k =>
					h('span', { key: k, style: S.chip }, `${k === 'group' ? '群聊' : '私聊'} · ${binding?.[k] || '默认预设'}`))),
				rules && h(RuleEditor, { key: 'rules', view, rules, change: setRules, status, dirty: rulesDirty, pending: pending || dirty,
					save: () => request('rules', { rules, rulesRevision: view.rulesRevision }) }),
				view?.editable && h('form', { key: 'form', style: S.card, onSubmit: e => {
					e.preventDefault()
					if (!pending && !rulesDirty && dirty && !invalid) request('save', { revision: view.revision, ...draft })
				} }, [
					h('h3', { key: 'title' }, rules ? '统一参数与默认值' : '上下文压缩'),
					rules && h('p', { key: 'usage', style: S.msg }, rulesDirty ? '请先保存或撤销上方修改。' : rules.mode === 'byType'
						? '独立后台任务和无法识别的会话沿用此处设置。' : '当前对全部 QQ 会话生效。'),
					h('div', { key: 'mode', style: { ...S.msg, marginBlock: 6 } },
						view.retention === 'unknown' ? '模型摘要 · 未确认宿主的近期原文保留方式，以下为配置值'
							: '模型摘要 · 压缩后保留近期对话原文'),
					h(CompressionPair, { key: 'uniform', label: '统一', pair: draft, disabled: pending || !!rulesDirty,
						change: pair => { setDraft(pair); setNote('') } }),
					h('div', { key: 'values', style: S.msg }, '当前 ' + pairText(view.active) + '，默认 ' + pairText(view.defaults)),
					invalid && h('div', { key: 'invalid', role: 'alert', style: { color: 'var(--qq-warn)' } }, `${invalid[1]}须为 ${invalid[3]} 到 ${invalid[4]} 之间的整数`),
					!rules && !invalid && draft.retainTokens >= Math.floor(131072 * draft.thresholdPercent / 100)
						&& h('p', { key: 'window', style: { color: 'var(--qq-warn)' } }, '使用 128K 或更小窗口时，请调低近期保留量，使其小于压缩触发阈值。'),
					h('p', { key: 'scope', style: S.msg }, rules ? '原文保留量达到模型触发量时，本次自动压缩会将保留量临时调至触发量的一半。' : '保存后新加载的 qq-chat 会话使用新值。已加载的会话可能沿用旧值，直到重新加载。'),
					h('div', { key: 'buttons', style: { ...S.row, justifyContent: 'space-between' } }, [
						h('button', { key: 'reset', type: 'button', className: 'qq-plain', disabled: pending || !!rulesDirty || !custom, onClick: confirmReset }, [icon('RotateCcw', 14), '恢复统一默认值']),
						h('button', { key: 'save', type: 'submit', style: S.tabOn, disabled: pending || !!rulesDirty || !dirty || !!invalid }, '保存统一参数'),
					]),
				]),
				view && !view.editable && h('p', { key: 'readonly', style: S.msg }, view.retention === 'quote'
					? '当前预设在摘要中引用近期对话，近期原文保留量不生效。请在宿主预设中调整引用设置。'
					: '当前宿主或预设不支持编辑，已切换为只读。'),
				error && h('p', { key: 'error', role: 'alert', style: { color: 'var(--qq-warn)' } }, error),
				(pending || note) && h('p', { key: 'note', role: 'status', style: S.badge(!pending) }, pending ? '处理中…' : note),
				view && h('details', { key: 'source' }, [
					h('summary', { key: 's' }, '随包预设原文 · 只读'),
					h('pre', { key: 'yaml', tabIndex: 0, style: { maxHeight: 420, overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
						background: 'var(--qq-hover)', padding: 12, fontSize: 13, lineHeight: 1.6, userSelect: 'text' } }, view.source || '未找到随包预设原文'),
				]),
			])
		}

		const tokenText = value => Number.isFinite(value) ? value.toLocaleString('en-US') : '—'
		const percent = (a, b) => a != null && b > 0 ? (100 * a / b).toFixed(2) + '%' : '—'
		const timeText = t => t ? new Date(t).toLocaleString('zh-CN', { hour12: false }) : '—'
		const strategyLabel = { ...profileLabels, custom: '指定会话', unified: '统一设置', model: '模型单独设置', quote: '摘要引用' }
		const pressureState = { cold: '休眠', running: '处理中', loaded: '已加载', missing: '原会话缺失', unavailable: '读取失败', unbound: '未建会话' }
		const pressureIssue = { off: '自动压缩已关闭', budget: '模型预算不足或参数不可用', window: '模型窗口未知',
			external: '使用其他预设', preset: '未确认压缩配置' }
		const methodLabel = { meter: 'DSH 计量 · 用量校准', estimate: 'DSH 计量 · 估算', projected: '历史投影估算', empty: '空会话', unknown: '暂无可信计量' }

		// 只限制读取的等待时间。写入结果必须由服务端确认，前端不自动重试。
		async function timedRead(request, ms = 12000) {
			let timeout
			try {
				return await Promise.race([request, new Promise((_, reject) => {
					timeout = setTimeout(() => reject(new Error('连接超时，请检查 DSH 连接')), ms)
				})])
			} finally { clearTimeout(timeout) }
		}

		function ContextDetails({ row, call, openPreset, reload, onSnapshot }) {
			const [details, setDetails] = react.useState(null)
			const [view, setView] = react.useState(null)
			const [value, setValue] = react.useState(null)
			const [error, setError] = react.useState('')
			const [saving, setSaving] = react.useState(false)
			const key = row.chatKey
			react.useEffect(() => {
				let ignore = false
				const read = async () => {
					try {
						const [result, preset] = await timedRead(Promise.all([
							row.state === 'unbound' ? null : call('context', { op: 'detail', chatKey: key, refresh: true }),
							call('preset', { op: 'read' }),
						]), 20000)
						if (ignore) return
						if (row.state !== 'unbound' && (!result?.ok || result.rows?.[0]?.chatKey !== key)) {
							throw new Error(result?.error || '未能读取该会话详情，请收起后重试')
						}
						setDetails(result?.rows?.[0] || row)
						if (result?.rows?.[0]) onSnapshot(result.rows[0])
						if (!preset?.ok) throw new Error(preset?.error || '未能读取策略')
						setValue(preset.rules?.overrides[key] ?? null)
						setView(preset)
					} catch (e) { if (!ignore) setError(e.message) }
				}
				read()
				return () => { ignore = true }
			}, [key, call])
			const save = async () => {
				setSaving(true); setError('')
				try {
					const res = await call('preset', { op: 'target', chatKey: key, value, rulesRevision: view.rulesRevision })
					if (!res?.ok) throw new Error(res?.error || '策略未保存，请刷新核对')
					await reload('已保存指定会话策略')
				} catch (e) { setError(e.message) } finally { setSaving(false) }
			}
			const editing = view?.editable && view.rules?.mode === 'byType' && row.issue !== 'external'
				&& !['missing', 'unavailable'].includes(row.state)
			const changed = editing && JSON.stringify(view.rules.overrides[key] ?? null) !== JSON.stringify(value)
			const d = details || row
			const last = d.history?.last, u = d.totals
			const summary = last && last.before != null && last.after != null
				? tokenText(last.before) + ' → ' + tokenText(last.after) : '—'
			const stats = [
				['模型窗口占用', percent(d.tokens, d.capacity)], ['压缩触发量', tokenText(d.thresholdTokens)],
				['近期原文', d.quote ? '摘要引用' : tokenText(d.retainTokens)], ['计量方式', methodLabel[d.method] || pressureState[d.state]],
				['最近一次请求输入', tokenText(d.prior)], ['累计输入', tokenText(u?.input)], ['累计输出', tokenText(u?.output)],
				['缓存读取 / 占输入', tokenText(u?.read) + ' / ' + percent(u?.read, u?.input)],
				['历史摘要次数', tokenText(d.history?.summaries)], ['上次生成摘要', timeText(last?.time)],
				['替换区原文 → 摘要（估算）', summary], ['最后活动', timeText(d.updatedAt)],
			]
			return h('div', { className: 'qq-usage-extra' }, [
				details && h('dl', { key: 'values', className: 'qq-usage-meta' }, stats.map(([label, value]) =>
					h('div', { key: label }, [h('dt', { key: 'k' }, label), h('dd', { key: 'v' }, value)]))),
				!details && !error && h('div', { key: 'wait', role: 'status' }, '正在读取计量详情…'),
				d.adjusted && h('p', { key: 'fit', style: S.msg }, '原设 ' + tokenText(d.requested) + ' token 超过可用预算，本次已自动调低。'),
				d.recordedWindow && h('p', { key: 'old', style: S.msg }, '模型窗口采用最近一次请求记录。'),
				d.switching && h('p', { key: 'switch', style: S.msg }, '已按即将切换的模型重新估算。'),
				d.thresholdTokens > 0 && d.thresholdTokens < Math.floor(d.capacity * d.thresholdPercent / 100)
					&& h('p', { key: 'reserve', style: S.msg }, '原设 ' + d.thresholdPercent + '%，宿主安全余量 ' + tokenText(d.headroom)
						+ '，另扣输出预留 ' + tokenText(d.outputReserve) + '，实际触发比例 ' + percent(d.thresholdTokens, d.capacity) + '。'),
				d.source === 'model' && h('p', { key: 'model', style: S.msg }, '模型专用参数优先于此处的会话设置。'),
				d.sampledAt && h('div', { key: 'date', style: S.msg }, '读取时间 ' + timeText(d.sampledAt) + ' · 单位为 token，累计输入含缓存。'),
				editing && h('div', { key: 'edit', style: { ...S.row, marginTop: 10, borderTop: line, paddingTop: 10 } }, [
					h('strong', { key: 'label' }, '调整策略'),
					h(TargetRule, { key: 'selection', label: key, group: row.type === 'group', value, profiles: view.rules.profiles,
						owner: row.type === 'owner', change: setValue, disabled: saving }),
					h('button', { key: 'save', style: S.btn, disabled: saving || !changed || !!(value && value !== 'active' && invalidPair(value)),
						onClick: save }, saving ? '保存中…' : '保存此会话'),
				]),
				view && h('button', { key: 'all', className: 'qq-plain', onClick: openPreset }, editing ? '编辑分类和统一参数' : '查看 QQ 专用预设'),
				error && h('div', { key: 'error', role: 'alert', className: 'qq-notice' }, error),
			])
		}

		const nearLimit = row => row.thresholdTokens > 0 && row.tokens != null && row.tokens / row.thresholdTokens >= .9
		const missingReading = row => row.state !== 'unbound' && !['off', 'external'].includes(row.issue)
			&& (row.tokens == null || !row.thresholdTokens)

		function ContextRow({ row, expanded, toggle, api, disabled, pinned }) {
			const { type, chatKey, tokens, capacity, remaining, thresholdTokens: limit } = row
			const id = chatKey.split(':')[1]
			const title = row.name || (type === 'group' ? '群聊 ' : type === 'owner' ? '主人 ' : '好友 ') + id
			const fraction = limit && tokens != null ? tokens / limit : null
			const near = nearLimit(row)
			const percentText = percent(tokens, limit)
			// 进位到临界值时，显示与筛选保持一致。
			const progress = !near && percentText === '90.00%' ? '<90%'
				: fraction < 1 && percentText === '100.00%' ? '<100%' : percentText
			const color = near ? 'var(--qq-warn)' : 'var(--qq-link)'
			const reason = pressureIssue[row.issue] || (['missing', 'unbound', 'unavailable'].includes(row.state)
				? pressureState[row.state] : '暂无可信计量')
			const budget = remaining == null ? reason : remaining === 0 ? '已到触发线' : '还差 ' + tokenText(remaining) + ' token'
			const policy = strategyLabel[row.source]
			const effective = limit > 0 && limit < Math.floor(capacity * row.thresholdPercent / 100)
				? percent(limit, capacity) : row.thresholdPercent != null ? row.thresholdPercent + '%' : null
			const description = [limit || tokens != null ? pressureState[row.state] : null, row.switching && '切换模型', policy, effective,
				row.quote ? null : row.retainTokens != null ? '保留 ' + tokenText(row.retainTokens) + (row.adjusted ? '（已调低）' : '') : null]
			return h('article', { className: 'qq-usage-row', 'aria-label': title, style: { '--meter': color } }, [
				h('div', { key: 'main', className: 'qq-usage-main' }, [
					h('div', { key: 'identity' }, [
						h('span', { key: 'name', title, className: 'qq-usage-name' }, title),
						h('small', { key: 'caption' }, [type === 'group' ? '群聊' : profileLabels[type], row.name && id].filter(Boolean).join(' · ')),
						h('div', { key: 'policy', style: { fontSize: 13, marginTop: 3 } }, description.filter(Boolean).join(' · ')),
					]),
					h('div', { key: 'progress', className: 'qq-usage-progress' }, [
						h('div', { key: 'head', style: { ...S.row, justifyContent: 'space-between', padding: 0 } }, [
							h('strong', { key: 'left', style: { color: near ? color : 'inherit', fontWeight: 550 } }, budget),
							fraction != null && h('span', { key: 'pct', style: { color } }, progress),
						]),
						h('div', { key: 'track', className: 'qq-usage-track', role: fraction != null ? 'progressbar' : undefined,
							'aria-label': title + ' 压缩进度', 'aria-valuemin': 0, 'aria-valuemax': 100,
							'aria-valuetext': fraction == null ? undefined : progress, 'aria-valuenow': fraction == null ? undefined : Math.min(100, fraction * 100) },
						fraction != null && h('div', { style: { width: Math.min(100, fraction * 100) + '%' } })),
						h('small', { key: 'context' }, (['estimate', 'projected'].includes(row.method) ? '估算占用 ' : '占用 ')
							+ tokenText(tokens) + ' / ' + tokenText(capacity) + ' · 触发量 ' + tokenText(limit)),
					]),
					h('button', { key: 'more', style: S.btn, disabled, 'aria-expanded': expanded, 'aria-label': title + (expanded ? ' 收起详情' : ' 查看详情'),
						onClick: toggle }, expanded ? '收起' : '详情与策略'),
				]),
				pinned && h('div', { key: 'pinned', role: 'status', style: S.msg }, '此会话不符合当前筛选，收起后隐藏。'),
				expanded && h(ContextDetails, { key: 'details', row, ...api }),
			])
		}

		function ContextMonitor({ call, status, refresh, openPreset }) {
			const [data, setData] = react.useState(null)
			const [busy, setBusy] = react.useState(true)
			const [note, setNote] = react.useState('')
			const [error, setError] = react.useState('')
			const [filter, setFilter] = react.useState('all')
			const [order, setOrder] = react.useState('remaining')
			const [query, setQuery] = react.useState('')
			const [open, setOpen] = react.useState('')
			const [pressure, setPressure] = react.useState('all')
			const [progress, setProgress] = react.useState('')
			const epoch = react.useRef(0)
			const load = async (force = false, message = '') => {
				const current = ++epoch.current
				setError(''); setBusy(true); setOpen(''); setNote(message); setProgress('')
				// 有完整结果时整批替换。首次加载可以逐页查看，未完成前不开放策略编辑。
				if (!data?.complete) setData(null)
				const rows = new Map()
				try {
					let offset = 0, total
					do {
						// 一页最多三批，每批宿主观察超时 15 秒。
						const result = await timedRead(call('context', { op: 'list', offset, refresh: force }), 50000)
						if (epoch.current !== current) return
						if (!result?.ok || !Array.isArray(result.rows)) throw new Error(result?.error || '未收到用量信息')
						total ??= result.total
						for (const row of result.rows) {
							if (typeof row?.chatKey !== 'string' || !row.chatKey) throw new Error('会话数据不完整')
							rows.set(row.chatKey, row)
						}
						const complete = result.next == null
						if (!Number.isInteger(total) || total !== result.total || rows.size !== offset + result.rows.length
							|| (complete ? rows.size !== total : result.next !== rows.size || rows.size <= offset || rows.size >= total)) {
							throw new Error('会话分页异常或列表已变化')
						}
						offset = result.next
						setProgress(rows.size + ' / ' + total)
						if (complete || !data?.complete) setData({ rows: [...rows.values()], complete })
					} while (offset != null)
				} catch (e) { if (epoch.current === current) setError(e?.message || '未收到用量信息') }
				finally { if (epoch.current === current) setBusy(false) }
			}
			react.useEffect(() => { load(); return () => { epoch.current++ } }, [call])
			const groups = new Map((status.groupList || []).map(g => ['group:' + g.id, g]))
			const all = (data?.rows || []).map(row => {
				const group = groups.get(row.chatKey)
				groups.delete(row.chatKey)
				return { ...row, name: group?.name || row.name }
			})
			if (data && data.complete !== false) {
				for (const [chatKey, g] of groups) {
					if (!g.hasLine) all.push({ chatKey, type: 'group', name: g.name, state: 'unbound' })
				}
			}
			const search = query.trim().toLowerCase()
			const matches = r => (filter === 'all' || r.type === filter)
				&& (pressure === 'near' ? nearLimit(r) : pressure !== 'missing' || missingReading(r))
				&& (r.chatKey + ' ' + (r.name || '')).toLowerCase().includes(search)
			// 展开中的策略可能尚未保存。计量或筛选改变时保留编辑区，另计匹配数量。
			const rows = all.filter(matches)
			const matchCount = rows.length
			const pinned = open && all.find(r => r.chatKey === open && !matches(r))
			if (pinned) rows.push(pinned)
			rows.sort((a, b) => order === 'remaining' ? (a.remaining ?? Infinity) - (b.remaining ?? Infinity)
				: (b[order] ?? -1) - (a[order] ?? -1))
			const sampled = all.filter(r => r.sampledAt).map(r => r.sampledAt)
			const filtered = pressure !== 'all' || filter !== 'all' || !!search
			const reset = () => { setPressure('all'); setFilter('all'); setQuery('') }
			const partial = busy || !!error
			const progressText = (progress ? '已读取 ' + progress + ' 条。' : '')
				+ (data?.complete ? '当前显示上次完整结果。' : data ? '当前仅显示已读取的部分。' : '')
			const api = { call, openPreset, reload: message => { void refresh(); return load(true, message) },
				onSnapshot: fresh => setData(previous => previous && ({
					...previous, rows: previous.rows.map(r => r.chatKey === fresh.chatKey ? fresh : r),
				})) }
			return h('section', { 'aria-label': '上下文监控' }, [
				h('div', { key: 'head', className: 'qq-heading', style: { flexWrap: 'wrap' } }, [
					h('h3', { key: 'title' }, '上下文监控'),
					h('div', { key: 'tools', style: S.row }, [
						sampled.length > 0 && h('span', { key: 'time' }, '最近读取 ' + new Date(Math.max(...sampled)).toLocaleTimeString('zh-CN', { hour12: false })),
						h('button', { key: 'preset', className: 'qq-plain', onClick: openPreset }, ['压缩设置', icon('ChevronRight')]),
						h('button', { key: 'refresh', className: 'qq-plain', disabled: busy, onClick: () => load(true) }, [icon('RefreshCw'), error ? '重试' : '刷新用量']),
					]),
				]),
				(busy || note) && h('div', { key: 'wait', role: 'status', style: S.msg }, busy ? '读取用量中… ' + progressText : note),
				error && h('div', { key: 'error', role: 'alert', className: 'qq-notice' }, '读取失败，' + error + '。' + progressText + '请重试。'),
				h('div', { key: 'info', className: 'qq-pressure', role: 'group', 'aria-label': '按压缩进度筛选' }, [
					...[['all', '全部聊天', all.length], ['near', '临近压缩', all.filter(nearLimit).length], ['missing', '缺少读数', all.filter(missingReading).length]]
						.map(([key, label, count]) => choice(key, [label, h('strong', { key: 'count' }, data ? count : '—')], pressure === key,
							() => setPressure(key))),
					filtered && h('button', { key: 'clear', className: 'qq-plain', onClick: reset }, '清除筛选'),
				]),
				h('div', { key: 'legend', style: S.msg }, '临近压缩指已用触发量的 90% 或以上。到线后由 DSH 在下一步检查，实际时机受新消息和可压缩内容影响。'),
				h('div', { key: 'filter', className: 'qq-usage-filter' }, [
					...['all', 'owner', 'private', 'group'].map(k => choice(k, k === 'all' ? '全部' : k === 'group' ? '群聊' : profileLabels[k],
						filter === k, () => setFilter(k))),
					h('input', { key: 'query', style: { ...S.input, flex: '1 1 170px' }, 'aria-label': '筛选聊天', type: 'search', value: query,
						placeholder: '群名、昵称或号码', onChange: e => setQuery(e.target.value) }),
					h('select', { key: 'sort', 'aria-label': '会话排序', style: { ...S.input, width: 'auto' }, value: order,
						onChange: e => setOrder(e.target.value) }, Object.entries({ remaining: '距压缩最近', tokens: '用量最高', updatedAt: '最近活动' })
							.map(([value, label]) => h('option', { key: value, value }, label))),
				]),
				data && h('div', { key: 'total', role: 'status', style: S.msg }, (filtered ? '筛选结果 ' + matchCount + ' 条 · ' : '')
					+ '已关联会话 ' + data.rows.length + (all.length > data.rows.length ? ' · 未建会话 ' + (all.length - data.rows.length) : '')),
				!busy && !error && !rows.length && h('p', { key: 'empty', style: S.msg }, all.length ? '没有符合条件的会话' : '暂无群聊或私聊会话'),
				...rows.map(row => h(ContextRow, { key: row.chatKey, row, api, expanded: open === row.chatKey,
					disabled: partial, pinned: row === pinned, toggle: () => setOpen(open === row.chatKey ? '' : row.chatKey) })),
			])
		}

		const searchWords = query => query.toLowerCase().split(/\s+/).filter(Boolean)
		const matchesSetting = (c, words) => {
			if (!words.length) return true
			const terms = [c.label, c.group, groupLabel(c.group), c.section, c.key, c.plugin].filter(Boolean).join(' ').toLowerCase()
			return words.every(word => terms.includes(word))
		}

		// 方案只保存服务器上已确认的参数。界面发送名称、分组和版本，不回传表单内容。
		function ConfigProfiles({ schema, call, busy, setBusy, refresh, setMsg, setConfirmBox }) {
			const [view, setView] = react.useState(null)
			const [editor, setEditor] = react.useState(null)
			const [preview, setPreview] = react.useState(null)
			const [error, setError] = react.useState('')
			const [reading, setReading] = react.useState(false)
			const epoch = react.useRef(0)
			const disabled = busy || reading
			const request = async payload => {
				const rpc = call('profiles', payload)
				const result = await (['read', 'preview'].includes(payload.op) ? timedRead(rpc) : rpc)
				if (!result?.ok) throw new Error(result?.error || '未收到配置方案确认，请刷新核对')
				return result
			}
			const load = async () => {
				const seq = ++epoch.current
				setReading(true)
				setPreview(null)
				try {
					const data = await request({ op: 'read' })
					if (epoch.current === seq) { setView(data); setError('') }
				} catch (e) {
					if (epoch.current === seq) { setView(null); setError(e.message) }
				} finally { if (epoch.current === seq) setReading(false) }
			}
			react.useEffect(() => { void load(); return () => { ++epoch.current } }, [schema.revision])
			const act = async (op, id, extra = {}) => {
				if (disabled) return
				const seq = epoch.current
				setBusy(true); setMsg(''); setError('')
				try {
					const r = await request({ op, id, revision: view.revision, ...extra })
					if (op === 'preview') {
						if (epoch.current !== seq) return
						if (!Array.isArray(r.changes)) throw new Error('未收到方案差异，请刷新重试')
						setPreview({ id, changes: r.changes })
						return
					}
					setEditor(null)
					setMsg(r.message)
					await load()
					if (op === 'apply' || op === 'undo') await refresh()
				} catch (e) { setError(e.message) }
				finally { setBusy(false) }
			}
			const button = (text, onClick, options = {}) => h('button', {
				key: text, type: 'button', disabled: disabled || options.off, style: options.primary ? S.tabOn : S.btn,
				onClick, 'aria-label': options.label || text,
			}, text)
			const head = h('div', { key: 'head', className: 'qq-heading', style: { flexWrap: 'wrap', marginTop: 0 } }, [
				h('strong', { key: 'title', style: { fontSize: 16 } }, '配置方案'),
				h('div', { key: 'tools', style: S.row }, [
					button('刷新', load),
					view?.canUndo && button('撤销上次切换', () => act('undo'), { off: !!editor }),
					view && button('保存当前为方案', () => begin('create'), { primary: true, off: !!editor }),
				]),
			])
			const alert = error && h('p', { key: 'error', role: 'alert', style: { color: 'var(--qq-warn)' } }, error)
			if (!view) return h('section', { 'aria-label': '配置方案' }, [head, alert, !error && '正在读取方案…'])
			const last = view.items.find(i => i.id === view.lastId)
			const begin = (op, item) => {
				setError('')
				setEditor({ op, id: item?.id, name: op === 'rename' ? item.name : op === 'copy' ? item.name + ' 副本' : '',
					groups: view.groups.map(([g]) => g) })
			}
			const { changes = [], query = '', group = '', restart = false } = preview || {}
			const words = searchWords(query)
			const filtered = changes.filter(c => (!group || c.group === group) && (!restart || c.restart) && matchesSetting(c, words))
			const hidden = changes.length - filtered.length
			const switchTo = item => {
				const warnings = []
				if (preview?.id === item.id && hidden) warnings.push(`将应用全部 ${changes.length} 项差异，包括筛选隐藏的 ${hidden} 项。`)
				if (last?.changed) warnings.push('当前参数与「' + last.name + '」相差 ' + last.changed + ' 项。想保留当前组合，可以先另存为方案。')
				if (item.shorter) warnings.push('此方案会缩短部分文件或缓存的保留期限。撤销参数无法恢复已清理的文件。')
				if (!warnings.length) return act('apply', item.id)
				setConfirmBox({ title: '应用「' + item.name + '」？', lines: warnings, okLabel: '确认切换', onOk: () => act('apply', item.id) })
			}
			const confirm = (op, item) => setConfirmBox({
				title: (op === 'delete' ? '删除' : '更新') + '「' + item.name + '」？',
				lines: [op === 'delete' ? '只删除保存的个人方案，当前参数保持原样。' : '用当前参数覆盖这套方案原来保存的 ' + item.count + ' 项。'],
				okLabel: op === 'delete' ? '确认删除' : '覆盖保存', onOk: () => act(op, item.id),
			})
			const edit = editor && h('form', { key: 'edit', className: 'qq-usage-extra', onSubmit: e => {
				e.preventDefault()
				return act(editor.op, editor.id, { name: editor.name, groups: editor.op === 'create' ? editor.groups : undefined })
			} }, [
				h('div', { key: 'line', style: S.row }, [
					h('strong', { key: 'text' }, { create: '新建个人方案', rename: '重命名', copy: '复制为个人方案' }[editor.op]),
					h('input', { key: 'name', style: { ...S.input, flex: '1 1 180px' }, 'aria-label': '方案名称', autoFocus: true,
						maxLength: 40, placeholder: '例如：日常聊天', required: true, disabled, value: editor.name,
						onChange: e => setEditor({ ...editor, name: e.target.value }) }),
					h('button', { key: 'save', type: 'submit', style: S.tabOn, disabled: disabled || !editor.name.trim() || !editor.groups.length }, '保存'),
					button('取消', () => { setEditor(null); setError('') }),
				]),
				editor.op === 'create' && h('details', { key: 'scope' }, [
					h('summary', { key: 'summary' }, '保存范围 · 已选 ' + editor.groups.length + ' / ' + view.groups.length + ' 个分组'),
					h('div', { key: 'select', style: S.row }, [
						button('全选', () => setEditor({ ...editor, groups: view.groups.map(([g]) => g) })),
						button('清空选择', () => setEditor({ ...editor, groups: [] })),
					]),
					h('div', { key: 'groups', className: 'qq-profile-grid' }, view.groups.map(([g, count]) =>
						h('label', { key: g, className: 'qq-inline' }, [
							h('input', { key: 'box', type: 'checkbox', disabled, checked: editor.groups.includes(g),
								onChange: e => setEditor({ ...editor, groups: e.target.checked ? [...editor.groups, g] : editor.groups.filter(k => k !== g) }) }),
							groupLabel(g) + ' (' + count + ')',
						]))),
				]),
			])
			const labels = { byType: '按会话分类', unified: '统一', fixed: '固定句池', model: '模型', auto: '自动', original: '原调',
				low: '低', medium: '中', high: '高', '': '留空' }
			const display = (v, unit) => typeof v === 'boolean' ? v ? '开' : '关' : (labels[v] ?? String(v)) + (unit || '')
			const renderRow = item => {
				const open = preview?.id === item.id
				const tag = item.name
				const applyLabel = open && hidden ? '应用全部' : '应用'
				const invalid = !!editor || !!item.error
				const buttons = [
					button(open ? '收起差异' : '查看差异', () => open ? setPreview(null) : act('preview', item.id),
						{ label: (open ? '收起差异' : '查看差异') + ' · ' + tag, off: invalid || !item.changed }),
					button('复制', () => begin('copy', item), { off: invalid, label: '复制 · ' + tag }),
					!item.builtin && button('更新', () => confirm('update', item), { off: invalid || !item.changed, label: '更新 · ' + tag }),
					!item.builtin && button('重命名', () => begin('rename', item), { off: !!editor, label: '重命名 · ' + tag }),
					!item.builtin && button('删除', () => confirm('delete', item), { off: !!editor, label: '删除 · ' + tag }),
					button(item.changed === 0 ? '已匹配' : applyLabel, () => switchTo(item),
						{ primary: !!item.changed, off: invalid || !item.changed, label: applyLabel + ' · ' + tag }),
				]
				return h('article', { key: item.id, className: 'qq-profile-row', 'aria-label': tag }, [
					h('div', { key: 'main', style: { ...S.row, justifyContent: 'space-between' } }, [
						h('div', { key: 'label', style: { minWidth: 0 } }, [
							h('strong', { key: 'name' }, tag),
							item.id === view.lastId && h('small', { key: 'last', style: { ...S.chip, marginLeft: 8 } }, item.changed ? '已有调整' : '当前'),
							h('div', { key: 'note', style: { ...S.msg, marginTop: 4 } }, item.error || [
								item.count + ' 项参数', item.changed ? item.changed + ' 项不同' : '范围内参数一致',
								item.restart && item.restart + ' 项需重启', item.skipped && item.skipped + ' 项当前不支持',
							].filter(Boolean).join(' · ')),
						]),
						h('div', { key: 'buttons', style: S.row }, buttons),
					]),
					open && h('div', { key: 'diff', className: 'qq-usage-extra' }, [
						h('div', { key: 'head', style: { ...S.row, justifyContent: 'space-between' } }, [
							h('strong', { key: 'title' }, '当前值 → 方案值'),
							h('span', { key: 'count', role: 'status', style: S.msg }, `显示 ${filtered.length} / ${changes.length} 项`),
						]),
						changes.length > 1 && h('div', { key: 'filter', className: 'qq-usage-filter' }, [
							h('input', { key: 'query', type: 'search', style: { ...S.input, flex: '1 1 170px' }, value: query,
								'aria-label': '搜索方案差异', placeholder: '参数名、分组或配置键', onChange: e => setPreview({ ...preview, query: e.target.value }) }),
							h('select', { key: 'group', value: group, style: { ...S.input, width: 'auto' }, 'aria-label': '差异分组',
								onChange: e => setPreview({ ...preview, group: e.target.value }) },
								['', ...new Set(changes.map(c => c.group))].map(g => h('option', { key: g, value: g }, g ? groupLabel(g) : '全部分组'))),
							changes.some(c => c.restart) && choice('restart', '仅需重启', restart, () => setPreview({ ...preview, restart: !restart })),
							(query || group || restart) && h('button', { key: 'reset', className: 'qq-plain', onClick: () => setPreview({ id: item.id, changes }) }, '清除筛选'),
						]),
						!!hidden && h('div', { key: 'hint', style: { ...S.msg, marginBottom: 8 } },
							(filtered.length ? '' : '没有匹配的差异。') + '筛选仅影响预览，应用时仍会更新全部 ' + changes.length + ' 项。'),
						...filtered.map(c => h('div', { className: 'qq-profile-diff', key: c.key }, [
							h('div', { key: 'label' }, [h('small', { key: 'g' }, groupLabel(c.group)), c.label,
								c.restart && h('span', { key: 'restart', className: 'qq-notice' }, ' · 重启后生效')]),
							h('div', { key: 'value' }, [display(c.from, c.unit), ' → ', h('strong', { key: 'to' }, display(c.to, c.unit))]),
						])),
					]),
				])
			}
			const personal = view.items.filter(item => !item.builtin)
			return h('section', { 'aria-label': '配置方案', 'aria-busy': disabled }, [
				head, alert,
				h('p', { key: 'range', style: { ...S.msg, marginBlock: '10px 4px' } },
					'可保存 ' + view.total + ' 项数值、模式和行为细节。只切换方案包含的参数，保留主人、名单、权限、功能总开关、私人文案、人设和连接设置。'),
				h('div', { key: 'tip', style: S.msg }, '个人方案保存在本机。切换后可撤销一次，继续改参数或重启会结束撤销。'),
				edit,
				h('div', { key: 'personal', className: 'qq-heading' }, [h('strong', { key: 'h' }, '我的方案'), h('span', { key: 'n' }, personal.length + ' 套')]),
				...personal.map(renderRow),
				!personal.length && h('p', { key: 'empty', style: S.msg }, '调好参数后，点击「保存当前为方案」，下次就能一键切回来。'),
				h('div', { key: 'builtin', className: 'qq-heading' }, [h('strong', { key: 'h' }, '内置方案'), h('span', { key: 'n' }, '只读 · 可复制')]),
				...view.items.filter(item => item.builtin).map(renderRow),
			])
		}

		function ControlSearch({ query, api, modified }) {
			const [limit, setLimit] = react.useState(30)
			const words = searchWords(query)
			const contextHit = !modified && words.every(word => '上下文监控 token 占用 进度 距离压缩 剩余 历史摘要 缓存命中率'.includes(word))
			const profilesHit = !modified && words.every(word => '配置方案 个人预设 预设配置 作者自用 出厂默认 一键切换 保存参数'.includes(word))
			const presetHit = !modified && words.every(word => 'qq 专用预设 qq-chat 上下文压缩触发比例阈值 近期保留量 近期原文 压缩阈值 主人私聊 普通私聊 普通群聊 高活跃群聊 分类压缩 指定会话 统一设置 token thresholdratio retaintokens'.includes(word))
			const hits = (api.schema?.controls || []).filter(c => c.type !== 'info' && (!modified || c.modified) && matchesSetting(c, words))
			const format = (c, v) => {
				if (c.type === 'bool') return c.options?.find(o => o.value === v)?.label || (v ? '开' : '关')
				if (c.type === 'enum') return c.options?.find(o => o.value === v)?.label || String(v || '空')
				return `${v}${c.unit || ''}`
			}
			const reset = c => api.setConfirmBox({ title: `恢复「${c.label}」的默认值？`,
				lines: [[groupLabel(c.group), c.section].filter(Boolean).join(' / '), `当前 ${format(c, c.value)} → 默认 ${format(c, c.resetValue)}`],
				okLabel: '确认恢复', onOk: () => api.run(`已恢复${c.label}`, () => api.call('set', {
					key: c.key, reset: true, previous: c.value, revision: api.schema.revision,
				})),
			})
			return h('section', { 'aria-label': '设置搜索结果' }, [
				h('div', { key: 'total', style: S.group, role: 'status' }, hits.length || presetHit || contextHit || profilesHit ? `${hits.length + Number(presetHit) + Number(contextHit) + Number(profilesHit)} 项匹配` : '未找到匹配的设置'),
				profilesHit && h('button', { key: 'profiles', className: 'qq-plain', onClick: api.openProfiles }, ['配置方案 · 保存或切换参数', icon('ChevronRight')]),
				contextHit && h('button', { key: 'context', className: 'qq-plain', onClick: api.openContext }, ['上下文监控 · 查看用量', icon('ChevronRight')]),
				presetHit && h('button', { key: 'preset', className: 'qq-plain', onClick: api.openPreset }, ['QQ 专用预设 · 上下文压缩', icon('ChevronRight')]),
				...hits.slice(0, limit).map((c, i) => h('div', { key: c.key || i, style: { borderBottom: '1px solid var(--dsh-border, #e4e7ec)', paddingBlock: 6 } }, [
					h('div', { key: 'in', style: S.group }, [...new Set([groupLabel(c.group), c.section].filter(Boolean))].join(' / ')),
					ctrlRow(c, api),
					c.resetValue !== undefined && h('div', { key: 'compare', style: { ...S.row, justifyContent: 'space-between' } }, [
						h('span', { key: 'values', style: S.msg }, `当前 ${format(c, c.value)} · 默认 ${format(c, c.resetValue)}`),
						h('button', { key: 'restore', style: S.btn, disabled: api.busy || !!disabledParent(c, api.schema), onClick: () => reset(c),
							'aria-label': `恢复默认：${c.label}` }, '恢复默认'),
					]),
				])),
				limit < hits.length && h('button', { key: 'more', style: { ...S.btn, marginBlock: 12 }, onClick: () => setLimit(n => n + 30) }, `显示更多（还有 ${hits.length - limit} 项）`),
			])
		}

		function LoadingSection({ title, checking = false }) {
			const bar = (key, width) => h('span', { key, className: 'qq-placeholder', style: { width } })
			const setup = ['配置文件', '主人 QQ', 'OneBot 连接', '人设', '生图']
			return h('section', { className: 'qq-skeleton' }, [
				h('div', { key: 'label', className: 'qq-heading' }, [
					h('h3', { key: 'text' }, title),
					checking ? h('span', { key: 'note', role: 'status' }, '正在检查服务状态…') : bar('summary', 84),
				]),
				h('ul', { key: 'list', className: 'qq-checks', 'aria-hidden': true }, [62, 44, 76, 52, 68].map((width, i) => h('li', { key: i }, [
					title === '初始配置' ? h('span', { key: 'name' }, setup[i]) : bar('name', width),
					bar('hint', `${[62, 42, 78, 54, 72][i]}%`), bar('link', 58),
				]))),
			])
		}

		function ConsoleLoading({ hasSchema, overview }) {
			return h('div', { className: 'qq-loading' }, [
				h('div', { key: 'head', className: 'qq-loading-head', role: 'status' }, [
					h('svg', { key: 'chat', viewBox: '0 0 68 54', 'aria-hidden': true, fill: 'none' }, [
						h('path', { key: 'antenna', d: 'M24 6v8M2 25v8m44-8v8', stroke: '#6494ee', strokeWidth: 3, strokeLinecap: 'round' }),
						h('circle', { key: 'tip', cx: 24, cy: 5, r: 4, fill: '#51c9e8' }),
						h('path', { key: 'bot', d: 'M16 12h16a11 11 0 0 1 11 11v8a11 11 0 0 1-11 11H22L11 49l1-8A11 11 0 0 1 5 31v-8A11 11 0 0 1 16 12', fill: '#3766d8' }),
						h('path', { key: 'eyes', d: 'M17 23v4m14-4v4', stroke: 'white', strokeWidth: 4, strokeLinecap: 'round' }),
						h('path', { key: 'smile', d: 'M20 33q4 3 8 0', stroke: 'white', strokeWidth: 2, strokeLinecap: 'round' }),
						h('path', { key: 'bubble', d: 'M44 31h14a9 9 0 0 1 2 18l1 4-8-4h-9a9 9 0 0 1 0-18', fill: '#dbeaff' }),
						h('g', { key: 'typing', className: 'qq-typing', fill: '#2856b3' },
							[0, 1, 2].map(i => h('circle', { key: i, cx: 44 + i * 7, cy: 40, r: 2, style: { animationDelay: `${i * .14}s` } }))),
					]),
					h('div', { key: 'copy' }, [
						h('h3', { key: 'title' }, '正在打开 QQ 控制台'),
						h('small', { key: 'detail' }, hasSchema ? '正在检查连接和服务状态' : '正在获取设置和运行状态'),
					]),
				]),
				h('div', { key: 'rows', 'aria-hidden': true },
					(overview ? ['初始配置', '功能自检'] : ['设置']).map(title => h(LoadingSection, { key: title, title }))),
			])
		}

		// ═══════════ 外壳：页内标签页（设置导航只占一格）+ 共享状态 ═══════════
		function ConsoleDialog({ title, wide, busy, close, children }) {
			const ref = react.useRef(null)
			react.useLayoutEffect(() => {
				const dialog = ref.current
				dialog.showModal()
				return () => dialog.close()
			}, [])
			return h('dialog', {
				ref, className: 'qq-dialog', 'aria-label': title, style: { width: wide ? 760 : 460 },
				onCancel: e => { e.preventDefault(); if (!busy) close() },
				onClick: e => { if (e.target === e.currentTarget && !busy) close() },
			}, h('div', { style: { padding: '16px 18px' } }, [
				h('h3', { key: 'title', style: S.title }, title), children,
			]))
		}

		function ConsoleShell(props) {
			const { ctx, standalone = false } = props
			const { useState, useEffect, useCallback } = react
			const [schema, setSchema] = useState(null)
			const [status, setStatus] = useState(null)
			const [msg, setMsg] = useState('')
			const [busy, setBusy] = useState(false)
			const [confirmBox, setConfirmBox] = useState(null)   // 危险操作二次确认弹窗（跨标签页共用）
			const [reportBox, setReportBox] = useState(null)     // 一键诊断结果弹窗（报告 + 复制按钮）
			const [tab, setTab] = useState('overview')
			// 自绘悬停说明（ctrlRow 的 ⓘ）：{ key, text } 或 null。跨页共享，切页/点别处自动收起。
			const [tip, setTip] = useState(null)
			const [query, setQuery] = useState('')
			const [modified, setModified] = useState(false)
			const [sidebarEntryVisible, setSidebarEntryVisible] = useState(readSidebarEntry)
			const schemaVersion = react.useRef(null)
			const refreshEpoch = react.useRef(0)
			const [destination, setDestination] = useState(null)
			const [fieldError, setFieldError] = useState(null)
			const root = react.useRef(null)
			const backTo = react.useRef('')
			const [loadError, setLoadError] = useState('')
			const [pollError, setPollError] = useState('')
			const refreshing = react.useRef(false)
			useEffect(() => {
				const sync = () => setSidebarEntryVisible(readSidebarEntry())
				window.addEventListener(SIDEBAR_CHANGE_EVENT, sync)
				window.addEventListener('storage', sync)
				return () => {
					window.removeEventListener(SIDEBAR_CHANGE_EVENT, sync)
					window.removeEventListener('storage', sync)
				}
			}, [])
			const changeSidebarEntry = shown => {
				setSidebarEntryVisible(shown)
				writeSidebarEntry(shown)
			}
			useEffect(() => {
				if (!root.current) return
				const target = destination ? root.current.querySelector(`[data-setting="${CSS.escape(destination.key)}"]`)
					: backTo.current && root.current.querySelector(`.qq-checks button[aria-label="${CSS.escape(backTo.current)}"]`)
				if (!target) return
				target.scrollIntoView({ block: 'center' })
				const input = target.matches('button') ? target : target.querySelector('input,select,textarea')
				input?.focus({ preventScroll: true })
				if (!destination) backTo.current = ''
			}, [destination])

			// DSH 的 connection.rpc 返回的是 RPC 信封 {ok:true,value} / {ok:false,error}，
			// 这里统一拆到「内核自己的返回值」；下面所有面板逻辑都按内核的 {ok,...} 形状写。
			// ⚠️ payload 必须兜成 {}：JSON.stringify 会**丢掉值为 undefined 的键**，
			//    而 DSH 原生 RPC 通道的信封 schema 要求 payload 键存在（缺了就回
			//    `invalid client-request message`，面板显示"读取失败"）。
			//    旧版走直挂路由时后端用 `payload || {}` 兜过，所以这个坑以前没露出来。
			const call = useCallback(async (endpoint, payload) => {
				const r = await ctx.connection.rpc.call(CHANNEL, endpoint, payload ?? {})
				if (r && r.ok === false) {
					const err = r.error
					throw new Error(typeof err === 'string' ? err : (err && (err.message || err.code)) || 'RPC 调用失败')
				}
				return r ? r.value : undefined
			}, [ctx])

			const readPanel = useCallback(async (endpoint, initial = false) => {
				const result = await timedRead(call(endpoint, endpoint === 'schema' ? { backgroundVoice: true } : initial ? { initial: true } : {}))
				if (result?.ok !== true || (endpoint === 'schema' && !Array.isArray(result.controls))) {
					throw new Error(result?.error || '未收到完整的控制台数据')
				}
				return result
			}, [call])

			const refresh = useCallback(async (initial = false) => {
				const epoch = ++refreshEpoch.current
				refreshing.current = true
				if (initial) { schemaVersion.current = null; setSchema(null); setStatus(null); setLoadError('') }
				try {
					// 首屏单独交付先到的部分，保存后的刷新仍成对替换。
					const load = async (name, show) => {
						const value = await readPanel(name, initial)
						if (initial && epoch === refreshEpoch.current && refreshing.current) show(value)
						return value
					}
					const [st, s] = await Promise.all([load('status', setStatus), load('schema', setSchema)])
					if (epoch !== refreshEpoch.current) return
					schemaVersion.current = { config: s.revision ?? st.meta?.configRevision, voice: s.voiceRevision }
					setLoadError(''); setPollError('')
					if (!initial) { setSchema(s); setStatus(st) }
					if (st.checksPending) {
						try {
							const full = await readPanel('status')
							if (epoch === refreshEpoch.current) setStatus(full)
						} catch {
							// 保留可用的首屏，下一次轮询会用完整结果替换提示。
							if (epoch === refreshEpoch.current) setStatus({ ...st, checksPending: false, checksFailed: true })
						}
					}
				} catch (e) {
					if (epoch !== refreshEpoch.current) return
					if (schemaVersion.current) schemaVersion.current.retry = true
					setLoadError(e.message || '无法读取控制台')
				} finally {
					if (epoch === refreshEpoch.current) refreshing.current = false
				}
			}, [readPanel])

			useEffect(() => {
				refresh(true)
				let inflight = false
				let disposed = false
				const t = setInterval(async () => {
					if (inflight || refreshing.current || !schemaVersion.current || document.visibilityState === 'hidden') return
					inflight = true
					const epoch = refreshEpoch.current
					let panel = 'status'
					try {
						const st = await readPanel('status')
						if (disposed || epoch !== refreshEpoch.current) return
						setStatus(st)
						// 重连后宿主版本号可能从头计数，即使与旧值相同也要重新读取设置。
						if (schemaVersion.current.retry || (st.meta?.configRevision != null && st.meta.configRevision !== schemaVersion.current.config)
							|| st.meta?.voiceRevision !== schemaVersion.current.voice) {
							panel = 'schema'
							const s = await readPanel('schema')
							if (!disposed && epoch === refreshEpoch.current) {
								setSchema(s)
								schemaVersion.current = { config: s.revision ?? st.meta.configRevision, voice: s.voiceRevision }
							}
						}
						if (!disposed && epoch === refreshEpoch.current) { setLoadError(''); setPollError('') }
					} catch {
						if (!disposed && epoch === refreshEpoch.current) {
							schemaVersion.current.retry = true
							setLoadError(''); setPollError(panel)
						}
					} finally { inflight = false }
				}, 5000)
				return () => { disposed = true; refreshEpoch.current++; clearInterval(t) }
			}, [refresh, readPanel])

			// 复制到剪贴板：优先 clipboard API；失败降级选中弹窗里的报告 textarea（用户可 Ctrl+C）
			const copyToClipboard = (text, label) => {
				const value = String(text || '')
				const fallbackSelect = () => {
					try {
						const ta = document.querySelector('textarea[data-qq-report="1"]')
						if (ta) {
							ta.focus(); ta.select()
							if (typeof document.execCommand === 'function' && document.execCommand('copy')) {
								setMsg(`${label}已复制 ✓`)
								return
							}
						}
					} catch { /* 选不中也只是降级失败 */ }
					setMsg('复制失败：请手动选中弹窗里的报告正文复制（Ctrl/⌘+C）')
				}
				try {
					if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
						navigator.clipboard.writeText(value)
							.then(() => setMsg(`${label}已复制 ✓`))
							.catch(fallbackSelect)
						return
					}
				} catch { /* 走降级 */ }
				fallbackSelect()
			}

			useEffect(() => {
				if (!msg || msg.includes('✗') || !msg.endsWith('✓') && msg !== '分群行为已保存') return
				const timer = setTimeout(() => setMsg(''), 4500)
				return () => clearTimeout(timer)
			}, [msg])
			const run = async (label, fn, field) => {
				setBusy(true); setMsg(''); setFieldError(null)
				try {
					const r = await fn()
					if (r && r.ok === false) throw new Error(r.error || r.message || '操作未完成')
					if (r?.ok !== true) throw new Error('未收到保存确认，请刷新核对')
					// 内核返回的 message 优先显示（例如危险操作的二次确认提示 / 自检的失败清单）
					// 2026-10-11：**保留多行**（自检失败会把失败用例逐行列出来），消息行已开 pre-wrap
					const detail = r && typeof r.message === 'string' && r.message.trim()
						? String(r.message).trim()
						: `${label} ✓`
					setMsg(field?.restartRequired ? `${detail} 重启后生效` : detail)
					await refresh()
					return true
				} catch (e) {
					if (field) setFieldError({ key: field.key, text: field.secret ? '凭据未能保存，请重新输入' : `未能保存，${e.message}` })
					else setMsg(`${label} ✗ ${e.message}`)
					return false
				} finally { setBusy(false) }
			}

			const TABS = tabDefs(schema)
			const curTab = TABS.find((t) => t.id === tab) || TABS[0]
			const go = (target, control = null) => {
				if (!target) return
				setDestination(control); setQuery(''); setModified(false); setMsg(''); setTip(null); setFieldError(null)
				setTab(target.id)
			}
			const navigate = control => {
				backTo.current = document.activeElement?.getAttribute?.('aria-label') || ''
				go(TABS.find(t => t.group === control.group), control)
			}
			const stale = pollError === 'status' || Boolean(loadError && status && schema)
			const api = { ctx, call, refresh, run, busy, setBusy, schema, status, stale, msg, setMsg, setConfirmBox, setReportBox, tip, setTip, navigate, destination, fieldError, setFieldError,
				openContext: () => go(TABS.find(t => t.id === 'qq-context')),
				openProfiles: () => go(TABS.find(t => t.id === 'profiles')),
				openPreset: () => go(TABS.find(t => t.id === 'qq-preset')) }
			const search = String(query || '').trim()
			const activeNav = curTab.id === 'overview' ? '' : categoryOf(curTab)
			const categoryTabs = TABS.filter(t => t.id !== 'overview' && categoryOf(t) === activeNav)

			const overview = !search && !modified && curTab.id === 'overview'
			const body = overview && status && !schema
				? h(TabOverview, { key: 'o', ...api, schema: { controls: [] }, busy: true, loadingSettings: !loadError })
				: (!schema || !status)
				? !loadError && h(ConsoleLoading, { key: 'loading', hasSchema: Boolean(schema), overview })
				: search || modified ? h(ControlSearch, { key: `search-${search}-${modified}`, query: search, api, modified })
				: curTab.id === 'qq-context' ? h(ContextMonitor, { key: 'context', ...api })
				: curTab.id === 'room' ? h(RoomPanel, { key: 'room', ...api })
				: curTab.id === 'qq-preset' ? h(PresetPanel, { key: 'preset', ...api })
				: curTab.id === 'profiles' ? h(ConfigProfiles, { key: 'profiles', ...api })
				: curTab.id === 'plugins' ? h(TabPlugins, { key: 'pl', ...api })
				: curTab.group === '主动接话' ? h(ReplyModeTab, { key: 'rm', ...api })
				: curTab.group === '记忆' ? h(LongMemoryTab, { key: 'lm', ...api })
				: curTab.group ? h(GroupTab, { ...api, key: curTab.group, group: curTab.group })
				: h(TabOverview, { key: 'o', ...api })

			return h('div', { className: 'qq-console', ref: root, style: standalone ? { maxWidth: 1240, padding: '12px 24px' } : undefined }, [
				h('style', { key: 'style' }, styles),
				standalone && h('header', { key: 'workspace-title', className: 'qq-workspace-title' }, [
					h('h1', { key: 'title' }, 'QQ 控制台'),
				]),
				h('div', { key: 'top', className: 'qq-top' }, [
				h('nav', { className: 'qq-main', key: 'tabs', 'aria-label': '控制台页面' }, ['总览', '聊天', '人格', '能力', '系统'].map(label => {
					const first = label === '总览' ? TABS[0] : TABS.find(t => t.id !== 'overview' && categoryOf(t) === label)
					const selected = !search && !modified && label === (activeNav || '总览')
					return h('button', { key: label, type: 'button', disabled: !first, 'aria-pressed': selected, onClick: () => go(first) }, label)
				})),
				h('header', { key: 'filters', className: 'qq-filters' }, [
					h('button', { key: 'profiles', type: 'button', style: S.btn, disabled: busy || !schema, onClick: api.openProfiles,
						'aria-pressed': !search && !modified && curTab.id === 'profiles' }, [icon('ArrowLeftRight', 14), ' 配置方案']),
					h('div', { key: 'search', className: 'qq-search' }, [icon('Search'),
						h('input', { key: 'input', type: 'search', 'aria-label': '搜索设置', placeholder: '搜索设置', value: query || '',
							onChange: e => setQuery(e.target.value), style: { ...S.input, width: '100%', paddingLeft: 32 } })]),
					h('label', { key: 'modified', className: 'qq-inline' }, [
						h('input', { key: 'check', type: 'checkbox', checked: modified, onChange: e => setModified(e.target.checked) }), '仅看已修改',
					]),
					!standalone && h('label', { key: 'sidebar-entry', className: 'qq-inline', title: '控制 DSH 主侧边栏是否显示 QQ 控制台入口' }, [
						h('input', { key: 'check', type: 'checkbox', checked: sidebarEntryVisible, onChange: e => changeSidebarEntry(e.target.checked) }), '显示在侧边栏',
					]),
				]),
				]),
				!search && !modified && categoryTabs.length > 0 ? h('nav', { className: 'qq-sub', key: 'details', 'aria-label': activeNav + '设置' }, categoryTabs.map(t => h('button', {
					key: t.id, type: 'button', 'aria-pressed': curTab.id === t.id, onClick: () => go(t),
				}, groupLabel(t.label)))) : null,
				!search && !modified && destination && h('button', { key: 'back', type: 'button', className: 'qq-plain', onClick: () => go(TABS[0]) }, [icon('ArrowLeft'), '返回总览']),
				msg && schema && status && h('div', { role: 'status', className: 'qq-feedback', 'data-error': msg.includes('✗'), key: 'msg' }, [
					h('span', { key: 'text' }, msg),
					h('button', { key: 'close', className: 'qq-plain', title: '关闭提示', 'aria-label': '关闭提示', onClick: () => setMsg('') }, icon('X')),
				]),
				(loadError || pollError) && h('div', { key: 'failed', className: 'qq-feedback', role: 'alert', 'data-error': true }, [
					h('span', { key: 'error' }, loadError ? `读取失败：${loadError}`
						: pollError === 'status' ? '状态刷新失败，当前显示上次数据，将自动重试。' : '设置未能同步，当前显示上次设置，将自动重试。'),
					h('button', { key: 'retry', type: 'button', className: 'qq-plain', disabled: busy,
						onClick: () => refresh(!schema || !status) }, [icon('RotateCcw', 14), '重试']),
				]),
				body,

				reportBox && h(ConsoleDialog, { key: 'report', title: '诊断完成', wide: true, busy, close: () => setReportBox(null) }, [
					h('div', { key: 's', style: { fontSize: 13, marginBottom: 6, lineHeight: 1.5 } },
						(reportBox.summary && reportBox.summary.text) || '检查完成'),
					h('div', { key: 'p', style: { ...S.msg, userSelect: 'all', marginBottom: 8 } },
						reportBox.reportPath || '报告未写入磁盘，可复制下方正文。'),
					h('textarea', {
						key: 'ta', 'aria-label': '诊断报告正文', readOnly: true,
						'data-qq-report': '1',
						value: String(reportBox.report || ''),
						spellCheck: false,
						style: {
							width: '100%', height: 240, maxHeight: 240, overflow: 'auto',
							fontFamily: 'ui-monospace, Menlo, Consolas, monospace', fontSize: 12, lineHeight: 1.5,
							padding: '8px 10px', borderRadius: 8, border: '1px solid #d0d5dd',
							background: 'transparent', color: 'inherit', boxSizing: 'border-box', resize: 'vertical',
						},
					}),
					h('p', { key: 'hint', style: S.msg }, '报告已脱敏，分享前请核对内容。可将修复提示词交给 DSH。'),
					h('div', { key: 'buttons', style: { ...S.row, justifyContent: 'flex-end' } }, [
						h('button', { key: 'copy', style: S.btn, disabled: busy,
							onClick: () => copyToClipboard(reportBox.report, '报告正文') }, '复制报告'),
						h('button', { key: 'fix', style: S.btn, disabled: busy,
							onClick: () => copyToClipboard(reportBox.fixPrompt, '修复提示词') }, '复制给 DSH 的修复提示词'),
						h('button', { key: 'close', style: S.btn, disabled: busy, onClick: () => setReportBox(null) }, '关闭'),
					]),
				]),
				confirmBox && h(ConsoleDialog, { key: 'confirm', title: confirmBox.title, busy, close: () => setConfirmBox(null) }, [
					...confirmBox.lines.map((line, key) => h('div', { key, style: S.msg }, line)),
					h('div', { key: 'buttons', style: { ...S.row, justifyContent: 'flex-end', marginTop: 14 } }, [
						h('button', { key: 'cancel', style: S.btn, disabled: busy, onClick: () => setConfirmBox(null) }, '取消'),
						h('button', { key: 'ok', disabled: busy,
							style: { ...S.btn, background: '#b3261e', color: '#fff', fontWeight: 600 },
							onClick: () => { setConfirmBox(null); confirmBox.onOk() },
						}, confirmBox.okLabel || '确认'),
					]),
				]),
			])
		}

		// 记忆设置走 schema，整理状态与记忆库读写走 mem。
		function LongMemoryTab(props) {
		  const { ctx, schema, tip, setTip } = props
		  const { useState, useEffect, useCallback } = react
		  const call = useCallback((payload) => ctx.connection.rpc.call(CHANNEL, 'mem', payload ?? {}), [ctx])

		  const [data, setData] = useState(null)   // status
		  const [list, setList] = useState(null)   // {items, total, filtered}
		  const [q, setQ] = useState('')
		  const [scopeFilter, setScopeFilter] = useState('')
		  const [detail, setDetail] = useState(null)
		  const [local, setLocal] = useState('')    // 本页自己的消息（装卸数据/操作的反馈）
		  const [busy2, setBusy2] = useState(false)
		  const [selectedIdsState, setSelectedIds] = useState([])
		  const selectedIds = Array.isArray(selectedIdsState) ? selectedIdsState : []
		  const [memoryView, setMemoryView] = useState('current')
		  const [exportText, setExportText] = useState('')
		  const [previewScope, setPreviewScope] = useState('')
		  const [previewOut, setPreviewOut] = useState(null)
		  const [cfgOpen, setCfgOpen] = useState(!!props.destination)
		  const [editDraft, setEditDraft] = useState(null)
	  const editorRef = react.useRef(null)
		  const requestId = react.useRef(0)
		  const [listPending, setListPending] = useState(false)

	  useEffect(() => {
	    if (editDraft?.id) editorRef.current?.scrollIntoView?.({ block: 'nearest' })
	  }, [editDraft?.id])

		  const say = (t) => setLocal(String(t || ''))
		  const splitList = (value) => String(value || '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean)
		  const openEditor = (m) => setEditDraft({
		    id: String(m.id || ''),
	    viewState: String(Number(m.forgottenAt) > 0 ? 'forgotten' : m.viewState || m.view || (m.history ? 'history' : 'current')),
		    viewStateChanged: false,
		    originalScope: String(m.scope || ''),
		    text: String(m.text || ''),
		    tags: Array.isArray(m.tags) ? m.tags.join(', ') : '',
		    entities: Array.isArray(m.entities) ? m.entities.map((e) => e.qq ? String(e.qq) + ': ' + String(e.name || '') : String(e.name || '')).join('\n') : '',
		    scope: String(m.scope || ''),
		    importance: String(m.importance ?? 0.5),
		    memoryType: String(m.memoryType || 'fact'),
		    state: String(m.state || 'active'),
		    alarmStatus: m.alarmStatus,
		    dueAt: Number(m.dueAt) > 0
		      ? new Date(Number(m.dueAt) - new Date(Number(m.dueAt)).getTimezoneOffset() * 60000).toISOString().slice(0, 16)
		      : '',
		    relatedIds: Array.isArray(m.relatedIds) ? m.relatedIds.join(', ') : '',
		  })
		  const updateDraft = (key, value) => setEditDraft((d) => d ? { ...d, [key]: value } : d)
		  const saveDraft = () => {
		    if (!editDraft) return
		    const patch = {
		      op: 'edit', id: editDraft.id, text: editDraft.text,
		      tags: splitList(editDraft.tags), entities: editDraft.entities,
		      scope: editDraft.scope, importance: Number(editDraft.importance), memoryType: editDraft.memoryType,
		    }
		    if (editDraft.viewStateChanged) patch.viewState = editDraft.viewState
		    if (['plan', 'commitment'].includes(editDraft.memoryType)) patch.state = editDraft.state
		    if (!editDraft.alarmStatus) patch.dueAt = editDraft.dueAt ? Date.parse(editDraft.dueAt) : ''
		    if (editDraft.scope === editDraft.originalScope) patch.relatedIds = splitList(editDraft.relatedIds)
		    return act('保存记忆', patch, async () => {
		      const targetView = editDraft.viewStateChanged ? editDraft.viewState : memoryView
		      setEditDraft(null); setDetail(null)
		      if (editDraft.viewStateChanged) setMemoryView(targetView)
		      await loadList(q, scopeFilter, targetView, editDraft.viewStateChanged ? 0 : list?.page || 0)
		      await loadStatus()
		    })
		  }

		  // 兼容宿主直接返回结果和包装为 { ok, value } 两种形式。
		  const unwrap = (r) => {
		    if (!r || typeof r !== 'object') return r
		    if (r.ok === false) return r
		    if (r.value && typeof r.value === 'object' && !('entries' in r) && !('items' in r)) return r.value
		    return r
		  }
		  const loadStatus = useCallback(async () => {
		    try {
		      if (!ctx || !ctx.connection || !ctx.connection.rpc) throw new Error('拿不到控制台连接（ctx.connection.rpc 为空）')
		      const raw = await call({ op: 'status' })
		      const r = unwrap(raw)
		      if (!r || typeof r !== 'object') throw new Error('返回为空：' + JSON.stringify(raw || null).slice(0, 120))
		      if (r.ok === false) throw new Error(r.error || '接口返回失败')
		      setData(r)
		    } catch (e) { say(`读取状态失败：${e.message}`) }
		  }, [call, ctx])

		  const loadList = useCallback(async (kw = q, scope = scopeFilter, view = memoryView, page = 0) => {
		    const id = ++requestId.current
		    setSelectedIds([])
		    setListPending(true)
		    try {
		      const r = unwrap(await call({ op: 'list', q: kw, scope, view, page, limit: 50 }))
		      if (id !== requestId.current) return
		      if (!r || typeof r !== 'object') throw new Error('返回为空')
		      if (r.ok === false) throw new Error(r.error || '接口返回失败')
		      setList({ ...r, kw, scope })
		    } catch (e) {
		      if (id === requestId.current) { setList(null); say(`读取记忆库失败：${e.message}`) }
		    } finally { if (id === requestId.current) setListPending(false) }
		  }, [call, q, scopeFilter, memoryView])

		  // act 会传入操作结果，不能直接用接收搜索词的 loadList 作回调。
		  const refreshAll = async () => { await Promise.all([loadStatus(), loadList(q, scopeFilter, memoryView, list?.page || 0)]) }

		  useEffect(() => { loadStatus(); loadList() }, []) // 只在挂载时拉一次

		  const act = async (label, payload, after) => {
		    setBusy2(true); say('')
		    try {
		      const r = unwrap(await call(payload))
		      if (!r || r.ok === false) throw new Error(r?.error || r?.reason || '未收到操作结果')
		      if (r.result?.ok === false) throw new Error(r.result.reason || '整理未完成')
		      if (r.result?.failed?.length) throw new Error(`${r.result.failed.length} 个会话整理失败，已新增 ${r.result.added || 0} 条`)
		      say(`${label} ✓${r && r.message ? ` ${r.message}` : ''}`)
		      if (after) await after(r)
		    } catch (e) { say(`${label} ✗ ${e.message}`) } finally { setBusy2(false) }
		  }

		  const when = (ts) => {
		    if (!ts) return '—'
		    const day = ms => Math.floor((Number(ms) + 28800000) / 86400000)
		    const d = day(Date.now()) - day(ts)
		    return d <= 0 ? '今天' : d === 1 ? '昨天' : d + ' 天前'
		  }

		  // ── 顶部状态卡 ──────────────────────────────────────────────────────
		  const st = data || {}
		  const llm = st.llm || {}
		  const org = st.organize || {}
		  // 状态灯里的三项（2026-11-10）：只显示「插件真正读到的」；filled 缺失时按 configured 兜底。
		  const filled = llm.filled || {}
		  const yc = ok => ok ? '已填' : '未填'
		  // when() 在本组件上方已经定义（“今天是第几天”），这里只补一个完整时间格式化
		  const fmtTime = (ts) => { try { return new Date(ts).toLocaleString() } catch { return String(ts) } }
		  const top = h('div', { style: S.card, key: 'top' }, [
		    h('div', { style: S.title, key: 't' }, `长期记忆  ${st.entries == null ? '—' : st.entries + (st.forgotten || 0)} 条`),
		    h('div', { style: S.row, key: 'r1' }, [
		      // 0 条不再标红：那是「还没开始记」，不是错误
		      h('span', { key: 'd', style: S.msg }, `${st.autoOrganize ? '自动整理' : '手动整理'} · ${st.injectEnabled ? '自动召回' : '自动召回已关'} · 已遗忘 ${st.forgotten ?? 0} 条`),
		      st.running ? h('span', { key: 'f', style: S.badge(true) }, '正在整理…') : null,
		    ]),
		    h('div', { style: Object.assign({}, S.msg, { whiteSpace: 'pre-wrap' }), key: 'r2' },
		      `${st.scopeSummary || '暂无范围信息'}\n上次整理  ${org.at ? fmtTime(org.at) : '暂无记录'}` + (org.error ? `  ${org.error}` : '')),
		    h('details', { key: 'engine', style: S.msg }, [
		      h('summary', { key: 'summary' }, st.useSessionModel ? '优先使用会话模型' : llm.configured ? `独立整理模型  ${llm.model}` : '整理模型未配置'),
		      h('div', { key: 'details' }, `独立接口  地址${yc(filled.baseUrl)}，模型${yc(filled.model)}，密钥${yc(filled.apiKey)}\n最早记录  ${when(st.oldest)}    最新记录  ${when(st.newest)}\n${st.dir || ''}`),
		    ]),
		    h('div', { style: S.row, key: 'r3' }, [
		      h('button', { key: 'o', style: S.btn, disabled: busy2, onClick: () => props.setConfirmBox({ title: '立即整理记忆？',
		        lines: ['将读取开放范围内的新消息并调用整理模型，可能产生费用。'], okLabel: '确认整理',
		        onOk: () => act('整理记忆', { op: 'organize', confirm: true, force: true }, refreshAll) }) }, '立即整理'),
		      h('button', { key: 't', style: S.btn, disabled: busy2, onClick: () => act('测试接口', { op: 'testLlm' }) }, '测试整理接口'),
		      h('button', { key: 'rf', style: S.btn, disabled: busy2, title: '刷新记忆', 'aria-label': '刷新记忆', onClick: refreshAll }, icon('RefreshCw')),
		      h('button', { key: 'cfg', style: S.btn, onClick: () => setCfgOpen(!cfgOpen) }, (cfgOpen ? '▾ 收起记忆设置' : '▸ 记忆设置')),
		    ]),
		    local && h('div', { style: S.msg, key: 'm' }, local),
		  ])

		  // ── 配置区（直接复用外层的 ctrlRow，保存走统一的 set 接口）──
		  const cfgApi = {
		    schema,
		    busy: busy2 || props.busy,
		    fieldError: props.fieldError,
		    setFieldError: props.setFieldError,
		    tip,
		    setTip,
		    async run(label, fn, field) {
		      setBusy2(true); say('')
		      try {
		        const saved = await props.run(label, fn, field)
		        if (saved) await refreshAll()
		        return saved
		      } finally { setBusy2(false) }
		    },
		    call: props.call,
		  }
		  const cfgBlock = (() => {
		    if (!cfgOpen || !schema) return null
		    const controls = schema.controls.filter(c => c.plugin === 'long-memory')
		    const { plain, sections } = groupControls(controls)
		    if (plain.length) sections.set('', plain)
		    return h('div', { key: 'cfg' }, [...sections].map(([name, rows]) => h(Fold, {
		      key: 's' + name, busy: cfgApi.busy, title: name || '设置', defaultOpen: props.destination ? props.destination.section === name : ['存储范围', '整理模型'].includes(name),
		      children: () => rows.map(c => ctrlRow(c, cfgApi)),
		    })))
		  })()

		  // ── 记忆库 ──────────────────────────────────────────────────────────
		  const items = (list && list.items) || []
  const editBox = editDraft ? h('div', { style: { ...S.card, border: '1px solid var(--qq-field)', padding: 12, background: 'var(--qq-hover)' }, key: 'edit-memory', ref: editorRef }, [
		    h('div', { style: S.title, key: 'title' }, '编辑记忆'),
		    h('label', { key: 'text-label', style: { display: 'block', fontSize: 12, marginTop: 8 } }, '正文'),
		    h('textarea', { key: 'text', value: editDraft.text, rows: 3, disabled: busy2,
		      style: Object.assign({}, S.input, { width: '100%', minHeight: 72, boxSizing: 'border-box', fontFamily: 'inherit', color: 'inherit', resize: 'vertical' }),
		      onChange: (e) => updateDraft('text', e.target.value) }),
		    h('div', { style: S.row, key: 'meta1' }, [
		      h('label', { key: 'tags-label', style: { fontSize: 12 } }, '标签'),
		      h('input', { key: 'tags', style: Object.assign({}, S.input, { width: 240 }), value: editDraft.tags, disabled: busy2, placeholder: '逗号分隔', onChange: (e) => updateDraft('tags', e.target.value) }),
		      h('label', { key: 'scope-label', style: { fontSize: 12 } }, '会话'),
		      h('input', { key: 'scope', style: Object.assign({}, S.input, { width: 190 }), value: editDraft.scope, disabled: busy2, onChange: (e) => updateDraft('scope', e.target.value) }),
		    ]),
		    h('div', { style: S.row, key: 'meta2' }, [
		      h('label', { key: 'importance-field', style: { ...S.row, padding: 0, fontSize: 12 } }, [
		        '重要性',
		        h('input', { key: 'importance', type: 'number', min: 0, max: 1, step: 0.05, style: S.input, value: editDraft.importance, disabled: busy2, onChange: (e) => updateDraft('importance', e.target.value) }),
		      ]),
		      h('label', { key: 'view-state-field', style: { ...S.row, padding: 0, fontSize: 12 } }, [
		        '记忆状态',
		        h('select', { key: 'view-state', style: Object.assign({}, S.input, { width: 150 }), value: editDraft.viewState, disabled: busy2, onChange: (e) => {
		          updateDraft('viewState', e.target.value)
		          updateDraft('viewStateChanged', true)
		          if (e.target.value === 'current' && ['plan', 'commitment'].includes(editDraft.memoryType)) updateDraft('state', 'active')
		        } }, [
		          ...[['current', '进行中'], ['history', '仅历史'], ['forgotten', '已遗忘']].map(([v, label]) => h('option', { key: v, value: v }, label)),
		        ]),
		      ]),
		      h('label', { key: 'type-label', style: { fontSize: 12 } }, '类型'),
		      h('select', { key: 'type', style: Object.assign({}, S.input, { width: 150 }), value: editDraft.memoryType, disabled: busy2, onChange: (e) => updateDraft('memoryType', e.target.value) }, [
		        ...[['fact', '事实'], ['preference', '偏好'], ['event', '经历'], ['emotion', '情绪'], ['plan', '计划'], ['commitment', '承诺']].map(([v, label]) => h('option', { key: v, value: v }, label)),
		      ]),
		      ['plan', 'commitment'].includes(editDraft.memoryType) ? h('span', { key: 'plan-fields', style: { display: 'contents' } }, [
		        h('label', { key: 'state-label', style: { fontSize: 12 } }, '计划状态'),
		        h('select', { key: 'state', style: Object.assign({}, S.input, { width: 150 }), value: editDraft.state, disabled: busy2, onChange: (e) => updateDraft('state', e.target.value) }, [
		          ...[['active', '进行中'], ['completed', '已完成'], ['cancelled', '已取消'], ['superseded', '已替代'], ['expired', '已过期'], ['stale', '待确认']].map(([v, label]) => h('option', { key: v, value: v }, label)),
		        ]),
		      ]) : null,
		      h('label', { key: 'due-label', style: { fontSize: 12 } }, '截止时间'),
		      editDraft.alarmStatus ? h('span', { key: 'due', style: S.msg }, `跟随闹钟 · ${editDraft.dueAt.replace('T', ' ')}`)
		        : h('input', { key: 'due', 'aria-label': '截止时间', type: 'datetime-local', style: { ...S.input, width: 212 }, value: editDraft.dueAt, disabled: busy2, onChange: (e) => updateDraft('dueAt', e.target.value) }),
		      h('label', { key: 'related-label', style: { fontSize: 12 } }, '关联 ID'),
		      h('input', { key: 'related', style: Object.assign({}, S.input, { width: 220 }), value: editDraft.relatedIds, disabled: busy2 || editDraft.scope !== editDraft.originalScope, placeholder: '逗号分隔', onChange: (e) => updateDraft('relatedIds', e.target.value) }),
		    ]),
		    h('label', { key: 'entities-label', style: { display: 'block', fontSize: 12, marginTop: 8 } }, '关联人物（每行一个；可写 QQ:名字）'),
		    h('textarea', { key: 'entities', value: editDraft.entities, rows: 2, disabled: busy2,
		      style: Object.assign({}, S.input, { width: '100%', minHeight: 48, boxSizing: 'border-box', fontFamily: 'inherit', color: 'inherit', resize: 'vertical' }),
		      onChange: (e) => updateDraft('entities', e.target.value) }),
		    h('div', { style: S.row, key: 'actions' }, [
		      h('button', { key: 'save', style: S.btn, disabled: busy2 || !editDraft.text.trim() || !editDraft.importance.trim(), onClick: saveDraft }, '保存'),
		      h('button', { key: 'cancel', style: S.btn, disabled: busy2, onClick: () => setEditDraft(null) }, '取消'),
		      h('span', { key: 'id', style: { fontSize: 11, opacity: .5 } }, editDraft.id),
		    ]),
		  ]) : null
		  const scopes = list?.scopes || (st.scopes || []).map((s) => s.scope)
		  const pageSelected = items.length > 0 && items.every((m) => selectedIds.includes(String(m.id)))
		  const togglePageSelection = checked => setSelectedIds(checked ? items.map((m) => String(m.id)) : [])
		  const bulkDelete = () => props.setConfirmBox({
		    title: `彻底删除所选 ${selectedIds.length} 条记忆？`,
	    lines: ['只保留本次所选记录的快照，不备份整个记忆库。', '这些记录将从记忆库和导出结果中移除。'],
		    okLabel: '彻底删除',
		    onOk: () => act('批量彻底删除', { op: 'purgeMany', ids: [...selectedIds] }, async () => {
		      setSelectedIds([])
		      await refreshAll()
		    }),
		  })
		  const switchView = view => {
		    setMemoryView(view); setDetail(null); setExportText('')
		    loadList(q, scopeFilter, view)
		  }
		  const pager = list?.lastPage > 0 && h('div', { key: 'pages', className: 'qq-inline', style: { fontSize: 13 } }, [
		    h('button', { key: 'prev', style: S.btn, title: '上一页', 'aria-label': '上一页', disabled: listPending || !list.page,
		      onClick: () => loadList(list.kw, scopeFilter, memoryView, list.page - 1) }, icon('ArrowLeft')),
		    h('span', { key: 'page' }, `${list.page + 1} / ${list.lastPage + 1}`),
		    h('button', { key: 'next', style: { ...S.btn, transform: 'rotate(180deg)' }, title: '下一页', 'aria-label': '下一页', disabled: listPending || list.page === list.lastPage,
		      onClick: () => loadList(list.kw, scopeFilter, memoryView, list.page + 1) }, icon('ArrowLeft')),
		  ])
		  const lib = h('div', { style: { ...S.card, display: 'flex', flexDirection: 'column', gap: 4 }, key: 'lib' }, [
		    h('h3', { key: 't' }, '记忆库'),
		    h('div', { style: S.row, key: 'q' }, [
		      h('input', {
		        key: 'i', type: 'search', style: { ...S.input, flex: '1 1 150px' }, 'aria-label': '搜索记忆', title: '搜索正文、标签、编号或遗忘原因', placeholder: '搜索记忆', value: q,
		        onChange: e => { setQ(e.target.value); if (!e.target.value) loadList('') }, onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent?.isComposing) loadList(e.target.value) },
		      }),
		      h('select', {
		        key: 's', 'aria-label': '筛选会话', style: { ...S.input, flex: '0 1 130px' }, value: scopeFilter,
		        onChange: (e) => { setScopeFilter(e.target.value); loadList(q, e.target.value) },
		      }, [h('option', { key: '', value: '' }, '全部会话'), ...scopes.map((s) => h('option', { key: s, value: s }, s))]),
		      h('button', { key: 'b', title: '搜索记忆', 'aria-label': '搜索记忆', style: S.btn, disabled: busy2, onClick: () => loadList() }, icon('Search')),
		    ]),
		    h('div', { key: 'views', style: { ...S.row, justifyContent: 'space-between', borderBottom: line } }, [
		      h('nav', { key: 'nav', className: 'qq-sub', style: { marginBottom: 0 }, 'aria-label': '记忆状态' },
		        [['current', '当前'], ['history', '仅历史'], ['forgotten', '已遗忘']].map(([view, label]) =>
		          h('button', { key: view, type: 'button', disabled: busy2, 'aria-pressed': memoryView === view,
		            onClick: () => switchView(view) }, `${label} ${list?.counts?.[view] ?? '—'}`))),
		      pager,
		    ]),
			    items.length > 0 && h('div', { key: 'bulk-actions', style: { ...S.row, justifyContent: 'space-between', borderBottom: line, paddingBlock: 6 } }, [
			      h('label', { key: 'select-page', className: 'qq-inline' }, [
			        h('input', { key: 'check', type: 'checkbox', checked: pageSelected, disabled: busy2 || listPending, onChange: e => togglePageSelection(e.target.checked) }),
			        '全选本页',
			      ]),
			      h('span', { key: 'count', style: S.msg }, `已选 ${selectedIds.length} 条`),
			      selectedIds.length > 0 && h('button', { key: 'delete', type: 'button', style: { ...S.btn, color: 'var(--qq-warn)' }, disabled: busy2 || listPending, onClick: bulkDelete }, '批量彻底删除'),
			    ]),
		    h('details', { key: 'io', style: { order: 1 } }, [
		      h('summary', { key: 'open', style: S.msg }, '整库导入与导出'),
		      h('div', { key: 'tools', style: S.row }, [
		      h('button', { key: 'e', style: S.btn, disabled: busy2, onClick: () => act('导出', { op: 'export', format: 'md' }, (r) => setExportText(r.text || '')) }, '导出 md'),
		      h('button', { key: 'ej', style: S.btn, disabled: busy2, onClick: () => act('导出 JSON', { op: 'export', format: 'json' }, (r) => setExportText(r.text || '')) }, '导出 JSON'),
		      h('button', {
		        key: 'imp', style: S.btn, disabled: busy2,
		        onClick: () => {
		          const txt = window.prompt('粘贴要导入的记忆 JSON（导出的 JSON 格式，数组）')
		          if (txt) act('导入', { op: 'import', text: txt }, refreshAll)
		        },
		      }, '导入 JSON'),
		      ]),
		    exportText ? h('textarea', {
		      key: 'exp', readOnly: true, value: exportText, spellCheck: false,
		      style: { width: '100%', minHeight: 120, fontSize: 12, marginTop: 6, padding: '6px 8px', borderRadius: 8, border: '1px solid #d0d5dd', boxSizing: 'border-box' },
		    }) : null,
		    ]),
		    h('div', { style: { maxHeight: 420, overflow: 'auto', marginTop: 6 }, key: JSON.stringify([memoryView, list?.page, list?.kw, list?.scope]),
		      role: 'region', 'aria-label': '记忆列表', 'aria-busy': listPending },
		      listPending ? h('div', { style: S.msg }, '读取中…') : items.length ? items.map((m) => h('div', {
		        key: m.id, style: {
		          padding: '9px 0', borderBottom: line, fontSize: 14,
		        },
		      }, [
	        editDraft?.id === String(m.id) ? editBox : null,
		        h('div', { key: 'a', style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } }, [
		      h('input', { key: 'select', type: 'checkbox', checked: selectedIds.includes(String(m.id)), 'aria-label': `选择记忆 ${m.id}`, title: '选择记忆', disabled: busy2, onChange: e => setSelectedIds(ids => {
		        const current = Array.isArray(ids) ? ids : []
		        return e.target.checked ? [...new Set([...current, String(m.id)])] : current.filter(id => id !== String(m.id))
		      }) }),
		          h('span', { key: 'w', style: S.msg }, m.forgottenAt ? `遗忘于 ${fmtTime(m.forgottenAt)}` : `${m.sourceAt ? '提及' : '记录'}于 ${fmtTime(m.sourceAt || m.createdAt)}`),
		          h('span', { key: 's', style: S.msg }, String(m.scope || '')),
		          h('span', { key: 'i', style: S.chip }, `重要 ${Number(m.importance || 0).toFixed(2)}`),
		          m.alarmStatus && h('span', { key: 'alarm', style: S.chip }, `闹钟 · ${{ scheduled: '待提醒', fired: '已提醒', cancelled: '已取消', queued: '已排队', sending: '发送中', dispatching: '唤醒中' }[m.alarmStatus] || '待核实'}`),
		          m.dueAt && h('span', { key: 'deadline', style: S.chip }, `${m.dueAt <= Date.now() ? '已到期' : '截止'} ${fmtTime(m.dueAt)}`),
		          m.effective != null ? h('span', { key: 'e', style: S.chip }, `清晰度 ${Number(m.effective).toFixed(2)}`) : null,
		          m.forgottenAt ? h('span', { key: 'f', style: S.msg }, m.forgetReason || '已遗忘') : null,
		          m.history ? h('span', { key: 'history', style: S.msg }, `仅历史 · ${m.reason}`) : null,
		          !m.dueAt && m.until && !m.history ? h('span', { key: 'until', style: S.msg }, `自动引用至 ${fmtTime(m.until)}`) : null,
		          m.needsConfirmation ? h('span', { key: 'conflict', style: S.badge(false) }, '偏好冲突，待确认') : null,
		          ...(Array.isArray(m.tags) ? m.tags.slice(0, 4).map((t, i) => h('span', { key: 't' + i, style: S.chip }, t)) : []),
		        ]),
		        h('div', { key: 'b', style: { marginTop: 2 } }, String(m.text || '')),
		        h('div', { key: 'c', style: S.row }, [
		          h('button', { key: 'd', style: S.btn, disabled: busy2, onClick: () => showMemory(m.id) }, '来源与修订'),
		          h('button', { key: 'edit', style: S.btn, disabled: busy2, onClick: () => openEditor(m) }, '编辑'),
		          Number(m.forgottenAt) > 0
		            ? h('button', { key: 'r', style: S.btn, disabled: busy2, onClick: () => act('恢复', { op: 'restore', id: m.id }, refreshAll) }, '恢复')
		            : h('button', { key: 'f', style: S.btn, disabled: busy2, onClick: () => act('忘掉', { op: 'forget', id: m.id }, refreshAll) }, '忘掉'),
		          h('button', {
		            key: 'b2', style: S.btn, disabled: busy2,
		            onClick: () => {
		              const v = window.prompt('新的重要性（0~1）', String(m.importance ?? 0.6))
		              if (v != null) act('改重要性', { op: 'boost', id: m.id, importance: Number(v) }, refreshAll)
		            },
		          }, '改重要性'),
		          h('button', {
		            key: 'p', style: Object.assign({}, S.btn, { color: 'var(--qq-warn)' }), disabled: busy2,
		            onClick: () => {
	              const ok = window.confirm('彻底删除这一条？只保留本条记录快照，然后从库和导出里移除。')
		              if (ok) act('彻底删除', { op: 'purge', id: m.id }, refreshAll)
		            },
		          }, '彻底删除'),
		          h('span', { key: 'id', style: { fontSize: 11, opacity: .5 } }, m.id),
		        ]),
		      ])) : h('div', { style: S.msg }, !list ? '暂无数据' : list.kw || scopeFilter ? '此状态下没有匹配的记忆' :
		        ({ current: '暂无当前记忆', history: '暂无历史记录', forgotten: '暂无已遗忘的记忆' })[memoryView])),
		  ])

		  function showMemory(id) {
		    return act('查看', { op: 'get', id }, r => setDetail({ ...r.item, score: r.score, why: r.why }))
		  }
		  const sources = { cited: '整理时引用', batch: '整理批次内的消息', trigger: '触发记忆工具的消息', corrected: '主人更正', edited: '控制台编辑', moved: '从其他会话移入' }
		  const sourceLabel = m => `${sources[m.sourceKind] || '历史来源'} ${(m.sourceMsgIds || []).join(', ')}`.trim()
		  const recalls = (st.recentRecalls || []).length ? h('details', { key: 'recent', style: { marginBlock: 12 } }, [
		    h('summary', { key: 'title', style: { ...S.title, cursor: 'pointer' } }, '近期召回'),
		    ...st.recentRecalls.map((row, i) => h('div', { key: i, style: S.row }, [
		      h('span', { key: 'when', style: S.msg }, `${fmtTime(row.at)} · ${row.scope} · ${row.via === 'tool' ? '工具查询' : '上下文准备'}`),
		      ...row.ids.map(id => h('button', { key: id, style: S.btn, disabled: busy2, onClick: () => showMemory(id) }, id)),
		    ])),
		  ]) : null
		  // ── 分项详情 ────────────────────────────────────────────────────────
		  const detailBox = detail ? h('div', { style: S.card, key: 'detail' }, [
		    h('div', { style: S.title, key: 't' }, '记忆来源与修订'),
		    h('div', { style: Object.assign({}, S.msg, { whiteSpace: 'pre-wrap' }), key: 'b' },
		      `${detail.memory && detail.memory.text}\n\n`
		      + `入库 ${fmtTime(detail.memory.createdAt)}${detail.memory.sourceAt ? ` · 原消息 ${fmtTime(detail.memory.sourceAt)}` : ''}\n`
		      + `相关 ${detail.score ? detail.score.relevance : '—'}｜新鲜 ${detail.score ? detail.score.fresh : '—'}｜重要 ${detail.score ? detail.score.importance : '—'}\n`
		      + `当前综合分 ${detail.score ? detail.score.score : '—'}\n`
		      + `来源 ${detail.memory.scope} · ${sourceLabel(detail.memory)}`),
		    ...(detail.memory.revisions || []).slice().reverse().map((rev, i) => h('div', { key: `rev-${i}`, style: { ...S.msg, marginBlock: 6 } },
		      `${fmtTime(rev.at)} 修改前 · ${sourceLabel(rev)}${rev.sourceAt ? ` · 原消息 ${fmtTime(rev.sourceAt)}` : ''}\n${rev.text}`)),
		    detail.why && detail.why.length ? h('div', { style: S.msg, key: 'w' }, '命中原因：' + detail.why.join(' / ')) : null,
		    h('button', { key: 'x', style: S.btn, onClick: () => setDetail(null) }, '关闭'),
		  ]) : null

		  // ── 预览 ────────────────────────────────────────────────────────────
		  const previewBox = h('div', { style: S.card, key: 'pv' }, [
		    h('div', { style: S.title, key: 't' }, '预览整理效果（可能调用模型并产生费用，不写库、不推进水位）'),
		    h('div', { style: S.row, key: 'r' }, [
		      h('input', {
		        key: 'i', style: Object.assign({}, S.input, { width: 220 }), placeholder: 'scope，如 private:123456',
		        defaultValue: previewScope, onChange: (e) => setPreviewScope(e.target.value),
		      }),
		      h('button', {
		        key: 'b', style: S.btn, disabled: busy2,
		        onClick: () => act('预览', { op: 'preview', scope: previewScope }, (r) => setPreviewOut(r)),
		      }, '抽一次看看'),
		    ]),
		    previewOut ? h('div', { style: Object.assign({}, S.msg, { whiteSpace: 'pre-wrap' }), key: 'o' },
		      previewOut.ok
		        ? `会记 ${previewOut.wouldAdd || 0} 条：\n` + (previewOut.items || []).map((x) => `- [${Number(x.importance || 0).toFixed(2)}] ${x.text}`).join('\n')
		        : `失败：${previewOut.code || ''} ${previewOut.reason || ''}`) : null,
		  ])

	  return h('div', { style: { overflowWrap: 'anywhere' } }, [top, cfgOpen ? cfgBlock : null, recalls, detailBox, lib, previewBox])
		}


		const roomCss = `
		.qq-console .loft{--sand:#ffda98;--sea:#91e5d3;--rim:#cedff424;--hint:#afbbce;--slate:#172439;--tile:#24354e;background:var(--slate);border-radius:20px;padding:0;overflow:hidden;color:#f9f9f3;font-size:13px;box-shadow:0 12px 32px #10182b26;container:loft / inline-size;color-scheme:dark}
		.loft *{box-sizing:border-box}
		.loft :is(button,input,select){font:inherit!important;color:inherit;border:1px solid var(--rim);border-radius:10px;background:var(--tile);min-height:33px;padding:6px 10px;letter-spacing:0;max-width:100%;min-width:0}
		.loft button{display:inline-flex;justify-content:center;align-items:center;gap:6px;transition:background .14s,border-color .14s}
		.loft button:hover:not(:disabled){background:#354b6c;border-color:#cedff46b;box-shadow:none}
		.loft button[aria-pressed=true],.loft button.primary,.loft button.primary:hover:not(:disabled){color:#222f40;background:var(--sand);border-color:transparent;font-weight:650!important}
		.loft .title{font-weight:700;font-size:19px;letter-spacing:1px;line-height:1.3}
		.loft .lh,.loft .bar,.loft .line,.loft .cluster,.loft .saves{display:flex;align-items:center;gap:8px;min-width:0}
		.loft .lh{padding:15px 18px;justify-content:space-between;flex-wrap:wrap;gap:12px}
		.loft .lh select{max-width:156px}
		.loft .lh .brand{display:grid;place-items:center;color:var(--sand);width:39px;height:39px;border-radius:12px;background:#fff2cc15}
		.loft small,.loft .desc{font-size:12px;line-height:1.6;color:var(--hint)}
		.loft .space{display:grid;grid-template-columns:minmax(0,1fr) 280px;border-top:1px solid var(--rim)}
		.loft .world{position:relative;isolation:isolate;min-width:0;overflow:hidden;background:#263651;min-height:clamp(480px,64cqw,765px);display:grid;place-items:center}
		.loft canvas,.loft .postcard{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;cursor:grab;object-fit:contain}
		.loft canvas:active{cursor:grabbing}
		.loft .glass{border:1px solid #fff3;border-radius:14px;background:#14253ad4;box-shadow:0 3px 14px #18204321;color:#fff}
		.loft .glance{pointer-events:none;position:absolute;top:14px;left:14px;display:flex;gap:8px;align-items:center;padding:7px 11px;border-radius:20px;font-size:12px}
		.loft .feedback{pointer-events:none;position:absolute;bottom:65px;left:50%;transform:translateX(-50%);width:max-content;max-width:92%;text-align:center;padding:8px 14px;line-height:1.6;font-size:13px}
		.loft .places{position:absolute;bottom:68px;left:50%;transform:translateX(-50%);display:flex;align-items:center;flex-wrap:wrap;justify-content:center;max-width:94%;width:max-content;gap:6px;padding:7px 9px;font-size:12px}
		.loft .places strong{padding-inline:5px;color:var(--sand)}
		.loft .places button{min-height:29px;padding:4px 8px}
		.loft .glance i{width:7px;height:7px;background:#9de5bf;border-radius:50%;box-shadow:0 0 0 3px #91e5d329}
		.loft .bar{position:absolute;bottom:13px;left:50%;transform:translateX(-50%);padding:4px;gap:1px;white-space:nowrap}
		.loft .bar button{padding:5px 8px;min-height:30px;background:transparent;border:0;border-radius:9px}
		.loft .bar button:hover{background:#ffffff24}
		.loft .bar button[aria-pressed=true]{background:var(--sand)}
		.loft .bar .rule{width:1px;height:16px;background:#fff4;margin-inline:4px}
		.loft .panel{padding:14px 14px 18px;min-width:0;display:flex;flex-direction:column;gap:15px;max-height:clamp(480px,64cqw,765px);overflow:auto;scrollbar-width:thin;scrollbar-color:#5c7088 transparent}
		.loft .tabs{display:grid;grid-template-columns:repeat(4,1fr);background:#0d192a;gap:4px;padding:4px;border-radius:12px}
		.loft .tabs button{padding:5px 0;border:0;min-height:29px;color:var(--hint);background:none}
		.loft .tabs button[aria-pressed=true]{background:#344861;color:#fff}
		.loft .line,.loft .saves{justify-content:space-between}
		.loft .line select{max-width:62%}
		.loft .ctrls{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
		.loft .mood{padding:0;border:0;display:grid;justify-items:stretch;gap:3px;background:none;font-size:12px!important;color:var(--hint)}
		.loft .mood[aria-pressed=true]{color:var(--sand);background:none}
		.loft .mood span{display:grid;place-items:center;border-radius:10px;min-width:38px;min-height:43px;margin:2px;color:#fff5cb;box-shadow:inset 0 0 0 1px #ffffff2b}
		.loft .mood[aria-pressed=true] span{outline:2px solid var(--sand);outline-offset:1px}
		.loft .swatches{display:grid;grid-template-columns:repeat(3,1fr);gap:6px}
		.loft .swatches button{padding:7px 0;font-size:12px!important;gap:5px}
		.loft .swatches i,.loft .paint{display:inline-block;flex:none;border-radius:50%;height:15px;width:15px;box-shadow:inset 0 0 0 1px #fff3}
		.loft .subtle{background:none;border:0;min-height:22px;font-size:12px!important;color:var(--sea);padding:0 4px}
		.loft .block{background:#25364c88;border:1px solid var(--rim);border-radius:13px;padding:12px;display:grid;gap:10px;min-width:0}
		.loft .switch{justify-content:space-between;text-align:left;padding:3px 1px;width:100%;background:transparent;border:0!important}
		.loft .switch i{border-radius:24px;width:33px;height:19px;background:#506077;padding:3px;flex:none}
		.loft .switch i::before{content:'';display:block;width:13px;height:13px;border-radius:50%;background:#fff;transition:transform .2s}
		.loft .switch[aria-checked=true] i{background:#55bda9}
		.loft .switch[aria-checked=true] i::before{transform:translateX(14px)}
		.loft .stack{display:grid;align-content:start;gap:10px;min-width:0}
		.loft .stack>button{width:100%}
		.loft .grid{display:grid;grid-template-columns:1fr 1fr;gap:7px}
		.loft .cluster{flex-wrap:wrap}
		.loft .expand{flex:1}
		.loft .note{padding:12px;border-radius:12px;background:#f4cb8d14;color:#ffddaa;font-size:12px}
		.loft .hist{border-bottom:1px solid var(--rim);padding-bottom:10px}
		.loft .saves{padding:9px 16px;border-top:1px solid var(--rim);font-size:12px;color:var(--hint);flex-wrap:wrap}
		.loft .saves [role=alert]{color:#ffbc98}
		.loft .blank{display:grid;place-items:center;gap:14px;padding:50px 16px;text-align:center}
		.loft .danger{color:#ffb8ad}
		.loft :focus-visible{outline:2px solid var(--sand)!important}
		.loft:fullscreen{width:100%;height:100%;border-radius:0;overflow:auto;display:flex;flex-direction:column}
		.loft:fullscreen .space{flex:1}
		.loft:fullscreen :is(.world,.panel){min-height:0;max-height:none}
		.loft:fullscreen .panel{height:calc(100vh - 120px)}
		@container loft (max-width:780px){
		 .loft .space{grid-template-columns:minmax(0,1fr)}
		 .loft .world{min-height:clamp(306px,86cqw,590px)}
		 .loft .panel{max-height:none}
		 .loft .lh{padding:12px}
		 .loft .glance{top:9px;left:9px;font-size:11px;padding:4px 9px}
		 .loft .bar{bottom:7px;padding:3px}
		 .loft .bar button{padding:4px 6px;min-height:27px}
		 .loft .saves{padding:10px}
		 .loft:fullscreen .world{min-height:72vh}
		 .loft:fullscreen .panel{height:auto}
		}
		@container loft (max-width:400px){
		 .loft .lh>.cluster{width:100%;justify-content:space-between}
		 .loft .lh select{flex:1;max-width:120px}
		}
		`
		function loftIcon(name,size=17) {
		 const marks = {
		   house:'M2 11 12 3l10 8M5 9v12h14V9M9 20v-6h6v6M15 4V2h3v5',
		   shot:'M3 7h4l2-3h6l2 3h4v13H3ZM16 13a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
		   full:'M4 9V4h5m6 0h5v5m0 6v5h-5M9 20H4v-5',
		   left:'M9 4 5 8l4 4M5 8h9a6 6 0 0 1 0 12h-4',
		   right:'m15 4 4 4-4 4m4-4h-9a6 6 0 0 0 0 12h4',
		   plus:'M5 12h14m-7-7v14', minus:'M5 12h14',
		   reset:'M4 11v-6m0 6h6M4 11a8 8 0 1 1 2 7',
		   drag:'M12 2v20m-3-17 3-3 3 3m-6 14 3 3 3-3M2 12h20M5 9l-3 3 3 3m14-6 3 3-3 3',
		   day:'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2',
		   dawn:'M2 17h20M7 17a5 5 0 0 1 10 0M5 21h14M12 2v6m-3-3 3-3 3 3M3 9l2 2m16-2-2 2',
		   sunset:'M2 17h20M7 17a5 5 0 0 1 10 0M5 21h14M12 2v6m-3-3 3 3 3-3M3 9l2 2m16-2-2 2',
		   night:'M21 13A9 9 0 1 1 11 3a7 7 0 0 0 10 10ZM18 2v5m-2-2h4',
		   bulb:'M9 18c0-4-4-4-4-9a7 7 0 1 1 14 0c0 5-4 5-4 9zM10 22h4',
		   screen:'M3 4h18v13H3zm9 13v4m-4 0h8',clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2',
		 }
		 return h('svg',{viewBox:'0 0 24 24',width:size,height:size,fill:'none',stroke:'currentColor',strokeWidth:1.8,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},h('path',{d:marks[name]}))
		}
		// 房间只在打开时创建 GPU 资源。WebGL 2 实例绘制，离开时释放全部缓冲与监听。
		function roomCanvas(canvas, art, hooks) {
		 const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: false, alpha: false })
		 if (!gl) throw new Error('浏览器未开启 WebGL 2。可以在右侧管理小屋或保存静态照片。')
		 const release = []
		 function own(obj, fn) { release.push(() => fn.call(gl,obj)); return obj }
		 function program(vs,fs) {
		   const p=own(gl.createProgram(),gl.deleteProgram)
		   for(const [kind,source] of [[gl.VERTEX_SHADER,vs],[gl.FRAGMENT_SHADER,fs]]) {
		     const s=gl.createShader(kind)
		     gl.shaderSource(s,'#version 300 es\nprecision highp float;\n'+source)
		     gl.compileShader(s)
		     if (!gl.getShaderParameter(s,gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s))
		     gl.attachShader(p,s);gl.deleteShader(s)
		   }
		   gl.linkProgram(p)
		   if(!gl.getProgramParameter(p,gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p))
		   return p
		 }
		 const objects = program(`
		 layout(location=0) in vec3 point;
		 layout(location=1) in vec3 normal;
		 layout(location=2) in vec3 center;
		 layout(location=3) in vec3 size;
		 layout(location=4) in vec4 rotation;
		 layout(location=5) in vec4 paint;
		 layout(location=6) in vec2 extra;
		 uniform vec3 right, up, towards, focus;
		 uniform vec2 scale;
		 out vec3 N,P;
		 out vec4 albedo;
		 out vec2 effect;
		 mat2 turn(float a){float s=sin(a), c=cos(a);return mat2(c,s,-s,c);}
		 vec3 spin(vec3 p){
		   p.xy=turn(rotation.x)*p.xy;
		   p.yz=turn(rotation.z)*p.yz;
		   p.zx=turn(rotation.y)*p.zx;
		   p.zx=turn(rotation.w)*p.zx;
		   return p;
		 }
		 void main(){
		   vec3 p=center+spin(point*size*.005);
		   P=p; N=normalize(spin(normal/size)); albedo=paint; effect=extra;
		   if(extra.y>1.) albedo.rgb=mix(albedo.rgb,vec3(.34,.63,.994),.72*max(0.,-point.y*.01));
		   vec3 v=p-focus;
		   gl_Position=vec4(vec2(dot(v,right),dot(v,up))*scale,-dot(towards,v)/68.,1.);
		 }`,`
		 in vec3 N,P;
		 in vec4 albedo;
		 in vec2 effect;
		 uniform vec3 lamp, towards, sun, focus;
		 uniform float closeup;
		 uniform float night, lamps, clockTime, pass;
		 uniform highp sampler2DShadow sunMap;
		 out vec4 result;
		 void main(){
		   if(pass>.5){result=vec4(1.);return;}
		   // 人物特写剖去镜头与住客之间的远端围栏或墙体，保留坐垫、近处道具和整块地面。
		   if(closeup>.5&&P.y>.045&&dot(towards.xz,P.xz-focus.xz)>1.26*length(towards.xz))discard;
		   vec3 n=normalize(N);
		   vec3 ray=normalize(vec3(.48,1.,.44));
		   vec3 eastward=normalize(vec3(.44,0.,-.48));
		   vec3 north=cross(ray,eastward);
		   vec3 pos=P-vec3(1.8,1.55,1.2)+n*.013;
		   vec2 hit=vec2(dot(eastward,pos),dot(north,pos))/21.+.5;
		   float z=.5-dot(ray,pos)/136.-.00019;
		   float visible=0.;
		   vec2 r=vec2(.00183,.00105);
		   for(int i=0;i<9;i++){
		     r=mat2(-.73737,.67549,-.67549,-.73737)*r;
		     visible+=texture(sunMap,vec3(hit+r*(.5+.138*float(i)),z));
		   }
		   visible/=9.;
		   if(effect.y>3.5){
		     vec2 block=vec2(abs(n.x)>.55?P.z:P.x,P.y);
		     vec2 cell=block*vec2(2.06,1.62);
		     float noise=fract(sin(dot(floor(cell)+floor(P.xz),vec2(13.1,43.7)))*595.6);
		     vec3 stone=albedo.rgb*(.81+n.y*.09+n.z*.15);
		     vec2 tile=fract(cell);
		     if(abs(n.y)<.4 && tile.x>.12 && tile.x<.87 && tile.y>.27 && tile.y<.89){
		       stone*=vec3(.44,.53,.62)+noise*.21;
		       if(noise>.76)stone=mix(stone,vec3(1.,.74,.42),night*.85);
		     }
		     vec3 atmosphere=mix(vec3(.66,.742,.811),vec3(.112,.166,.263),night);
		     stone=mix(stone*(1.-night*.67),atmosphere,.48+.275*smoothstep(11.,35.,length(P.xz)));
		     if(noise>.739 && tile.x>.12&&tile.x<.87&&tile.y>.27&&tile.y<.89&&abs(n.y)<.42) stone+=night*vec3(.63,.474,.234)*(.54+.46*noise);
		     result=vec4(stone,albedo.a);return;
		   }
		   float top=.5+.5*n.y;
		   vec3 c=albedo.rgb;
		   if(effect.y< -2.5){
		     float waves=sin(P.x*9.+3.*sin(P.z*9.47+clockTime))*.39+.47*sin(P.z*31.+P.x*11.+clockTime);
		     c+=vec3(.052,.093,.098)*waves+.126*smoothstep(.65,.94,waves);
		   }
		   if(effect.y>2.5){
		     float strip=floor(P.z*4.6);
		     float board=P.x*.42+strip*.372;
		     float k=fract(sin(dot(vec2(floor(board),strip),vec2(15.3722,4.3923)))*245.32);
		     float w=sin(P.x*1.26+strip*21.14)*3.5;
		     float grain=sin(P.z*223.+w+sin(P.z*63.+P.x*2.1)*1.981);
		     float seam=smoothstep(.965,1.,fract(board))+.7*smoothstep(.952,1.,fract(P.z*4.6));
		     c*=.79+.24*k+.025*grain-.14*seam;
		   }
		   if(effect.y< -1.5){
		     c*=.96+.048*sin(P.y*361.)*cos(P.x*301.+P.z*213.);
		   }
		   float dir=max(0.,dot(n,normalize(vec3(-.63,1.,.56))));
		   float edge=pow(max(0.,1.-abs(dot(n,towards))),3.);
		   vec3 direct=vec3(.99,.92,.82)*dir*.175;
		   vec3 ambient=mix(vec3(.55,.514,.503),vec3(.926,.946,.987),top);
		   float east=exp(-.73*length(vec3((P.x+3.1)*.64,P.y-2.,P.z)));
		   vec3 bounce=vec3(.9,.67,.57)*max(0.,n.z)*.13+vec3(.72,.82,1.)*max(n.x,0.)*.14;
		   vec3 lit=c*(ambient+bounce+direct+sun*east*.133);
		   lit*=mix(vec3(1.),vec3(.62,.625,.84),night);
		   vec3 lampDir=lamp-P;
		   float shine=lamps*(.92+.56*night)/(1.+dot(lampDir,lampDir)*.95);
		   lit+=shine*(.38+.62*max(dot(normalize(lampDir),n),0.))*vec3(1.,.62,.225)*(.44+c);
		   float glow=max(0.,1.-abs(P.z+2.56)*.86)*smoothstep(2.,3.7,P.y)*lamps;
		   if(P.z<3.&&P.y<3.7){
		     vec2 p=P.xz;
		     float inside=exp(-.44*length(p-vec2(.27,-.34)))+exp(-.54*length(p-vec2(5.445,-1.36)))+exp(-.66*length(p-vec2(-2.,-1.664)));
		     lit+=lamps*night*inside*vec3(.27,.169,.059)*(.22+c);
		   }
		   lit+=glow*vec3(.24,.115,.042);
		   lit*=1.-(1.-visible)*vec3(.24,.223,.192);
		   if(P.y<1.9 && top>.7 && P.z<3.1 && P.x<3.2) {
		      vec2 uv=P.xz+vec2(.58,.84)*P.y;
		      float rim=smoothstep(-.035,.025,abs(fract((uv.x-.58*uv.y)*.557)-.5)-.019);
		      float exitLine=smoothstep(-1.95,-1.78,uv.y);
		      lit+=vec3(1.,.86,.62)*(.56+c)*.195*visible*rim*exitLine*(1.-night);
		   }
		   lit+=.024*edge+.017*max(0.,n.y);
		   if(effect.x>0.) lit=mix(lit,c*(1.08+.28*effect.x),min(1.,effect.x));
		   if(effect.y>.5&&effect.y<1.5) lit=mix(c, sun, clamp((3.32-P.y)*.57,0.,.89));
		   if(effect.y<-.5 && effect.y> -1.5) lit=mix(lit,c,.6);
		   result=vec4(lit,albedo.a);
		 }`)
		 const finish = program(`
		 out vec2 uv;
		 void main(){
		  uv=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2));
		  gl_Position=vec4(uv*2.-1.,0.,1.);
		 }`,`
		 in vec2 uv;
		 uniform sampler2D picture;
		 uniform highp sampler2D depth;
		 uniform vec2 pixel;
		 uniform float span, selected, night, warm;
		 out vec4 result;
		 vec3 backdrop(){
		   vec2 d=(uv-.5)*vec2(pixel.y/pixel.x,1.);
		   vec3 top=mix(vec3(.478,.576,.649),vec3(.107,.147,.283),night);
		   vec3 bottom=mix(vec3(.68,.721,.778),vec3(.107,.154,.215),night);
		   top=mix(top,vec3(.43,.4,.65),warm*.61);
		   bottom=mix(bottom,vec3(1.,.693,.494),warm*.74);
		   vec3 c=mix(bottom,top,smoothstep(-.15,1.18,uv.y));
		   c+=vec3(.135,.129,.104)*exp(-3.8*dot(d+vec2(.22,-.06),d+vec2(.22,-.06)));
		   vec2 q=d-vec2(0.,-.323);
		   c*=1.-.38*exp(-dot(q*q,vec2(10.,73.)));
		   vec2 g=d*28.;
		   vec2 f=fract(g)-.5;
		   float rng=fract(sin(dot(floor(g),vec2(12.9898,78.233)))*4667.);
		   float radius=.018+.046*rng;
		   c+=smoothstep(.895,.99,rng)*(1.-smoothstep(.005,radius,length(f)))*(.012+night*.075);
		   return c;
		 }
		 void main(){
		   float d=texture(depth,uv).r;
		   vec4 raw=texture(picture,uv);
		   bool self=abs(raw.a-selected)<.001;
		   float hl=0., shade=0., halo=0.;
		   vec3 c=d>=.9999 ? backdrop() : raw.rgb;
		   if(d<.9999 || selected>0.){
		     vec2 r=vec2(.985,.173);
		     for(int i=0;i<16;i++) {
		       float amount=(float(i)+.7)/16.;
		       r=mat2(-.73737,.67549,-.67549,-.73737)*r;
		       vec2 offset=pixel*r;
		       vec2 u=uv+offset*(1.65+amount*amount*span);
		       float delta=(d-texture(depth,u).r)*136.;
		       float reach=.033+.402*amount;
		       shade+=smoothstep(.011,reach*.61,delta)*(1.-smoothstep(reach,.73,delta));
		       vec3 near=texture(picture,u).rgb;
		       halo+=smoothstep(.842,1.,near.r)*smoothstep(.78,1.,near.g)*max(0.,near.r-near.b);
		       if(selected>0. && abs(texture(picture,uv+offset*3.5).a-selected)<.001) hl+=1.;
		     }
		   }
		   if(d<.9999) {
		     c*=1.-min(.42,shade*.042)*vec3(.83,.915,1.);
		     c+=vec3(.082,.045,.012)*halo*.21;
		     c=clamp((c-.45)*1.055+.461,0.,1.);
		     if(selected>0. && self) c+=vec3(.058,.049,.014);
		   }
		   if(!self && hl>0.) c=mix(c,vec3(1.,.919,.56),smoothstep(0.,3.,hl));
		   result=vec4(c,1.);
		 }`)
		 const uniforms = (p,s) => gl.getUniformLocation(p,s)
		 // 花园/街区采用原画的单帧，写入场景深度和拾取编号。切换地点无需引入 Three。
		 const card=program(`
		 out vec2 uv;
		 uniform vec3 anchor;
		 uniform float rise;
		 uniform vec2 extent;
		 void main(){
		   vec2 p=vec2(float(gl_VertexID&1),float(gl_VertexID>>1));
		   uv=vec2(p.x,1.-p.y);
		   gl_Position=vec4(anchor.xy+(p-vec2(.5,0.))*extent,anchor.z-p.y*rise,1.);
		 }`,`
		 in vec2 uv;
		 uniform sampler2D sheet;
		 uniform float number,submerged,phase;
		 out vec4 result;
		 void main(){
		   vec4 rgba=texture(sheet,uv);
		   if(rgba.a<.28)discard;
		   if(submerged>0.){
		     float line=1.-uv.y-submerged+.009*sin(uv.x*23.+phase)+.006*sin(uv.x*41.-phase);
		     if(line<0.)discard;
		     rgba.rgb=mix(vec3(.66,.93,1.),rgba.rgb,smoothstep(0.,.025,line));
		   }
		   result=vec4(rgba.rgb,number);
		 }`)
		 const portrait=own(gl.createTexture(),gl.deleteTexture)
		 let portraitKey='',portraitReady=false,ratio=1
		 async function setPortrait(id,mode){
		   const key=id?id+'/'+mode:''
		   if(key===portraitKey)return
		   portraitKey=key
		   if(!id){portraitReady=false;return}
		   try{
		     const data=await hooks.loadStill(id)
		     if(stopped||portraitKey!==key)return
		     const {width:w,height:h,rgba}=data
		     const bytes=Uint8Array.fromBase64?Uint8Array.fromBase64(rgba):Uint8Array.from(atob(rgba),c=>c.charCodeAt(0))
		     if(w>512||h>512||bytes.length!==w*h*4)throw new Error('图像不完整')
		     const frame=document.createElement('canvas');frame.width=w;frame.height=h
		     const c=frame.getContext('2d')
		     c.putImageData(new ImageData(new Uint8ClampedArray(bytes.buffer,bytes.byteOffset,bytes.byteLength),w,h),0,0)
		     if(mode==='read'||mode==='chat'){
		       c.translate(w*.5,h*.635)
		       c.fillStyle='#294976';c.strokeStyle='#efc97d';c.lineWidth=2
		       if(mode==='read'){for(const sign of [-1,1]){
		         c.save();c.scale(sign,1);c.beginPath();c.moveTo(0,-8);c.lineTo(49,-17);c.lineTo(45,20);c.lineTo(0,30);c.closePath();c.fill();c.stroke();c.restore()
		       }}else{c.fillRect(-13,-22,26,46);c.strokeRect(-13,-22,26,46)}
		     }
		     gl.activeTexture(gl.TEXTURE3);gl.bindTexture(gl.TEXTURE_2D,portrait)
		     gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR)
		     gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR)
		     gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,frame)
		     frame.width=0;ratio=w/h;portraitReady=true;wake()
		   }catch{if(!stopped&&portraitKey===key){portraitReady=false;portraitKey='';hooks.hint('未能载入住客，点刷新重试。')}}
		 }
		 const groups = []
		 for(const [key,vertices] of Object.entries(art.shapes)){
		   const vao=own(gl.createVertexArray(),gl.deleteVertexArray)
		   gl.bindVertexArray(vao)
		   const data=own(gl.createBuffer(),gl.deleteBuffer)
		   gl.bindBuffer(gl.ARRAY_BUFFER,data)
		   gl.bufferData(gl.ARRAY_BUFFER,new Int8Array(vertices),gl.STATIC_DRAW)
		   for(let i=0;i<2;i++){
		     gl.enableVertexAttribArray(i);gl.vertexAttribPointer(i,3,gl.BYTE,false,6,i*3)
		   }
		   const stream=own(gl.createBuffer(),gl.deleteBuffer)
		   gl.bindBuffer(gl.ARRAY_BUFFER,stream)
		   let cursor=0
		   for(const [i,n] of [3,3,4,4,2].entries()){
		     gl.enableVertexAttribArray(i+2);gl.vertexAttribPointer(i+2,n,gl.FLOAT,false,64,cursor)
		     gl.vertexAttribDivisor(i+2,1);cursor+=n*4
		   }
		   const group = { key,vao,stream,count:vertices.length/6 }
		   groups.push(group)
		 }
		 const shadow=own(gl.createFramebuffer(),gl.deleteFramebuffer)
		 const sunMap=own(gl.createTexture(),gl.deleteTexture)
		 gl.bindTexture(gl.TEXTURE_2D,sunMap)
		 gl.texImage2D(gl.TEXTURE_2D,0,gl.DEPTH_COMPONENT24,1024,1024,0,gl.DEPTH_COMPONENT,gl.UNSIGNED_INT,null)
		 gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_COMPARE_MODE,gl.COMPARE_REF_TO_TEXTURE)
		 for(const k of [gl.TEXTURE_MAG_FILTER,gl.TEXTURE_MIN_FILTER])gl.texParameteri(gl.TEXTURE_2D,k,gl.LINEAR)
		 gl.bindFramebuffer(gl.FRAMEBUFFER,shadow)
		 gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.DEPTH_ATTACHMENT,gl.TEXTURE_2D,sunMap,0)
		 gl.drawBuffers([gl.NONE])
		 gl.readBuffer(gl.NONE)
		 gl.bindFramebuffer(gl.FRAMEBUFFER,null)
		 const framebuffer=own(gl.createFramebuffer(),gl.deleteFramebuffer)
		 const color=own(gl.createTexture(),gl.deleteTexture),depth=own(gl.createTexture(),gl.deleteTexture)
		 function resize(w,h){
		   canvas.width=w;canvas.height=h
		   gl.bindFramebuffer(gl.FRAMEBUFFER,framebuffer)
		   for (const [tex,isDepth] of [[color,false],[depth,true]]) {
		     gl.bindTexture(gl.TEXTURE_2D,tex)
		     gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.NEAREST)
		     gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.NEAREST)
		     gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE)
		     gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE)
		     if(isDepth) gl.texImage2D(gl.TEXTURE_2D,0,gl.DEPTH_COMPONENT24,w,h,0,gl.DEPTH_COMPONENT,gl.UNSIGNED_INT,null)
		     else gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,w,h,0,gl.RGBA,gl.UNSIGNED_BYTE,null)
		     gl.framebufferTexture2D(gl.FRAMEBUFFER,isDepth?gl.DEPTH_ATTACHMENT:gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,tex,0)
		   }
		   if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE) throw new Error('无法创建房间画布')
		   gl.bindFramebuffer(gl.FRAMEBUFFER,null)
		 }

		const byKey=new Map(groups.map(g=>[g.key,g]))
		 let current=null, items=[], dynamic=[], frame=0, then=0, visible=true, stopped=false, dirty=true, low=false
		 let choice='', edit=false, motion=true, yaw=.695, pitch=.501, zoom=1, focus=[0,1.809,0], drag=null
		 let viewScale=1, hostPoint, px=1, follow=false, viewKey=""

		 function compile(){
		   if(!current) return
		   dirty=true
		   const {scene,world,paint}=current
		   items=world.objects
		   if(current.model&&world.portrait?.templatePos)items.at(-1).pos=world.portrait.templatePos
		   for(const g of groups){ g.rows=[]; g.moving=[] }
		   dynamic=[]
		   for(const [i,item] of items.entries()){
		     if(item.id==='cat'&&current.still==='cat')continue
		     for(const p of item.id==='host' && current.model ? current.model : art.models[item.model]){
		       const [shape,x,y,z,w,h,d,material,rz=0,ry=0,rx=0,tag='']=p
		       if (tag==='display' && !scene.screen) continue
		       if (tag==='phone' && world.mode!=='chat' || tag==='mic' && world.mode!=='sing' ||
		           tag==='book' && world.mode!=='read' || tag==='brush' && world.mode!=='paint') continue
		       const rgb=material==='tint'? item.tint : (paint[material] ?? material)
		       const glow=(['fairy','lamp'].includes(material)&&scene.light)?1.3
		         : ['sun','stars'].includes(material) || (material==='screen'&&scene.screen) ? .95 : 0
		       const g=byKey.get(shape)
		       const row={item,x,y,z,w,h,d,rz,ry,rx,tag}
		       const animated=item.id==='host'||tag&&tag!=='display'
		       const data=animated ? g.moving : g.rows
		       if(animated) dynamic.push(row)
		       row.data=data;row.start=data.length
		       data.push(0,0,0,w,h,d,rz,ry,rx,0,(rgb>>16)/255,((rgb>>8)&255)/255,(rgb&255)/255,
		         (i+1)/255,glow,material==='sky'?1:tag==='display'?-1:tag==='hair'?2:item.id==='skyline'?4:material==='water'?-3:material==='wood'||material==='deck'?3:['sofa','quilt','rug','peach'].includes(material)?-2:0)
		       if(!animated) transform(row,0)
		     }
		   }
		   for(const g of groups){
		     gl.bindBuffer(gl.ARRAY_BUFFER,g.stream)
		     g.fixed=g.rows.length
		     g.buffer=new Float32Array(g.moving.length)
		     gl.bufferData(gl.ARRAY_BUFFER,4*(g.fixed+g.buffer.length),gl.DYNAMIC_DRAW)
		     if(g.fixed) gl.bufferSubData(gl.ARRAY_BUFFER,0,new Float32Array(g.rows))
		     g.rows=null
		   }
		 }
		 function walk(t) {
		   const {path}=current.world
		   const p=items.at(-1).pos
		   if(path.length<2) return p
		   const n=path.length-1, leg=(t*.67)%(2*n+6)
		   if(leg<3) return path[0]
		   if(leg>=3+n && leg<n+6) return path[n]
		   const forward=leg<3+n
		   const k=forward?leg-3:2*n+6-leg
		   const j=Math.min(n-1,Math.floor(k)),a=path[j],b=path[j+1], u=k-j
		   const sign=forward?1:-1, dx=b[0]-a[0],dz=b[2]-a[2]
		   return [a[0]+dx*u,.031*Math.sin(t*6)**2,a[2]+dz*u,Math.atan2(sign*dx,sign*dz)]
		 }
		 let clock=new Date()
		 function transform(row,t) {
		   const {data:a,start:i,item,tag}=row
		   let [cx,cy,cz,yaw]=item.id==='host'?hostPoint:item.pos
		   let {x,y,z,rz,ry,rx}=row
		   if(tag==='hour'||tag==='minute'){
		     const k=tag==='minute'?clock.getUTCMinutes()/60:((clock.getUTCHours()+8)+clock.getUTCMinutes()/60)/12
		     rz=-k*Math.PI*2
		     x-=Math.sin(rz)*row.h*.44;y+=Math.cos(rz)*row.h*.44
		   }
		   if(tag==='tail'){z+=.187*Math.sin(t*3)*Math.max(0,y-.185);rx+=.236*Math.sin(t*3)}
		   if(tag==='drape') x+=.032*Math.sin(t*1.58+z)
		   if(tag==='cloud') z+=.091*Math.sin(t*.21)
		   if(tag.startsWith('steam')){
		     const v=(t*.45+Number(tag.at(-1))*.333)%1
		     y=.327+v*.36;x=.066*Math.cos(t*2+y*10)
		     a[i+3]=.04*Math.sin(v*Math.PI)+.002
		   }
		   if(item.id==='host'){
		     const mode=current.world.mode
		     const seated=['read','desk','paint'].includes(mode)
		     const moving=mode==='walk'&&cy>0
		     const upper=y>.924, swing=moving?.47*Math.sin(t*6):0
		     const limb=(v,theta)=>{
		       const fy=y-v
		       y=v+fy*Math.cos(theta)-z*Math.sin(theta)
		       z=fy*Math.sin(theta)+z*Math.cos(theta)
		       rx+=theta
		     }
		     if(tag.startsWith('leg')) limb(.452,seated?-1.26:tag==='legL'?swing:-swing)
		     else if(tag.startsWith('arm')) {
		       const arm=tag==='armL'
		       const work=seated||mode==='chat'||mode==='sing'&&!arm
		       limb(.85,work?-1.2+.145*Math.sin(t*2+(arm?1:0)):arm?-swing:swing)
		       if(work) x*=.84
		     } else {
		       y+=.015*Math.sin(t*2)*Math.max(0,y-.56)
		       if(upper||tag==='hair'){
		         const head=.125*Math.sin(t*.82)
		         const xx=x
		         x=x*Math.cos(head)+z*Math.sin(head);z=z*Math.cos(head)-xx*Math.sin(head)
		         ry+=head
		         if(tag==='eyes'){
		           const closed=t%4.7>4.52||mode==='rest'
		           if(closed && row.w>.198) { y=1.18; z+=.04 }
		           a[i+4]=closed?(row.w>.198?.021:.0001):row.h
		         }
		       }
		     }
		     if(seated)y-=.399
		     if(mode==='rest'){
		       limb(0,-1.43)
		       y+=.408;z+=.634
		     }
		   }
		   if(item.id==='host'&&current.world.mode==='swim') {
		     cx+=1.12*Math.sin(t*.8);cy+=.07*Math.sin(t*3);yaw+=.81*Math.cos(t*.8)
		   }
		   const c=Math.cos(yaw),s=Math.sin(yaw)
		   a[i]=cx+c*x+s*z; a[i+1]=cy+y; a[i+2]=cz-s*x+c*z
		   a[i+6]=rz;a[i+7]=ry;a[i+8]=rx;a[i+9]=yaw
		 }
		 function draw(t) {
		   if(stopped || !current || gl.isContextLost()) return
		   const w=canvas.clientWidth,h=canvas.clientHeight
		   if(w<2||h<2) return
		   px=Math.min(low?1:Math.max(1.35,Math.min(2,window.devicePixelRatio||1)),Math.sqrt((low?620000:1740000)/(w*h)))
		   const width=Math.round(w*px),height=Math.round(h*px)
		   if(canvas.width!==width||canvas.height!==height) resize(width,height)
		   gl.viewport(0,0,width,height)
		   const cs=Math.cos(yaw),sn=Math.sin(yaw),cp=Math.cos(pitch),sp=Math.sin(pitch)
		   viewScale=zoom*Math.min(w/10.69,h/8.94)
		   const {world,scene}=current
		   const night=world.period==='night'?1:world.period==='sunset'?.42:0
		   const sun={dawn:[1,.68,.47],day:[.95,1,.93],sunset:[1,.453,.22],night:[.471,.553,1]}[world.period]
		   clock=new Date()
		   hostPoint=walk(t)
		   if(follow){
		     const [x,y,z]=hostPoint
		     const portrait=current.still&&world.portrait
		     focus=[x,y+(portrait?portrait.height*(portrait.waterline!=null?.70:.52):world.mode==='rest'?.38:['read','paint','desk'].includes(world.mode)?.608:1.024),z]
		   }
		   for(const row of dynamic)transform(row,t)
		   gl.bindFramebuffer(gl.FRAMEBUFFER,framebuffer)
		   gl.enable(gl.DEPTH_TEST)
		   gl.clearColor(0,0,0,0)
		   gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT)
		   gl.useProgram(objects)
		   const u=k=>uniforms(objects,k)
		   gl.activeTexture(gl.TEXTURE2)
		   gl.uniform1i(u('sunMap'),2)
		   gl.bindTexture(gl.TEXTURE_2D,null)
		   gl.bindFramebuffer(gl.FRAMEBUFFER,shadow)
		   gl.viewport(0,0,1024,1024)
		   gl.clear(gl.DEPTH_BUFFER_BIT)
		   gl.uniform1f(u('pass'),1)
		   const a=.48,b=.44, len=Math.hypot(a,1,b),k=Math.hypot(a,b)
		   gl.uniform3f(u('right'),b/k,0,-a/k)
		   gl.uniform3f(u('up'),-a/(len*k),k/len,-b/(len*k))
		   gl.uniform3f(u('towards'),a/len,1/len,b/len)
		   gl.uniform3f(u('focus'),1.8,1.55,1.2)
		   gl.uniform2f(u('scale'),2/21,2/21)
		   function meshes(upload){
		     for(const g of groups) {
		       const n=g.fixed+g.buffer.length
		       if(!n)continue
		       gl.bindVertexArray(g.vao)
		       if(upload&&g.buffer.length) {
		         g.buffer.set(g.moving)
		         gl.bindBuffer(gl.ARRAY_BUFFER,g.stream)
		         gl.bufferSubData(gl.ARRAY_BUFFER,g.fixed*4,g.buffer)
		       }
		       gl.drawArraysInstanced(gl.TRIANGLES,0,g.count,n/16)
		     }
		   }
		   meshes(true)
		   gl.viewport(0,0,width,height)
		   gl.bindFramebuffer(gl.FRAMEBUFFER,framebuffer)
		   gl.bindTexture(gl.TEXTURE_2D,sunMap)
		   gl.uniform1f(u('pass'),0)
		   gl.uniform1f(u('closeup'),follow?1:0)
		   gl.uniform1f(u('clockTime'),t)
		   gl.uniform3f(u('right'),cs,0,-sn)
		   gl.uniform3f(u('up'),-sn*sp,cp,-cs*sp)
		   gl.uniform3f(u('towards'),sn*cp,sp,cs*cp)
		   gl.uniform3fv(u('focus'),focus)
		   gl.uniform3fv(u('sun'),sun)
		   gl.uniform2f(u('scale'),2*viewScale/w,2*viewScale/h)
		   gl.uniform1f(u('night'),night)
		   gl.uniform1f(u('lamps'),scene.light?1:0)
		   const lamp=items.find(a=>a.id==='light')?.pos||[2,0,-2]
		   gl.uniform3f(u('lamp'),lamp[0],1.917,lamp[2])
		   meshes(false)
		   if(portraitReady&&current.still&&!current.model){
		     const [x,y,z]=hostPoint,dx=x-focus[0],dy=y-focus[1],dz=z-focus[2]
		     const forward=sn*dx+cs*dz
		     const size=world.portrait?.height||1.75,waterline=world.portrait?.waterline
		     const height=Math.min(size*(waterline!=null?cp:Math.max(cp,.69)),2.05/ratio)
		     gl.bindVertexArray(null);gl.useProgram(card)
		     const p=k=>uniforms(card,k)
		     gl.uniform3f(p('anchor'),(cs*dx-sn*dz)*2*viewScale/w,(dy*cp-forward*sp)*2*viewScale/h,-(forward*cp+dy*sp+.03)/68)
		     gl.uniform2f(p('extent'),height*ratio*viewScale*2/w,height*viewScale*2/h)
		     gl.uniform1f(p('number'),items.length/255)
		     gl.uniform1f(p('rise'),size*sp/68)
		     gl.uniform1f(p('phase'),t*2.1)
		     gl.uniform1f(p('submerged'),waterline==null?0:limit((waterline-y)/size,0,1))
		     gl.activeTexture(gl.TEXTURE3);gl.bindTexture(gl.TEXTURE_2D,portrait);gl.uniform1i(p('sheet'),3)
		     gl.drawArrays(gl.TRIANGLE_STRIP,0,4)
		   }
		   gl.disable(gl.DEPTH_TEST)
		   gl.bindVertexArray(null)
		   gl.bindFramebuffer(gl.FRAMEBUFFER,null)
		   gl.useProgram(finish)
		   const f=k=>uniforms(finish,k)
		   gl.uniform1i(f('picture'),0)
		   gl.uniform1i(f('depth'),1)
		   gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D,color)
		   gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D,depth)
		   gl.uniform2f(f('pixel'),1/width,1/height)
		   gl.uniform1f(f('span'),viewScale*px*.43)
		   gl.uniform1f(f('night'),night)
		   gl.uniform1f(f('warm'),world.period==='sunset'?1:world.period==='dawn'?.56:0)
		   const index=items.findIndex(a=>a.id===choice)
		   gl.uniform1f(f('selected'),index<0?-1:(index+1)/255)
		   gl.drawArrays(gl.TRIANGLES,0,3)
		   dirty=false
		 }
		 function pick(e) {
		   const r=canvas.getBoundingClientRect()
		   const result=new Uint8Array(4)
		   gl.bindFramebuffer(gl.FRAMEBUFFER,framebuffer)
		   gl.readPixels(Math.floor((e.clientX-r.left)*canvas.width/r.width),canvas.height-1-Math.floor((e.clientY-r.top)*canvas.height/r.height),1,1,gl.RGBA,gl.UNSIGNED_BYTE,result)
		   gl.bindFramebuffer(gl.FRAMEBUFFER,null)
		   return items[result[3]-1]
		 }
		 const limit=(n,min,max)=>Math.min(max,Math.max(min,n))
		 function command(op){
		   if (['home','all','desk','garden','kitchen','pool','map','portrait','focus'].includes(op))follow=false
		   if(op==='all'){yaw=.218;pitch=.722;focus=[2.3,1.688,1.75];zoom=.671}
		   if(op==='map'){yaw=.48;pitch=.68;focus=[0,1.2,0];zoom=.594}
		   if(op==='desk'){yaw=1.06;pitch=.373;focus=[-2.031,1.09,1.376];zoom=1.59}
		   if(op==='cat'){yaw=.22;pitch=.347;focus=[.36,.4,2.78];zoom=3.128}
		   if(op==='garden'){yaw=.14;pitch=.85;focus=[-.361,.61,4.62];zoom=1.31}
		   if(op==='kitchen'){yaw=.48;pitch=.53;focus=[5.71,1.37,.083];zoom=1.21}
		   if(op==='pool'){yaw=.37;pitch=.53;focus=[5.25,.56,4.967];zoom=1.49}
		   if(op==='portrait'){
		     follow=true
		     const [x,y,z,a]=hostPoint || items.at(-1).pos
		     zoom=3.33; yaw=limit(a+.12,-.16,1.675); pitch=.19
		     if(current.still&&['rest','read','desk'].includes(current.world.mode)){
		       const {sofa,light}=current.scene.layout
		       const [sx,,sz]=items.at(-1).pos
		       const a=sofa.angle*Math.PI/180,dx=light.x-sx,dz=light.z-sz
		       // 沙发可旋转。近处正好立着落地灯时，从另一边看过去。
		       const forward=dx*Math.sin(a)+dz*Math.cos(a)
		       const side=dx*Math.cos(a)-dz*Math.sin(a)
		       yaw=a+(forward>0&&forward<1.8&&side>=0?-.46:.39)
		       pitch=.4
		     }
		     if(current.world.mode==='swim')pitch=.39
		     if(current.still&&current.world.mode==='paint'){yaw=-.15;pitch=.44}
		     focus=[x,y+(current.world.mode==='rest'?.35:['read','paint','desk'].includes(current.world.mode)?.635:1.06),z]
		   }
		   if(op==='home'){yaw=.695;pitch=.501;zoom=1;focus=[0,1.809,0]}
		   if(op==='in'||op==='out') zoom=limit(zoom*(op==='in'?1.18:.85),.72,3.8)
		   if(op==='left'||op==='right'){
		     yaw+=op==='left'?-.25:.25
		     if(!follow)yaw=limit(yaw,-.24,1.82)
		   }
		   if(op==='focus'){
		     const item=items.find(a=>a.id===choice)
		     if(item){
		       const [x,y,z]=item.pos
		       focus=[x,y+(current.scene.layout[item.id]?.angle!=null?.65:.35),z]
		       zoom=2.28
		     }
		   }
		   dirty=true
		 }
		 let elapsed=0
		 function tick(now) {
		   if(stopped)return
		   frame=0
		   if(!visible || document.hidden) return
		   if(dirty||motion&&now-then>=1000/(low?12:24)){
		     if(motion) elapsed+=Math.min(.12,(now-then)/1000)
		     then=now
		     draw(elapsed)
		   }
		   if (motion || drag) frame=requestAnimationFrame(tick)
		 }
		 function wake() {dirty=true;if(!frame&&!stopped) frame=requestAnimationFrame(tick)}
		 function on(el,name,fn,opts) { el.addEventListener(name,fn,opts);release.push(()=>el.removeEventListener(name,fn,opts)) }
		 on(canvas,'contextmenu',e=>e.preventDefault())
		 on(canvas,'pointerdown',e=>{
		   if (!current || drag || ![0,2].includes(e.button)) return
		   const item=pick(e)
		   const layout=current.scene.layout[item?.id]
		   drag={ id:e.pointerId, x:e.clientX, y:e.clientY, item, angle:yaw,pitch, focus, pan:e.shiftKey || e.button===2,
		     origin:edit&&layout&&e.button===0?item.pos.slice():null }
		   canvas.setPointerCapture(e.pointerId)
		 })
		 on(canvas,'pointermove',e=>{
		   if (!drag || e.pointerId!==drag.id) return
		   const dx=e.clientX-drag.x,dy=e.clientY-drag.y
		   if(!drag.changed&&Math.hypot(dx,dy)<4)return
		   drag.changed=true
		   const sn=Math.sin(yaw),cs=Math.cos(yaw)
		   const x=(cs*dx+sn*dy/Math.sin(pitch))/viewScale,z=(-sn*dx+cs*dy/Math.sin(pitch))/viewScale
		   if (drag.origin) {
		     drag.item.pos=[limit(drag.origin[0]+x,-3.3,3.3),0,limit(drag.origin[2]+z,-2.9,2.9),drag.origin[3]]
		     compile()
		   } else if (drag.pan) {follow=false;focus=[drag.focus[0]-x,drag.focus[1],drag.focus[2]-z]}
		   else { yaw=follow?drag.angle-dx*.006:limit(drag.angle-dx*.006,-.24,1.82);pitch=limit(drag.pitch+dy*.004,.18,1.29) }
		   wake()
		 })
		 function end(e) {
		   if(!drag||drag.id!==e.pointerId)return
		   const d=drag;drag=null
		   if(e.type==='pointerup' && d.origin && d.changed) {
		     const [x,,z]=d.item.pos
		     hooks.move(d.item.id,x,z)
		   } else if (e.type==='pointerup'&&!d.changed) {
		     choice=d.item&&['shell','wing','skyline','town','park','cafe'].includes(d.item.id)?'':d.item?.id||''
		     if(!choice)hooks.hint(current.scene.location==='map'?'点亮起的建筑选择目的地。':'这里可拖动镜头，点地面行走请切到城市复式。')
		     hooks.select(choice)
		   }
		   if(d.origin){d.item.pos=d.origin;compile()}
		   wake()
		 }
		 for(const name of ['pointerup','pointercancel','lostpointercapture'])on(canvas,name,end)
		 on(canvas,'dblclick',()=>{command(choice?'focus':'home');wake()})
		 on(canvas,'wheel',e=>{e.preventDefault();command(e.deltaY>0?'out':'in');wake()},{passive:false})
		 on(document,'visibilitychange',wake)
		 on(canvas,'webglcontextlost',()=>hooks.error('图形上下文已释放，请重新打开房间'))
		 const observer=new ResizeObserver(wake)
		 observer.observe(canvas)
		 const inside=new IntersectionObserver(entries=>{visible=entries[0]?.isIntersecting;if(visible)wake()})
		 inside.observe(canvas)
		 return {
		   update(view){
		     const loc=view.scene.location, changed=loc!==viewKey
		     const refocus=follow&&(current?.world.mode!==view.world.mode||current?.scene.layout.sofa.angle!==view.scene.layout.sofa.angle)
		     setPortrait(view.still,view.world.mode)
		     current=structuredClone(view);drag=null;compile()
		     if(changed){
		       hostPoint=items.at(-1).pos
		       command(loc==='map'?'map':loc==='home'?'all':'home')
		       viewKey=loc
		     }else if(refocus)command('portrait')
		     wake()
		   },
		   options(a){choice=a.choice;edit=a.edit;low=a.low;motion=a.motion;wake()},
		   command(op){command(op);wake()},
		   photo(){
		     if(current?.still&&!portraitReady)return ''
		     const old=choice
		     choice='';draw(elapsed)
		     const image=canvas.toDataURL('image/png')
		     choice=old;wake()
		     return image
		   },
		   destroy(){stopped=true;cancelAnimationFrame(frame);observer.disconnect();inside.disconnect();for(const fn of release.reverse())fn()}
		 }
		}

		function RoomPanel({call,status}) {
		 const {useState,useRef,useEffect}=react
		 const [group,pickGroup]=useState('')
		 const [kit,setKit]=useState(null)
		 const [issue,showIssue]=useState('')
		 const [attempt,retry]=useState(0)
		 const root=useRef(null)
		 useEffect(()=>{
		   let open=true
		   timedRead(call('room',{op:'art'})).then(r=>{
		     if(!r?.ok)throw new Error(r?.error||'房间加载失败')
		     if(open)setKit(r)
		   }).catch(e=>{if(open)showIssue(e.message)})
		   return ()=>{open=false}
		 },[attempt,call])
		 return h('section',{ref:root,className:'loft','aria-label':'三维小房间'},
		   h('style',null,roomCss),
		   kit ? h(Studio,{ key:group||'home',kit,call,root,group,pickGroup,groups:status.groupList||[] }) :
		   h('div',{className:'blank'},issue||'正在准备房间…',issue&&h('button',{onClick:()=>{showIssue('');retry(attempt+1)}},'重新载入')))
		}
		function Studio({kit,call,group,pickGroup,root,groups}) {
		 const {useState,useEffect,useRef}=react
		 const {furniture,periods,modes,places,presets,keepsakes,colors,gardens,venues}=kit.catalogue
		 const [preference,preferLoft]=useState(true),[rich,setRich]=useState(null),[camera,setCamera]=useState('all')
		 const [ready,markReady]=useState(false)
		 const [retry,bump]=useState(0),[motionState,showMotion]=useState('off')
		 const [expression,express]=useState('auto'),[modelState,showModel]=useState('off')
		 const [view,setView]=useState(null), [panel,tab]=useState('房间'), [choice,choose]=useState('')
		 const [error,fail]=useState(''), [busy,saving]=useState(false), [edit,moveMode]=useState(false)
		 const [trial,tryOn]=useState(null), [map,showMap]=useState(false)
		 const [paused,pause]=useState(()=>!!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
		 const [low,lowPower]=useState(()=>!!window.matchMedia?.('(max-width:720px)').matches)
		 const [fallback,setFallback]=useState(''), [image,setImage]=useState('')
		 const [draft,setDraft]=useState(null), [extra,toggleMore]=useState(false)
		 const [full,setFull]=useState(false)
		 const [tip,setTip]=useState(''),tipTimer=useRef(null)
		 const [fixture,offer]=useState('')
		 function hint(message){clearTimeout(tipTimer.current);setTip(message);tipTimer.current=setTimeout(()=>setTip(''),3100)}
		 useEffect(()=>()=>clearTimeout(tipTimer.current),[])
		 // 缓存分块的压缩数据，重复进入活动时不必重新下载，退出面板即释放。
		 const pool=useRef(new Map())
		 function cached(key,op,payload) {
		   const bytes=pool.current
		   if(bytes.has(key)){const p=bytes.get(key);bytes.delete(key);bytes.set(key,p);return p}
		   const request=action(op,payload).catch(e=>{if(bytes.get(key)===request)bytes.delete(key);throw e})
		   bytes.set(key,request)
		   if(bytes.size>18)bytes.delete(bytes.keys().next().value)
		   return request
		 }
		 const canvas=useRef(null), engine=useRef(null), upload=useRef(null), latest=useRef(null), sequence=useRef(0)
		 const state=view?.scene, home=state?.location==='home', world=view?.world, opts=view?.settings, on=!!opts?.enabled
		 const gift=state?.gifts.find(g=>g.id===choice)
		 const pose=state?.layout[choice]
		 const action=(op,data={})=>timedRead(call('room',{op,group,...data})).then(r=>{
		   if(!r?.ok) throw new Error(r?.error||'读取小屋失败')
		   return r
		 })
		 const receive=r=>{
		   setView(r)
		   if(!r.settings.enabled){showMap(false);tryOn(null);choose('');setDraft(null);tab('房间')}
		 }
		 async function load(manual=false) {
		   const stamp=++sequence.current
		   try {
		     const r=await action('read',manual?{}:{stamp:latest.current.stamp})
		     if(stamp!==sequence.current||r.unchanged)return
		     if(manual)fail('')
		     receive(r)
		   }catch(e){if(stamp===sequence.current)fail(e.message)}
		 }
		 useEffect(()=>{
		   load(true)
		   const timer=setInterval(()=>{if(!document.hidden && !latest.current.busy && !latest.current.edit)load()},6000)
		   const sync=()=>setFull(document.fullscreenElement===root.current)
		   document.addEventListener('fullscreenchange',sync)
		   return ()=>{sequence.current++;clearInterval(timer);document.removeEventListener('fullscreenchange',sync)}
		 },[])
		 const msg=(e)=>fail(e.message||String(e))
		 async function doSave(op,data={}) {
		   if(busy||!view)return
		   saving(true); fail(''); const stamp=++sequence.current
		   try {
		     const r=await action(op,{...data,revision:view.revision})
		     if(stamp!==sequence.current)return
		     if(op==='postcard'){setImage(r.image);return r}
		     if(op==='visit'||op==='restore'){showMap(false);moveMode(false);choose('');setDraft(null);tryOn(null);tab('房间')}
		     if(op==='avatar')tryOn(null)
		     setImage('');receive(r)
		     return r
		   }catch(e){msg(e);return null}
		   finally{saving(false)}
		 }
		 const apply=async(op,data)=>{const r=await doSave(op,data);if(r){setDraft(null);if(op==='add')choose(r.scene.gifts.at(-1).id)}}
		 const command=op=>engine.current?.command(op)
		 function changeChoice(id) {
		   offer('')
		   if(['toHome','toPark','toCafe'].includes(id)){doSave('visit',{to:id.slice(2).toLowerCase()});return}
		   if(map)return
		   choose(id)
		   setDraft(null)
		   if(id==='cat'||id.startsWith('plot')||id==='basket')tab('生活')
		   else if(id==='host')tab('住客')
		   else if(id && state.layout[id])tab('房间')
		   else if(id)tab('物品')
		 }
		 latest.current={busy,edit:edit||trial||draft,stamp:view?.stamp,select:changeChoice,
		   fixture:id=>{if(!busy&&!draft){setTip('');offer(id)}},
		   requestWalk:async()=>{
		     if(busy||!home||draft)return false
		     if(!['walk','loft'].includes(world.mode)&&!await doSave('activity',{to:'walk'}))return false
		     pause(false);setCamera('all');return true
		   },move:(id,x,z)=>{
		   choose(id);tab('房间')
		   doSave('arrange',{item:id,x,z,angle:state.layout[id].angle})
		 }}
		 const wantsLoft=on&&home&&preference&&!map&&!fallback
		 const loft=!!(wantsLoft&&rich)
		 const original=loft&&!state?.avatar&&!trial
		 const styles={...(kit.motions&&{art:'原画动画'}),...(kit.bluebell&&{model:'3D 模型'})}
		 const preferred=opts?.resident||'art'
		 const style=original?(Object.hasOwn(styles,preferred)?preferred:Object.keys(styles)[0]||''):''
		 const detailed=style==='model'

		 const expressions={auto:'跟随活动',Smile:'微笑',Happy:'开心',Laugh:'大笑',Surprise:'惊讶',Sad:'难过',Angry:'生气','Wink.L':'左眼眨眼','Wink.R':'右眼眨眼',HeadPat:'摸头',Peek:'偷看',EyesClosed:'闭眼'}

		 const motion=style==='art'?view.track:''
		 const preparing=motion&&!['ready','error'].includes(motionState)||detailed&&!['ready','error'].includes(modelState)
		 const failed=motion&&motionState==='error'||detailed&&modelState==='error'
		 const hasGL=on&&!fallback
		 useEffect(()=>{
		   if(!wantsLoft||rich)return
		   let alive=true
		   Promise.resolve().then(()=>{
		     if(!require.async)throw new Error('宿主暂不支持扩展镜头')
		     return require.async('./client.loft.js')
		   }).then(mod=>{if(alive){if(typeof mod.createLoft!=='function')throw new Error();setRich(mod)}})
		     .catch(()=>{if(alive){preferLoft(false);fail('复式场景未能加载，已切换到花园公寓。请检查宿主和客户端文件。')}})
		   return ()=>{alive=false}
		 },[wantsLoft,rich])
		 const loading=wantsLoft&&!rich
		 useEffect(()=>{
		   if(!hasGL||!canvas.current||loading) return
		   try{
		     markReady(!loft)
		     const node=canvas.current
		     const r=(loft?rich.createLoft:roomCanvas)(node,kit.art,{select:id=>latest.current.select(id),move:(...a)=>latest.current.move(...a),
		       hint:s=>{offer('');hint(s)},requestWalk:()=>latest.current.requestWalk(),fixture:id=>latest.current.fixture(id),
		       loadMotion:(item,index)=>cached(item+'/'+index,'motion',{item,index}),motionState:showMotion,
		       loadStill:item=>cached('still/'+item,'still',{item}),
		       loadPart:index=>cached('3d/'+index,'model',{index}),modelState:showModel,
		       ready:()=>markReady(true),error:reason=>{if(loft){preferLoft(false);fail('复式渲染中断，已切到花园公寓。')}else setFallback(reason)}})
		     engine.current=r
		     return ()=>{r.destroy();engine.current=null
		       if(!node.isConnected)node.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext()}
		   }catch(e){if(loft){preferLoft(false);fail('复式场景无法启用，已切到花园公寓。')}else setFallback('无法启用三维画布，可使用静态照片预览。');console.warn('小屋渲染不可用',e.message)}
		 },[hasGL,kit,loft,loading])
		 useEffect(()=>{
		   if(!state||!hasGL)return
		   const data=trial?{...view,model:trial.model}:loft?{...view,motion,bluebell:detailed?kit.bluebell:null,expression,retry}:
		     {...view,still:!map&&!state.avatar&&kit.motions?view.track:''}
		   const city=map?{...data,scene:{...state,location:'map'},world:{...world,mode:'walk',path:[],
		       objects:['town','toHome','toPark','toCafe'].map(id=>({id,model:id,pos:[0,0,0,0]}))}}:data
		   engine.current?.update(city)
		   if(trial&&!map)command('portrait')
		 },[view,trial,map,hasGL,loft,loading,motion,detailed,expression,kit,retry])
		 useEffect(()=>engine.current?.options({choice,edit:edit&&!map&&home,low,motion:!paused}),[choice,edit,map,home,low,paused,hasGL,loft,loading])
		 function download(url,name){const link=document.createElement('a');link.href=url;link.download=name;link.click()}
		 async function saveTemplate(){
		   try{
		     const r=await action('template')
		     const url=URL.createObjectURL(new Blob([JSON.stringify(r.avatar,null,2)],{type:'application/json'}))
		     download(url,'room-avatar.json');setTimeout(()=>URL.revokeObjectURL(url),5000)
		   }catch(e){msg(e)}
		 }
		 async function tryAvatar(e){
		   const file=e.target.files?.[0]; e.target.value=''
		   if(!file)return
		   try{
		     if(file.size>128*1024)throw new Error('模板文件超出 128 KiB')
		     const avatar=JSON.parse(await file.text())
		     const result=await action('try',{avatar})
		     tryOn(result);fail('');showMap(false);choose('')
		   }catch{fail('模板无效，请核对文件格式、颜色和关节，最多 140 个零件。')}
		 }
		 const btn=(name,click,args={})=>h('button',{type:'button',disabled:busy,onClick:click,...args},name)
		 const aim=(k,label,click,pressed)=>btn(loftIcon(k),click,{title:label,'aria-label':label,'aria-pressed':pressed})
		 const select=(label,values,value,fn,extra={})=>h('select',{'aria-label':label,value,disabled:busy,onChange:e=>fn(e.target.value),...extra},
		    Object.entries(values).map(([id,key])=>h('option',{key:id,value:id},Array.isArray(key)?key[0]:key)))
		 const sw=(text,value,fn,symbol)=>btn(h(react.Fragment,null,symbol&&loftIcon(symbol),h('span',{className:'expand'},text),h('i')),fn,{role:'switch','aria-checked':value,className:'switch'})
		 const config=(name,key)=>sw(name,opts[key],()=>doSave('settings',{item:key,to:!opts[key]}))
		 const line=(...parts)=>h('div',{className:'line'},...parts)
		 const text=s=>h('div',{className:'desc'},s)
		 const block=(...rows)=>h('div',{className:'block'},...rows)
		 const section=(title,...rows)=>h('div',{className:'stack'},h('strong',null,title),...rows)
		 const split=(...rows)=>h('div',{className:'grid'},...rows)
		 const actionBtn=(title,onClick,attrs={})=>btn(title,onClick,{className:'primary',...attrs})
		 const field=(placeholder,key,limit)=>h('input',{value:draft[key]||'',placeholder,'aria-label':placeholder,maxLength:limit,onChange:e=>setDraft({...draft,[key]:e.target.value})})
		 const form=(op,content,send)=>h('form',{className:'stack',onSubmit:e=>{e.preventDefault();apply(op,send)}},...content,
		   split(btn('取消',()=>setDraft(null)),actionBtn('保存',undefined,{type:'submit'})))
		 const confirm=(question,op,data)=>{if(window.confirm(question))doSave(op,data)}
		 function changeTab(name){offer('');tab(name);setDraft(null);choose('');moveMode(false);showMap(false)}
		 function photo(){
		   if(!engine.current)return
		   try{const url=engine.current.photo();if(url)download(url,'小屋快照.png');else fail('画面还没准备好，请稍后拍照。')}catch(e){msg(e)}
		 }
		 const header=h('div',{className:'lh'},
		   h('div',{className:'cluster'},h('span',{className:'brand'},loftIcon('house',23)),
		     h('div',null,h('div',{className:'title'},state?.title||'小房间'),h('small',null,
		       map?'街区漫游':on?venues[state.location]+'  /  '+ (trial?.avatar.name||state.avatar?.name||'大肥鱼'):'选择房间'))),
		   h('div',{className:'cluster'},select('房间范围',Object.fromEntries([['','私人小屋'],...groups.map(g=>[String(g.id),'群 · '+(g.name||g.group_name||g.id)])]),group,pickGroup),
		    hasGL&&btn(h(react.Fragment,null,loftIcon('shot'),'拍照'),photo,{'aria-label':'保存当前画面',disabled:busy||loading||!ready||preparing}),
		    aim('full',full?'退出全屏':'全屏',()=>{if(full)document.exitFullscreen().catch(msg);else if(root.current.requestFullscreen)root.current.requestFullscreen().catch(msg);else fail('当前浏览器不支持全屏')})))
		 useEffect(()=>{setCamera(map?'map':home?'all':'home')},[loft,home,map])
		 if(!on)return h(react.Fragment,null,header,h('div',{className:'blank'},
		   !view?(error||'正在读取布置…'):group?'本群小屋已关闭，只有开启后才会加载独立布置。':'小屋已关闭，原有布置仍保留。',
		   view&&actionBtn(group?'开启本群小屋':'开启小屋',()=>doSave('settings',{item:'enabled',to:true})),
		   view&&error&&text(error),btn('重新读取',()=>load(true))))

		const currentCamera=map?'map':loft?'all':home?'all':'home'
		 const actionName=map?'街区地图':world.mode==='walk'&&!home?'闲逛':modes[world.mode]
		 const changeWorld=()=>{showMap(!map);moveMode(false);choose('');tryOn(null)}
		 const activity=async(name)=>{offer('');showMap(false);choose('');if(await doSave('activity',{to:name})){
		   if(paused)pause(false)
		   if(name!=='auto'&&hasGL){const lens=name==='garden'?'garden':'portrait';setCamera(lens);command(lens)}
		   hint(name==='auto'?'已恢复按时间和活动自动切换':modes[name]+' · 选择「跟随活动」恢复自动切换')
		 }}
		 const camBtns=map?[['map','俯瞰']]:home?[
		   ['all','全景'],['home','客厅'],['desk','书桌'],['kitchen','餐厨'],['pool','泳池'],
		   ['garden','菜园'],['portrait','跟随']]:[['home','全景'],['portrait','跟随']]
		 const switchSpace=(flag)=>{preferLoft(flag);moveMode(false);choose('');showMap(false);setFallback('');setImage('')}
		 const toggles=()=>h('div',{className:'stack'},
		    section('时间与光影',
		      h('div',{className:'ctrls'},Object.keys(periods).slice(1).map((key,i)=>
		        btn(h(react.Fragment,null,h('span',{style:{background:['linear-gradient(#8893b1,#ffa787)','linear-gradient(#549ad0,#a8cfd0)','linear-gradient(#906185,#ec9965)','linear-gradient(#1b2a59,#54558a)'][i]}},loftIcon(key,21)),periods[key]),
		          ()=>doSave('style',{item:'period',to:key}),{key,className:'mood','aria-pressed':state.period===key}))),
		      sw('跟随北京时间',state.period==='auto',()=>doSave('style',{item:'period',to:state.period==='auto'?world.period:'auto'}),'clock')),
		    home&&block(...[['light','室内灯光','bulb'],['screen','显示屏','screen']].map(([id,name,icon])=>
		      sw(name,state[id],()=>doSave('switch',{item:id,to:state[id]?'off':'on'}),icon))),
		    home&&!loft&&section('织物和墙色',h('div',{className:'swatches'},Object.entries(presets).map(([key,label],i)=>
		      btn(h(react.Fragment,null,h('i',{style:{background:['#96a09e','#eb9753','#9c8cbb'][i]}}),label),()=>doSave('style',{item:'palette',to:key}),{key,'aria-pressed':state.palette===key})))),
		    home&&line('住客活动',select('住客活动',modes,state.mode,activity)),
		    home&&loft&&text('点沙发、床、书桌、灶台或泳池选动作，点种植箱照料作物。点空地走过去，双击看近景。'),
		    home&&!loft&&btn(edit?'完成布置':'布置家具',()=>moveMode(!edit),{'aria-pressed':edit}),
		    !home&&actionBtn('回家',()=>doSave('visit',{to:'home'})))
		 function furnishings(){
		   const nudge=(x,z,angle=0)=>doSave('arrange',{item:choice,x:pose.x+x,z:pose.z+z,angle:(pose.angle+angle)%360})
		   return section('布置花园公寓',
		     select('家具',{'':'选择一件家具',...Object.fromEntries(Object.entries(furniture).map(([k,v])=>[k,v[0]]))},pose?choice:'',choose),
		     pose&&block(text('拖动家具，松手保存。遇到重叠会回到原位。'),
		       line('旋转 '+pose.angle+'°',btn('转 90°',()=>nudge(0,0,90))),
		       split(...[[0,-.15,'往里'],[0,.15,'往外'],[-.15,0,'往左'],[.15,0,'往右']].map(([x,z,n])=>btn(n,()=>nudge(x,z)))),
		       btn('拉近看看',()=>command('focus'))),
		     btn(edit?'完成布置':'启用拖放',()=>moveMode(!edit),{'aria-pressed':edit}),
		     btn('取消选择',()=>{choose('');moveMode(false)}))
		 }
		 function giftPage(){
		   const opts=Object.fromEntries(Object.entries(places).map(([key,[title]])=>[key,title+(state.gifts.some(g=>g.place===key&&g.id!==choice)&&key!=='box'?'（已占用）':'')]))
		   const picker=()=>select('物品颜色',{lake:'湖蓝',honey:'蜂蜜黄',berry:'莓果粉',iris:'鸢尾紫',snow:'奶油白',leaf:'嫩芽绿'},draft.color,v=>setDraft({...draft,color:v}))
		   if(draft?.type==='gift') return section(draft.id?'物品详情':'添置新物品',
		      form(draft.id?'detail':'add',[
		       !draft.id&&select('选择物品',keepsakes,draft.kind,k=>setDraft({...draft,kind:k,name:keepsakes[k]})),
		       field('物品名称','name',18),picker(), field('来历或故事（可选）','note',60),
		       !draft.id&&select('放置地点',opts,draft.place,k=>setDraft({...draft,place:k})),
		       text('在控制台选择已占用的位置，原物品会收入储物箱。')
		      ],{item:draft.id||draft.kind,name:draft.name,color:draft.color,note:draft.note,to:draft.place}))
		   if(gift)return section(gift.name,
		      text(gift.from+' · '+(gift.at?new Date(gift.at).toLocaleDateString('zh-CN'):'入住时')),
		      gift.note&&block(gift.note),line('当前位置',select('放置地点',opts,gift.place,to=>doSave('move',{item:choice,to}))),
		      gift.last&&text('上次放在'+places[gift.last][0]),text('选中已占用的位置会将原物品收入储物箱。'),
		      split(btn('编辑',()=>setDraft({...gift,type:'gift'})),btn('返回物品',()=>choose(''))),
		      btn('移除物品',()=>confirm('要从此房间移除这件物品吗？','remove',{item:choice}),{className:'danger'}))
		   return section('我的物品 · '+state.gifts.length+' / 36',
		     actionBtn('＋ 添置物品',()=>setDraft({type:'gift',kind:'whale',name:'小鲸鱼',place:'box',color:'lake'})),
		     ...state.gifts.map(g=>btn(h(react.Fragment,null,h('i',{className:'paint',style:{background:'#'+colors[g.color].toString(16).padStart(6,'0')}}),
		        h('span',{className:'expand',style:{textAlign:'left'}},g.name),h('small',null,places[g.place][0]+' ›')),()=>choose(g.id),{key:g.id})))
		 }
		 function lifePage(){
		   const selected=Number(choice.slice(4))-1
		   const plant=view.sprouts[selected]
		   return h('div',{className:'stack'},
		     section('街区漫游',line(venues[state.location],btn('打开地图',changeWorld)),
		       split(...Object.entries(venues).filter(([k])=>k!==state.location).map(([k,v])=>btn(v,()=>doSave('visit',{to:k}))))),
		     home&&block(line('小猫 · '+state.cat.name,btn('改名',()=>setDraft({type:'cat',name:state.cat.name}),{className:'subtle'})),
		       draft?.type==='cat'&&form('cat',[field('小猫名字','name',12)],{item:'name',name:draft.name}),
		       sw('让小猫入住',state.cat.visible,()=>doSave('cat',{item:'visible',to:!state.cat.visible})),
		       state.cat.visible&&btn('摸摸头 · '+state.cat.pets,async()=>{if(await doSave('cat',{item:'pet'}))command('cat')})),
		     home&&section('露台菜园 · 已收获 '+state.harvest,
		       btn('看菜园',()=>{setCamera('garden');command('garden')}),
		       h('div',{className:'grid'},view.sprouts.map((v,i)=>btn((i+1)+' · '+(v?(v.stage===2?'可收获':v.name):'空地'),
		         ()=>{choose('plot'+(i+1));setCamera('garden');command('garden')},{key:i,'aria-pressed':i===selected}))),
		       choice.startsWith('plot')?block(plant?text(plant.name+(plant.stage===2?' 已成熟':' 约 '+plant.minutes+' 分钟后成熟')):'选择一粒种子',
		         ...(plant?[plant.stage===2&&actionBtn('收获',()=>doSave('harvest',{item:String(selected+1)}))]:
		           Object.entries(gardens).map(([to,[name,minutes]])=>btn(name+' · '+minutes+' 分钟',()=>doSave('sow',{item:String(selected+1),to}))))):
		         text('选一块地开始种植。离开页面后仍会生长。')))
		 }
		 function residentPage(){
		   return h('div',{className:'stack'},
		     section('住客 · '+(trial?.avatar.name||state.avatar?.name||'大肥鱼'),
		       btn('人物近景',()=>command('portrait')),
		       home&&line('住客活动',select('选择活动',modes,state.mode,activity)),
		       home&&!group&&config('自动状态联动', 'follow'),
		       home&&text(state.mode==='auto'?'活动随时间变化。点击空地可让她走过去，双击画面看近景。':'当前活动已固定。点击空地改为散步，选「跟随活动」恢复自动切换。')),
		     original&&style&&section('显示方式',
		       select('显示方式',styles,style,to=>{express('auto');doSave('settings',{item:'resident',to})}),
		       failed&&btn('重试加载',()=>{pool.current.clear();bump(i=>i+1)}),
		       detailed&&line('表情',select('表情',expressions,expression,express)),
		       style==='art'&&config('原画正对镜头','faceCamera'),
		       text(style==='art'?(opts.faceCamera?'转动镜头时原画保持正面。游泳时水线保持水平。':'原画是双面平面，朝向由活动决定。侧看会变薄，背面是镜像。想看真实侧面和背面可切到 3D 模型。'):'拖动镜头看侧面和鲸尾，表情可随活动变化。'),
		       style==='art'&&text('原作 PC2005-cloud/dsh-pet · hunmer/aboutme-pets 转制 · 仅限非商用'),
		       detailed&&text('蓝鲸女仆 Bluebell · 模之屋《大肥鱼3D模型》· 仅限非商用'),
		       style!==preferred&&text('所选素材包缺失，已显示可用形象。')),
		     original&&!style&&text('此实例未安装住客素材，可导入自定义模板。'),
		     !loft&&text('在城市复式切换原画或 3D 模型。花园、外出和明信片仅使用原画单帧或自定义住客。'),
		     section('自定义形象',
		       h('input',{ref:upload,type:'file',accept:'.json,application/json',hidden:true,onChange:tryAvatar}),
		       split(btn('下载模板',saveTemplate),btn('导入试穿',()=>upload.current?.click())),
		       text('下载小满的 JSON 模板，修改配色或零件后导入。只影响当前房间。'),
		       trial&&block('正在试穿 · '+trial.avatar.name,actionBtn('使用形象',()=>doSave('avatar',{avatar:trial.avatar})),
		         btn('退出试穿',()=>tryOn(null))),
		       state.avatar&&btn('恢复默认',()=>confirm('移除自定义形象，恢复当前房间的默认显示？','avatar',{avatar:null}))),
		     text('更换形象不会修改 QQ 头像、人设或声音。'))
		 }
		 function preferences(){
		   return h('div',{className:'stack'},
		     line(state.title,btn('改名',()=>setDraft({type:'room',name:state.title}),{className:'subtle'})),
		     draft?.type==='room'&&form('title',[field('小屋名称','name',16)],{name:draft.name}),
		     block(group&&config('允许本群成员共建','members'),
		       group&&text('关闭共建时仅主人可在 QQ 操作本群房间。开启后成员可查看、添置和移动自己的物品。'),
		       config('允许 QQ 明信片','photos'),
		       text('QQ 收到花园公寓或外出地的明信片。顶部拍照保存当前镜头，只下载到浏览器。'),
		       line('拍照间隔（秒）',h('input',{type:'number',key:opts.cooldown,min:5,max:3600,defaultValue:opts.cooldown,style:{width:78},'aria-label':'拍照间隔',
		         onBlur:e=>{if(+e.target.value!==opts.cooldown)doSave('settings',{item:'cooldown',to:+e.target.value})}}))),
		     block(sw('低功耗画质',low,()=>lowPower(!low)),sw('播放动画',!paused,()=>pause(!paused))),
		     btn('最近布置 · '+view.history.length,()=>toggleMore(!extra),{'aria-expanded':extra}),
		     extra&&text('可恢复修改前的布置和形象，保留最近 8 步。'),
		     extra&&view.history.map(row=>h('div',{key:row.at,className:'hist'},line(row.summary,btn('恢复',()=>confirm('将整间小屋恢复到这一步之前？','restore',{at:row.at}),{className:'subtle'})),
		       text(new Date(row.at).toLocaleString('zh-CN')))),
		     btn('关闭此房间',()=>confirm('关闭后保留存档，QQ 将不能继续查看或修改。','settings',{item:'enabled',to:false}),{className:'danger'}))
		 }
		 const body=map?section('街区地图',text('点建筑或选择目的地。'),...Object.entries(venues).map(([to,name])=>btn(name+(to===state.location?' · 当前':''),()=>doSave('visit',{to}))),
		     btn('返回',changeWorld)):panel==='设置'?preferences():panel==='物品'?giftPage():panel==='住客'?residentPage():panel==='生活'?lifePage():
		     !loft&&home&&(edit||pose)?furnishings():toggles()
		 const seats={
		   sofa:style==='art'?['沙发','read','desk','rest']:['沙发','read'],
		   bed:style==='art'?['床边','rest']:['床','rest'],
		   desk:style==='art'?['工作区','desk','paint']:['书桌','desk','paint'],
		   stove:['灶台','kitchen'],pool:['泳池','swim'],
		 }
		 const actions=seats[fixture]
		 const sceneView=h('div',{className:'world'},
		   loading?h('div',{className:'blank'},'正在搭建城市复式…'):!fallback?h('canvas',{key:loft?'loft':'studio',ref:canvas,'aria-label':map?'街区地图':'三维小屋',tabIndex:0,
		     onKeyDown:e=>{if(e.key==='Escape')offer('');const op={ArrowRight:'right',ArrowLeft:'left','+':'in','-':'out',Home:currentCamera}[e.key];if(op){e.preventDefault();command(op)}}}):
		     image?h('img',{className:'postcard',alt:'花园公寓快照',src:image}):h('div',{className:'blank'},fallback,btn('渲染静态预览',()=>doSave('postcard'))),
		   h('div',{className:'glance glass',role:'status'},h('i'),loft&&!ready?'正在准备窗光与材质…':
		     failed?'载入失败':preparing?'正在切换到'+actionName:actionName+' · '+periods[world.period],
		     trial?' · 试穿':!failed&&style?' · '+styles[style]:'',paused?' · 已暂停':''),
		   loft&&actions?h('div',{className:'places glass',role:'group','aria-label':'家具互动'},
		     h('strong',null,actions[0]),...actions.slice(1).map(id=>btn(style==='art'&&id==='desk'?'去沙发用笔记本':style==='art'&&id==='rest'?'在沙发小憩':style==='art'&&id==='paint'?'去地毯画画':modes[id],()=>activity(id),{key:id})),
		     btn('×',()=>offer(''),{'aria-label':'关闭家具互动'})):
		   (tip||failed)&&h('div',{className:'feedback glass',role:'status'},tip||'加载失败，已保留原画面。请在住客页重试。'),
		   hasGL&&!loading&&h('div',{className:'bar glass'},
		     aim('minus','缩小',()=>command('out')),aim('plus','放大',()=>command('in')),
		     h('span',{className:'rule'}),aim('left','左转',()=>command('left')),aim('right','右转',()=>command('right')),
		     aim('reset','复位',()=>command(currentCamera)),
		     home&&!map&&!loft&&aim('drag','拖动家具',()=>{tab('房间');choose('');moveMode(!edit)},edit)))
		 return h(react.Fragment,null,header,
		   h('div',{className:'space'},sceneView,
		    h('div',{className:'panel'},h('div',{className:'tabs'},...['房间','物品','住客','生活'].map(k=>btn(k,()=>changeTab(k),{'aria-pressed':panel===k&&!map}))),
		     error&&h('div',{className:'note',role:'alert'},error),
		     home&&!map&&panel==='房间'&&split(btn('城市复式',()=>switchSpace(true),{'aria-pressed':loft}),btn('花园公寓',()=>switchSpace(false),{'aria-pressed':!loft})),
		     !map&&panel==='房间'&&hasGL&&line('镜头',select('镜头',Object.fromEntries(camBtns),camera,k=>{setCamera(k);command(k)})),
		     body,btn(panel==='设置'?'返回房间':'小屋设置与历史',()=>changeTab(panel==='设置'?'房间':'设置'),{className:'subtle'}))),
		   h('div',{className:'saves'},h('span',null,busy?'正在保存…':edit?'拖动家具修改摆放位置':loft?'单击空地走过去 · 双击近景 · 拖动旋转 · 滚轮缩放':map?'点建筑选择地点':'拖动旋转 · 滚轮缩放 · 右键平移'),
		     h('div',{className:'cluster'},btn('街区地图',changeWorld,{className:'subtle'}),btn('刷新',()=>load(true),{className:'subtle'}),h('span',null,view.revision?'已保存 · '+view.revision:'默认布置'))))
		}

		function SidebarIcon({ size }) {
			return icon('MessageCircle', Number(size) > 0 ? Number(size) : 18)
		}

		function apply(ctx) {
			ctx.slots.inject('settings.section', () => {
				const dispose = ctx.slots.register(
					{ name: 'settings.section', id: 'dsh-onebot-qq', order: 98, label: () => 'QQ 控制台' },
					() => h(ConsoleShell, { ctx }),
				)
				return typeof dispose === 'function' ? dispose : () => {}
			})
			try {
				ctx.slots.inject('sidebar.panellist', () => {
					let disposeRow
					const sync = () => {
						const wanted = readSidebarEntry()
						if (wanted && !disposeRow) {
							const dispose = ctx.slots.register({
								name: 'sidebar.panellist', id: 'dsh-onebot-qq', order: 30, label: () => 'QQ 控制台',
							}, SidebarIcon)
							disposeRow = typeof dispose === 'function' ? dispose : () => {}
						} else if (!wanted && disposeRow) {
							disposeRow()
							disposeRow = undefined
						}
					}
					const onChange = () => sync()
					sync()
					window.addEventListener(SIDEBAR_CHANGE_EVENT, onChange)
					window.addEventListener('storage', onChange)
					return () => {
						window.removeEventListener(SIDEBAR_CHANGE_EVENT, onChange)
						window.removeEventListener('storage', onChange)
						disposeRow?.()
					}
				})
			} catch (error) {
				console.warn('[dsh-onebot-qq] DSH 侧边栏入口不可用，设置页仍可打开：', error)
			}
			try {
				ctx.slots.inject('main', () => {
					const dispose = ctx.slots.register({ name: 'main', key: 'dsh-onebot-qq', inject: () => ({ ctx }) }, () =>
						h('div', { style: { height: '100%', minHeight: 0, overflow: 'auto' } }, h(ConsoleShell, { ctx, standalone: true })),
					)
					return typeof dispose === 'function' ? dispose : () => {}
				})
			} catch (error) {
				console.warn('[dsh-onebot-qq] DSH 主工作区页面不可用，设置页仍可打开：', error)
			}
		}

		const inject = ['slots', 'connection']
		exports.apply = apply
		exports.inject = inject
		return module.exports
	},
})
