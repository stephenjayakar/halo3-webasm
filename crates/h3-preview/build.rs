#[allow(dead_code)]
#[path = "../h3-sim/build.rs"]
mod source;

fn main() {
    source::compile(std::path::Path::new("../h3-sim/native"), &["preview_pose.cpp.in"]);
}
