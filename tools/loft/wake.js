// 水面涟漪只用一片透明平面，随动作时钟暂停，不开额外的反射或粒子模拟。
import * as THREE from 'three'
import { POOL } from './terrace.js'

export const waterLevel=-.073

export function makeWake(root) {
  const material=new THREE.ShaderMaterial({
    transparent:true,depthWrite:false,
    uniforms:{elapsed:{value:0},pool:{value:new THREE.Vector4(POOL.x,POOL.z,POOL.right,POOL.back)}},
    vertexShader:`
      varying vec2 p; varying vec2 pos;
      void main(){
        p=uv*2.-1.;
        vec4 world=modelMatrix*vec4(position,1.);
        pos=world.xz;
        gl_Position=projectionMatrix*viewMatrix*world;
      }`,
    fragmentShader:`
      varying vec2 p; varying vec2 pos;
      uniform float elapsed; uniform vec4 pool;
      void main(){
        if(any(lessThan(pos,pool.xy))||any(greaterThan(pos,pool.zw)))discard;
        float r=length(p*vec2(.96,1.1));
        float w=sin(p.x*14.+elapsed*2.1)+sin(p.y*23.-elapsed*2.8);
        float crest=fract(r*3.3-.63*elapsed+.019*w);
        float a=(1.-smoothstep(.01,.09,abs(crest-.5)))*smoothstep(.14,.35,r)*(1.-smoothstep(.44,.99,r));
        gl_FragColor=vec4(.74,.96,1.,a*(.48+.13*w));
      }`,
  })
  const mesh=new THREE.Mesh(new THREE.PlaneGeometry(2.06,1.83),material)
  mesh.rotation.x=-Math.PI/2
  mesh.userData.noAO=true
  mesh.raycast=()=>{}
  mesh.renderOrder=1
  root.add(mesh)
  return {
    update(pos,t){
      mesh.visible=true
      mesh.position.set(pos.x,waterLevel+.006,pos.z)
      material.uniforms.elapsed.value=t
    },
    hide(){mesh.visible=false},
    dispose(){mesh.removeFromParent();mesh.geometry.dispose();material.dispose()},
  }
}
