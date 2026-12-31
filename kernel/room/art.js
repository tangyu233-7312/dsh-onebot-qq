// 星屿小屋 · 家具、街区与摆件共用的数值图元。住客由实例素材或自定义模板单独提供。
import { residence } from './residence.js'
import { meshes } from './mesh.js'
import { gardenArt } from './life.js'
import { attachWing } from './wing.js'
import { buildTown } from './town.js'

export function buildArt() {
  const models = {}
  let parts
  const oak = 0x92684e, toast = 0xbb956f, dark = 0x392c2c, bark = 0x594535, white = 0xe8e4d8
  const teal = 0x477673, gold = 0xffb335, pink = 0xb77760, ink = 0x253449, cloud = 0xfff5df
  const bookColors = [0xec6d56, 0x409c9c, white, gold, 0x5274a5, 0xf28e71, 0x73c9af]
  let seed = 16
  function rand() { seed = seed * 16807 % 2147483647; return seed/2147483647 }
  function model(name) { models[name] = parts = [] }
  // 绕本地 z / y / x 轴旋转，最后一个字段为可选动画名。
  const shape = name => (x,y,z,w,h,d,c,rz=0,ry=0,rx=0,tag='') => {
    const item = [name,x,y,z,w,h,d,c,rz,ry,rx,tag]
    while (item.length > 8 && !item.at(-1)) item.pop()
    parts.push(item.map(v => typeof v === 'number' ? Math.round(v*1000)/1000 : v))
  }
  const box = shape('box'), soft = shape('soft'), pillow = shape('cushion')
  const egg = shape('round'), ball = shape('ball'), dot = shape('bead')
  const cyl = shape('rod'), pot = shape('pot'), cap = shape('cap'), cone = shape('cone')
  const PI = Math.PI
  const beam = (a,b,r,c) => {
    const [x,y,z] = b.map((q,i) => q-a[i])
    cyl(a[0]+x/2,a[1]+y/2,a[2]+z/2,r,Math.hypot(x,y,z),r,c,-Math.atan2(Math.hypot(x,z),y),-Math.atan2(z,x))
  }
  function feet(w,d,y,r,c=bark) {
    for (const x of [-1,1]) for (const z of [-1,1])
      beam([x*w*.5, y, z*d*.5], [x*(w*.5+.045), .01, z*(d*.5+.04)], r, c)
  }
  function bush(x,y,z,s,c=white) {
    pot(x,y+s*.32,z,.74*s,.64*s,.74*s,c)
    cyl(x,y+s*.61,z,.78*s,.095*s,.78*s,c)
    cyl(x,y+s*.67,z,.68*s,.02*s,.68*s,dark)
    for (let i=0;i<10;i++) {
      const a = i*2.4, f = i/10, r=(.17+f*.24)*s
      ball(x+r*Math.cos(a),y+s*(1.3-.5*f),z+r*Math.sin(a),s*.32,s*(1.1-.42*f),s*.17,
        [0x2c8e70,0x75ad47,0x95ca57,0x328757][i%4],-.3-f,-a)
    }
  }
  function star(x,y,z,r,c,ry=0) {
    for(let i=0;i<5;i++) {
      const a=i*2*PI/5, dx=Math.sin(a)*r*.35
      cone(x+dx*Math.cos(ry), y+Math.cos(a)*r*.35,z-dx*Math.sin(ry),.77*r,1.24*r,.34*r,c,-a,ry)
    }
  }
  function books(x,y,z,n,h) {
    for (let i=0;i<n;i++) {
      const w=.074+rand()*.066, dh=h*(.72+rand()*.28), c=bookColors[i%7]
      box(x+w*.5,y+dh*.5,z,w,dh,.278,c)
      for (const t of [.18,.84]) box(x+w*.5,y+dh*t,z+.14,w*.93,.016,.008,i%7===2 ? bark : toast)
      x+=w+.009
    }
  }
  function mug(x,y,z,s,c,tag='') {
    cyl(x,y+.11*s,z,.213*s,.22*s,.213*s,c)
    cyl(x,y+.222*s,z,.185*s,.006*s,.185*s,dark)
    for (let i=0;i<8;i++) dot(x+(.09+.07*Math.sin(i*.44))*s,y+(.11+.064*Math.cos(i*.44))*s,z,.035*s,.044*s,.04*s,c)
    if (tag) for(let i=0;i<3;i++) dot(x+Math.sin(i*3)*.04,y+(.28+i*.067)*s,z,.025,.062,.022,white,.29,0,0,'steam'+i)
  }
  function face(x,y,z,s) {
    for (const v of [-1,1]) {
      ball(x+v*s*.093,y+.01*s,z,s*.027,s*.041,s*.016,ink)
      ball(x+v*s*.136,y-.031*s,z-.018*s,.048*s,.027*s,.018*s,0xf69482)
    }
    dot(x,y-.012*s,z+.016*s,s*.04,s*.026,s*.02,dark)
  }
  model('bed')
  feet(1.569,2.312,.326,.113)
  soft(0,.32,0,1.818,.284,2.646,oak)
  soft(0,.48,0,1.765,.25,2.522,white)
  pillow(0,.631,.34,1.813,.302,1.934,'quilt')
  soft(0,.743,.956,1.816,.121,.723,0x946846)
  for (const j of [-1,1]) soft(0,.707,.918+j*.054,1.813,.233,.043,white)
  soft(0,.793,-.426,1.817,.182,.328,0xddd9d2)
  for (const v of [-1,1]) {
    pillow(v*.423,.751,-.903,.816,.271,.546,white,0,v*.076,.157)
    cyl(v*.823,.595,-1.259,.132,1.172,.132,bark)
    ball(v*.823,1.199,-1.259,.176,.176,.176,toast)
  }
  soft(0,.789,-1.236,1.631,.7,.127,oak)
  soft(0,.837,-1.147,1.442,.488,.056,'mat')
  model('desk')
  feet(1.975,.653,.925,.089,dark)
  for(const x of [-1.003,1.003]) for (const z of [-.735,-.061]) soft(x,.463,z,.132,.921,.111,bark)
  soft(0,.891,-.365,2.26,.138,.815,toast)
  for(let i=0;i<3;i++) {
    soft(-.753,.283+i*.215,-.348,.522,.21,.641,i===1?'quilt':oak)
    ball(-.753,.285+i*.215,-.016,.069,.069,.057,white)
  }
  // 显示器及屏幕中的像素风小岛
  soft(-.066,1,-.496,.453,.061,.256,ink)
  soft(-.066,1.166,-.506,.096,.322,.092,ink)
  soft(-.066,1.51,-.539,1.164,.685,.089,ink)
  box(-.066,1.536,-.489,1.06,.553,.021,'screen')
  for(const [x,y,w,d,c] of [[.096,1.453,.732,.041,0xfeaa79],[.13,1.409,.566,.026,0xffdb99],[-.23,1.624,.33,.037,white],[-.174,1.664,.132,.024,white]])
    box(x,y,-.467,w,d,.01,c,0,0,0,'display')
  cyl(.155,1.592,-.464,.174,.025,.174,0xffdb73,0,0,1.571,'display')
  for (let i=0;i<19;i++) {
    const h=.117+.06*Math.sin(i*.718)+rand()*.051
    box(-.56+i*.055,1.267+h*.5,-.443,.056,h,.013,0x35566c,0,0,0,'display')
  }
  dot(.437,1.222,-.476,.027,.018,.015,'fairy')
  soft(-.047,.984,-.103,.794,.05,.227,0x344464)
  for(let i=0;i<10;i++)for(let j=0;j<3;j++) box(-.372+i*.072,1.017,-.165+j*.065,.058,.021,.05,i===9 ? pink : cloud)
  ball(.526,1.011,-.147,.121,.091,.168,white)
  bush(-.89,.964,-.463,.291,0xffa020)
  // 桌椅随整张书桌一起移动。
  const seat=.514
  cyl(0,.09,seat,.594,.077,.594,ink)
  cyl(0,.263,seat,.112,.331,.112,dark)
  pillow(0,.432,seat,.701,.163,.563,'mat')
  pillow(0,.798,.793,.72,.726,.151,'rug',0,0,.14)
  for(const v of [-1,1]) {
    soft(v*.333,.506,.562,.064,.335,.058,ink)
    soft(v*.333,.691,.55,.094,.083,.38,toast)
  }
  model('shelf')
  for(const v of [-1,1]) soft(v*.626,1.175,0,.079,2.189,.55,bark)
  box(0,1.174,-.23,1.25,2.107,.073,dark)
  for (let i=0;i<=4;i++) box(0,.133+.528*i,0,1.306,.081,.56,oak)
  for (const i of [1,3]) books(-.568,.174+i*.528,.044,i===1?8:6,.462)
  bush(.366,1.759,.078,.272,white)
  for (let i=0;i<2;i++) {
    soft(-.283+i*.568,.368,.017,.523,.38,.496, i ? 'mat' : 'quilt')
    box(-.283+i*.568,.422,.27,.189,.053,.014,white)
  }
  for(let i=0;i<4;i++) box(.278,1.278+i*.097,.074,.516,.082,.353,bookColors[i+1],0,.077*i)
  // 收音机
  soft(-.322,1.409,.063,.477,.326,.377,0xe89e4d)
  cyl(-.389,1.414,.262,.246,.026,.246,bark,0,0,1.571)
  for (let i=0;i<2;i++) cyl(-.184,1.347+i*.138,.267,.079,.039,.079,white,0,0,1.571)
  model('sofa')
  feet(1.784,.776,.265,.119)
  pillow(0,.287,0,2.11,.291,1.037,'sofa')
  pillow(0,.732,-.374,2.122,.911,.338,'sofa',0,0,-.118)
  for(const v of [-1,1]) {
    pillow(v*.962,.561,.018,.251,.583,1.021,'sofa')
    pillow(v*.415,.468,.103,.836,.186,.799,'peach')
    pillow(v*.415,.877,-.234,.864,.627,.25,'peach',0,0,-.143)
    for (let i=0;i<2;i++) dot(v*(.227+i*.354),.91,-.102,.063,.063,.033,'sofa')
  }
  pillow(.71,.78,-.067,.454,.471,.262,'quilt',-.25,-.3,-.21)

  model('table')
  feet(.861,.502,.395,.068)
  soft(0,.42,0,1.147,.08,.738,toast)
  box(-.246,.495,0,.396,.057,.46,teal,0,.174)
  box(-.236,.532,0,.383,.029,.451,white,0,.176)
  box(-.261,.562,0,.356,.029,.407,pink,0,-.047)
  box(-.261,.582,-.09,.225,.012,.061,white,0,-.047)
  model('palm')
  pot(0,.255,0,.558,.496,.558,white)
  cyl(0,.449,0,.587,.071,.587,0xe79857)
  cyl(0,.505,0,.513,.034,.513,dark)
  for (let i=0;i<13;i++) {
    const a=i*2.4,r=.106+.022*i,y=1.623-i*.075, x=Math.cos(a)*r,z=Math.sin(a)*r
    beam([0,.491,0],[x,y,z],.022,0x4f8042)
    ball(x,y,z,.333,.577,.124,[0x479560,0x6cb544,0x409a78,0x96c451][i%4],-.35-i*.07,-a)
  }
  model('light')
  cyl(0,.052,0,.473,.104,.473,bark)
  cyl(0,1.118,0,.054,2.221,.054,0xc87d34)
  ball(0,2.354,0,.164,.19,.164,toast)
  cap(0,2.029,0,.716,.583,.716,'lamp')
  for (let i=0;i<2;i++) cyl(0,1.748+i*.571,0,.733-i*.3,.042,.733-i*.3,gold)
  cyl(.148,1.721,.078,.012,.387,.012,dark)
  ball(.148,1.528,.078,.056,.082,.056,gold)
  model('stool')
  cyl(0,.188,0,.739,.356,.739,'rug')
  for(let i=0;i<16;i++) cyl(.361*Math.cos(i*PI/8),.205,.361*Math.sin(i*PI/8),.077,.263,.077,'mat')
  cyl(0,.344,0,.804,.031,.804,white)
  egg(0,.393,0,.857,.163,.857,'mat')

  for (const type of ['kitten','rabbit','bear']) {
    model(type)
    const b=type==='rabbit'
    pillow(0,.19,0,.482,.378,.298,'tint')
    face(0,.18,.145,1)
    for (const v of [-1,1]) {
      const x=v*.141
      if(type==='kitten') {
        cone(x,.397,0,.165,.189,.129,'tint',-.16*v)
        cone(x,.396,.024,.089,.111,.131,pink,-.16*v)
        for(const sign of [-1,1]) box(x*1.31,.16+sign*.036,.141,.094,.011,.009,dark,.2*v*sign)
      } else {
        ball(x,.389,0,.152,b?.379:.154,.118,'tint',-.18*v)
        ball(x,.401,.038,.084,b?.243:.097,.073,0xffaa94,-.18*v)
      }
      ball(v*.111,.049,.11,.106,.074,.103,white)
    }
  }
  model('pot'); bush(0,0,0,.333,'tint')
  model('mug'); mug(0,0,0,1.24,'tint','steam')
  model('letter')
  soft(0,.119,0,.389,.245,.057,white,0,0,-.199)
  soft(0,.129,.045,.103,.103,.03,'tint',.786)
  model('robot')
  soft(0,.183,0,.239,.232,.176,'tint')
  soft(0,.362,0,.365,.266,.239,'tint')
  soft(0,.358,.11,.316,.187,.058,ink)
  cyl(0,.539,0,.022,.148,.021,gold)
  dot(0,.61,0,.071,.071,.07,pink)
  for(const v of [-1,1]){
    ball(.074*v,.368,.145,.053,.092,.039,'fairy')
    soft(.085*v,.058,0,.112,.12,.166,ink)
    soft(.154*v,.221,0,.079,.17,.117,'tint',v*.26)
  }
  model('globe')
  cyl(0,.036,0,.246,.069,.246,gold)
  cyl(0,.132,0,.039,.167,.039,bark)
  egg(0,.306,0,.337,.337,.337,'tint')
  cyl(0,.306,0,.467,.016,.467,0xffca5a,.48)
  model('parcel')
  soft(0,.155,0,.339,.303,.34,'tint')
  box(0,.272,0,.362,.069,.362,'tint')
  box(0,.171,0,.073,.346,.379,gold)
  box(0,.173,0,.369,.348,.068,gold)
  for(const v of [-1,1]) ball(.068*v,.367,0,.16,.073,.08,gold,.44*v)
  model('whale')
  egg(0,.169,0,.501,.32,.313,'tint')
  ball(0,.119,.047,.42,.164,.312,cloud)
  face(0,.198,.149,.84)
  for(const v of [-1,1]) ball(.246*v,.116,.094,.178,.079,.135,'tint',.446*v)
  for(let i=-1;i<=1;i++) dot(i*.068,.39+.044*Math.cos(i),0,.067,.142,.067,0x7ddfe3,-i*.67)

  // 保留站位和模板插槽，没有素材时不补画人物。
  model('host')

  const tools={model,box,soft,pillow,egg,ball,dot,cyl,pot,cap,cone,beam,bush,star,mug,rand}
  residence(tools)
  gardenArt(tools)
  attachWing(tools)
  buildTown(tools)
  return { shapes: meshes(), models }
}

