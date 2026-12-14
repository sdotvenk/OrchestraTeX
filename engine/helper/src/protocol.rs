//! JSON-lines protocol on stdin and stdout.

use std::io::{BufRead, Write};
use std::sync::mpsc::{channel, Receiver};

use base64::Engine as _;
use serde::{Deserialize, Serialize};

/// Requests from the app, one JSON object per line on stdin.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Request {
    /// Replace the contents of a project file, relative to the root. `revision`
    /// is the client's own counter, echoed in later events once applied.
    Edit {
        path: String,
        text: String,
        #[serde(default)]
        revision: u64,
    },
    /// Re-read project files from disk after changes made outside the editor,
    /// except `skip` (files with unsaved editor buffers).
    Refresh {
        #[serde(default)]
        revision: u64,
        #[serde(default)]
        skip: Vec<String>,
    },
    /// Finish the document and exit.
    Shutdown,
}

/// Events for the app, one JSON object per line on stdout.
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Event<'a> {
    Ready {
        version: &'a str,
    },
    /// XDV bytes `[offset, offset + data.len())` of the output stream, ending with
    /// page `page`. A client that concatenates them has a valid XDV prefix.
    Page {
        generation: u64,
        /// Highest edit `revision` the output reflects.
        revision: u64,
        page: i32,
        offset: usize,
        #[serde(serialize_with = "base64")]
        data: &'a [u8],
        ms: f64,
    },
    /// The engine rolled back after an edit: drop stream bytes past `length` and
    /// pages after `page`. `generation` counts rollbacks.
    Rollback {
        generation: u64,
        /// Highest edit `revision` the output reflects.
        revision: u64,
        page: i32,
        length: usize,
        /// Drop SyncTeX bytes past this length too.
        sync_length: usize,
    },
    /// SyncTeX data for the pages streamed so far, appended at `offset`. Sent
    /// before the `page` event whose pages it describes.
    Sync {
        offset: usize,
        #[serde(serialize_with = "base64")]
        data: &'a [u8],
    },
    /// The document finished; the helper waits for the next edit.
    Done {
        generation: u64,
        /// Highest edit `revision` the output reflects.
        revision: u64,
        pages: i32,
        ms: f64,
    },
    /// No snapshot covers the edit (for example a preamble change). The helper
    /// exits; restart it with the current buffers.
    Restart {
        reason: String,
    },
    Error {
        message: String,
    },
}

fn base64<S: serde::Serializer>(data: &&[u8], serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(&base64::engine::general_purpose::STANDARD.encode(data))
}

pub fn emit(event: &Event<'_>) {
    let mut line = serde_json::to_vec(event).expect("serializable event");
    line.push(b'\n');
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(&line);
    let _ = out.flush();
}

/// Read requests on a background thread. Malformed lines are reported and skipped.
pub fn spawn_reader() -> Receiver<Request> {
    let (sender, receiver) = channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<Request>(&line) {
                Ok(request) => {
                    if sender.send(request).is_err() {
                        break;
                    }
                }
                Err(e) => emit(&Event::Error {
                    message: format!("bad request: {e}"),
                }),
            }
        }
    });
    receiver
}
