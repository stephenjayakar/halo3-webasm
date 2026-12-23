//! Browser bridge for Havok body's previous-tick transforms and the next
//! step's accelerations. Damage ownership and health stay in the simulation.
use crate::math::{closest_point_on_segment,Vec3};
use crate::bvh::RaycastHit;

// Keep a single installed copy of the authored shape for every instance.
#[derive(Clone, Debug)]
pub struct Chassis {
    pub instance: u32,
    pub riders: u32,
    pub material: Option<i16>,
    pub position: Vec3,
    pub axes: [Vec3;3],
    pub planes: std::sync::Arc<Vec<Vec<[f32;4]>>>,
}

impl Chassis {
    fn local(&self, v: Vec3)->Vec3 {
        Vec3::new(v.dot(self.axes[0]),v.dot(self.axes[1]),v.dot(self.axes[2]))
    }

    fn cast(&self,from:Vec3,dir:Vec3,extra:f32,end:f32)->Option<RaycastHit> {
        // Intersect the segment with every convex child's half-spaces.
        // An empty interval misses, including gaps between children.
        let p=self.local(from-self.position);
        let d=self.local(dir);
        let mut best=None;
        let mut limit=end;
        'child: for planes in &*self.planes {
            let mut entry=0f32;
            let mut exit=limit;
            let mut normal=-dir;
            for &[x,y,z,w] in planes {
                let n=Vec3::new(x,y,z);
                let distance=w+extra-p.dot(n);
                let slope=d.dot(n);
                if slope.abs()<1e-7 {
                    if distance<0. {continue 'child;}
                } else {
                    let t=distance/slope;
                    if slope>0. {exit=exit.min(t);}
                    else if t>entry {
                        entry=t;
                        normal=self.axes[0]*x+self.axes[1]*y+self.axes[2]*z;
                    }
                    if exit<entry {continue 'child;}
                }
            }
            limit=entry;
            best=Some(RaycastHit{t:entry,normal,pos:from+dir*entry,tri_idx:u32::MAX,material_id:0});
        }
        best
    }
}

#[derive(Clone, Debug)]
pub struct Proxy {
    pub handle:u32,
    pub a:Vec3,
    pub b:Vec3,
    pub radius:f32,
    pub scale:f32,
    pub biped:bool,
    pub corpse_id:u32,
    pub chassis:Option<Chassis>,
}

impl Proxy {
    pub fn center(&self)->Vec3 {(self.a+self.b)*0.5}
    pub fn carries(&self,owner:usize)->bool {
        owner<32 && self.chassis.as_ref().is_some_and(|c| c.riders & (1u32<<owner)!=0)
    }
    pub fn instance(&self)->u32 {self.chassis.as_ref().map_or(0,|c|c.instance)}

    // Same finite cylinder and end caps as the upright unit collision query,
    // expressed in body coordinates so that a fallen limb can be hit.
    pub fn cast(&self,from:Vec3,dir:Vec3,extra:f32,end:f32) -> Option<RaycastHit> {
        if let Some(car)=&self.chassis {
            if (self.center()-from).len_sq()>(self.radius+extra+end).powi(2) {return None;}
            return car.cast(from,dir,extra,end);
        }
        let axis=(self.b-self.a).normalize_or_zero();
        let len=self.a.dist(self.b);
        let r=self.radius+extra;
        let q=from-self.a;
        let x=q.dot(axis);
        let y=dir.dot(axis);
        let d=dir-axis*y;
        let p=q-axis*x;
        let a=d.len_sq();
        let b=p.dot(d);
        let c=p.len_sq()-r*r;
        let mut hit=None;
        if c<=0.0 && (0.0..=len).contains(&x) {hit=Some(0.0);}
        else if a>1e-10 && b*b>=a*c {
            let t=(-b-(b*b-a*c).sqrt())/a;
            if (0.0..=end).contains(&t) && (0.0..=len).contains(&(x+t*y)) {hit=Some(t);}
        }
        for point in [self.a,self.b] {
            if let Some(t)=crate::weapons::ray_sphere_entry(from,dir,point,r,hit.unwrap_or(end)) {hit=Some(t);}
        }
        let t=hit?;
        let pos=from+dir*t;
        let mut normal=(pos-closest_point_on_segment(pos,self.a,self.b)).normalize_or_zero();
        if normal.len_sq()<0.5 {normal=-dir;}
        Some(RaycastHit{t,pos,normal,tri_idx:u32::MAX,material_id:0})
    }
}

pub type Impulse=[f32;7];

pub fn submit(target: &Proxy, point: Vec3, direction: Vec3, acceleration: f32, pending:&mut Vec<Impulse>) {
    let v=crate::source::damage_velocity(acceleration,target.scale,target.biped);
    if v>0.0 {
        let d=direction*v;
        pending.push([target.handle as f32,point.x,point.y,point.z,d.x,d.y,d.z]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotating_limb_ray_tests() {
        let arm=Proxy{handle:7,a:Vec3::new(0.,-1.,0.),b:Vec3::new(0.,1.,0.),radius:0.06,scale:1.2,biped:true,corpse_id:0,chassis:None};
        let start=Vec3::new(-2.,0.,0.);
        let dir=Vec3::new(1.,0.,0.);
        let h=arm.cast(start,dir,0.01,2.0).unwrap();
        assert!((h.t-1.93).abs()<0.0001);
        assert!(arm.cast(start,dir,0.,1.9).is_none());
        assert!(arm.cast(Vec3::new(-1.,1.01,0.),dir,0.,2.).is_some());
        assert!(arm.cast(Vec3::new(-1.,1.1,0.),dir,0.,2.).is_none());
        let mut impulses=Vec::new();
        submit(&arm,h.pos,dir,0.125,&mut impulses);
        assert!(impulses.is_empty());
        submit(&arm,h.pos,dir,0.5,&mut impulses);
        assert_eq!(impulses.len(),1);
        assert!((impulses[0][4]-0.6).abs()<1e-6);
    }
}
