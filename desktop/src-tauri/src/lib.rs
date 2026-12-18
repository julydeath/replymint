//! ReplyMint desktop (VOICE_PLAN D1+D2): a menu-bar app whose whole product is
//! one loop — global hotkey → read the focused window (AX) → record mic →
//! stream to the backend STT proxy (screen keywords boost accuracy) → insert
//! into the focused field via AX (clipboard-paste fallback). In Assistant mode
//! the transcript is an instruction: /v1/reply writes the draft that lands.

mod auth;
mod ax;
mod audio;
mod diag;
mod insert;
mod reply;
mod screen;
mod settings;
mod stt;
mod uia;

// The per-OS screen reader/inserter behind one name (ax.rs / uia.rs share an API).
#[cfg(target_os = "macos")]
pub(crate) use ax as platform;
#[cfg(windows)]
pub(crate) use uia as platform;

use serde_json::json;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use settings::Settings;
use stt::SttEvent;

const TRAY_ID: &str = "main";

/// Some(recorder) while the mic is live; None otherwise. The STT task clears it
/// on any session end, so a server-side close also stops the mic.
struct AppState {
    session: Mutex<Option<audio::Recorder>>,
}

/// Lock that survives poisoning. Every mutex here guards plain state (an
/// Option being swapped), so recovering the inner value is always sound —
/// and one panicked task must never turn every later hotkey press into a
/// second panic that kills the whole app.
fn lock_or_recover<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Why the global hotkey isn't live (another app owns the combo, parse error),
/// or None when registered fine. Settings reads this to warn visibly — a
/// hotkey that silently does nothing reads as "the app is broken".
static HOTKEY_ERROR: Mutex<Option<String>> = Mutex::new(None);

pub fn run() {
    diag::install_panic_hook();

    // `replymint-desktop smoke` — headless proxy check, no GUI, no mic.
    if std::env::args().nth(1).as_deref() == Some("smoke") {
        smoke();
        return;
    }

    tauri::Builder::default()
        .manage(AppState { session: Mutex::new(None) })
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        safe_toggle(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            get_settings,
            save_settings,
            test_backend,
            toggle,
            request_ax,
            sign_in,
            sign_out,
            fetch_me,
            fetch_profile,
            save_profile,
            hotkey_status,
            diagnostics_path
        ])
        .on_window_event(|window, event| {
            // Closing the settings window hides it; the app lives in the tray.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let toggle_item =
                MenuItemBuilder::with_id("toggle", "Start/Stop Dictation").build(app)?;
            let settings_item = MenuItemBuilder::with_id("settings", "Settings…").build(app)?;
            let quit_item = MenuItemBuilder::with_id("quit", "Quit ReplyMint").build(app)?;
            let menu = MenuBuilder::new(app)
                .item(&toggle_item)
                .item(&settings_item)
                .separator()
                .item(&quit_item)
                .build()?;

            let mut tray = TrayIconBuilder::with_id(TRAY_ID)
                .menu(&menu)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "toggle" => safe_toggle(app),
                    "settings" => show_settings(app),
                    "quit" => app.exit(0),
                    _ => {}
                });
            // A missing bundle icon must not abort startup — the menu still works.
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            } else {
                diag::log("no bundle window icon — tray built without one");
            }
            tray.build(app)?;

            // Keep launch-at-login in step with the setting on every start
            // (idempotent; covers installs, upgrades, and settings edits).
            apply_autostart(app.handle(), settings::load().autostart);

            let hotkey = settings::load().hotkey;
            if let Err(e) = register_hotkey(app.handle(), &hotkey) {
                diag::log(&format!("hotkey '{hotkey}' not registered: {e}"));
                // Don't fail startup — open Settings so the problem is visible
                // and fixable instead of "the hotkey just does nothing".
                show_settings(app.handle());
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running ReplyMint");
}

fn register_hotkey(app: &AppHandle, hotkey: &str) -> Result<(), String> {
    let result = (|| {
        let shortcut = Shortcut::from_str(hotkey).map_err(|e| e.to_string())?;
        app.global_shortcut()
            .unregister_all()
            .map_err(|e| e.to_string())?;
        app.global_shortcut()
            .register(shortcut)
            .map_err(|e| e.to_string())
    })();
    *lock_or_recover(&HOTKEY_ERROR) = result.as_ref().err().map(|e| {
        format!("hotkey '{hotkey}' isn't active ({e}) — another app may own it; record a different one")
    });
    result
}

