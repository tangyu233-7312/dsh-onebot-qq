// 完全离线。生长按播种时间计算，关闭网页和重启都不会漏计；没有定时任务。
export const gardens = { tomato: ['小番茄', 45], carrot: ['胡萝卜', 25], bloom: ['向日葵', 90] }
export const venues = { home: '小屋', park: '海风公园', cafe: '松饼咖啡馆' }
export const petDefault = '年糕'
export function startLife() {
  return { location:'home', cat: { name:petDefault, visible:true, pets:0 }, plots:Array(6).fill(null), harvest:0 }
}
export function sprouts(scene, now=Date.now()) {
  return scene.plots.map(row => {
    if (!row) return null
    const [name,minutes] = gardens[row.kind]
    const eta=Math.max(0,row.at+minutes*60000-now)
    return {name,kind:row.kind,stage:eta===0?2:eta<minutes*36000?1:0,minutes:Math.ceil(eta/60000)}
  })
}
export function lifeEdit(scene, {op, item, to, name}, label) {
  if (op==='visit') {
    if (typeof to!=='string'||!Object.hasOwn(venues,to)) throw new Error('请选择地图上的地点')
    scene.location=to
    scene.mode='auto'
    return '到达' + venues[to]
  }
  if(scene.location!=='home') throw new Error('先回家再照顾小猫或菜园')
  if(op==='cat') {
    if(item==='name') scene.cat.name=label(name,12)
    else if(item==='visible' && typeof to==='boolean') scene.cat.visible=to
    else if(item==='pet' && scene.cat.visible) {
      scene.cat.pets++
      return '摸了摸' + scene.cat.name
    } else throw new Error('小猫不在或操作无效')
    return '更新了小猫设置'
  }
  if(!['string','number'].includes(typeof item)||!/^[1-6]$/.test(String(item))) throw new Error('请选择 1 至 6 号菜地')
  const i=Number(item)-1
  if(op==='sow') {
    if(scene.plots[i] || typeof to!=='string'||!Object.hasOwn(gardens,to))throw new Error('请选择空地和合适的种子')
    scene.plots[i]={kind:to,at:Date.now()}
    return '在 ' + item + ' 号地种下' + gardens[to][0]
  }
  const plant=sprouts(scene)[i]
  if(!plant || plant.stage!==2) throw new Error('这块地还没有成熟作物')
  scene.plots[i]=null
  scene.harvest++
  return '收获了' + plant.name
}

export function gardenArt({model,ball,dot,box,cyl,cone,beam}) {
  model('cat')
  const cream=0xffedca, rust=0xe78545, ink=0x33263b
  ball(0,.231,-.08,.43,.42,.542,rust)
  ball(0,.428,.131,.473,.381,.397,cream)
  for (const v of [-1,1]) {
    cone(v*.156,.628,.11,.162,.221,.147,rust,-v*.178)
    cone(v*.156,.625,.152,.086,.125,.102,0xffbaba,-v*.178)
    ball(.095*v,.446,.313,.044,.069,.032,ink)
    dot(.141*v,.383,.294,.063,.028,.033,0xff8d81)
    ball(.113*v,.088,.14,.158,.117,.199,cream)
    for(let j=0;j<2;j++)box(.171*v,.382-j*.035,.298,.14,.009,.01,ink,v*(.15-.21*j))
  }
  dot(0,.395,.336,.044,.027,.018,ink)
  for(let i=0;i<9;i++) ball(.17+i*.029,.199+.034*i,-.219,.121,.144,.127,i%3?rust:cream,0,0,0,'tail')
  model('plot')
  box(0,.248,0,1.31,.014,1.24,0x704936)
  for (const [id,h] of [['sprout',.123],['leaf',.25],['tomato',.51],['carrot',.176],['bloom',.764]]) {
    model(id)
    for (const x of [-.264,.264]) for (const z of [-.256,.256]) {
      cyl(x,h*.5,z,.037,h,.036,0x4c8d40)
      for (const sign of [-1,1]) ball(x+sign*.083,h*.8,z,.11,.219,.09,sign===1?0x8eca57:0x46ac52,-sign*.86)
      if(id==='tomato') for(const sign of [-1,1]) ball(x+sign*.077,h-.06,z+.086,.169,.163,.17,0xff4226)
      if(id==='carrot') ball(x,.031,z,.228,.196,.228,0xff8c31)
      if(id==='bloom') {
        for(let j=0;j<8;j++) ball(x+Math.sin(j*.785)*.126,h+Math.cos(j*.785)*.126,z,.137,.139,.069,0xffbe2b)
        ball(x,h,z+.04,.219,.223,.094,0x8f4827)
      }
    }
  }
  model('basket')
  box(0,.09,0,.48,.18,.322,0xc77647)
  for(let i=0;i<5;i++) ball(.125*(i%3-1),.2,.04*(i-2),.15,.14,.16,i%2?0xe94521:0xffb332)
  beam([-.206,.16,0],[0,.375,0],.032,0xa86d45)
  beam([.206,.16,0],[0,.375,0],.032,0xa86d45)
}
