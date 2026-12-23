// Browser storage for the supplied level's processed cluster/cubemap blocks.
import { inflateZlib } from "./packs.js";

export async function decodeReflections(buffer) {
  const raw = await inflateZlib(buffer);
  const head = new Uint32Array(raw,0,5);
  const [,nn,np,nc,nt] = head;
  if (head[0] !== 0x50523348 || !nn || !np || !nt || !nc)
    throw new Error("Invalid H3RP header");
  let offset = head.byteLength;
  const nodes = new Int32Array(raw,offset,nn*3);
  offset += nodes.byteLength;
  const planes = new Float32Array(raw,offset,np*4);
  offset += planes.byteLength;
  for (let i=0;i<nodes.length;i+=3) {
    if (nodes[i] < 0 || nodes[i] >= np ||
        nodes[i+1] >= i/3 || nodes[i+2] >= i/3 ||
        nodes[i+1] < -nc-1 || nodes[i+2] < -nc-1)
      throw new Error("Invalid H3RP partition");
  }
  const dv = new DataView(raw);
  const groups = [];
  for (let i=0;i<nc;i++) {
    const count = dv.getUint32(offset,true), group = [];
    if (!count || count > nt) throw new Error("Invalid H3RP group");
    offset += 4;
    for (let j=0;j<count;j++,offset+=16) {
      const point = new Float32Array(raw,offset,3);
      const index = dv.getUint16(offset+14,true);
      if (!point.every(Number.isFinite) || index >= nt) throw new Error("Invalid H3RP sample");
      group.push({point,index,cluster:i});
    }
    groups.push(group);
  }
  const cubes = [];
  for (let i=0;i<nt;i++) {
    let side = dv.getUint16(offset,true);
    const levels = dv.getUint16(offset+2,true);
    if (!levels || levels > 4 || side !== 32 << (levels-1)) throw new Error("Invalid H3RP cube");
    offset += 4;
    const mips = [];
    for (let lod=0;lod<levels;lod++,side>>=1) {
      const faces = [];
      for (let face=0;face<6;face++,offset+=side*side)
        faces.push(new Uint8Array(raw,offset,side*side));
      mips.push({side,faces});
    }
    cubes.push(mips);
  }
  if (offset !== raw.byteLength) throw new Error("Unexpected H3RP length");
  return {nodes,planes,groups,cubes};
}

// physics/bsp3d.cpp bsp3d_test_point, then scenario_cluster_reference_from_point.
// The compact tree stores cluster leaves directly, preserving the outside (-1).
export function clusterAt({nodes,planes},p,base=0) {
  const x=p[base], y=p[base+1], z=p[base+2];
  let node = nodes.length/3-1;
  while (node>=0) {
    const i=node*3, a=nodes[i]*4;
    const behind = planes[a]*x + planes[a+1]*y + planes[a+2]*z < planes[a+3];
    node = nodes[i+(behind?1:2)];
  }
  return node === -1 ? -1 : -node-2;
}

function distance2(point,p,base) {
  const dx=point[0]-p[base],dy=point[1]-p[base+1],dz=point[2]-p[base+2];
  return dx*dx+dy*dy+dz*dz;
}

// cubemaps/cubemap_sample.cpp, search_for_cubemap_sample_in_cluster.
// The previous probe has a 10% tolerance only while in the same cluster.
export function selectProbe(pack,p,previous=null,base=0) {
  const cluster=clusterAt(pack,p,base);
  if (cluster<0) return previous;
  let best=null, distance=Infinity;
  for (const probe of pack.groups[cluster]) {
    const d=distance2(probe.point,p,base);
    if (d<distance) { best=probe; distance=d; }
  }
  if (previous?.cluster===cluster && distance>=0.9*0.9*distance2(previous.point,p,base)) return previous;
  return best;
}

export class ProbeSample {
  constructor() {
    this.last=null;
    this.current=null;
    this.blend=1;
    this.position=new Float32Array(3);
    this.time=null;
  }

  update(pack,p,time,radius,base=0) {
    const dt=time-this.time;
    if (this.time===null || dt<0) {
      this.last=this.current=null;
      this.blend=1;
    }
    if (this.blend>=1) {
      const next=selectProbe(pack,p,this.current,base);
      if (next && next!==this.current) {
        this.last=this.current ?? next;
        this.current=next;
        this.blend=this.last===next?1:0;
      }
    }
    // render_objects_static_lighting.cpp render_objects_static_lighting_refresh_cubemap.
    // Scale the original 30 Hz increments by display time. Repeated passes
    // through the same frame cannot advance the transition.
    if (dt>0 && this.blend<1) {
      const speed=Math.sqrt(distance2(this.position,p,base))/dt;
      const f=Math.max(0,Math.min(1,(speed-0.15)/(30-0.15)));
      const rate=Math.max(0.08,0.2*Math.min(1,f/(radius>0.0001?radius:1)));
      this.blend=Math.min(1,this.blend+0.5*rate*dt*30);
    }
    this.time=time;
    for (let k=0;k<3;k++) this.position[k]=p[base+k];
    return this;
  }
}