/// All user-triggered entry points come through here: a panic inside one
/// dictation cycle becomes a logged error + a visible message, never a dead
/// process on someone else's machine.
fn safe_toggle(app: &AppHandle) {
    let result = catch_unwind(AssertUnwindSafe(|| toggle_dictation(app)));
    if let Err(panic) = result {
        let msg: &str = panic
            .downcast_ref::<String>()
            .map(String::as_str)
            .or_else(|| panic.downcast_ref::<&str>().copied())
            .unwrap_or("unknown panic");
        diag::log(&format!("dictation toggle panicked: {msg}"));
        // Drop any half-started session so the next press starts clean.
        if let Some(rec) = lock_or_recover(&app.state::<AppState>().session).take() {
            rec.stop();
        }
        set_tray_title(app, None);
        emit_ui(app, "error", "something went wrong — details were saved to the log (Settings shows where)");
    }
}

/// Thin wrapper so event sends can be spawned without borrowing cfg.
async fn event_post(backend_url: String, token: String, body: serde_json::Value) {
    reply::report_event(&backend_url, &token, body).await;
}

fn show_settings(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn set_tray_title(app: &AppHandle, title: Option<&str>) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_title(title);
    }
}

fn emit_ui(app: &AppHandle, kind: &str, text: &str) {
    let _ = app.emit("dictation", json!({ "kind": kind, "text": text }));
}

/// Show the transcript pill bottom-center on the monitor the user is working on
/// (the one with the cursor). The window is click-through and never focused, so
/// the target field keeps focus; the page fades the pill in/out via CSS on the
/// same "dictation" events the settings window listens to.
fn show_overlay(app: &AppHandle) {
    let Some(w) = app.get_webview_window("overlay") else { return };
    let _ = w.set_ignore_cursor_events(true);
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    if let (Some(m), Ok(size)) = (monitor, w.outer_size()) {
        let margin = (60.0 * m.scale_factor()) as i32;
        let x = m.position().x + (m.size().width.saturating_sub(size.width) / 2) as i32;
        let y = m.position().y + m.size().height as i32 - size.height as i32 - margin;
        let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
    }
    let _ = w.show();
}

