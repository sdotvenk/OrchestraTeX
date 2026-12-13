//! Measure edit-to-PDF latency with the live helper, as the app does it:
//! `live_latency <helper> <root> <main.tex> <xelatex.fmt> <file> <needle> [edits]`.
//! Each edit toggles `needle` in `file`; the time is from sending the edit to
//! having a PDF that contains the edited page.
use base64::Engine as _;
use orchestratex_xdv::{kpse::KpseResolver, Converter};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::time::Instant;

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let (helper, root, main, format, file, needle) = (&a[1], &a[2], &a[3], &a[4], &a[5], &a[6]);
    let edits: usize = a.get(7).and_then(|n| n.parse().ok()).unwrap_or(6);
    let mut child = Command::new(helper)
        .args(["--root", root, "--main", main, "--format", format])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut stream = Vec::new();
    let mut conv = Converter::new(Box::new(KpseResolver::new(root, None)));
    let original = std::fs::read_to_string(std::path::Path::new(root).join(file)).unwrap();
    let mut results = Vec::new();
    let mut edit = 0;
    let mut sent_at: Option<Instant> = None;
    let mut awaiting = false;
    while let Some(Ok(line)) = lines.next() {
        let e: Value = serde_json::from_str(&line).unwrap();
        match e["type"].as_str().unwrap() {
            "page" => {
                let data = base64::engine::general_purpose::STANDARD
                    .decode(e["data"].as_str().unwrap())
                    .unwrap();
                assert_eq!(e["offset"].as_u64().unwrap() as usize, stream.len());
                stream.extend_from_slice(&data);
                if std::mem::take(&mut awaiting) {
                    let t = Instant::now();
                    let out = conv.convert(&stream, false).unwrap();
                    let total = sent_at.unwrap().elapsed().as_secs_f64() * 1e3;
                    let convert = t.elapsed().as_secs_f64() * 1e3;
                    println!(
                        "edit {edit}: page {} typeset, PDF ready {total:.1} ms after the edit (convert {convert:.1} ms, {} KB)",
                        e["page"], out.pdf.len() / 1024
                    );
                    results.push(total);
                }
            }
            "rollback" => {
                stream.truncate(e["length"].as_u64().unwrap() as usize);
                awaiting = true;
            }
            "done" => {
                let out = conv.convert(&stream, true).unwrap();
                if edit == 0 {
                    println!("initial run: {} pages", out.pages);
                }
                if edit == edits {
                    break;
                }
                edit += 1;
                let text = if edit % 2 == 1 {
                    original.replacen(needle.as_str(), &format!("{needle} edited"), 1)
                } else {
                    original.clone()
                };
                let line = json!({"type": "edit", "path": file, "text": text, "revision": edit});
                sent_at = Some(Instant::now());
                writeln!(stdin, "{line}").unwrap();
                stdin.flush().unwrap();
            }
            _ => {}
        }
    }
    let _ = writeln!(stdin, "{}", json!({"type": "shutdown"}));
    results.sort_by(f64::total_cmp);
    if !results.is_empty() {
        println!("median edit-to-PDF: {:.1} ms", results[results.len() / 2]);
    }
    let _ = child.wait();
}