// WebGL2 does not require the S3TC extension. Decode DXT5 only when the
// hardware cannot upload the authored blocks directly. Alpha encodes RGBW
// radiance and must survive even on completely opaque materials.
export function decodeBc3(src,side) {
  const pixels=new Uint8Array(side*side*4);
  const a=new Uint8Array(8), c=new Uint8Array(12);
  for (let y=0,b=0;y<side;y+=4) for (let x=0;x<side;x+=4,b+=16) {
    a[0]=src[b]; a[1]=src[b+1];
    const n=a[0]>a[1]?7:5;
    if (n===5) { a[6]=0; a[7]=255; }
    for (let k=1;k<n;k++) a[1+k]=((n-k)*a[0]+k*a[1])/n;
    for (let k=0;k<2;k++) {
      const v=src[b+8+k*2] | (src[b+9+k*2]<<8);
      const r=v>>11, g=(v>>5)&63, blue=v&31;
      c[3*k]=(r<<3)|(r>>2);
      c[3*k+1]=(g<<2)|(g>>4);
      c[3*k+2]=(blue<<3)|(blue>>2);
    }
    for (let k=0;k<3;k++) {
      c[k+6]=(2*c[k]+c[k+3])/3;
      c[k+9]=(c[k]+2*c[k+3])/3;
    }
    for (let row=0;row<4;row++) {
      for (let col=0;col<4;col++) {
        const shift=(row*4+col)*3, h=b+2+(shift>>3);
        const alpha=((src[h]|(src[h+1]<<8))>>(shift&7))&7;
        const rgb=((src[b+12+row]>>(2*col))&3)*3;
        const o=((row+y)*side+x+col)*4;
        pixels[o]=c[rgb]; pixels[o+1]=c[rgb+1]; pixels[o+2]=c[rgb+2]; pixels[o+3]=a[alpha];
      }
    }
  }
  return pixels;
}

export class ReflectionMaps {
  constructor(gl,pack) {
    this.pack=pack;
    this.eye=new ProbeSample();
    const s3tc=gl.getExtension("WEBGL_compressed_texture_s3tc");
    const target=gl.TEXTURE_CUBE_MAP;
    this.compressed=!!s3tc;
    this.textures=pack.cubes.map(levels=>{
      const tex=gl.createTexture();
      gl.bindTexture(target,tex);
      for (let lod=0;lod<levels.length;lod++) {
        const {side,faces}=levels[lod];
        for (let i=0;i<6;i++) {
          const face=gl.TEXTURE_CUBE_MAP_POSITIVE_X+i;
          if (s3tc)
            gl.compressedTexImage2D(face,lod,s3tc.COMPRESSED_RGBA_S3TC_DXT5_EXT,side,side,0,faces[i]);
          else
            gl.texImage2D(face,lod,gl.RGBA8,side,side,0,gl.RGBA,gl.UNSIGNED_BYTE,decodeBc3(faces[i],side));
        }
      }
      gl.texParameteri(target,gl.TEXTURE_MAX_LEVEL,levels.length-1);
      gl.texParameteri(target,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);
      for (const wrap of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T,gl.TEXTURE_WRAP_R])
        gl.texParameteri(target,wrap,gl.CLAMP_TO_EDGE);
      return tex;
    });
    gl.bindTexture(target,null);
    this.bound=[-1,-1];
  }

  begin(eye,time,radius) {
    this.eye.update(this.pack,eye,time,radius);
    this.bound.fill(-1);
  }

  bind(gl,u,fp,mat) {
    const eye=this.eye;
    const placed=fp?null:selectProbe(this.pack,mat,null,12);
    const current=placed?.index??eye.current?.index??0;
    const last=placed?current:eye.last?.index??current;
    if (this.bound[0]!==current) {
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_CUBE_MAP,this.textures[current]);
      this.bound[0]=current;
    }
    if (this.bound[1]!==last) {
      gl.activeTexture(gl.TEXTURE4);
      gl.bindTexture(gl.TEXTURE_CUBE_MAP,this.textures[last]);
      this.bound[1]=last;
    }
    gl.uniform1f(u.u_cubeBlend,placed?1:eye.blend);
  }

  dispose(gl) {
    for (const tex of this.textures) gl.deleteTexture(tex);
    this.textures.length=0;
  }
}