/// The hotkey. Idle → start recording; recording → stop, transcribe, paste.
fn toggle_dictation(app: &AppHandle) {
    let state = app.state::<AppState>();

    // Stop path: end capture; the closed audio channel makes the session finish.
    if let Some(recorder) = lock_or_recover(&state.session).take() {
        recorder.stop();
        set_tray_title(app, Some("…"));
        emit_ui(app, "state", "transcribing");
        return;
    }

    let cfg = settings::load();
    if cfg.token.is_empty() {
        show_settings(app);
        emit_ui(app, "error", "not signed in — open Settings to sign in");
        return;
    }

    // The first hotkey press also triggers the one-time Accessibility grant
    // prompt on macOS (cheap check; Windows is always trusted).
    if !platform::ensure_trusted(true) {
        emit_ui(
            app,
            "warn",
            "For direct insertion and screen context, grant ReplyMint Accessibility \
             in System Settings → Privacy & Security → Accessibility (dictation still works)",
        );
    }

    let (tx, rx) = tokio::sync::mpsc::channel::<Vec<u8>>(64);
    let recorder = match audio::start(tx) {
        Ok(r) => r,
        Err(e) => {
            emit_ui(app, "error", &e);
            return;
        }
    };
    *lock_or_recover(&state.session) = Some(recorder);
    set_tray_title(app, Some("●"));
    show_overlay(app);
    // Tell the UIs which mode this session runs in — a session in the wrong
    // mode must be visible, not a mystery ("assistant was never on").
    let mode_label = if cfg.mode == "assistant" {
        "assistant"
    } else if cfg.clean_dictation {
        "dictation+polish"
    } else {
        "dictation"
    };
    emit_ui(app, "mode", mode_label);
    emit_ui(app, "state", "recording");

    // The screen snapshot runs in parallel on a blocking thread: the mic is
    // already live (the hotkey must feel instant), and Windows UIA walks of
    // browser windows can take seconds — that wait must never block the UI
    // thread or delay recording. The target app stays frontmost regardless;
    // we're an Accessory/tray app and never take focus.
    let ctx_handle = tauri::async_runtime::spawn_blocking(platform::read_context);

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Wait briefly for the snapshot so its keywords can bias STT accuracy;
        // a slow read keeps running and is collected at insertion time. The
        // audio channel buffers ~16s, so nothing said in the meantime is lost.
        let ctx_fut = ctx_handle;
        tokio::pin!(ctx_fut);
        let mut ctx_done = false;
        let mut context: Option<screen::ScreenContext> = None;
        if let Ok(joined) =
            tokio::time::timeout(std::time::Duration::from_millis(600), &mut ctx_fut).await
        {
            ctx_done = true;
            context = match joined {
                Ok(Ok(ctx)) => Some(ctx),
                Ok(Err(e)) => {
                    diag::log(&format!("screen context unavailable at start: {e}"));
                    None
                }
                Err(e) => {
                    diag::log(&format!("screen context task failed: {e}"));
                    None
                }
            };
        }
        let keywords = context.as_ref().map(screen::extract_keywords).unwrap_or_default();

        let mut done_text: Option<String> = None;
        let result = stt::run_session(&cfg.backend_url, &cfg.token, &keywords, rx, |ev| match ev {
            SttEvent::Partial(t) => emit_ui(&app, "partial", &t),
            SttEvent::Final(t) => emit_ui(&app, "final", &t),
            SttEvent::Done(text) => done_text = Some(text),
            SttEvent::Limit => {
                // Per-session cap: stop the mic right away so the tray and
                // pill read "finishing", not "still listening".
                if let Some(rec) = lock_or_recover(&app.state::<AppState>().session).take() {
                    rec.stop();
                }
                set_tray_title(&app, Some("…"));
                emit_ui(
                    &app,
                    "warn",
                    &format!(
                        "{}-minute limit per dictation reached — finishing up",
                        stt::MAX_AUDIO_SECONDS / 60
                    ),
                );
                emit_ui(&app, "state", "transcribing");
            }
            SttEvent::Error | SttEvent::Ready => {}
        })
        .await;

        // Server-initiated end (error, audio cap): the mic may still be live.
        if let Some(rec) = lock_or_recover(&app.state::<AppState>().session).take() {
            rec.stop();
        }

        let platform = if cfg!(windows) { "windows" } else { "macos" };
        match result {
            Ok(()) => {
                let transcript = done_text.unwrap_or_default();
                if transcript.is_empty() {
                    emit_ui(&app, "done", "");
                    tauri::async_runtime::spawn(event_post(
                        cfg.backend_url.clone(),
                        cfg.token.clone(),
                        json!({ "platform": platform, "mode": mode_label, "outcome": "empty" }),
                    ));
                } else {
                    let gen_start = std::time::Instant::now();
                    emit_ui(&app, "done", &transcript);

                    // Collect the parallel read if it wasn't done before STT
                    // started — by now it has had the whole recording to finish.
                    let mut read_error = String::new();
                    if !ctx_done {
                        match (&mut ctx_fut).await {
                            Ok(Ok(ctx)) => context = Some(ctx),
                            Ok(Err(e)) => read_error = e,
                            Err(e) => read_error = e.to_string(),
                        }
                    }

                    // Second chance at the screen: Electron/Chromium apps build
                    // their AX tree lazily, so the snapshot at recording start
                    // often fails or carries toolbar labels only — by now the
                    // tree is warm. Keep the reason: it goes in the warning.
                    if context.as_ref().map_or(true, |c| c.lines.is_empty()) {
                        match tauri::async_runtime::spawn_blocking(platform::read_context).await {
                            Ok(Ok(ctx)) => context = Some(ctx),
                            Ok(Err(e)) => read_error = e,
                            Err(e) => read_error = e.to_string(),
                        }
                    }

                    // Assistant mode: the transcript is an instruction — insert
                    // the backend's draft (with or without screen context).
                    // Dictation mode: optionally clean the transcript up first.
                    // On any failure fall back to the transcript itself: the
                    // user's words are never lost.
                    let mut label_ok = "";
                    let text = if cfg.mode == "assistant" {
                        match &context {
                            None => emit_ui(
                                &app,
                                "warn",
                                &format!("couldn't read the screen ({read_error}) — drafting from your words alone"),
                            ),
                            Some(c) if c.lines.is_empty() && c.focused_text.is_none() => emit_ui(
                                &app,
                                "warn",
                                &format!(
                                    "{} showed no readable text — drafting from your words alone",
                                    if c.app_name.is_empty() { "the screen" } else { c.app_name.as_str() }
                                ),
                            ),
                            Some(_) => {}
                        }
                        emit_ui(&app, "state", "writing");
                        match reply::generate_draft(
                            &cfg.backend_url,
                            &cfg.token,
                            context.as_ref(),
                            &transcript,
                        )
                        .await
                        {
                            Ok(draft) => {
                                label_ok = "draft";
                                draft
                            }
                            Err(e) => {
                                emit_ui(&app, "warn", &format!("draft failed ({e}) — inserted your words instead"));
                                transcript
                            }
                        }
                    } else if cfg.clean_dictation {
                        emit_ui(&app, "state", "polishing");
                        match reply::clean_dictation(
                            &cfg.backend_url,
                            &cfg.token,
                            context.as_ref(),
                            &transcript,
                        )
                        .await
                        {
                            Ok(cleaned) => {
                                label_ok = "clean";
                                cleaned
                            }
                            Err(e) => {
                                emit_ui(&app, "warn", &format!("cleanup failed ({e}) — inserted your words as heard"));
                                transcript
                            }
                        }
                    } else {
                        transcript
                    };

                    let draft_chars = text.chars().count();
                    let app_name = context.as_ref().map(|c| c.app_name.clone()).unwrap_or_default();
                    let had_context = context
                        .as_ref()
                        .map_or(false, |c| !c.lines.is_empty() || c.focused_text.is_some());

                    let inserted =
                        tauri::async_runtime::spawn_blocking(move || insert::insert_text(&text))
                            .await
                            .unwrap_or_else(|e| Err(e.to_string()));
                    let outcome = match &inserted {
                        Ok(insert::Insertion::Ax) => "inserted_ax",
                        Ok(insert::Insertion::Paste) => "inserted_paste",
                        Err(_) => "insert_failed",
                    };
                    match inserted {
                        Ok(how) => {
                            let label = match (label_ok, how) {
                                ("", insert::Insertion::Ax) => "ax",
                                ("", insert::Insertion::Paste) => "paste",
                                (label, _) => label,
                            };
                            emit_ui(&app, "inserted", label);
                        }
                        Err(e) => emit_ui(&app, "error", &e),
                    }

                    // P2 learning loop: one row per cycle — labels and lengths
                    // only, never content. Fire-and-forget off the hot path.
                    tauri::async_runtime::spawn(event_post(
                        cfg.backend_url.clone(),
                        cfg.token.clone(),
                        json!({
                            "platform": platform,
                            "mode": mode_label,
                            "appName": app_name,
                            "outcome": outcome,
                            "hadContext": had_context,
                            "draftChars": draft_chars,
                            "latencyMs": gen_start.elapsed().as_millis() as u64,
                        }),
                    ));
                }
                set_tray_title(&app, None);
                emit_ui(&app, "state", "idle");
            }
            Err(e) => {
                emit_ui(&app, "error", &e);
                set_tray_title(&app, Some("!"));
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                set_tray_title(&app, None);
                emit_ui(&app, "state", "idle");
            }
        }
    });
}

