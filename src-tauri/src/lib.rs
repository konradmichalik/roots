mod export;
mod settings_file;

use std::sync::OnceLock;
use std::time::Duration;
use tauri::Manager;

// The only endpoint the frontend needs this command for is the Microsoft identity platform
// token endpoint. The trailing slash pins the host: nothing after it can change the authority.
const TOKEN_ENDPOINT_PREFIX: &str = "https://login.microsoftonline.com/";
const TOKEN_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

fn is_allowed_token_url(url: &str) -> bool {
    url.starts_with(TOKEN_ENDPOINT_PREFIX)
}

fn token_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client);
    }
    let client = reqwest::Client::builder()
        .timeout(TOKEN_REQUEST_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(CLIENT.get_or_init(|| client))
}

#[tauri::command]
async fn http_post_form(url: String, body: String) -> Result<String, String> {
    if !is_allowed_token_url(&url) {
        return Err("URL is not an allowed token endpoint".to_string());
    }

    let response = token_client()?
        .post(&url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    let status = response.status().as_u16();
    let text = response.text().await.map_err(|e| e.to_string())?;

    if status >= 400 {
        return Err(text);
    }

    Ok(text)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_deep_link::init())
        .invoke_handler(tauri::generate_handler![
            http_post_form,
            export::write_export_file,
            export::delete_export_file
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    // Deliberately between build() and run(): Builder::run is just build()?.run(), and Tauri
    // creates the configured windows inside its own setup phase, which run() drives. Hardening
    // here therefore precedes the first webview, so no frontend save can create settings.json
    // ahead of it. See settings_file for why doing it once is enough.
    if let Ok(dir) = app.path().app_data_dir() {
        if let Err(e) = settings_file::restrict_settings_file(&dir) {
            eprintln!("Failed to restrict settings.json permissions: {e}");
        }
    }

    app.run(|_, _| {});
}

#[cfg(test)]
mod tests {
    use super::is_allowed_token_url;

    #[test]
    fn allows_the_microsoft_token_endpoint() {
        assert!(is_allowed_token_url(
            "https://login.microsoftonline.com/common/oauth2/v2.0/token"
        ));
    }

    #[test]
    fn rejects_other_hosts_schemes_and_lookalikes() {
        for url in [
            "https://example.com/oauth2/v2.0/token",
            "http://login.microsoftonline.com/common/oauth2/v2.0/token",
            "https://login.microsoftonline.com.example.com/token",
            "https://login.microsoftonline.com@example.com/token",
            "https://login.microsoftonline.com:8443/token",
            "https://login.microsoftonline.com",
            "",
        ] {
            assert!(!is_allowed_token_url(url), "{url}");
        }
    }
}