const themes = {
  cove: [0xe3dfd4,0xe6e0d5,0x96785f,0xa3aeb6,0xc1b9a9,0x7a848a,0x586470,0x76848a,0x405e68],
  apricot: [0xc87456,0xf3bb95,0xa36048,0xf68b54,0x598683,0x86bba1,0xecac65,0xffda89,0xbf5557],
  lilac: [0x656099,0xac9ac8,0x725784,0x88b9ef,0x80569a,0xae8bbb,0xb86292,0xf0a5cb,0x8464b1],
}
const skies = {
  dawn: [0xf8b491,0xfff6e9,0xfffaec], day: [0x7cd7fa,0xfffffb,0xfffa97],
  sunset: [0xe18abc,0xffbfa7,0xffdc62], night: [0x263362,0x45559d,0xffefaf],
}
export function materials(state, period, mode) {
  const [wall,side,panel,quilt,rug,mat,sofa,peach,coat] = themes[state.palette]
  const [sky,cloud,sun] = skies[period]
  const night = period === 'night' || period === 'sunset'
  return { wood:0xa77c5a, deck:0x847061, water:0x488f9d, wall, side, panel, quilt, rug, mat, sofa, peach, coat, sky, cloud, sun,
    fairy: state.light ? 0xffe597 : 0xeddac1, stars: night ? 0xffdf92 : sky,
    lamp: state.light ? 0xffdc92 : 0xffc17e, screen: !state.screen ? 0x273145 : mode==='paint'?0xb29aff:0x7497ab }
}