#[tauri::command]
fn get_settings() -> Settings {
    settings::load()
}

#[tauri::command]
fn save_settings(app: AppHandle, new: Settings) -> Result<(), String> {
    let old = settings::load();
    settings::save(&new)?;
    if new.autostart != old.autostart {
        apply_autostart(&app, new.autostart);
    }
    if new.hotkey != old.hotkey {
        register_hotkey(&app, &new.hotkey)
            .map_err(|e| format!("saved, but hotkey failed to register: {e}"))?;
    }
    Ok(())
}

/// Best-effort launch-at-login sync; failure is logged, never fatal.
fn apply_autostart(app: &AppHandle, enabled: bool) {
    use tauri_plugin_autostart::ManagerExt;
    let manager = app.autolaunch();
    let result = if enabled { manager.enable() } else { manager.disable() };
    if let Err(e) = result {
        diag::log(&format!("autostart {}: {e}", if enabled { "enable" } else { "disable" }));
    }
}

/// Settings → Test: 2s of silence through the proxy, returns the transcript
/// (with STT_PROVIDER=mock on the backend this proves the whole path sans mic).
#[tauri::command]
async fn test_backend() -> Result<String, String> {
    let cfg = settings::load();
    stt::silence_session(&cfg.backend_url, &cfg.token, 2).await
}

#[tauri::command]
fn toggle(app: AppHandle) {
    safe_toggle(&app);
}

