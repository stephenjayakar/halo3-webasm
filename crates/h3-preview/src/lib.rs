use std::cell::UnsafeCell;

pub const PREVIEW_POSE_FN_CAPACITY: usize = 96;

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct PreviewPoseElement {
    pub identifier: i32,
    pub field_of_view: f32,
    pub lower: f32,
    pub upper: f32,
    pub scale: f32,
    pub height_lower: f32,
    pub height_upper: f32,
    pub height_scale: f32,
    pub rotation_scale: f32,
    pub distance_fn_len: u32,
    pub height_fn_len: u32,
    pub distance_fn_bytes: [u8; PREVIEW_POSE_FN_CAPACITY],
    pub height_fn_bytes: [u8; PREVIEW_POSE_FN_CAPACITY],
}

impl Default for PreviewPoseElement {
    fn default() -> Self {
        Self {
            identifier: 0,
            field_of_view: 0.0,
            lower: 0.0,
            upper: 0.0,
            scale: 0.0,
            height_lower: 0.0,
            height_upper: 0.0,
            height_scale: 0.0,
            rotation_scale: 0.0,
            distance_fn_len: 0,
            height_fn_len: 0,
            distance_fn_bytes: [0u8; PREVIEW_POSE_FN_CAPACITY],
            height_fn_bytes: [0u8; PREVIEW_POSE_FN_CAPACITY],
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct PreviewPoseState {
    pub model_choice: i32,
    pub yaw: f32,
    pub zoom: f32,
    pub elements: [PreviewPoseElement; 2],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct PreviewPoseRender {
    pub camera_position: [f32; 3],
    pub camera_forward: [f32; 3],
    pub camera_up: [f32; 3],
    pub object_forward: [f32; 3],
    pub fov_rad: f32,
    pub fov_deg: f32,
    pub yaw: f32,
    pub zoom: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct PreviewSimpleLight {
    pub position: [f32; 3],
    pub intensity: f32,
    pub direction: [f32; 3],
    pub diffuse: f32,
    pub color: [f32; 3],
    pub exponent: f32,
    pub angle_scale: f32,
    pub angle_offset: f32,
    pub radius_scale: f32,
    pub radius_offset: f32,
    pub radius_squared: f32,
}

extern "C" {
    fn h3_preview_pose_handle_input(
        state: *mut PreviewPoseState,
        angle_delta: f32,
        position_factor: f32,
        console_frames: f32,
    );
    fn h3_preview_pose_assemble(
        state: *const PreviewPoseState,
        bounding_center: *const f32,
        out: *mut PreviewPoseRender,
    );
    fn h3_preview_pose_eval_function(
        fn_bytes: *const u8,
        fn_len: u32,
        input: f32,
        range: f32,
    ) -> f32;
    fn h3_preview_pose_init_simple_light(
        out: *mut PreviewSimpleLight,
        position: *const f32,
        color: *const f32,
        intensity: f32,
        radius: f32,
        direction: *const f32,
        angle: f32,
        exponent: f32,
        diffuse: f32,
    );
}

impl PreviewPoseState {
    pub fn set_element(
        &mut self,
        slot: usize,
        identifier: i32,
        field_of_view: f32,
        lower: f32,
        upper: f32,
        scale: f32,
        height_lower: f32,
        height_upper: f32,
        height_scale: f32,
        rotation_scale: f32,
        distance_fn: &[u8],
        height_fn: &[u8],
    ) {
        if slot >= 2 {
            return;
        }
        let el = &mut self.elements[slot];
        el.identifier = identifier;
        el.field_of_view = field_of_view;
        el.lower = lower;
        el.upper = upper;
        el.scale = scale;
        el.height_lower = height_lower;
        el.height_upper = height_upper;
        el.height_scale = height_scale;
        el.rotation_scale = rotation_scale;
        let dlen = distance_fn.len().min(PREVIEW_POSE_FN_CAPACITY);
        el.distance_fn_len = dlen as u32;
        el.distance_fn_bytes[..dlen].copy_from_slice(&distance_fn[..dlen]);
        let hlen = height_fn.len().min(PREVIEW_POSE_FN_CAPACITY);
        el.height_fn_len = hlen as u32;
        el.height_fn_bytes[..hlen].copy_from_slice(&height_fn[..hlen]);
    }

    pub fn reset(&mut self, model_choice: i32, yaw_deg: f32, zoom: f32) {
        self.model_choice = model_choice;
        self.yaw = yaw_deg;
        self.zoom = zoom;
        self.handle_camera_input(0.0, 0.0, 1.0);
    }

    pub fn handle_camera_input(
        &mut self,
        angle_delta: f32,
        position_factor: f32,
        console_frames: f32,
    ) {
        unsafe {
            h3_preview_pose_handle_input(self, angle_delta, position_factor, console_frames);
        }
    }

    pub fn assemble(&self, bounding_center: [f32; 3]) -> PreviewPoseRender {
        let mut out = PreviewPoseRender::default();
        unsafe {
            h3_preview_pose_assemble(self, bounding_center.as_ptr(), &mut out);
        }
        out
    }
}

pub fn eval_function(fn_bytes: &[u8], input: f32, range: f32) -> f32 {
    unsafe { h3_preview_pose_eval_function(fn_bytes.as_ptr(), fn_bytes.len() as u32, input, range) }
}

pub fn init_simple_light(
    position: [f32; 3],
    color: [f32; 3],
    intensity: f32,
    radius: f32,
    direction: [f32; 3],
    angle: f32,
    exponent: f32,
    diffuse: f32,
) -> PreviewSimpleLight {
    let mut out = PreviewSimpleLight::default();
    unsafe {
        h3_preview_pose_init_simple_light(
            &mut out,
            position.as_ptr(),
            color.as_ptr(),
            intensity,
            radius,
            direction.as_ptr(),
            angle,
            exponent,
            diffuse,
        );
    }
    out
}

#[repr(C)]
struct SharedPreview {
    state: PreviewPoseState,
    render: PreviewPoseRender,
    fn_buf: [u8; PREVIEW_POSE_FN_CAPACITY * 2],
}

struct SyncCell<T>(UnsafeCell<T>);
unsafe impl<T> Sync for SyncCell<T> {}

static PREVIEW: SyncCell<SharedPreview> = SyncCell(UnsafeCell::new(SharedPreview {
    state: PreviewPoseState {
        model_choice: 0,
        yaw: 0.0,
        zoom: 0.0,
        elements: [PreviewPoseElement {
            identifier: 0,
            field_of_view: 0.0,
            lower: 0.0,
            upper: 0.0,
            scale: 0.0,
            height_lower: 0.0,
            height_upper: 0.0,
            height_scale: 0.0,
            rotation_scale: 0.0,
            distance_fn_len: 0,
            height_fn_len: 0,
            distance_fn_bytes: [0u8; PREVIEW_POSE_FN_CAPACITY],
            height_fn_bytes: [0u8; PREVIEW_POSE_FN_CAPACITY],
        }; 2],
    },
    render: PreviewPoseRender {
        camera_position: [0.0; 3],
        camera_forward: [-1.0, 0.0, 0.0],
        camera_up: [0.0, 0.0, 1.0],
        object_forward: [1.0, 0.0, 0.0],
        fov_rad: 0.17453292,
        fov_deg: 10.0,
        yaw: 0.0,
        zoom: 0.0,
    },
    fn_buf: [0u8; PREVIEW_POSE_FN_CAPACITY * 2],
}));

#[no_mangle]
pub extern "C" fn preview_pose_fn_buf_ptr() -> *mut u8 {
    unsafe { (*PREVIEW.0.get()).fn_buf.as_mut_ptr() }
}

#[no_mangle]
pub extern "C" fn preview_pose_init_element(
    slot: u32,
    identifier: i32,
    field_of_view: f32,
    lower: f32,
    upper: f32,
    scale: f32,
    height_lower: f32,
    height_upper: f32,
    height_scale: f32,
    rotation_scale: f32,
    distance_fn_len: u32,
    height_fn_len: u32,
) {
    unsafe {
        let p = &mut *PREVIEW.0.get();
        let dlen = (distance_fn_len as usize).min(PREVIEW_POSE_FN_CAPACITY);
        let hlen = (height_fn_len as usize).min(PREVIEW_POSE_FN_CAPACITY);
        let mut dist_slice = [0u8; PREVIEW_POSE_FN_CAPACITY];
        let mut height_slice = [0u8; PREVIEW_POSE_FN_CAPACITY];
        dist_slice[..dlen].copy_from_slice(&p.fn_buf[..dlen]);
        height_slice[..hlen]
            .copy_from_slice(&p.fn_buf[PREVIEW_POSE_FN_CAPACITY..PREVIEW_POSE_FN_CAPACITY + hlen]);
        p.state.set_element(
            slot as usize,
            identifier,
            field_of_view,
            lower,
            upper,
            scale,
            height_lower,
            height_upper,
            height_scale,
            rotation_scale,
            &dist_slice[..dlen],
            &height_slice[..hlen],
        );
    }
}

#[no_mangle]
pub extern "C" fn preview_pose_reset(model_choice: i32, yaw_deg: f32, zoom: f32) {
    unsafe {
        (*PREVIEW.0.get()).state.reset(model_choice, yaw_deg, zoom);
    }
}

#[no_mangle]
pub extern "C" fn preview_pose_handle_input(
    angle_delta: f32,
    position_factor: f32,
    console_frames: f32,
) {
    unsafe {
        (*PREVIEW.0.get())
            .state
            .handle_camera_input(angle_delta, position_factor, console_frames);
    }
}

#[no_mangle]
pub extern "C" fn preview_pose_assemble(bc_x: f32, bc_y: f32, bc_z: f32) -> *const f32 {
    unsafe {
        let p = &mut *PREVIEW.0.get();
        p.render = p.state.assemble([bc_x, bc_y, bc_z]);
        &p.render.camera_position[0] as *const f32
    }
}

#[no_mangle]
pub extern "C" fn preview_pose_eval_fn_buf(len: u32, input: f32, range: f32) -> f32 {
    let count = PREVIEW_POSE_FN_CAPACITY.min(len as usize);
    let block = unsafe { &*PREVIEW.0.get() };
    eval_function(&block.fn_buf[..count], input, range)
}

/// Serialize the original texture camera's simple-light constants into the
/// same instance-local scratch buffer used to upload the two spline blocks.
#[no_mangle]
pub extern "C" fn preview_pose_light(
    px: f32,
    py: f32,
    pz: f32,
    r: f32,
    g: f32,
    b: f32,
    intensity: f32,
    radius: f32,
    dx: f32,
    dy: f32,
    dz: f32,
    angle: f32,
    exponent: f32,
    diffuse: f32,
) -> *const f32 {
    let light = init_simple_light(
        [px, py, pz],
        [r, g, b],
        intensity,
        radius,
        [dx, dy, dz],
        angle,
        exponent,
        diffuse,
    );
    const _: () = assert!(std::mem::size_of::<PreviewSimpleLight>() == 17 * 4);
    unsafe {
        let out = (*PREVIEW.0.get())
            .fn_buf
            .as_mut_ptr()
            .cast::<PreviewSimpleLight>();
        out.write_unaligned(light);
        out.cast()
    }
}

// Freestanding math ABI used by the imported scalar functions.
#[no_mangle]
pub extern "C" fn h3_sin(angle: f32) -> f32 {
    angle.sin()
}
#[no_mangle]
pub extern "C" fn h3_cos(angle: f32) -> f32 {
    angle.cos()
}
#[no_mangle]
pub extern "C" fn h3_pow(value: f64, exponent: f64) -> f64 {
    value.powf(exponent)
}
