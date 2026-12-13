//! Convert an XDV file to PDF: `xdv2pdf in.xdv out.pdf`.
use orchestratex_xdv::{kpse::KpseResolver, Converter};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let input = std::path::Path::new(&args[1]);
    let data = std::fs::read(input).expect("read input");
    let root = input.parent().unwrap().to_path_buf();
    let mut conv = Converter::new(Box::new(KpseResolver::new(root, None)));
    let start = std::time::Instant::now();
    let out = conv.convert(&data, true).expect("convert");
    let first = start.elapsed();
    let start = std::time::Instant::now();
    let again = conv.convert(&data, true).expect("convert");
    let second = start.elapsed();
    std::fs::write(&args[2], &out.pdf).expect("write output");
    eprintln!(
        "{} pages, {} bytes; first {:.1} ms, cached {:.1} ms ({} bytes)",
        out.pages,
        out.pdf.len(),
        first.as_secs_f64() * 1e3,
        second.as_secs_f64() * 1e3,
        again.pdf.len()
    );
    for w in conv.take_warnings() {
        eprintln!("warning: {w}");
    }
}