/// Personalization (P1): the stored role + writing-style profile. The UI gets
/// the backend's JSON untouched.
#[tauri::command]
async fn fetch_profile() -> Result<serde_json::Value, String> {
    let cfg = settings::load();
    if cfg.token.is_empty() {
        return Err("unauthorized".into());
    }
    auth::fetch_profile(&cfg.backend_url, &cfg.token).await
}

/// Save role and/or writing samples; the backend distills the style memo.
#[tauri::command]
async fn save_profile(
    role: Option<String>,
    sample_emails: Option<Vec<String>>,
) -> Result<serde_json::Value, String> {
    let cfg = settings::load();
    if cfg.token.is_empty() {
        return Err("unauthorized".into());
    }
    auth::save_profile(&cfg.backend_url, &cfg.token, role, sample_emails).await
}

/// Settings polls this after load/save: Some(reason) while the hotkey isn't
/// registered, None when it is.
#[tauri::command]
fn hotkey_status() -> Option<String> {
    lock_or_recover(&HOTKEY_ERROR).clone()
}

/// Where the crash/event log lives, for the Settings footer ("send us this
/// file when something misbehaves").
#[tauri::command]
fn diagnostics_path() -> Option<String> {
    diag::log_path().map(|p| p.display().to_string())
}

/// One sign-in at a time — a second click while the browser tab is open must
/// not spawn a second loopback listener + consent page.
static SIGN_IN_RUNNING: AtomicBool = AtomicBool::new(false);

/// Settings → "Sign in with Google": runs the loopback OAuth flow (auth.rs),
/// saves the minted token + email, and returns /v1/me for immediate render.
#[tauri::command]
async fn sign_in() -> Result<auth::MeResponse, String> {
    if SIGN_IN_RUNNING.swap(true, Ordering::SeqCst) {
        return Err("sign-in already in progress — check your browser".into());
    }
    let result = async {
        let cfg = settings::load();
        let signed = auth::sign_in(&cfg.backend_url).await?;
        let me = auth::fetch_me(&cfg.backend_url, &signed.token).await?;
        let mut cfg = settings::load(); // reload: don't clobber edits made mid-flow
        cfg.token = signed.token;
        cfg.email = me.email.clone();
        settings::save(&cfg)?;
        Ok(me)
    }
    .await;
    SIGN_IN_RUNNING.store(false, Ordering::SeqCst);
    result
}

/// Best-effort server revoke, then clear local token + email.
#[tauri::command]
async fn sign_out() -> Result<(), String> {
    let mut cfg = settings::load();
    if !cfg.token.is_empty() {
        auth::sign_out(&cfg.backend_url, &cfg.token).await;
    }
    cfg.token = String::new();
    cfg.email = String::new();
    settings::save(&cfg)
}

/// Plan + usage for the settings window. Errs "unauthorized" on a dead token
/// (UI flips to signed-out). Backfills the cached email for legacy pasted
/// tokens so they migrate to the signed-in UI with zero user action.
#[tauri::command]
async fn fetch_me() -> Result<auth::MeResponse, String> {
    let cfg = settings::load();
    if cfg.token.is_empty() {
        return Err("unauthorized".into());
    }
    let me = auth::fetch_me(&cfg.backend_url, &cfg.token).await?;
    if cfg.email != me.email {
        let mut cfg = settings::load();
        cfg.email = me.email.clone();
        let _ = settings::save(&cfg);
    }
    Ok(me)
}

/// Settings → "Grant Accessibility": returns whether we're trusted. If not,
/// prompts and opens the System Settings pane (macOS shows its own dialog at
/// most once, so the deep link is the reliable path afterwards).
#[tauri::command]
fn request_ax() -> bool {
    let trusted = platform::ensure_trusted(true);
    #[cfg(target_os = "macos")]
    if !trusted {
        let _ = std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
            .spawn();
    }
    trusted
}

fn smoke() {
    let backend = std::env::var("REPLYMINT_BACKEND_URL")
        .unwrap_or_else(|_| "http://localhost:8787".into());
    let token = std::env::var("REPLYMINT_TOKEN").unwrap_or_else(|_| settings::load().token);
    if token.is_empty() {
        eprintln!("no token: set REPLYMINT_TOKEN or save one in Settings first");
        std::process::exit(2);
    }
    let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
    match rt.block_on(stt::silence_session(&backend, &token, 3)) {
        Ok(text) => println!("smoke ok — transcript: {text:?}"),
        Err(e) => {
            eprintln!("smoke failed: {e}");
            std::process::exit(1);
        }
    }
}
