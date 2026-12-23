//! Browser storage for the rasterizer's immediate-mode triangle strips.
//! One command can supply a box, a cylinder or the 32 sphere bands.
use crate::{math::Vec3, objectives::Zone};
use std::cell::UnsafeCell;

const FLOATS: usize = 24 + 32 * 128 * 5;

unsafe extern "C" {
    fn h3_implicit_draw(zone: &Zone, flags: i32, tick: i32, shader: i32, rgb: &Vec3, out: *mut f32);
}

thread_local! {
    static BUFFER: UnsafeCell<Vec<f32>> = UnsafeCell::new(vec![0.; FLOATS]);
}

#[no_mangle]
pub extern "C" fn sim_boundary_ptr() -> *mut f32 {
    BUFFER.with(|b| unsafe { (*b.get()).as_mut_ptr() })
}

/// Caller supplies position, forward and up, followed by width, length,
/// positive and negative heights, and the viewer's resolved linear RGB.
/// Output reuses these bytes. Strips start at float 24, 5 floats per vertex.
#[no_mangle]
pub extern "C" fn sim_boundary_draw(shape: i32, flags: i32, tick: i32, shader: i32) {
    let ptr = sim_boundary_ptr();
    let input = unsafe { std::slice::from_raw_parts(ptr, 16) };
    let v = |i: usize| Vec3 { x: input[i], y: input[i+1], z: input[i+2] };
    let zone = Zone {
        shape, pos: v(0), forward: v(3), up: v(6),
        width: input[9], length: input[10], positive_height: input[11], negative_height: input[12],
        ..Default::default()
    };
    let color = v(13);
    unsafe { h3_implicit_draw(&zone,flags,tick,shader,&color,ptr) };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn render_matches_scoring_surfaces() {
        let ptr=sim_boundary_ptr();
        let center=Vec3{x:7.3,y:-15.25,z:2.1};
        let f=Vec3{x:0.6,y:0.8,z:0.};
        let up=Vec3{x:0.,y:0.,z:1.};
        let left=up.cross(f);
        for shape in 1..=3 {
            let z=Zone{shape,pos:center,forward:f,up,width:4.,length:3.,
                positive_height:2.,negative_height:1.,..Default::default()};
            let src=[center.x,center.y,center.z,f.x,f.y,f.z,up.x,up.y,up.z,4.,3.,2.,1.,0.4,0.6,0.7];
            unsafe {std::ptr::copy_nonoverlapping(src.as_ptr(),ptr,16);}
            sim_boundary_draw(shape,0,45,0);
            let v=unsafe {std::slice::from_raw_parts(ptr,FLOATS)};
            let (count,n)=match shape {1=>(32,128),2=>(1,128),_=>(1,10)};
            assert_eq!(&v[..2],&[count as f32,n as f32]);
            assert_eq!(&v[4..8],&[0.4,0.6,0.7,1.]);
            assert!((v[10]-0.5).abs()<1e-5);
            for vert in v[24..24+5*n*count].chunks_exact(5) {
                let rel=Vec3{x:vert[0],y:vert[1],z:vert[2]}-center;
                let radius_error=match shape {
                    1=>(rel.len()-4.).abs(),
                    2=>((rel.x*rel.x+rel.y*rel.y).sqrt()-4.).abs(),
                    _=>(rel.dot(f).abs()-2.).abs()+(rel.dot(left).abs()-1.5).abs(),
                };
                assert!(radius_error<0.0001,"{shape} {rel:?} {radius_error}");
                if shape!=1{assert!((rel.z-2.).abs()<1e-5 || (rel.z+1.).abs()<1e-5);}
                assert!(z.contains(0,center+rel*0.999),"{shape} inner {rel:?}");
                assert!(!z.contains(0,center+rel*1.001),"{shape} outer {rel:?}");
            }
        }
    }
}
