mod commands;

use commands::agent::AgentManagerState;
use commands::artifact_preview;
use commands::fs::{ProjectState, WatcherState};
use commands::latex::LaTeXCompilationState;
use commands::terminal::PtyState;
use std::sync::Mutex;
use tauri::webview::WebviewWindowBuilder;
use tauri::{Manager, WebviewUrl};
use tauri_plugin_opener::OpenerExt;

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

fn is_app_url(url: &url::Url, dev: bool) -> bool {
    match (url.scheme(), url.host_str(), url.port()) {
        ("tauri", Some("localhost"), None) => true,
        ("http" | "https", Some("tauri.localhost"), None) => true,
        ("http", Some("localhost" | "127.0.0.1"), Some(3000)) => dev,
        _ => false,
    }
}

fn is_web_url(url: &url::Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

fn main_window_invokes(
    handler: impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    move |invoke| {
        if invoke.message.webview_ref().label() != "main" {
            invoke
                .resolver
                .reject("Application commands are restricted to the main webview");
            return true;
        }
        handler(invoke)
    }
}

// TeXpresso's Supervisor is a unit struct on platforms without TeXpresso.
#[allow(clippy::default_constructed_unit_structs)]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_os::init())
        .manage(PtyState::default())
        .manage(AgentManagerState::default())
        .manage(commands::agent_image::ImageApprovals::default())
        .manage(artifact_preview::Previews::default())
        .manage(LaTeXCompilationState::default())
        .manage(commands::proposal_scratch::ProposalPreviews::default())
        .manage(commands::latex::texpresso::Supervisor::default())
        .manage(commands::latex::live_engine::LiveEngine::default())
        .manage(Mutex::new(WatcherState::default()))
        .manage(Mutex::new(ProjectState::default()))
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                artifact_preview::remove_preview(window.app_handle(), window.label());
            }
        })
        .register_uri_scheme_protocol(artifact_preview::SCHEME, artifact_preview::serve)
        // The stock asset scope only adds permanent grants. Resolve requests
        // against the current project's replaceable scope instead.
        .register_asynchronous_uri_scheme_protocol("project-asset", |ctx, request, responder| {
            if ctx.webview_label() != "main" {
                responder.respond(
                    tauri::http::Response::builder()
                        .status(tauri::http::StatusCode::NOT_FOUND)
                        .body(Vec::<u8>::new())
                        .expect("valid empty response"),
                );
                return;
            }
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                responder.respond(commands::project_assets::respond(&app, request).await);
            });
        })
        .invoke_handler(main_window_invokes(tauri::generate_handler![
            artifact_preview::html_artifact_scripts_available,
            artifact_preview::open_html_artifact,
            commands::dictation::toggle_dictation,
            commands::fs::set_project_path,
            commands::latex::turn_build::latex_verify_turn,
            commands::latex::turn_build::latex_turn_source,
            commands::proposal_scratch::proposal_preview_build,
            commands::proposal_scratch::proposal_preview_close,
            commands::proposal_scratch::proposal_preview_accept,
            commands::fs::forget_recent_project,
            commands::fs::export_project_pdf,
            commands::fs::export_usage_csv,
            commands::fs::reveal_project_item,
            commands::fs::open_project_terminal,
            commands::fs::read_file,
            commands::fs::read_review_file,
            commands::fs::write_review_file,
            commands::fs::read_file_bytes,
            commands::fs::copy_file_to_path,
            commands::fs::import_external_file,
            commands::fs::write_file,
            commands::fs::get_file_tree,
            commands::fs::watch_directory,
            commands::fs::stop_watch,
            commands::fs::create_file,
            commands::fs::duplicate_file,
            commands::fs::create_latex_project,
            commands::fs::create_directory,
            commands::fs::rename_path,
            commands::fs::delete_path,
            commands::git::confirm_git_action,
            commands::git::git_status,
            commands::git::git_branch_pull_request,
            commands::git::git_open_branch_pull_request,
            commands::git::git_merge_thread_worktree,
            commands::git::git_log,
            commands::git::git_graph,
            commands::git::git_diff,
            commands::git::git_commit_diff,
            commands::git::git_discard_all,
            commands::git::git_discard_file,
            commands::git::git_unstage,
            commands::git::git_add,
            commands::git::git_commit,
            commands::git::git_fetch,
            commands::git::git_push,
            commands::git::git_pull,
            commands::git::git_init,
            commands::git::git_clone,
            commands::git::git_add_remote,
            commands::git::gh_check,
            commands::git::gh_auth_login,
            commands::git::gh_create_repo,
            commands::checkpoints::checkpoint_create,
            commands::checkpoints::checkpoint_list,
            commands::checkpoints::checkpoint_diff,
            commands::checkpoints::checkpoint_restore,
            commands::checkpoints::checkpoint_revert_turn,
            commands::checkpoints::checkpoint_create_label,
            commands::checkpoints::checkpoint_list_labels,
            commands::checkpoints::checkpoint_delete_label,
            commands::checkpoints::checkpoint_reverse_hunk,
            commands::terminal::spawn_pty,
            commands::terminal::write_pty,
            commands::terminal::resize_pty,
            commands::terminal::kill_pty,
            commands::agent::agent_list_providers,
            commands::agent::agent_review_receipt,
            commands::agent::agent_cancel_provider_probe,
            commands::agent_image::authorize_agent_image,
            commands::agent_image::load_agent_image,
            commands::agent::agent_refresh_rate_limits,
            commands::agent::agent_list_threads,
            commands::agent::agent_search_messages,
            commands::agent::agent_save_provider_settings,
            commands::agent::agent_load_thread,
            commands::agent::agent_create_thread,
            commands::agent::agent_create_worktree,
            commands::agent::agent_checkout_storage,
            commands::agent::agent_remove_worktree,
            commands::git::git_preview_thread_worktree,
            commands::agent::agent_update_thread,
            commands::agent::agent_delete_thread,
            commands::agent::agent_fork_thread,
            commands::agent::agent_send_message,
            commands::agent::agent_snapshot_attachments,
            commands::agent::word::agent_import_word,
            commands::agent::agent_steer_turn,
            commands::agent::agent_interrupt_turn,
            commands::agent::agent_compact_thread,
            commands::agent::agent_respond_interaction,
            commands::agent::agent_one_shot_prompt,
            commands::agent::agent_query_usage_log,
            commands::agent::agent_delegate_thread,
            commands::agent::orchestration::agent_delegation_context,
            commands::agent::agent_set_thread_schedule,
            commands::agent::agent_run_due_schedules,
            commands::agent::agent_shutdown_all,
            commands::latex::latex_detect_compilers,
            commands::latex::texpresso::latex_detect_texpresso,
            commands::latex::texpresso::latex_set_texpresso_opt_in,
            commands::latex::texpresso::latex_texpresso_update,
            commands::latex::texpresso::latex_texpresso_synctex,
            commands::latex::live_engine::latex_live_engine_available,
            commands::latex::live_engine::latex_live_engine_start,
            commands::latex::live_engine::latex_live_engine_edit,
            commands::latex::live_engine::latex_live_engine_refresh,
            commands::latex::live_engine::latex_live_engine_stop,
            commands::latex::live_engine::latex_live_engine_pdf,
            commands::latex::live_engine::latex_live_engine_synctex_edit,
            commands::latex::live_engine::latex_live_engine_synctex_view,
            commands::latex::latex_detect_main_file,
            commands::latex::latex_compile,
            commands::latex::latex_stop_compilation,
            commands::latex::latex_set_preview_artifact,
            commands::latex::latex_capture_pdf_attachment,
            commands::latex::profile::latex_get_build_profile,
            commands::latex::profile::latex_save_build_profile,
            commands::latex::latex_clean_aux_files,
            commands::latex::latex_synctex_edit,
            commands::latex::pdf_review::pdf_review_pick,
            commands::latex::pdf_review::pdf_review_builds,
            commands::latex::pdf_review::pdf_review_build_pdf,
            commands::latex::pdf_review::pdf_review_map,
            commands::latex::latex_synctex_view,
            commands::latex::latex_get_distributions,
            commands::latex::latex_install,
            commands::latex::latex_open_download_page,
            commands::spellcheck::spellcheck_text,
            commands::spellcheck::spellcheck_suggestions,
            commands::spellcheck::spellcheck_learn_word,
            commands::spellcheck::spellcheck_ignore_word,
            commands::update::check_for_update,
        ]))
        .setup(|app| {
            let app_handle = app.handle().clone();
            tauri::async_runtime::block_on(commands::proposal_scratch::clean_abandoned_previews(
                &app_handle,
            ));

            let webview_url = if tauri::is_dev() {
                WebviewUrl::External("http://localhost:3000".parse().unwrap())
            } else {
                WebviewUrl::App("index.html".into())
            };

            let mut builder = WebviewWindowBuilder::new(app, "main", webview_url)
                .title("OrchestraTeX")
                .inner_size(1400.0, 900.0)
                .min_inner_size(960.0, 640.0)
                .resizable(true)
                .disable_drag_drop_handler()
                .center();

            // Draw the traffic lights inside the top bar (h-10, so y = 20 centres them).
            #[cfg(target_os = "macos")]
            {
                builder = builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true)
                    .traffic_light_position(tauri::LogicalPosition::new(14.0, 22.0));
            }

            // Windows and Linux draw their window controls in the top bar, as macOS does with
            // its traffic lights, so the app has one title bar on every platform. Set
            // ORCHESTRATEX_NATIVE_TITLEBAR=1 to keep the system decorations (for example on
            // tiling window managers).
            #[cfg(any(target_os = "windows", target_os = "linux"))]
            if std::env::var_os("ORCHESTRATEX_NATIVE_TITLEBAR").is_none() {
                builder = builder.decorations(false);
            }

            let opener_handle = app_handle.clone();
            builder = builder.on_navigation(move |url| {
                if is_app_url(url, tauri::is_dev()) {
                    return true;
                }
                if is_web_url(url) {
                    let url_str = url.to_string();
                    let handle = opener_handle.clone();
                    std::thread::spawn(move || {
                        let _ = handle.opener().open_url(&url_str, None::<&str>);
                    });
                }
                false
            });

            let _window = builder.build()?;

            #[cfg(debug_assertions)]
            _window.open_devtools();

            Ok(())
        })
        .build(app_context())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            let state = app_handle.state::<AgentManagerState>();
            let latex = app_handle.state::<LaTeXCompilationState>();
            let texpresso = app_handle.state::<commands::latex::texpresso::Supervisor>();
            let live_engine = app_handle.state::<commands::latex::live_engine::LiveEngine>();
            let proposals = app_handle.state::<commands::proposal_scratch::ProposalPreviews>();
            tauri::async_runtime::block_on(async {
                tokio::join!(
                    async {
                        let _lifecycle = state.lifecycle.write().await;
                        state.shutdown_all(app_handle).await;
                    },
                    latex.shutdown(),
                    texpresso.shutdown(),
                    live_engine.shutdown(),
                    proposals.clear()
                );
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_url(s: &str) -> url::Url {
        url::Url::parse(s).unwrap()
    }

    #[test]
    fn packaged_next_bootstrap_scripts_have_csp_hashes() {
        use tauri::utils::assets::{AssetKey, CspHash};

        if tauri::is_dev() {
            return; // The Next development server owns its HTTP responses.
        }
        let context = app_context();
        let index = AssetKey::from("index.html");
        let html = context.assets().get(&index).expect("embedded Next index");
        let html = std::str::from_utf8(&html).unwrap();
        let inline_scripts = html
            .split("<script")
            .skip(1)
            .filter(|script| {
                script.split_once('>').is_some_and(|(tag, body)| {
                    !tag.contains(" src=") && !body.starts_with("</script>")
                })
            })
            .count();
        let script_hash_count = |path: &AssetKey| {
            context
                .assets()
                .csp_hashes(path)
                .filter(
                    |hash| matches!(hash, CspHash::Script(hash) if hash.starts_with("'sha256-")),
                )
                .count()
        };
        let external_script_hashes = script_hash_count(&AssetKey::from("missing.html"));
        assert!(inline_scripts > 0);
        assert_eq!(
            script_hash_count(&index),
            external_script_hashes + inline_scripts
        );
    }

    #[test]
    fn app_navigation_accepts_only_the_app_and_dev_server() {
        assert!(is_app_url(&parse_url("tauri://localhost"), false));
        assert!(is_app_url(&parse_url("https://tauri.localhost"), false));
        assert!(is_app_url(&parse_url("http://localhost:3000"), true));
        assert!(is_app_url(&parse_url("http://127.0.0.1:3000"), true));

        for url in [
            "https://example.com",
            "http://localhost:3000",
            "http://localhost:4000",
            "http://tauri.localhost:8080",
            "file:///local/path",
            "project-asset://localhost/local/path",
        ] {
            assert!(!is_app_url(&parse_url(url), false), "{url}");
        }
        assert!(!is_app_url(&parse_url("http://localhost:4000"), true));
        let alternate_loopback_port = parse_url("http://127.0.0.1:4000");
        assert!(!is_app_url(&alternate_loopback_port, true));
        assert!(is_web_url(&alternate_loopback_port));
        let ftp = parse_url("ftp://example.com");
        assert!(!is_app_url(&ftp, true));
        assert!(!is_web_url(&ftp));
    }
}
