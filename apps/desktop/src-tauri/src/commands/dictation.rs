use tauri::AppHandle;

/// Ask the focused native responder to toggle macOS system dictation.
#[tauri::command]
pub async fn toggle_dictation(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            use objc2::{class, msg_send, runtime::{AnyObject, Bool}, sel};
            // NSApplication and its responder chain must be accessed on the main thread.
            let handled: Bool = unsafe {
                let application: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
                msg_send![application, sendAction: sel!(startDictation:), to: std::ptr::null_mut::<AnyObject>(), from: std::ptr::null_mut::<AnyObject>()]
            };
            let _ = tx.send(handled.as_bool());
        })
        .map_err(|error| error.to_string())?;
        if rx.await.map_err(|_| "Dictation request was cancelled")? {
            Ok(())
        } else {
            Err("macOS could not toggle dictation for this input. Check System Settings → Keyboard → Dictation.".into())
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err("Dictation is only available on macOS".into())
    }
}
