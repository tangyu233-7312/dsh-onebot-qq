// 共用单位网格。位置和法线量化到 [-100,100]，家具只传实例参数。
export function meshes() {
  const result = {}
  const build = (name, create) => {
    const data = []
    function quad(a, b, c, d) {
      for (const pt of [a,b,c,a,c,d]) for (const value of pt) data.push(Math.round(value * 100))
    }
    create(quad)
    result[name] = data
  }
  function grid(quad, n, m, point) {
    for (let i = 0; i < n; i++) for (let j = 0; j < m; j++)
      quad(point(i,j), point(i+1,j), point(i+1,j+1), point(i,j+1))
  }
  for (const [name, r] of [['box', 0], ['soft', .2], ['cushion', .44]]) build(name, quad => {
    const u = r ? [-1, r-1, 1-r, 1] : [-1, 1]
    for (let axis = 0; axis < 3; axis++) for (const side of [-1,1]) {
      grid(quad, u.length-1, u.length-1, (i,j) => {
        const p = [u[i], u[j], side]
        const core = p.map(v => Math.min(1-r, Math.max(r-1, v)))
        const n = r ? p.map((v,k) => v - core[k]) : [0,0,side]
        const len = Math.hypot(...n)
        function roll(a) { return [...a.slice(axis), ...a.slice(0,axis)] }
        return [...roll(core.map((v,k) => v + n[k]*r/len)), ...roll(n.map(v => v/len))]
      })
    }
  })
  const pi = Math.PI
  for (const [name, sides, steps] of [['ball', 12, 8], ['bead', 8, 5], ['round', 22, 14]]) build(name, quad => {
    grid(quad,sides,steps,(i,j) => {
      const a = 2*pi*i/sides, b = pi*j/steps
      const p = [Math.cos(a)*Math.sin(b), Math.cos(b), Math.sin(a)*Math.sin(b)]
      return [...p,...p]
    })
  })
  for (const [name, top, bottom] of [['rod',1,1],['pot',1,.72],['cap',.58,1],['cone',.01,1]]) build(name, quad => {
    const slope = (bottom-top)/2
    const n = Math.hypot(1,slope)
    const facets = name === 'rod' ? 32 : 18
    grid(quad,facets,5,(i,j) => {
      const a = 2*pi*i/facets, x = Math.cos(a), z = Math.sin(a)
      const y = j < 3 ? -1 : 1
      const r = y < 0 ? bottom : top
      if (j === 0 || j === 5) return [0,y,0,0,y,0]
      if (j === 1 || j === 4) return [x*r,y,z*r,0,y,0]
      return [x*r,y,z*r,x/n,slope/n,z/n]
    })
  })
  // 沿曲线扫描的发束，截面逐渐收尖。左右直接镜像，保证后脑、两鬓和翘起的尾梢也有体积。
  for (const v of [-1,1]) for (const style of ['curl','fringe','fin','tuft','lock']) {
    const name = style+(v>0?'R':'L')
    build(name, quad => {
      function sample(t,a) {
        const sin = Math.sin, cos = Math.cos
        const r = Math.pow(Math.max(.0001,sin(t*pi)),.52)
        const x=cos(a)*r,z=sin(a)*r
        if(style==='fringe') return [v*(.09+.32*sin(t*4)+x*(1.08-.64*t)),1-2*t,z*.63+sin(t*3.03)*.61]
        if(style==='fin') return [v*(2*t-1),.61*t-.6*sin(t*pi)+x*.7,z*.72]
        if(style==='tuft') return [v*(cos(3.02*t)+x*.109),1.7*sin(3.02*t)-.93+cos(a)*.197*r,z*.28]
        const w=style==='curl' ? .41*sin(2.56*pi*t)-.2+.45*t : .35*t-.13*sin(t*pi*3)
        return [v*(w+x*(1.12-.55*t)),1-2*t+.46*t**10,z*.79+.23*sin(4*t)]
      }
      const at = (i,j) => {
        const a=i*2*pi/10, t=Math.max(.001,Math.min(.999,j/16))
        const p=sample(t,a), q=sample(t+.0001,a), b=sample(t,a+.0001)
        const u=q.map((c,k)=>c-p[k]),w=b.map((c,k)=>c-p[k])
        const n=u.map((c,k)=>v*(w[(k+1)%3]*u[(k+2)%3]-u[(k+1)%3]*w[(k+2)%3]))
        const len=Math.hypot(...n)||1
        return [...p,...n.map(c=>c/len)]
      }
      grid(quad,10,16,at)
    })
  }
  return result
}
