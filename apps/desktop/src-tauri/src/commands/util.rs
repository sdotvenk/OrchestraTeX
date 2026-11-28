use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_dialog::{DialogExt, MessageDialogBuilder};
use tokio::process::Command as TokioCommand;

const MAX_APPROVAL_MESSAGE_CHARS: usize = 4096;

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
    let rendered = render_approval_message(prompt, details, gtk);
    if let Some(full_detail) = rendered.full_detail_if_truncated {
        persist_truncated_approval_detail(app, &full_detail);
    }
    Ok(app.dialog().message(rendered.display_message))
}

fn render_approval_message(prompt: &str, details: &[&str], gtk: bool) -> RenderedApprovalMessage {
    let sanitized = sanitize_approval_text(prompt, details);
    let total_chars = sanitized.chars().count();
    if total_chars <= MAX_APPROVAL_MESSAGE_CHARS {
        return RenderedApprovalMessage {
            display_message: escape_gtk_percent(&sanitized, gtk),
            full_detail_if_truncated: None,
        };
    }

    let suffix_template = format!("\n… ({total_chars} more characters hidden; full details logged)");
    let max_preview_chars =
        MAX_APPROVAL_MESSAGE_CHARS.saturating_sub(suffix_template.chars().count());
    let preview: String = sanitized.chars().take(max_preview_chars).collect();
    let hidden_chars = total_chars.saturating_sub(preview.chars().count());
    let truncated =
        format!("{preview}\n… ({hidden_chars} more characters hidden; full details logged)");

    RenderedApprovalMessage {
        display_message: escape_gtk_percent(&truncated, gtk),
        full_detail_if_truncated: Some(sanitized),
    }
}

struct RenderedApprovalMessage {
    display_message: String,
    full_detail_if_truncated: Option<String>,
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

fn persist_truncated_approval_detail<R: Runtime>(app: &AppHandle<R>, detail: &str) {
    eprintln!(
        "[approval_dialog] Full approval request ({} chars):\n{}",
        detail.chars().count(),
        detail
    );
    let Ok(log_dir) = app.path().app_log_dir() else {
        return;
    };
    let detail = detail.to_owned();
    tauri::async_runtime::spawn(async move {
        if tokio::fs::create_dir_all(&log_dir).await.is_ok() {
            let log_path = log_dir.join("approval-requests.log");
            if let Ok(mut file) = tokio::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&log_path)
                .await
            {
                use tokio::io::AsyncWriteExt;
                let _ = file
                    .write_all(format!("---\n{detail}\n").as_bytes())
                    .await;
            }
        }
    });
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
            render_approval_message("Review 50%", &details, true).display_message,
            "Review 50%%\n\nab 100%%\nsecond line"
        );
        assert_eq!(
            render_approval_message("Review 50%", &details, false).display_message,
            "Review 50%\n\nab 100%\nsecond line"
        );
    }

    #[test]
    fn approval_message_counts_length_before_gtk_escaping() {
        let details = "%".repeat(MAX_APPROVAL_MESSAGE_CHARS - "Review\n\n".chars().count());
        let gtk_rendered = render_approval_message("Review", &[&details], true);
        let plain_rendered = render_approval_message("Review", &[&details], false);
        assert!(gtk_rendered.full_detail_if_truncated.is_none());
        assert!(plain_rendered.full_detail_if_truncated.is_none());
        assert_eq!(
            gtk_rendered.display_message,
            format!("Review\n\n{}", "%%".repeat(details.chars().count()))
        );
        assert_eq!(
            plain_rendered.display_message,
            format!("Review\n\n{details}")
        );
    }

    #[test]
    fn approval_message_truncates_over_cap_with_explicit_hidden_count_and_keeps_full_detail() {
        let details = format!("{}%", "x".repeat(MAX_APPROVAL_MESSAGE_CHARS + 250));
        let rendered = render_approval_message("Review", &[&details], true);
        let full = rendered
            .full_detail_if_truncated
            .expect("expected full detail when over cap");
        assert_eq!(full, format!("Review\n\n{details}"));

        let expected_hidden = full.chars().count()
            - rendered
                .display_message
                .lines()
                .take_while(|line| !line.starts_with("… ("))
                .collect::<Vec<_>>()
                .join("\n")
                .chars()
                .count();
        assert!(rendered
            .display_message
            .ends_with(&format!("… ({expected_hidden} more characters hidden; full details logged)")));
    }

    #[test]
    fn approval_message_handles_multibyte_emoji_and_cjk_text() {
        let within_cap = "🧪漢".repeat((MAX_APPROVAL_MESSAGE_CHARS - "Review\n\n".chars().count()) / 2);
        assert!(within_cap.len() > MAX_APPROVAL_MESSAGE_CHARS);
        let not_truncated = render_approval_message("Review", &[&within_cap], false);
        assert!(not_truncated.full_detail_if_truncated.is_none());
        assert_eq!(not_truncated.display_message, format!("Review\n\n{within_cap}"));

        let over_cap = "🧪漢".repeat(MAX_APPROVAL_MESSAGE_CHARS);
        let truncated = render_approval_message("Review", &[&over_cap], true);
        let full = truncated
            .full_detail_if_truncated
            .expect("expected full detail for over-cap multibyte text");
        assert_eq!(full, format!("Review\n\n{over_cap}"));
        let preview_chars = truncated
            .display_message
            .lines()
            .take_while(|line| !line.starts_with("… ("))
            .collect::<Vec<_>>()
            .join("\n")
            .chars()
            .count();
        let expected_hidden = full.chars().count() - preview_chars;
        assert!(truncated.display_message.chars().count() <= MAX_APPROVAL_MESSAGE_CHARS);
        assert!(truncated
            .display_message
            .ends_with(&format!("… ({expected_hidden} more characters hidden; full details logged)")));
    }
}
