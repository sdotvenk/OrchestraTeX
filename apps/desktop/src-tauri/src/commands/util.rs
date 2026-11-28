use tauri::{AppHandle, Runtime};
use tauri_plugin_dialog::{DialogExt, MessageDialogBuilder};
use tokio::process::Command as TokioCommand;

const MAX_APPROVAL_MESSAGE_BYTES: usize = 4096;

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
    Ok(app
        .dialog()
        .message(approval_message(prompt, details, gtk)?))
}

fn approval_message(prompt: &str, details: &[&str], gtk: bool) -> Result<String, String> {
    let mut message = String::new();
    let rendered = std::iter::once(prompt).chain(details.iter().copied());
    for (index, line) in rendered.enumerate() {
        let separator = match index {
            0 => "",
            1 => "\n\n",
            _ => "\n",
        };
        let text = line.chars().filter(|character| !character.is_control());
        for character in separator.chars().chain(text) {
            // rfd's GTK backend forwards the description as a printf format.
            if gtk && character == '%' {
                message.push('%');
            }
            message.push(character);
            if message.len() > MAX_APPROVAL_MESSAGE_BYTES {
                return Err("The request is too long to display for approval".into());
            }
        }
    }
    Ok(message)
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
            approval_message("Review 50%", &details, true).unwrap(),
            "Review 50%%\n\nab 100%%\nsecond line"
        );
        assert_eq!(
            approval_message("Review 50%", &details, false).unwrap(),
            "Review 50%\n\nab 100%\nsecond line"
        );
    }

    #[test]
    fn approval_message_rejects_content_that_cannot_be_shown_in_full() {
        let details = "%".repeat(MAX_APPROVAL_MESSAGE_BYTES / 2);
        assert!(approval_message("Review", &[&details], true).is_err());
        assert!(approval_message("Review", &[&details], false).is_ok());
    }
}
