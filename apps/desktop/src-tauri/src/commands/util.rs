use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogBuilder, MessageDialogButtons, MessageDialogKind,
};
use tokio::process::Command as TokioCommand;

const MAX_APPROVAL_MESSAGE_CHARS: usize = 4096;
const REFUSAL_PREVIEW_CHARS: usize = 240;
const APPROVAL_LOG_FILE_NAME: &str = "approval-requests.log";
pub const OVERSIZED_APPROVAL_ERROR: &str = "Request too long to review safely; refused";

pub fn approval_dialog<R: Runtime>(
    app: &AppHandle<R>,
    prompt: &str,
    details: &[&str],
) -> Result<MessageDialogBuilder<R>, String> {
    let gtk = cfg!(any(
        target_os = "linux",
        target_os = "freebsd",
        target_os = "dragonfly",
        target_os = "netbsd",
        target_os = "openbsd",
    ));
    let log_dir = app.path().app_log_dir().ok();
    let log_path = log_dir.as_ref().map(|dir| dir.join(APPROVAL_LOG_FILE_NAME));
    match evaluate_approval_request(prompt, details, log_path.as_deref(), gtk) {
        ApprovalDecision::AllowPrompt { display_message } => {
            Ok(app.dialog().message(display_message))
        }
        ApprovalDecision::RefuseOversized {
            refusal_message,
            full_detail,
            error_message,
        } => {
            persist_refused_approval_detail(log_dir, &full_detail);
            app.dialog()
                .message(refusal_message)
                .title("Approval request refused")
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::Ok)
                .show(|_| {});
            Err(error_message.to_owned())
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum ApprovalDecision {
    AllowPrompt {
        display_message: String,
    },
    RefuseOversized {
        refusal_message: String,
        full_detail: String,
        error_message: &'static str,
    },
}

fn evaluate_approval_request(
    prompt: &str,
    details: &[&str],
    log_path: Option<&Path>,
    gtk: bool,
) -> ApprovalDecision {
    let sanitized = sanitize_approval_text(prompt, details);
    let total_chars = sanitized.chars().count();
    if total_chars <= MAX_APPROVAL_MESSAGE_CHARS {
        return ApprovalDecision::AllowPrompt {
            display_message: escape_gtk_percent(&sanitized, gtk),
        };
    }

    let preview: String = sanitized.chars().take(REFUSAL_PREVIEW_CHARS).collect();
    let ellipsis = if total_chars > REFUSAL_PREVIEW_CHARS {
        "…"
    } else {
        ""
    };
    let log_location = log_path
        .map(|path| path.display().to_string())
        .unwrap_or_else(|| format!("{APPROVAL_LOG_FILE_NAME} (log directory unavailable)"));
    let refusal = format!(
        "This request was refused because it is too long to review safely ({total_chars} characters; limit is {MAX_APPROVAL_MESSAGE_CHARS}).\n\nPreview:\n{preview}{ellipsis}\n\nFull request logged to:\n{log_location}"
    );

    ApprovalDecision::RefuseOversized {
        refusal_message: escape_gtk_percent(&refusal, gtk),
        full_detail: sanitized,
        error_message: OVERSIZED_APPROVAL_ERROR,
    }
}

fn sanitize_approval_text(prompt: &str, details: &[&str]) -> String {
    let mut sanitized = String::new();
    let rendered = std::iter::once(prompt).chain(details.iter().copied());
    for (index, line) in rendered.enumerate() {
        let separator = match index {
            0 => "",
            1 => "\n\n",
            _ => "\n",
        };
        sanitized.push_str(separator);
        for character in line.chars().filter(|character| !character.is_control()) {
            sanitized.push(character);
        }
    }
    sanitized
}

fn escape_gtk_percent(text: &str, gtk: bool) -> String {
    if !gtk {
        return text.to_owned();
    }
    let mut escaped = String::with_capacity(text.len());
    for character in text.chars() {
        // rfd's GTK backend forwards the description as a printf format.
        if character == '%' {
            escaped.push('%');
        }
        escaped.push(character);
    }
    escaped
}

fn persist_refused_approval_detail(log_dir: Option<PathBuf>, detail: &str) {
    eprintln!(
        "[approval_dialog] Refused oversized approval request ({} chars):\n{}",
        detail.chars().count(),
        detail
    );
    let Some(log_dir) = log_dir else {
        return;
    };
    let detail = detail.to_owned();
    tauri::async_runtime::spawn(async move {
        let _ = write_approval_log(&log_dir, &detail).await;
    });
}

async fn write_approval_log(log_dir: &Path, detail: &str) -> std::io::Result<PathBuf> {
    tokio::fs::create_dir_all(log_dir).await?;
    let log_path = log_dir.join(APPROVAL_LOG_FILE_NAME);
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .await?;
    use tokio::io::AsyncWriteExt;
    file.write_all(format!("---\n{detail}\n").as_bytes())
        .await?;
    file.flush().await?;
    Ok(log_path)
}

/// Resolve an existing source file within a canonical project root.
#[cfg(target_os = "macos")]
pub(crate) fn canonical_project_file(root: &Path, path: &Path) -> Result<PathBuf, String> {
    let path = super::fs::canonical_path_in_project(&root.join(path), root)?;
    if !path.is_file() {
        return Err("Preview source is not an existing project file".into());
    }
    Ok(path)
}

/// Windows CREATE_NO_WINDOW flag to hide console windows
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Extension trait for TokioCommand to hide console windows on Windows
pub trait CommandExt {
    /// Configure the command to hide console window on Windows
    fn hide_window(&mut self) -> &mut Self;
}

impl CommandExt for TokioCommand {
    #[cfg(target_os = "windows")]
    fn hide_window(&mut self) -> &mut Self {
        self.creation_flags(CREATE_NO_WINDOW);
        self
    }

    #[cfg(not(target_os = "windows"))]
    fn hide_window(&mut self) -> &mut Self {
        self
    }
}

/// Create a new TokioCommand with hidden window on Windows
pub fn command(program: &str) -> TokioCommand {
    let mut cmd = TokioCommand::new(program);
    cmd.hide_window();
    cmd
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approval_message_escapes_gtk_formats_and_strips_controls() {
        let details = ["a\0b\n\u{001b} 100%", "second line"];
        assert_eq!(
            evaluate_approval_request("Review 50%", &details, None, true),
            ApprovalDecision::AllowPrompt {
                display_message: "Review 50%%\n\nab 100%%\nsecond line".to_owned(),
            }
        );
        assert_eq!(
            evaluate_approval_request("Review 50%", &details, None, false),
            ApprovalDecision::AllowPrompt {
                display_message: "Review 50%\n\nab 100%\nsecond line".to_owned(),
            }
        );
    }

    #[test]
    fn approval_message_counts_length_before_gtk_escaping() {
        let within_cap = "%".repeat(MAX_APPROVAL_MESSAGE_CHARS - "Review\n\n".chars().count());
        assert_eq!(
            evaluate_approval_request("Review", &[&within_cap], None, true),
            ApprovalDecision::AllowPrompt {
                display_message: format!("Review\n\n{}", "%%".repeat(within_cap.chars().count())),
            }
        );
        assert_eq!(
            evaluate_approval_request("Review", &[&within_cap], None, false),
            ApprovalDecision::AllowPrompt {
                display_message: format!("Review\n\n{within_cap}"),
            }
        );

        let over_cap = format!("{within_cap}x");
        match evaluate_approval_request("Review", &[&over_cap], None, true) {
            ApprovalDecision::RefuseOversized {
                refusal_message,
                full_detail,
                error_message,
            } => {
                assert_eq!(error_message, OVERSIZED_APPROVAL_ERROR);
                assert_eq!(full_detail, format!("Review\n\n{over_cap}"));
                assert!(refusal_message.contains("%%"));
                assert!(refusal_message.contains("refused because it is too long to review safely"));
            }
            ApprovalDecision::AllowPrompt { .. } => {
                panic!("expected over-cap request to be refused");
            }
        }
    }

    #[tokio::test]
    async fn approval_message_refuses_and_logs_over_cap_requests() {
        let temp = tempfile::tempdir().unwrap();
        let log_path = temp.path().join(APPROVAL_LOG_FILE_NAME);
        let padding = "x".repeat(MAX_APPROVAL_MESSAGE_CHARS);
        let details = format!("50% {padding} && rm -rf /");

        let decision = evaluate_approval_request("Review", &[&details], Some(&log_path), true);
        let ApprovalDecision::RefuseOversized {
            refusal_message,
            full_detail,
            error_message,
        } = decision
        else {
            panic!("expected over-cap request to be refused");
        };

        assert_eq!(error_message, OVERSIZED_APPROVAL_ERROR);
        assert_eq!(full_detail, format!("Review\n\n{details}"));
        assert!(refusal_message.contains("refused because it is too long to review safely"));
        assert!(refusal_message.contains("Review\n\n50%%"));
        assert!(refusal_message.contains(&log_path.display().to_string()));
        assert!(!refusal_message.contains("rm -rf /"));

        let written_path = write_approval_log(temp.path(), &full_detail).await.unwrap();
        assert_eq!(written_path, log_path);
        let logged = tokio::fs::read_to_string(&written_path).await.unwrap();
        assert_eq!(logged, format!("---\n{full_detail}\n"));
    }

    #[test]
    fn approval_message_handles_multibyte_emoji_and_cjk_text() {
        let within_cap =
            "🧪漢".repeat((MAX_APPROVAL_MESSAGE_CHARS - "Review\n\n".chars().count()) / 2);
        assert!(within_cap.len() > MAX_APPROVAL_MESSAGE_CHARS);
        assert_eq!(
            evaluate_approval_request("Review", &[&within_cap], None, false),
            ApprovalDecision::AllowPrompt {
                display_message: format!("Review\n\n{within_cap}"),
            }
        );

        let over_cap = "🧪漢".repeat(MAX_APPROVAL_MESSAGE_CHARS);
        let log_path = Path::new("/tmp/logs/approval-requests.log");
        match evaluate_approval_request("Review", &[&over_cap], Some(log_path), true) {
            ApprovalDecision::RefuseOversized {
                refusal_message,
                full_detail,
                error_message,
            } => {
                assert_eq!(error_message, OVERSIZED_APPROVAL_ERROR);
                assert_eq!(full_detail, format!("Review\n\n{over_cap}"));
                assert!(refusal_message.contains("refused because it is too long to review safely"));
                assert!(refusal_message.contains("🧪漢"));
                assert!(refusal_message.contains("/tmp/logs/approval-requests.log"));
            }
            ApprovalDecision::AllowPrompt { .. } => {
                panic!("expected over-cap multibyte request to be refused");
            }
        }
    }
}
