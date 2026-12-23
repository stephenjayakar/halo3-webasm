//! Little-endian H3C1 unpacking. No alignment assumptions about the input.
use crate::bvh::{CollisionMesh, CollisionTri, TRI_FLAG_SOLID};
use crate::math::Vec3;

type Result<T> = std::result::Result<T, &'static str>;

struct Reader<'a>(&'a [u8]);

impl Reader<'_> {
    fn take<const N: usize>(&mut self) -> Result<[u8; N]> {
        let (data, rest) = self.0.split_first_chunk::<N>().ok_or("truncated H3C1")?;
        self.0 = rest;
        Ok(*data)
    }

    fn word(&mut self) -> Result<u16> {
        Ok(u16::from_le_bytes(self.take()?))
    }

    fn float(&mut self) -> Result<f32> {
        let f = f32::from_le_bytes(self.take()?);
        if f.is_finite() {
            Ok(f)
        } else {
            Err("non-finite H3C1 coordinate")
        }
    }

    fn point(&mut self) -> Result<[f32; 3]> {
        Ok([self.float()?, self.float()?, self.float()?])
    }
}

struct Face {
    indices: [u16; 3],
    surface: u16,
}

struct Mesh {
    vertices: Vec<[f32; 3]>,
    faces: Vec<Face>,
}

impl Mesh {
    fn read(r: &mut Reader) -> Result<Self> {
        let nv = usize::from(r.word()?);
        let nt = usize::from(r.word()?);
        let nr = usize::from(r.word()?);
        if 12 * nv + 6 * nt + 4 * nr > r.0.len() {
            return Err("truncated H3C1 mesh");
        }
        let vertices = (0..nv).map(|_| r.point()).collect::<Result<_>>()?;
        let mut index = 0u16;
        let mut faces = Vec::with_capacity(nt);
        for _ in 0..nt {
            let mut indices = [0; 3];
            for i in &mut indices {
                index = index.wrapping_add(r.word()?);
                if usize::from(index) >= nv {
                    return Err("H3C1 vertex index out of range");
                }
                *i = index;
            }
            faces.push(Face {
                indices,
                surface: 0,
            });
        }
        let mut start = 0;
        for _ in 0..nr {
            let count = usize::from(r.word()?);
            let surface = r.word()?;
            if count == 0 || count > nt - start {
                return Err("invalid H3C1 material run");
            }
            for face in &mut faces[start..start + count] {
                face.surface = surface;
            }
            start += count;
        }
        if start != nt {
            return Err("incomplete H3C1 material coverage");
        }
        Ok(Self { vertices, faces })
    }

    fn append(&self, points: &[[f32; 3]], out: &mut Vec<CollisionTri>) {
        out.extend(self.faces.iter().map(|face| {
            let [a, b, c] = face.indices.map(|i| {
                let [x, y, z] = points[usize::from(i)];
                Vec3::new(x, y, z)
            });
            // The pack excludes phantom faces. Keep source bits in the upper
            // byte so they never become BVH kill, glass or one-way flags.
            CollisionTri::new(
                a,
                b,
                c,
                face.surface & 255,
                TRI_FLAG_SOLID | (face.surface & 0xff00),
            )
        }));
    }
}

struct Transform {
    mesh: usize,
    scale: f64,
    axes: [[f32; 3]; 3],
    origin: [f32; 3],
}

impl Transform {
    fn read(r: &mut Reader) -> Result<Self> {
        let mesh = usize::from(r.word()?);
        let scale = f64::from(r.float()?);
        if scale <= 0.0 {
            return Err("invalid H3C1 instance scale");
        }
        Ok(Self {
            mesh,
            scale,
            axes: [r.point()?, r.point()?, r.point()?],
            origin: r.point()?,
        })
    }

    fn apply(&self, p: [f32; 3]) -> Result<[f32; 3]> {
        let [x, y, z] = p.map(f64::from);
        let [forward, left, up] = &self.axes;
        let world: [f32; 3] = std::array::from_fn(|i| {
            let dot = x * f64::from(forward[i]) + y * f64::from(left[i]) + z * f64::from(up[i]);
            (f64::from(self.origin[i]) + self.scale * dot) as f32
        });
        if world.iter().all(|x| x.is_finite()) {
            Ok(world)
        } else {
            Err("H3C1 transform overflow")
        }
    }
}

/// Decode in file order before the BVH reorders triangles. The caller supplies
/// a memory budget in expanded faces because instances can reuse a large mesh.
pub fn decode_h3c1(bytes: &[u8], max_faces: usize) -> Result<Vec<CollisionTri>> {
    let mut r = Reader(bytes);
    if &r.take::<4>()? != b"H3C1" {
        return Err("invalid H3C1 signature");
    }
    let count = usize::from(r.word()?);
    let instances = usize::from(r.word()?);
    if count == 0 || r.0.len() < count * 6 + instances * 54 {
        return Err("invalid H3C1 counts");
    }
    let meshes = (0..count)
        .map(|_| Mesh::read(&mut r))
        .collect::<Result<Vec<_>>>()?;
    if r.0.len() != instances * 54 {
        return Err("invalid H3C1 transform block size");
    }
    let mut transforms = Vec::with_capacity(instances);
    let mut total = meshes[0].faces.len();
    for _ in 0..instances {
        let t = Transform::read(&mut r)?;
        let mesh = meshes.get(t.mesh).ok_or("invalid H3C1 mesh index")?;
        total = total
            .checked_add(mesh.faces.len())
            .ok_or("H3C1 count overflow")?;
        transforms.push(t);
    }
    if total > max_faces || total > u32::MAX as usize / 2 {
        return Err("H3C1 exceeds face budget");
    }
    let mut out = Vec::new();
    out.try_reserve_exact(total)
        .map_err(|_| "H3C1 allocation failed")?;
    meshes[0].append(&meshes[0].vertices, &mut out);
    let mut points = Vec::new();
    for (instance, t) in transforms.into_iter().enumerate() {
        let mesh = &meshes[t.mesh];
        if mesh.faces.is_empty() {
            continue;
        }
        points.clear();
        for &v in &mesh.vertices {
            points.push(t.apply(v)?);
        }
        let start = out.len();
        mesh.append(&points, &mut out);
        for tri in &mut out[start..] {
            tri.instance = (instance + 1) as u32;
        }
    }
    Ok(out)
}

pub fn load_h3c1(bytes: &[u8], max_faces: usize) -> Result<CollisionMesh> {
    let faces = decode_h3c1(bytes, max_faces)?;
    let count = faces.len();
    let bvh = CollisionMesh::new(faces);
    if bvh.tris.len() != count {
        return Err("degenerate H3C1 triangle");
    }
    Ok(bvh)
}
