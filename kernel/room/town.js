// 海风街区。地图和两个近景使用小屋同一套网格。三处入口各占一个模型，点选时无需猜屏幕坐标。
export function buildTown({ model, box, soft, pillow, egg, ball, dot, cyl, pot, cap, cone, beam, bush, star, mug, rand }) {
  const PI = Math.PI, signs = [-1, 1]
  const milk = 0xece7db, vanilla = 0xdab98b, honey = 0xcf9554, cherry = 0x9a4637, melon = 0xbd7860
  const spruce = 0x344344, tide = 0x547271, ink = 0x28353d, dusk = 0x526477
  const pine = 0x3b674e, grass = 0x8caa6f, wood = 0xa56f48, bark = 0x62493b
  const ocean = 0x518499, foam = 0xc3e4dc, rose = 0xcf838b, shell = 0xe2ada3

  function base(w,d,top,edge) {
    box(0,-.31,0,w-.06,.204,d-.06,ink)
    box(0,-.21,0,w,.034,d,0x987756)
    box(0,-.136,0,w,.123,d,edge)
    box(0,-.042,0,w,.078,d,top)
  }
  function tree(x,z,k,blossom=false) {
    const shades=blossom ? [0x8c555b,rose,shell,0xb07075] : [pine,0x627d46,grass,0x789761]
    cap(x,.68*k,z,.25*k,1.38*k,.24*k,bark)
    for (const v of signs) beam([x,.64*k,z],[x+v*.46*k,1.36*k,z],.11*k,bark)
    for (const [u,y,v,r,c] of [[0,1.4,0,1.52,0],[-.46,1.52,.15,1,1],[.48,1.46,.09,1,1],
      [0,1.74,-.28,1.38,3],[.05,1.94,.15,1.27,2],[-.12,1.56,.49,.85,3]]) {
      ball(x+u*k,y*k,z+v*k,r*k,r*k*.82,r*k,shades[c])
    }
  }
  function shrubs(x,z,w,n,c=grass,y=.14) {
    for(let j=0;j<n;j++) {
      const r=w/n*(1.08+.35*rand())
      ball(x+w*((j+.5)/n-.5),y,z+rand()*.14,r,r*.86,r,[pine,c,0x5f865a,c][j%4])
    }
  }
  function lamp(x,z,k=1) {
    cyl(x,.66*k,z,.063*k,1.32*k,.063*k,ink)
    cap(x,.18*k,z,.2*k,.36*k,.2*k,spruce)
    pot(x,1.28*k,z,.25*k,.17*k,.25*k,honey)
    egg(x,1.47*k,z,.32*k,.4*k,.32*k,'lamp')
    cone(x,1.7*k,z,.37*k,.22*k,.37*k,ink)
    dot(x,1.831*k,z,.069*k,.089*k,.069*k,honey)
  }
  function bench(x,z,s) {
    for (const v of signs) {
      box(x+.59*v*s,.23*s,z,.09*s,.46*s,.49*s,spruce)
      box(x+.59*v*s,.61*s,z-.236*s,.075*s,.71*s,.085*s,spruce)
    }
    for(let i=0;i<3;i++) soft(x,.46*s,z+(i-1)*.188*s,1.7*s,.084*s,.176*s,wood)
    for(let i=0;i<2;i++) soft(x,(.686+i*.2)*s,z-.2*s,1.7*s,.174*s,.065*s,i?honey:wood)
  }
  function yacht(x,z,s,c) {
    pot(x,.066*s,z,1.43*s,.26*s,.52*s,milk)
    cap(x,.169*s,z,1.47*s,.045*s,.56*s,cherry)
    cyl(x,.76*s,z,.042*s,1.29*s,.042*s,ink)
    cone(x-.23*s,.78*s,z,.54*s,1.05*s,.108*s,milk,-.26)
    cone(x+.28*s,.65*s,z,.59*s,.86*s,.094*s,c,.35)
    box(x-.126*s,1.337*s,z,.283*s,.143*s,.035*s,honey)
  }
  function awning(x,y,z,w,n,c) {
    for(let j=0;j<n;j++) {
      const xx=x+w*((j+.5)/n-.5), shade=j%2?milk:c
      box(xx,y,z,w/n,.066,.65,shade,0,0,.39)
      pillow(xx,y-.178,z+.295,w/n,.227,.103,shade)
    }
  }
  function cupSign(x,y,z,s) {
    pot(x,y+.21*s,z,.76*s,.42*s,.69*s,milk)
    cyl(x,y+.43*s,z,.74*s,.055*s,.74*s,vanilla)
    cyl(x,y+.461*s,z,.64*s,.016*s,.64*s,bark)
    for (const v of signs) ball(x+v*.065*s,y+.474*s,z,.24*s,.016*s,.37*s,milk,0,-v*.52)
    for(let j=0;j<6;j++) ball(x+(.33+.14*Math.sin(.64*j))*s,y+(.23+.132*Math.cos(.64*j))*s,z,.092*s,.106*s,.085*s,milk)
    cyl(x,y,z,.91*s,.065*s,.91*s,tide)
  }

  const glass = n => [0x657784,0x50687b,'stars',0x80919c,0x62798c,0x536674][Math.abs(Math.floor(n))%6]
  function tower(x,z,w,h,c) {
    box(x,h/2,z,w,h,.778,c)
    const floors = Math.floor(h/.38)
    for(let j=0;j<floors;j++) {
      const y=.314+.352*j
      box(x,y,z+.393,w-.095,.191,.018,ink)
      if(j%2) box(x+w*.22,y,z+.41,w*.244,.156,.021,'stars')
    }
    box(x,h,z,w+.053,.061,.833,0x61707b)
  }

  model('town')
  base(13,11,ocean,0x40565f)
  // 岛的两个台阶在海港交汇。左侧是滨水公园，右侧从灯塔栈桥出海。
  box(0,.047,-2.22,12.89,.13,6.43,0xb4b4ae)
  box(-2.74,.033,2.45,7.42,.13,3.54,0xd4ccb9)
  box(0,.105,-2.22,12.78,.03,6.34,0xc9c5b9)
  box(0,.127,0,12.84,.027,1.33,0x505a60)
  box(0,.126,-2.96,1.34,.024,4.7,0x505a60)
  box(0,.119,2.38,1.32,.027,3.52,0x505a60)
  for(let j=-7;j<=7;j++) {
    if(Math.abs(j)>1) box(j*.82,.144,0,.42,.008,.055,milk)
    if(j< -1 || j>1&&j<5) box(0,.144,j*.72,.055,.008,.37,milk)
  }
  for (const v of signs) for (let j=-2;j<=2;j++) {
    box(v*.861,.146,j*.229,.295,.012,.124,milk)
    box(j*.229,.146,v*.861,.124,.012,.295,milk)
  }
  for(const v of signs) {
    soft(v*3.57,.133,-3.05,5.35,.064,4.24,grass)
    for(const z of [-2.9,-1.48]) tree(v*5.76,z,.55+rand()*.23)
    lamp(v*1.11,-1.15,.79)
    for(let i=0;i<4;i++) box(v*(2.41+i*.51),.151,-.97,.485,.047,.57,milk)
  }
  for(let i=0;i<26;i++) {
    const z=i<13 ? 4.35+rand() : 1.2+rand()*3.09
    box(i<13?rand()*12-6:1.26+rand()*4.83,.01,z,.14+rand()*.42,.01,.04, i%4?0x81afb5:foam)
  }
  for(let j=0;j<12;j++) box(1.13+j*.242,.111,1.62,.225,.121,1.14,wood)
  for(const x of [1.19,2.53,3.85]) for(const z of [1.11,2.11]) cyl(x,.176,z,.109,.38,.109,bark)
  yacht(3.92,3.81,1.17,honey)
  yacht(-2.22,4.84,.73,melon)
  // 白色灯塔和独立玄武岩礁。
  for(let i=0;i<9;i++) {
    const a=2*PI*i/9
    ball(5.47+Math.sin(a)*.53,.11,1.99+Math.cos(a)*.55,.78,.61,.72,i%2?dusk:0x8392ac)
  }
  for(let i=0;i<4;i++) cap(5.47,.39+i*.381,1.99,1.07-i*.101,.398,1.07-i*.101,i%2?cherry:milk)
  cyl(5.47,1.768,1.99,.963,.103,.963,ink)
  cyl(5.47,2.022,1.99,.623,.494,.623,'lamp')
  for(const v of signs) cyl(5.47+v*.328,2.04,1.99,.043,.59,.043,ink)
  cone(5.47,2.465,1.99,.97,.48,.97,cherry)
  dot(5.47,2.715,1.99,.113,.138,.113,honey)
  for(const z of [1.61,3.58]) lamp(.793,z,.57)
  // 市区短驳车和驶向码头的小汽车
  for(const v of signs) for(const w of signs) cyl(-4.52+v*.63,.33,w*.33,.33,.137,.33,ink,0,0,PI/2)
  soft(-4.52,.64,0,1.92,.683,.74,tide)
  box(-4.52,.733,0,1.94,.073,.75,honey)
  for(let j=0;j<4;j++) soft(-5.172+j*.44,.921,0,.375,.301,.764,ink)
  soft(-4.52,1.123,0,2,.122,.819,milk)
  soft(-3.559,.918,0,.02,.294,.53,ink)
  for(const v of signs) dot(-3.552,.575,v*.236,.04,.116,.116,'fairy')
  box(-4.52,1.224,0,.57,.14,.36,spruce)
  for (const v of signs) for (const w of signs)
    cyl(3.077+v*.356,.245,.216+w*.21,.213,.086,.213,ink,0,0,PI/2)
  soft(3.077,.337,.216,1.127,.244,.496,0xb65a43)
  soft(3.146,.513,.216,.663,.226,.425,ink)
  soft(3.118,.637,.216,.527,.053,.414,0xb65a43)
  for(const v of signs) box(2.518,.368,.216+.161*v,.035,.069,.119,'fairy')
  for(let j=0;j<8;j++) {
    const z=-4.59+j*.446
    box(.839,.145,z,.157,.023,.398,0x9c9d95)
    box(-.839,.145,z,.157,.023,.398,0x9c9d95)
  }
  for(let j=0;j<5;j++) {
    const x=-1.628-j*.781
    cyl(x,.273,4.124,.066,.337,.066,ink)
    cyl(x,.463,4.124,.083,.061,.083,'fairy')
  }
  for (const [x,w,h,c] of [[-5.367,1.683,2.77,0x8d9394],[-3.797,1.267,1.998,0xd3c5b9],[-2.128,1.784,2.391,0x9ca8ae],
    [1.764,1.365,2.778,0x9ca8ae],[3.25,1.42,1.93,0xa68973],[5.138,1.971,2.346,0x95a19f]]) tower(x,-4.916,w,h,c)

  model('toHome')
  // 转角公寓，连贯窗带和木格栅围成错层露台。
  const hx=-3.25, hz=-2.65
  box(hx,1.318,hz,3.344,2.351,2.522,0xc2bcb0)
  box(hx,.198,hz,3.564,.109,2.723,ink)
  for (const y of [.625,1.394,2.145]) {
    box(hx,y,-1.378,3.249,.615,.045,ink)
    box(-1.562,y,hz,.043,.615,2.503,ink)
    for(let j=0;j<6;j++) box(hx-1.343+j*.539,y,-1.352,.478,.498,.026,glass(j+y*6.4))
    for(let j=0;j<4;j++) box(-1.535,y,-3.57+j*.616,.021,.5,.566,glass(j+y*22))
    box(hx,y+.353,hz,3.58,.103,2.837,milk)
    box(hx,y-.301,-1.13,3.568,.062,.193,ink)
    if(y>.7) {
      for(const x of [-4.955,-3.687,-2.408,-1.535]) box(x,y-.146,-1.026,.026,.28,.026,spruce)
      box(hx,y-.018,-1.026,3.487,.029,.024,spruce)
    }
  }
  box(-3.89,1.412,-1.211,.788,2.326,.302,0xb18a63)
  for(let i=0;i<7;i++) box(-4.211+i*.106,1.413,-1.045,.043,2.31,.052,bark)
  box(hx,2.52,hz,3.292,.064,2.594,0x818881)
  box(-3.868,2.738,-3.211,1.209,.375,.815,0xd1ccbf)
  box(-3.868,2.943,-3.211,1.254,.058,.843,spruce)
  for (const x of [-2.568,-1.967]) {
    box(x,2.63,-3.361,.471,.16,.529,0xb8bec0)
    cyl(x,2.718,-3.361,.369,.022,.369,ink)
  }
  box(-3.613,2.623,-1.762,2.045,.173,.311,wood)
  shrubs(-3.613,-1.819,1.972,6,pine,2.761)
  box(-2.513,.546,-1.211,.634,.638,.32,ink)
  box(-2.513,.546,-1.028,.518,.59,.043,wood)
  box(-2.513,.919,-1.14,1.293,.077,.774,bark)
  box(-2.513,.184,-.98,1.275,.083,.484,milk)

  model('toCafe')
  const cx=3.25
  box(cx,1.051,-2.637,3.444,1.831,2.81,wood)
  box(cx,1.919,-2.64,3.695,.192,3.035,milk)
  soft(cx,2.064,-2.64,3.784,.183,3.14,spruce)
  soft(cx,2.169,-2.64,3.558,.088,2.944,tide)
  for (const x of [2.14,3.18,4.26]) {
    box(x,.938,-1.223,.968,1.394,.104,spruce)
    box(x,1.041,-1.163,.791,.867,.049,0x779094)
    box(x,1.307,-1.118,.053,.518,.039,milk,.41)
    box(x+.113,1.241,-1.118,.023,.342,.044,milk,.41)
    box(x,.541,-1.155,.787,.07,.064,honey)
  }
  dot(3.525,.736,-1.097,.102,.102,.102,honey)
  for(const z of [-1.972,-3.27]) {
    box(4.98,1.034,z,.07,1.285,1.121,spruce)
    box(5.024,1.05,z,.043,1.11,.944,'lamp')
    box(5.06,1.05,z,.033,1.09,.063,milk)
  }
  awning(cx,1.75,-.937,3.52,9,bark)
  cupSign(cx,2.226,-2.444,1.52)
  for(const x of [1.56,4.94]) bush(x,.146,-1.029,.434,spruce)
  soft(3.193,.169,-.863,1.05,.063,.338,bark)

  model('toPark')
  soft(-3.527,.121,2.53,5.666,.096,3.07,grass)
  soft(-3.711,.17,2.597,4.661,.025,1.416,vanilla)
  for (const [x,z,s] of [[-5.48,1.769,.801],[-4.35,1.799,.669],[-5.443,3.159,.757],[-1.646,1.55,.648]]) tree(x,z,s,true)
  for(const z of [1.236,3.742]) shrubs(-3.56,z,4.783,12)
  bench(-3.315,1.888,.738)
  for(const v of signs) {
    cyl(-1.26,.907,2.555+v*.663,.141,1.504,.141,spruce)
    ball(-1.26,1.709,2.555+v*.663,.208,.22,.208,honey)
  }
  soft(-1.26,1.45,2.555,.247,.326,1.751,pine)
  star(-1.103,1.459,2.555,.219,honey,PI/2)
  for(let i=0;i<16;i++) dot(-5.22+rand()*3.518,.304,3.652+rand()*.236,.126,.193,.148,i%2?cherry:milk)
  for(let i=0;i<9;i++) {
    const a=i*2.5, s=.058+.055*rand()
    dot(-3.82+Math.cos(a)*1.33,.196,2.77+Math.sin(a)*.434,s,.033,s,rose)
  }

  model('park')
  // 樱花湾。步道与岸边错开，角色沿中央步道穿行，前景保留视线。
  base(6.8,6,grass,0x607951)
  box(0,.004,.276,6.75,.009,1.34,0xb8a991)
  box(1.22,.005,1.628,1.515,.011,2.682,0xb8a991)
  for(let i=0;i<11;i++) {
    const x=-3+i*.584
    const z=x<.5 ? .288 : .392
    cyl(x,.025,z,.546,.033,.47,i%3?milk:vanilla)
  }
  for(let j=0;j<4;j++) cyl(1.255,.024,1.035+j*.536,.678,.034,.491,j%2?milk:vanilla)
  // 栅栏下的花丛
  for(const y of [.27,.64]) box(0,y,-2.868,6.66,.102,.083,milk)
  for(let i=0;i<11;i++){
    const x=-3.178+i*.63
    soft(x,.436,-2.842,.163,.891,.126,milk)
    cone(x,.966,-2.844,.232,.216,.19,melon)
  }
  shrubs(-.854,-2.681,4.61,10)
  tree(-1.876,-1.523,1.449,true)
  for(let j=0;j<16;j++) {
    const a=2*PI*j/16, size=.5+rand()*.742
    ball(-1.802+.978*Math.cos(a),2.045+rand()*1.086,-1.491+.819*Math.sin(a),size,size*.83,size*.94,j%2?rose:shell)
  }
  // 枝间的小秋千与串灯
  beam([-1.876,1.449,-1.523],[-.765,2.393,-1.026],.139,bark)
  for(const v of signs) beam([-1.214+v*.306,2.387,-1.028],[-1.214+v*.306,.53,-1.028],.037,honey)
  soft(-1.214,.496,-1.028,.827,.099,.361,wood)
  for(let j=0;j<10;j++){
    const x=-2.809+j*.229
    const y=2.043-.286*Math.sin(j/9*PI)
    beam([x,y+.446,-.633],[x,y-.202,-.633],.013,wood)
    dot(x,y-.221,-.633,.089,.124,.089,j%3?'fairy':honey)
  }
  for(let i=0;i<13;i++) dot(-3.1+rand()*2.35,.023,-2.16+rand()*1.89,.13,.034,.092,i%2?milk:rose)
  // 水面、涟漪、睡莲和鸭子
  for(const [y,w,d,c] of [[.081,3.74,2.57,0x77995e],[.146,3.578,2.403,0xb6ac95],[.184,3.319,2.146,ocean]])
    cyl(1.383,y*.5,-1.486,w,y,d,c)
  for(let i=0;i<14;i++) {
    const a=2*PI*i/14
    soft(1.383+1.316*Math.cos(a),.191,-1.486+.813*Math.sin(a),.23,.013,.061,foam,0,-a)
  }
  for(const [x,z,s] of [[1.467,-1.868,.85],[1.94,-1.202,.56]]) {
    ball(x,.19,z,1.142*s,.021,.747*s,foam)
    ball(x,.204,z,1.05*s,.022,.683*s,ocean)
    egg(x,.189+.21*s,z,.688*s,.485*s,.459*s,0xffd453)
    ball(x+.194*s,.192+.496*s,z,.437*s,.448*s,.415*s,honey)
    pillow(x+.397*s,.185+.467*s,z,.228*s,.069*s,.211*s,melon)
    for(const v of signs) {
      dot(x+.314*s,.187+.541*s,z+v*.159*s,.065*s,.072*s,.053*s,ink)
      egg(x-.085*s,.198+.266*s,z+v*.182*s,.351*s,.181*s,.143*s,vanilla,-.29)
    }
  }
  for (const [x,z,s] of [[.53,-1.07,.538],[2.38,-1.87,.391],[.47,-1.82,.374]]) {
    cyl(x,.212,z,s,.027,s,pine)
    for(let j=0;j<5;j++) ball(x+.142*s*Math.cos(j*1.257),.237,z+.142*s*Math.sin(j*1.257),s*.421,.14,s*.195,rose,0,-j*1.257)
    dot(x,.313,z,.103,.104,.106,honey)
  }
  for(let j=0;j<4;j++){
    const x=2.639+rand()*.43, z=-2.32+rand()*.5, h=.375+rand()*.51
    cyl(x,h/2,z,.031,h,.031,pine)
    ball(x,h,z,.082,.353,.083,bark)
  }
  lamp(-2.989,-.617,1.217)
  lamp(3.082,-2.537,1.267)
  bench(-.411,1.472,.914)
  // 野餐方巾和水果篮
  for(let i=0;i<5;i++) for(let j=0;j<5;j++)
    box(-2.2+(i-2)*.388,.021,1.951+(j-2)*.349,.387,.041,.348,[[cherry,rose],[rose,milk]][i%2][j%2])
  pot(-2.52,.261,1.787,.66,.416,.514,wood)
  for(let j=0;j<3;j++) cyl(-2.52,.244+j*.112,1.787,.638+j*.033,.044,.531,vanilla)
  for(let j=0;j<8;j++) {
    const a=j*PI/7
    ball(-2.52+.302*Math.cos(a),.473+.384*Math.sin(a),1.787,.123,.176,.077,wood,a-PI/2)
  }
  for(let j=0;j<5;j++) ball(-2.52+.156*Math.cos(j*2.2),.471+rand()*.084,1.787+.128*Math.sin(j*2.2),.252,.235,.234,j%2?cherry:honey)
  mug(-1.709,.054,2.264,1.27,tide)
  cyl(-1.824,.094,1.545,.482,.063,.482,milk)
  for(let j=0;j<3;j++) ball(-1.823+.12*Math.cos(j*2.094),.177,1.545+.12*Math.sin(j*2.094),.219,.149,.185,honey)
  shrubs(2.693,2.34,1.194,4)
  for(const [x,z] of [[2.249,1.314],[2.679,1.055],[3.012,1.583],[.127,2.17],[-.413,2.447],[2.595,2.711]]) {
    const y=.297+rand()*.273
    cyl(x,y*.5,z,.037,y,.037,pine)
    for(let i=0;i<5;i++) dot(x+.109*Math.sin(i*1.257),y+.098*Math.cos(i*1.257),z,.156,.164,.073,i%2?milk:vanilla,0,.47)
    dot(x+.027,y,z+.049,.129,.118,.114,honey)
  }

  model('cafe')
  // 咖啡店。整墙大窗与餐柜分开，后墙的剪影小菜单和铜灯都是真实凹凸几何。
  base(6.8,6,wood,bark)
  for(let i=0;i<16;i++) {
    const z=(i-7.5)*.371
    let x=-3.37
    while(x<3.35) {
      const w=Math.min(3.37-x,1.34+rand()*1.78)
      box(x+w/2,.001,z,w,.013,.371,[0xad8058,0x977052,0xbd9167,0xb4845a][Math.floor(rand()*4)])
      x+=w
    }
  }
  const linen=0xddd3bd
  box(0,1.81,-2.955,6.77,3.62,.124,linen)
  box(-3.32,1.81,0,.124,3.62,6,linen)
  for(const [y,h,c] of [[.448,.896,bark],[.903,.053,wood],[3.593,.124,spruce]]) {
    box(0,y,-2.918,6.794,h,.175,c)
    box(-3.283,y,0,.175,h,6,c)
  }
  // 临街整面玻璃窗。窗外楼宇的局部灯光随昼夜切换。
  box(-3.215,2.07,.214,.147,2.774,4.999,ink)
  box(-3.117,2.073,.214,.064,2.647,4.81,'sky')
  for(const [i,h] of [1.691,1.312,1.781,.991,1.497,.974,1.371].entries()){
    const z=-1.882+i*.686
    box(-3.063,.676+h/2,z,.061,h,.684,[0x8397a3,0x71838a,0xaca29b,0x82939b][i%4])
    for(let j=0;j<Math.floor(h/.338);j++)
      box(-3.019,.641+h-j*.338-.14,z,.02,.142,.5,glass(i*2+j))
  }
  for(const z of [-2.182,-.989,.204,1.397,2.59]) box(-2.983,2.059,z,.097,2.699,.059,ink)
  for(const y of [.864,2.715,3.349]) box(-2.982,y,.214,.092,.082,4.893,ink)
  box(-2.941,.812,.209,.453,.119,5.064,bark)
  // 背墙菜单与铜吊灯。
  soft(.592,2.394,-2.827,3.97,1.497,.185,bark)
  box(.592,2.394,-2.709,3.779,1.319,.101,spruce)
  for(let i=0;i<4;i++) {
    const y=2.822-i*.27
    box(.784,y,-2.638,1.04+rand()*.47,.045,.031,milk)
    box(1.993,y,-2.638,.29,.055,.032,honey)
  }
  for(const v of signs) {
    ball(-.619+.109*v,2.381,-2.63,.331,.703,.084,vanilla,.489)
    ball(-.616+.109*v,2.381,-2.57,.035,.606,.042,wood,.489)
  }
  for(const x of [-2.12,.317,2.373]) {
    beam([x,3.584,-2.91],[x,3.584,-1.375],.05,bark)
    cyl(x,3.28,-1.375,.037,.604,.037,bark)
    cap(x,2.919,-1.375,.598,.334,.598,ink)
    ball(x,2.649,-1.375,.261,.256,.261,'lamp')
    cyl(x,3.119,-1.375,.105,.104,.105,honey)
  }
  // 镶木柜台，左侧陈列六份小蛋糕
  box(.176,.59,-1.686,4.99,1.17,1.146,spruce)
  for(let i=0;i<28;i++) box(-2.172+i*.174,.61,-1.102,.137,.917,.052,i%3===0?0x905c39:0xa77148)
  for(const y of [.128,1.039]) box(.174,y,-1.065,4.94,.041,.089,bark)
  box(.168,1.177,-1.664,5.189,.154,1.341,linen)
  const sx=-1.202
  for(const [y,c] of [[1.288,bark],[1.659,vanilla],[2.046,bark]]) box(sx,y,-1.49,1.934,.064,.744,c)
  for(const v of signs) for(const w of signs) box(sx+v*.914,1.666,-1.489+w*.34,.054,.787,.044,honey)
  for(let i=-1;i<=1;i++) {
    const x=sx+i*.568
    for(const y of [1.319,1.695]) {
      cyl(x,y+.025,-1.432,.477,.035,.477,milk)
      cyl(x,y+.131,-1.432,.381,.183,.364,y>1.5?melon:wood)
      cyl(x,y+.216,-1.432,.396,.076,.389,milk)
      ball(x,y+.277,-1.432,.137,.129,.137,y>1.5?cherry:rose)
    }
  }
  // 咖啡机、出水管、杯子和磨豆机
  soft(.816,1.712,-1.692,1.432,.921,.724,0x526168)
  soft(.816,1.658,-1.327,1.243,.622,.074,ink)
  soft(.816,1.953,-1.276,1.362,.28,.161,0xbacace)
  soft(.816,1.336,-1.246,1.329,.13,.432,ink)
  for(const v of signs) {
    const x=.821+v*.308
    cyl(x,1.799,-1.169,.172,.165,.167,honey)
    cyl(x,1.947,-1.17,.145,.105,.145,'fairy',0,0,PI/2)
    mug(x,1.392,-1.179,.919,milk)
  }
  soft(2.081,1.433,-1.634,.518,.356,.478,ink)
  cyl(2.08,1.815,-1.634,.284,.467,.299,spruce)
  pot(2.08,2.049,-1.634,.416,.324,.436,bark)
  cyl(2.08,2.224,-1.634,.472,.077,.472,honey)
  // 靠窗双人座和托盘
  const tx=-1.913, tz=1.28
  cyl(tx,.063,tz,.769,.117,.769,spruce)
  cyl(tx,.528,tz,.146,1,.146,honey)
  cyl(tx,.999,tz,1.412,.147,1.412,wood)
  cyl(tx,1.092,tz,1.433,.061,1.433,vanilla)
  for(const v of signs) {
    const z=tz+v*.991
    cyl(tx,.29,z,.187,.557,.187,spruce)
    cyl(tx,.075,z,.463,.087,.463,ink)
    pillow(tx,.57,z,.773,.173,.667,tide)
    pillow(tx,1.023,z+v*.267,.756,.704,.166,tide)
    for(const w of signs) dot(tx+w*.15,1.037,z+v*.184,.077,.077,.065,honey)
  }
  mug(tx+.119,1.132,tz+.232,1.319,milk)
  cyl(tx-.188,1.139,tz-.207,.566,.037,.566,milk)
  for(let i=-2;i<3;i++) ball(tx-.179+i*.096,1.253,tz-.228+.024*i*i,.143,.191-.028*Math.abs(i),.232-.032*Math.abs(i),honey,0,-i*.424)
  bush(-2.63,0,-1.986,1.066,milk)
  bush(2.795,0,2.164,.773,spruce)
  // 外带口的一块小立板
  for (const v of signs) beam([2.659,.025,-.289+v*.291],[2.659,1.197,-.289],.078,bark)
  soft(2.583,.683,-.133,.921,1.095,.13,wood,0,.222,-.19)
  soft(2.594,.689,-.063,.82,.99,.043,spruce,0,.222,-.19)
  for(let i=0;i<4;i++) box(2.651,.457+i*.092,.038-i*.018,.459,.028,.013,milk,0,.222,-.19)
  for(const v of signs) ball(2.624+.058*v,.913,-.029-v*.018,.145,.237,.065,vanilla,.372,.222,-.19)
  // 吧台上的手冲壶
  cyl(-.085,1.261,-1.572,.402,.018,.402,bark)
  cap(-.085,1.443,-1.572,.317,.337,.317,ink)
  cyl(-.085,1.627,-1.572,.212,.043,.212,wood)
  ball(-.085,1.667,-1.572,.084,.074,.084,bark)
  beam([-.179,1.37,-1.487],[-.353,1.621,-1.442],.047,ink)
}
